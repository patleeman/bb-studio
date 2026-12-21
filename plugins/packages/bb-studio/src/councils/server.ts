import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { z } from "zod";
import { STUDIO_REALTIME_CHANNEL } from "../kit/contract";
import {
  councilsContract,
  councilMemberSpec,
  type CouncilDetail,
  type CouncilMemberSpec,
  type CouncilMemberState,
  type CouncilProviderOption,
  type CouncilSummary,
} from "./contract";
import { CouncilStore, type StoredCouncil, type StoredCouncilMember } from "./store";

export const COUNCIL_TOOLS = [
  "council_presets",
  "council_convene",
  "council_message",
  "council_cross_check",
  "council_read",
] as const;

const FALLBACK_PROVIDERS: CouncilProviderOption[] = [
  { id: "codex", name: "Codex", models: ["gpt-6.3-astra", "gpt-5.4", "gpt-5.3-codex"] },
  { id: "antigravity", name: "Antigravity", models: ["claude-opus-5-5", "gemini-4-neon", "claude-sonnet-4-6"] },
  { id: "claude", name: "Claude", models: ["claude-opus-4-6", "claude-sonnet-4-6"] },
];

function trimTitle(prompt: string, explicit?: string): string {
  const clean = explicit?.trim();
  if (clean) return clean.slice(0, 160);
  const firstLine = prompt
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return "Untitled Group";
  return firstLine.length > 88 ? `${firstLine.slice(0, 87)}…` : firstLine;
}

function mapThreadStatus(raw: string | null | undefined, pendingInteractions: number): CouncilMemberState["status"] {
  if (pendingInteractions > 0) return "needs_input";
  const value = (raw ?? "").toLowerCase();
  if (value === "running" || value === "queued" || value === "starting" || value === "in_progress") {
    return "running";
  }
  if (value === "error" || value === "failed") return "error";
  return "idle";
}

export function parseMentionTargets(
  text: string,
  members: readonly Pick<StoredCouncilMember, "id" | "name">[],
  explicitTargets?: readonly string[],
): string[] {
  if (explicitTargets && explicitTargets.length > 0) {
    const normalized = explicitTargets.map((t) => t.trim().toLowerCase()).filter(Boolean);
    if (normalized.length === 0) return [];
    if (normalized.includes("all") || normalized.includes("@all")) {
      return members.map((m) => m.id);
    }
    return members
      .filter((m) => {
        const lowerName = m.name.toLowerCase();
        const compactName = lowerName.replace(/\s+/gu, "");
        return normalized.some((target) => {
          const clean = target.replace(/^@/u, "");
          return m.id.toLowerCase() === clean || lowerName === clean || compactName === clean;
        });
      })
      .map((m) => m.id);
  }

  const mentions = [...text.matchAll(/@([A-Za-z0-9][A-Za-z0-9._-]{0,59})/gu)].map((match) => match[1]!.toLowerCase());
  if (mentions.length === 0 || mentions.includes("all")) {
    return members.map((m) => m.id);
  }
  const matched = members
    .filter((m) => {
      const lowerName = m.name.toLowerCase();
      const firstWord = lowerName.split(/\s+/u)[0] ?? lowerName;
      const compactName = lowerName.replace(/\s+/gu, "");
      return mentions.some((token) => token === lowerName || token === firstWord || token === compactName);
    })
    .map((m) => m.id);
  return matched.length > 0 ? matched : members.map((m) => m.id);
}

function buildInitialPrompt(
  title: string,
  member: Pick<StoredCouncilMember, "name" | "instructions">,
  prompt: string,
  allMembers: readonly Pick<StoredCouncilMember, "name">[],
): string {
  const roster = allMembers.map((m) => m.name).join(", ");
  const lines = [
    `[Group: ${title}]`,
    `You are ${member.name}, part of a ${allMembers.length}-member group chat (${roster}).`,
  ];
  if (member.instructions?.trim()) {
    lines.push(`Perspective: ${member.instructions.trim()}`);
  }
  lines.push(
    "Work naturally like a regular session: inspect files, run tools, or search the web if helpful, and ask clarifying questions if anything important is ambiguous. Give a direct, honest, well-reasoned response.",
    "",
    prompt.trim(),
  );
  return lines.join("\n");
}

function buildCrossCheckPrompt(
  member: Pick<StoredCouncilMember, "name">,
  peers: ReadonlyArray<{ name: string; text: string }>,
  extraPrompt?: string,
): string {
  const sections = peers.map((peer) => {
    const body = peer.text.trim();
    const clipped = body.length > 6000 ? `${body.slice(0, 6000)}\n…[truncated]` : body;
    return `### ${peer.name}\n${clipped || "(no response yet)"}`;
  });
  const lines = [
    `[Council cross-check for ${member.name}]`,
    "Here are the other council members' latest responses:",
    "",
    ...sections,
    "",
    "Where do you agree or disagree? What blind spots, risks, or stronger alternatives did they surface or miss? Did any point change your mind?",
  ];
  if (extraPrompt?.trim()) {
    lines.push("", `Additional focus: ${extraPrompt.trim()}`);
  }
  return lines.join("\n");
}

async function resolveLocalProjectId(bb: BbPluginApi, explicitProjectId?: string | null): Promise<string> {
  if (explicitProjectId?.trim()) return explicitProjectId.trim();
  try {
    const raw = await bb.sdk.projects.list({ includePersonal: true } as never);
    const projects = Array.isArray(raw)
      ? (raw as Array<{ id: string; kind?: string; sources?: Array<{ path?: string | null }> }>)
      : ((raw as { projects?: Array<{ id: string; kind?: string; sources?: Array<{ path?: string | null }> }> })?.projects ?? []);
    const personal = projects.find((p) => p.kind === "personal" || p.id === "proj_personal");
    if (personal) return personal.id;
    const local = projects.find((p) => (p.sources ?? []).some((s) => s.path && existsSync(s.path)));
    if (local) return local.id;
    if (projects[0]?.id) return projects[0].id;
  } catch {
    // fall through
  }
  return "proj_personal";
}

async function listProviders(bb: BbPluginApi): Promise<CouncilProviderOption[]> {
  try {
    const listed = await bb.sdk.providers.list();
    const providers = Array.isArray(listed) ? listed : [];
    const available = providers.filter((p) => p.available !== false);
    const results = await Promise.all(
      available.map(async (provider) => {
        const res = await bb.sdk.providers.models({ providerId: provider.id }).catch(() => null);
        const rawModels = (
          res as { models?: Array<{ id?: string; model?: string; displayName?: string }> } | null
        )?.models ?? [];
        const seen = new Set<string>();
        const models: string[] = [];
        for (const item of rawModels) {
          const id = (item.model ?? item.id ?? "").trim();
          if (id && !seen.has(id)) {
            seen.add(id);
            models.push(id);
          }
        }
        return {
          id: provider.id,
          name: (provider as { displayName?: string; name?: string }).displayName?.trim() ||
            (provider as { name?: string }).name?.trim() ||
            provider.id,
          models,
        };
      }),
    );
    if (results.length > 0) return results;
  } catch {
    // Fall back to defaults only if provider discovery fails completely
  }
  return FALLBACK_PROVIDERS;
}

async function readMemberLiveState(bb: BbPluginApi, member: StoredCouncilMember): Promise<CouncilMemberState> {
  if (!member.thread_id) {
    return {
      id: member.id,
      councilId: member.council_id,
      position: member.position,
      name: member.name,
      providerId: member.provider_id,
      model: member.model,
      reasoningLevel: member.reasoning_level,
      instructions: member.instructions,
      threadId: null,
      status: "idle",
      latestText: null,
      updatedAt: member.updated_at,
      pendingInteractions: 0,
    };
  }

  const threadId = member.thread_id;
  const [threadRes, outputRes, interactionsRes] = await Promise.all([
    bb.sdk.threads.get({ threadId }).catch(() => null),
    bb.sdk.threads.output({ threadId }).catch(() => null),
    bb.sdk.threads.interactions.list({ threadId }).catch(() => null),
  ]);

  const thread =
    (threadRes as { thread?: { status?: string; updatedAt?: number } } | null)?.thread ??
    (threadRes as { status?: string; updatedAt?: number } | null);
  const outputObj = outputRes as { output?: string | null; text?: string | null; lastAssistantText?: string | null } | null;
  const interactions = Array.isArray(interactionsRes)
    ? (interactionsRes as Array<{ status?: string | null }>)
    : ((interactionsRes as { interactions?: Array<{ status?: string | null }> } | null)?.interactions ?? []);
  const pendingCount = interactions.filter((item) => !item.status || item.status === "pending" || item.status === "resolving").length;
  const latestText = (outputObj?.output ?? outputObj?.text ?? outputObj?.lastAssistantText ?? null) || null;

  return {
    id: member.id,
    councilId: member.council_id,
    position: member.position,
    name: member.name,
    providerId: member.provider_id,
    model: member.model,
    reasoningLevel: member.reasoning_level,
    instructions: member.instructions,
    threadId,
    status: mapThreadStatus(thread?.status, pendingCount),
    latestText,
    updatedAt: thread?.updatedAt ?? member.updated_at,
    pendingInteractions: pendingCount,
  };
}

export interface SetupCouncilsDeps {
  bb: BbPluginApi;
  db: Database.Database;
  resolveBotMember?: (botId: string) => Promise<CouncilMemberSpec | null> | CouncilMemberSpec | null;
  onCouncilCreated?: (councilId: string, studioProjectId: string | null) => void;
  projectContextFor?: (studioProjectId: string) => string | null;
}

export function setupCouncils({ bb, db, resolveBotMember, onCouncilCreated, projectContextFor }: SetupCouncilsDeps): { store: CouncilStore } {
  const store = new CouncilStore(db);
  store.failStaleRunningSyntheses();

  const publishChanged = () => {
    try {
      bb.realtime.publish(STUDIO_REALTIME_CHANNEL, { pluginId: "studio", topics: ["councils"] });
    } catch {
      // ignore realtime errors during startup/shutdown
    }
  };

  const buildDetail = async (council: StoredCouncil): Promise<CouncilDetail> => {
    const members = store.listMembers(council.id);
    const states = await Promise.all(members.map((member) => readMemberLiveState(bb, member)));
    return {
      id: council.id,
      title: council.title,
      presetId: council.preset_id,
      projectId: council.project_id,
      botId: council.bot_id,
      archivedAt: council.archived_at,
      createdAt: council.created_at,
      updatedAt: council.updated_at,
      members: states,
      syntheses: store.listSyntheses(council.id),
    };
  };

  const buildSummary = async (council: StoredCouncil): Promise<CouncilSummary> => {
    const detail = await buildDetail(council);
    const runningCount = detail.members.filter((m) => m.status === "running").length;
    const needsInputCount = detail.members.filter((m) => m.status === "needs_input").length;
    return {
      id: detail.id,
      title: detail.title,
      presetId: detail.presetId,
      projectId: detail.projectId,
      botId: detail.botId,
      archivedAt: detail.archivedAt,
      createdAt: detail.createdAt,
      updatedAt: detail.updatedAt,
      memberCount: detail.members.length,
      runningCount,
      needsInputCount,
      members: detail.members.map((m) => ({
        id: m.id,
        name: m.name,
        providerId: m.providerId,
        model: m.model,
        status: m.status,
      })),
    };
  };

  const buildThreadInput = (promptText: string, rawInput?: unknown[]) => {
    const attachments = Array.isArray(rawInput)
      ? rawInput.filter((part) => part && typeof part === "object" && (part as { type?: string }).type !== "text")
      : [];
    return [{ type: "text", text: promptText, mentions: [] }, ...attachments];
  };

  const spawnMemberThread = async (args: {
    councilId: string;
    councilTitle: string;
    projectId: string | null;
    member: StoredCouncilMember;
    promptText: string;
    rawInput?: unknown[];
  }): Promise<string> => {
    const spawnPayload: Record<string, unknown> = {
      title: `${args.councilTitle} — ${args.member.name}`,
      providerId: args.member.provider_id,
      visibility: "hidden",
      environment: { type: "project-default" },
      executionInputSources: {
        providerId: "explicit",
        ...(args.member.model ? { model: "explicit" } : {}),
        ...(args.member.reasoning_level ? { reasoningLevel: "explicit" } : {}),
      },
      pluginMetadata: {
        councilId: args.councilId,
        councilMemberId: args.member.id,
        councilMemberName: args.member.name,
      },
      input: buildThreadInput(args.promptText, args.rawInput),
    };
    if (args.projectId) spawnPayload.projectId = args.projectId;
    if (args.member.model) spawnPayload.model = args.member.model;
    if (args.member.reasoning_level) spawnPayload.reasoningLevel = args.member.reasoning_level;

    const spawned = (await bb.sdk.threads.spawn(spawnPayload as never)) as {
      thread?: { id?: string };
      id?: string;
    };
    const threadId = spawned.thread?.id ?? spawned.id;
    if (!threadId) {
      throw new Error(`Failed to spawn thread for council member ${args.member.name}`);
    }
    store.setMemberThread(args.member.id, threadId);
    return threadId;
  };

  const conveneCouncil = async (input: {
    title?: string;
    prompt: string;
    input?: unknown[];
    presetId?: string;
    members?: CouncilMemberSpec[];
    projectId?: string | null;
    studioProjectId?: string | null;
    botId?: string | null;
  }): Promise<CouncilDetail> => {
    let resolvedPresetId: string | null = null;
    let memberSpecs: CouncilMemberSpec[];
    if (input.members && input.members.length > 0) {
      memberSpecs = input.members;
      resolvedPresetId = input.presetId?.trim() || null;
    } else {
      const requestedPreset = input.presetId?.trim();
      const preset = requestedPreset
        ? store.findPresetByNameOrId(requestedPreset)
        : store.defaultPreset();
      if (!preset) {
        throw new Error(
          requestedPreset
            ? `Council preset "${requestedPreset}" not found.`
            : "No council presets exist; save one first.",
        );
      }
      resolvedPresetId = preset.id;
      memberSpecs = preset.members;
    }
    if (memberSpecs.length === 0) {
      throw new Error("A group needs at least one member.");
    }
    if (resolveBotMember) {
      memberSpecs = await Promise.all(
        memberSpecs.map(async (spec) => {
          if (!spec.botId) return spec;
          const resolved = await resolveBotMember(spec.botId);
          if (!resolved) return spec;
          return {
            ...resolved,
            ...spec,
            name: spec.name?.trim() || resolved.name,
            providerId: spec.providerId?.trim() || resolved.providerId,
            model: spec.model ?? resolved.model ?? null,
            instructions: [resolved.instructions, spec.instructions].filter(Boolean).join("\n\n") || null,
          };
        }),
      );
    }

    const projectId = await resolveLocalProjectId(bb, input.projectId);
    const title = trimTitle(input.prompt, input.title);
    const studioProjectId = input.studioProjectId?.trim() || null;
    const projectPrefix = studioProjectId && projectContextFor ? projectContextFor(studioProjectId) : null;
    const effectivePrompt = projectPrefix ? `${projectPrefix}\n\n${input.prompt}` : input.prompt;
    const { council, members } = store.createCouncil({
      title,
      presetId: resolvedPresetId,
      projectId,
      botId: input.botId?.trim() || null,
      members: memberSpecs,
    });

    const results = await Promise.allSettled(
      members.map((member) =>
        spawnMemberThread({
          councilId: council.id,
          councilTitle: title,
          projectId,
          member,
          promptText: buildInitialPrompt(title, member, effectivePrompt, members),
          rawInput: input.input,
        }),
      ),
    );
    const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (rejected) {
      const created = store.deleteCouncil(council.id);
      const threadIds = new Set<string>();
      for (const r of results) {
        if (r.status === "fulfilled" && r.value) {
          threadIds.add(r.value);
        }
      }
      for (const m of created) {
        if (m.thread_id) {
          threadIds.add(m.thread_id);
        }
      }
      await Promise.all(
        [...threadIds].map((threadId) => bb.sdk.threads.archive({ threadId }).catch(() => {})),
      );
      throw rejected.reason;
    }

    store.touchCouncil(council.id);
    if (studioProjectId) {
      onCouncilCreated?.(council.id, studioProjectId);
    }
    publishChanged();
    return buildDetail(store.getCouncil(council.id)!);
  };

  const sendMessage = async (input: {
    councilId: string;
    text: string;
    input?: unknown[];
    targets?: string[];
    mode?: "auto" | "queue-if-active" | "steer";
  }): Promise<CouncilDetail> => {
    const council = store.getCouncil(input.councilId);
    if (!council) throw new Error(`Council "${input.councilId}" not found.`);
    const members = store.listMembers(council.id);
    const targetIds = new Set(parseMentionTargets(input.text, members, input.targets));
    const targeted = members.filter((m) => targetIds.has(m.id));
    if (targeted.length === 0) {
      throw new Error("No council members matched the target.");
    }

    await Promise.all(
      targeted.map(async (member) => {
        if (!member.thread_id) {
          await spawnMemberThread({
            councilId: council.id,
            councilTitle: council.title,
            projectId: council.project_id,
            member,
            promptText: buildInitialPrompt(council.title, member, input.text, members),
            rawInput: input.input,
          });
          return;
        }
        await bb.sdk.threads.send({
          threadId: member.thread_id,
          mode: (input.mode ?? "auto") as never,
          input: buildThreadInput(input.text, input.input) as never,
        });
      }),
    );

    store.touchCouncil(council.id);
    publishChanged();
    return buildDetail(store.getCouncil(council.id)!);
  };

  const stopCouncil = async (councilId: string): Promise<CouncilDetail> => {
    const council = store.getCouncil(councilId);
    if (!council) throw new Error(`Council "${councilId}" not found.`);
    const members = store.listMembers(council.id);
    await Promise.all(
      members
        .filter((m) => m.thread_id)
        .map((m) =>
          (bb.sdk.threads as { interrupt?: (args: { threadId: string }) => Promise<unknown> })
            .interrupt?.({ threadId: m.thread_id! })
            .catch(() => {}),
        ),
    );
    publishChanged();
    return buildDetail(store.getCouncil(council.id)!);
  };

  const runCrossCheck = async (input: { councilId: string; prompt?: string }): Promise<CouncilDetail> => {
    const council = store.getCouncil(input.councilId);
    if (!council) throw new Error(`Council "${input.councilId}" not found.`);
    const members = store.listMembers(council.id);
    if (members.length < 2) {
      throw new Error("Cross-check requires at least 2 council members.");
    }

    const states = await Promise.all(members.map((member) => readMemberLiveState(bb, member)));
    const stateById = new Map(states.map((s) => [s.id, s]));

    await Promise.all(
      members.map(async (member) => {
        const peers = members
          .filter((other) => other.id !== member.id)
          .map((other) => ({
            name: other.name,
            text: stateById.get(other.id)?.latestText ?? "",
          }));
        const crossPrompt = buildCrossCheckPrompt(member, peers, input.prompt);
        if (!member.thread_id) {
          await spawnMemberThread({
            councilId: council.id,
            councilTitle: council.title,
            projectId: council.project_id,
            member,
            promptText: crossPrompt,
          });
          return;
        }
        await bb.sdk.threads.send({
          threadId: member.thread_id,
          mode: "auto",
          input: [{ type: "text", text: crossPrompt, mentions: [] }],
        });
      }),
    );

    store.touchCouncil(council.id);
    publishChanged();
    return buildDetail(store.getCouncil(council.id)!);
  };

  const addMember = async (input: {
    councilId: string;
    member: CouncilMemberSpec;
    catchUpPrompt?: string;
  }): Promise<CouncilDetail> => {
    const council = store.getCouncil(input.councilId);
    if (!council) throw new Error(`Council "${input.councilId}" not found.`);
    const existing = store.listMembers(council.id);
    const existingStates = await Promise.all(existing.map((m) => readMemberLiveState(bb, m)));
    const added = store.addMember(council.id, input.member, null);
    const allMembers = store.listMembers(council.id);

    const peerSummary = existingStates
      .filter((s) => s.latestText?.trim())
      .map((s) => {
        const clipped = s.latestText!.length > 4000 ? `${s.latestText!.slice(0, 4000)}\n…[truncated]` : s.latestText!;
        return `### ${s.name}\n${clipped}`;
      })
      .join("\n\n");

    const promptText = buildInitialPrompt(
      council.title,
      added,
      [
        input.catchUpPrompt?.trim() || "You are joining this council discussion in progress. Share your independent perspective.",
        peerSummary ? `\nContext from current council members:\n\n${peerSummary}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
      allMembers,
    );

    try {
      await spawnMemberThread({
        councilId: council.id,
        councilTitle: council.title,
        projectId: council.project_id,
        member: added,
        promptText,
      });
    } catch (error) {
      store.removeMember(council.id, added.id);
      throw error;
    }

    store.touchCouncil(council.id);
    publishChanged();
    return buildDetail(store.getCouncil(council.id)!);
  };

  const removeMember = async (input: { councilId: string; memberId: string }): Promise<CouncilDetail> => {
    const council = store.getCouncil(input.councilId);
    if (!council) throw new Error(`Council "${input.councilId}" not found.`);
    const removed = store.removeMember(council.id, input.memberId);
    if (removed?.thread_id) {
      await bb.sdk.threads.archive({ threadId: removed.thread_id }).catch(() => {});
    }
    publishChanged();
    return buildDetail(store.getCouncil(council.id)!);
  };

  const synthesizeCouncil = async (councilId: string, force = false): Promise<CouncilDetail> => {
    const council = store.getCouncil(councilId);
    if (!council) throw new Error(`Council "${councilId}" not found.`);
    const members = store.listMembers(council.id);
    const states = await Promise.all(members.map((m) => readMemberLiveState(bb, m)));
    const replied = states.filter((s) => s.latestText && s.latestText.trim().length > 0);
    if (replied.length < (force ? 1 : 2)) {
      return buildDetail(council);
    }

    const roundKey = createHash("sha1")
      .update(replied.map((s) => `${s.id}:${s.latestText}`).join("\n---\n"))
      .digest("hex")
      .slice(0, 16);

    const existing = store.findSynthesisByRoundKey(council.id, roundKey);
    if (!force && existing && existing.status !== "error") {
      return buildDetail(council);
    }
    if (force) {
      store.failRunningSynthesesForCouncil(council.id);
    }

    const synthRecord = store.createSynthesis({ councilId: council.id, roundKey, threadId: null });
    publishChanged();

    const sections = replied.map((m) => {
      const text = m.latestText!.trim();
      const clipped = text.length > 5000 ? `${text.slice(0, 5000)}\n…[truncated]` : text;
      return `### ${m.name} (${m.model || m.providerId})\n${clipped}`;
    });

    const synthPrompt = [
      `Synthesize this council discussion on: "${council.title}"`,
      "",
      ...sections,
      "",
      "Write a tight, scannable synthesis in Markdown using ONLY these 3 bullet points (total under 120 words, direct and concrete, no preamble or filler):",
      "- **Consensus:** Where the council agrees (1–2 sentences).",
      "- **Key tension:** Where they disagree or highlight distinct risks (1–2 sentences).",
      "- **Recommendation:** The sharpest bottom-line call (1–2 sentences).",
    ].join("\n");

    const preferredMember =
      members.find((m) => m.provider_id === "antigravity") ?? members[0]!;
    const projectId = await resolveLocalProjectId(bb, council.project_id);

    try {
      const spawned = (await bb.sdk.threads.spawn({
        projectId,
        title: `Synthesis — ${council.title}`,
        providerId: preferredMember.provider_id,
        ...(preferredMember.model ? { model: preferredMember.model } : {}),
        visibility: "hidden",
        environment: { type: "project-default" },
        executionInputSources: {
          providerId: "explicit",
          ...(preferredMember.model ? { model: "explicit" } : {}),
        },
        pluginMetadata: {
          councilId: council.id,
          councilSynthesisId: synthRecord.id,
        },
        input: [{ type: "text", text: synthPrompt, mentions: [] }],
      } as never)) as { thread?: { id?: string }; id?: string };
      const synthThreadId = spawned.thread?.id ?? spawned.id ?? null;
      if (synthThreadId) {
        store.updateSynthesis(synthRecord.id, { threadId: synthThreadId });
      } else {
        store.updateSynthesis(synthRecord.id, { status: "error", content: "Failed to start synthesis thread." });
      }
    } catch (error) {
      store.updateSynthesis(synthRecord.id, {
        status: "error",
        content: error instanceof Error ? error.message : String(error),
      });
    }

    publishChanged();
    return buildDetail(store.getCouncil(council.id)!);
  };

  // Push realtime updates when any council member or synthesis thread changes state.
  const handleThreadIdle = async (event: { thread?: { id?: string }; lastAssistantText?: string | null }) => {
    const threadId = event.thread?.id;
    if (!threadId) return;

    // Check if this is a synthesis thread finishing.
    const synth = store.findSynthesisByThread(threadId);
    if (synth) {
      const out = await bb.sdk.threads.output({ threadId }).catch(() => null);
      const outObj = out as { output?: string | null; text?: string | null } | null;
      const text = (event.lastAssistantText ?? outObj?.output ?? outObj?.text ?? "").trim();
      store.updateSynthesis(synth.id, {
        status: text ? "ready" : "error",
        content: text || "Synthesis returned empty output.",
      });
      publishChanged();
      return;
    }

    // Check if this is a council member thread finishing — auto-synthesize once all members are idle.
    const councilId = store.councilIdForThread(threadId);
    if (!councilId) return;
    publishChanged();
    try {
      const council = store.getCouncil(councilId);
      if (!council || council.archived_at) return;
      const members = store.listMembers(councilId);
      if (members.length < 2) return;
      const states = await Promise.all(members.map((m) => readMemberLiveState(bb, m)));
      const anyRunning = states.some((s) => s.status === "running" || s.status === "needs_input");
      const repliedCount = states.filter((s) => s.latestText && s.latestText.trim().length > 0).length;
      if (!anyRunning && repliedCount >= 2) {
        await synthesizeCouncil(councilId, false);
      }
    } catch {
      // ignore background auto-synthesis errors
    }
  };

  const handleThreadFailed = (event: { thread?: { id?: string }; error?: string }) => {
    const threadId = event.thread?.id;
    if (!threadId) return;
    const synth = store.findSynthesisByThread(threadId);
    if (synth) {
      store.updateSynthesis(synth.id, { status: "error", content: event.error || "Synthesis failed." });
      publishChanged();
      return;
    }
    if (store.isCouncilThread(threadId)) publishChanged();
  };

  const notifyIfCouncilThread = (event: { thread?: { id?: string } }) => {
    const threadId = event.thread?.id;
    if (threadId && store.isCouncilThread(threadId)) {
      publishChanged();
    }
  };
  bb.events.on("thread.idle", (event) => void handleThreadIdle(event as never));
  bb.events.on("thread.failed", handleThreadFailed as never);
  bb.events.on("thread.active", notifyIfCouncilThread);
  bb.events.on("interaction.pending", notifyIfCouncilThread);

  // Register Studio RPCs.
  bb.rpc.register(councilsContract, {
    "councils.presets": async () => ({
      presets: store.listPresets(),
      providers: await listProviders(bb),
    }),
    "councils.presetSave": async (input) => {
      const preset = store.savePreset(input);
      publishChanged();
      return { preset };
    },
    "councils.list": async (input) => {
      const rows = store.listCouncils(Boolean(input?.archived));
      const councils = await Promise.all(rows.map((row) => buildSummary(row)));
      return { councils };
    },
    "councils.get": async (input) => {
      const row = store.getCouncil(input.councilId);
      if (!row) return { council: null };
      return { council: await buildDetail(row) };
    },
    "councils.convene": async (input) => ({
      council: await conveneCouncil(input),
    }),
    "councils.message": async (input) => ({
      council: await sendMessage(input),
    }),
    "councils.stop": async (input) => ({
      council: await stopCouncil(input.councilId),
    }),
    "councils.transcribe": async (input) => {
      const bytes = Buffer.from(input.audioBase64, "base64");
      const ext = input.mimeType.includes("mp4") ? "m4a" : input.mimeType.includes("ogg") ? "ogg" : "webm";
      const file = new File([bytes], `dictation.${ext}`, { type: input.mimeType });
      const result = await bb.sdk.system.transcribeVoice({ file });
      return { text: (result?.text ?? "").trim() };
    },
    "councils.crossCheck": async (input) => ({
      council: await runCrossCheck(input),
    }),
    "councils.synthesize": async (input) => ({
      council: await synthesizeCouncil(input.councilId, Boolean(input.force)),
    }),
    "councils.memberAdd": async (input) => ({
      council: await addMember(input),
    }),
    "councils.memberRemove": async (input) => ({
      council: await removeMember(input),
    }),
    "councils.archive": async (input) => {
      const archived = input.archived ?? true;
      const members = store.listMembers(input.councilId);
      const ok = store.setArchived(input.councilId, archived);
      await Promise.all(
        members
          .filter((m) => m.thread_id)
          .map((m) =>
            archived
              ? bb.sdk.threads.archive({ threadId: m.thread_id! }).catch(() => {})
              : bb.sdk.threads.unarchive({ threadId: m.thread_id! }).catch(() => {}),
          ),
      );
      publishChanged();
      return { ok };
    },
    "councils.delete": async (input) => {
      const members = store.deleteCouncil(input.councilId);
      await Promise.all(
        members
          .filter((m) => m.thread_id)
          .map((m) => bb.sdk.threads.archive({ threadId: m.thread_id! }).catch(() => {})),
      );
      publishChanged();
      return { ok: true };
    },
  });

  // Register agent tools so any Bot / agent can manage presets, convene, follow up, cross-check, and read replies.
  const toolText = (text: string) => ({ content: [{ type: "text" as const, text }] });

  bb.agents.registerTool({
    name: "council_presets",
    description: "List, create/update, or delete saved council presets (named groups of models/experts).",
    parameters: z.object({
      op: z.enum(["list", "save", "delete"]).default("list"),
      id: z.string().optional().describe("Preset ID (for updating or deleting an existing preset)."),
      name: z.string().optional().describe("Preset name (required for op=save)."),
      description: z.string().optional(),
      isDefault: z.boolean().optional(),
      members: z.array(councilMemberSpec).optional().describe("List of council members (required for op=save)."),
    }),
    async execute(args) {
      if (args.op === "list") {
        const presets = store.listPresets();
        const lines = presets.map((p) => {
          const members = p.members.map((m) => `${m.name} (${m.providerId}${m.model ? `/${m.model}` : ""})`).join(", ");
          return `- ${p.name} [${p.id}]${p.isDefault ? " (default)" : ""}: ${members}`;
        });
        return toolText(lines.join("\n") || "No council presets saved.");
      }
      if (args.op === "delete") {
        if (!args.id) return toolText("Specify `id` to delete a preset.");
        const ok = store.deletePreset(args.id);
        publishChanged();
        return toolText(ok ? `Deleted preset ${args.id}.` : `Preset ${args.id} not found.`);
      }
      if (!args.name?.trim() || !args.members?.length) {
        return toolText("Both `name` and at least one member in `members` are required for op=save.");
      }
      const preset = store.savePreset({
        id: args.id,
        name: args.name,
        description: args.description,
        isDefault: args.isDefault,
        members: args.members,
      });
      publishChanged();
      return toolText(
        `Saved preset "${preset.name}" (${preset.id}) with ${preset.members.length} members: ${preset.members.map((m) => m.name).join(", ")}.`,
      );
    },
  });

  bb.agents.registerTool({
    name: "council_convene",
    description:
      "Convene a multi-model council on a question or decision. Spawns parallel BB threads for each member so they can independently investigate, use tools, and respond. Returns the council ID and URL; use council_read to read their replies once ready.",
    parameters: z.object({
      prompt: z.string().trim().min(1).describe("The question, decision, or problem to pose to the council."),
      title: z.string().optional().describe("Optional short title for the council."),
      preset: z.string().optional().describe("Optional preset ID or name. Defaults to the default council preset."),
      members: z.array(councilMemberSpec).optional().describe("Optional explicit list of members overriding preset."),
      projectId: z.string().optional().describe("Optional BB project ID to share across members."),
    }),
    async execute(args) {
      const detail = await conveneCouncil({
        title: args.title,
        prompt: args.prompt,
        presetId: args.preset,
        members: args.members,
        projectId: args.projectId,
      });
      const memberLines = detail.members.map(
        (m) => `- ${m.name} (${m.providerId}${m.model ? `/${m.model}` : ""}): thread ${m.threadId ?? "pending"}`,
      );
      return toolText(
        [
          `Convened council "${detail.title}" (${detail.id})`,
          `Link: /plugins/studio/studio/councils/${detail.id}`,
          "Members:",
          ...memberLines,
          "",
          "Use `council_read` with this councilId to check progress and read each member's response.",
        ].join("\n"),
      );
    },
  });

  bb.agents.registerTool({
    name: "council_message",
    description:
      "Send a follow-up message to all members of a council, or to specific members via `targets` or `@Name` mentions in `text`.",
    parameters: z.object({
      councilId: z.string().trim().min(1),
      text: z.string().trim().min(1),
      targets: z.array(z.string()).optional().describe('Optional member names/IDs or ["all"].'),
    }),
    async execute(args) {
      const detail = await sendMessage(args);
      return toolText(
        `Sent message to council "${detail.title}" (${detail.id}). Members running: ${detail.members.filter((m) => m.status === "running").length}/${detail.members.length}.`,
      );
    },
  });

  bb.agents.registerTool({
    name: "council_cross_check",
    description:
      "Share every council member's latest reply with the other members and ask them to critique, find blind spots, or update their positions.",
    parameters: z.object({
      councilId: z.string().trim().min(1),
      prompt: z.string().optional().describe("Optional focus question for the cross-check round."),
    }),
    async execute(args) {
      const detail = await runCrossCheck(args);
      return toolText(`Started cross-check round for council "${detail.title}" (${detail.id}) across ${detail.members.length} members.`);
    },
  });

  bb.agents.registerTool({
    name: "council_read",
    description:
      "Read the current status, pending questions/interactions, and latest reply from every member of a council.",
    parameters: z.object({
      councilId: z.string().trim().min(1),
    }),
    async execute(args) {
      const row = store.getCouncil(args.councilId);
      if (!row) return toolText(`Council "${args.councilId}" not found.`);
      const detail = await buildDetail(row);
      const header = [
        `Council: ${detail.title} (${detail.id})`,
        `Link: /plugins/studio/studio/councils/${detail.id}`,
        `Running: ${detail.members.filter((m) => m.status === "running").length}/${detail.members.length}`,
      ];
      const blocks = detail.members.map((m) => {
        const modelLabel = `${m.providerId}${m.model ? `/${m.model}` : ""}`;
        const pending = m.pendingInteractions ? ` · ${m.pendingInteractions} pending interaction(s)` : "";
        return [
          `## ${m.name} (${modelLabel}) — ${m.status}${pending}`,
          m.threadId ? `Thread: ${m.threadId}` : "Thread: none",
          "",
          m.latestText?.trim() || "(no response yet)",
        ].join("\n");
      });
      return toolText([...header, "", ...blocks].join("\n\n"));
    },
  });

  return { store };
}
