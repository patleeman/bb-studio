import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import type { Bots } from "../bot/bot";
import type { registerBotThreads } from "../bot/threads-server";
import type { ItemIndex } from "../item-index";
import { STUDIO_REALTIME_CHANNEL } from "../kit/contract";
import { ProjectStatusUpdater } from "./status-updater";
import { StudioProjectStore, type LiveItemFact, type LiveThreadFact } from "./store";
import { registerProjectTools } from "./tools";

export interface SetupStudioProjectsDeps {
  bb: BbPluginApi;
  db: Database.Database;
  bots: Bots;
  botThreads: ReturnType<typeof registerBotThreads>;
  itemIndex: ItemIndex;
  conversationBot: (threadId: string | null | undefined) => string | null;
}

export function setupStudioProjects(deps: SetupStudioProjectsDeps) {
  const { bb, db, bots, botThreads, itemIndex, conversationBot } = deps;

  const changed = () => {
    bb.realtime.publish(STUDIO_REALTIME_CHANNEL, {
      pluginId: "studio",
      topics: ["threads", "bots", "items"],
    });
  };

  const botName = (botId: string | null): string | null => {
    if (!botId) return null;
    return bots.stored(botId)?.name ?? null;
  };

  const resolveItem = (itemKey: string): LiveItemFact | null => {
    const colon = itemKey.indexOf(":");
    if (colon <= 0) return null;
    const pluginId = itemKey.slice(0, colon);
    const itemId = itemKey.slice(colon + 1);
    if (pluginId === "councils") {
      const row = db
        .prepare("SELECT id, title, updated_at FROM councils WHERE id = ? AND archived_at IS NULL")
        .get(itemId) as { id: string; title: string; updated_at: number } | undefined;
      if (!row) return null;
      return {
        itemKey,
        pluginId: "councils",
        itemId: row.id,
        title: row.title || "Untitled Group",
        kind: "group",
        updatedAt: row.updated_at,
      };
    }
    const indexed = itemIndex.get(itemId, pluginId);
    if (!indexed) return null;
    return {
      itemKey,
      pluginId: indexed.pluginId,
      itemId: indexed.id,
      title: indexed.title || indexed.id,
      kind: indexed.type,
      updatedAt: indexed.updatedAt,
    };
  };

  const resolveThreads = async (threadIds: readonly string[]): Promise<Map<string, LiveThreadFact>> => {
    const out = new Map<string, LiveThreadFact>();
    if (threadIds.length === 0) return out;
    const wanted = new Set(threadIds);
    type RawThread = {
      id: string;
      title?: string | null;
      status?: string | null;
      updatedAt?: number | null;
      archivedAt?: number | null;
      isArchived?: boolean | null;
      hasPendingInteraction?: boolean | null;
      isUnread?: boolean | null;
      lastMessagePreview?: string | null;
    };
    const byId = new Map<string, { raw: RawThread; archived: boolean }>();
    if (wanted.size <= 5) {
      const fetched = await Promise.all(
        [...wanted].map(async (id) => {
          const t = (await bb.sdk.threads.get({ threadId: id }).catch(() => null)) as RawThread | null;
          return t ? { id, raw: t } : null;
        }),
      );
      for (const item of fetched) {
        if (item) byId.set(item.id, { raw: item.raw, archived: Boolean(item.raw.archivedAt || item.raw.isArchived) });
      }
    } else {
      const [activeList, archivedList] = await Promise.all([
        bb.sdk.threads.list({ archived: false }).catch(() => [] as unknown[]) as Promise<RawThread[]>,
        bb.sdk.threads.list({ archived: true }).catch(() => [] as unknown[]) as Promise<RawThread[]>,
      ]);
      for (const t of archivedList) byId.set(t.id, { raw: t, archived: true });
      for (const t of activeList) byId.set(t.id, { raw: t, archived: Boolean(t.archivedAt || t.isArchived) });

      // Resolve hidden threads that threads.list omits.
      const missing = [...wanted].filter((id) => !byId.has(id));
      if (missing.length > 0) {
        const fetched = await Promise.all(
          missing.slice(0, 20).map(async (id) => {
            const t = (await bb.sdk.threads.get({ threadId: id }).catch(() => null)) as RawThread | null;
            return t ? { id, raw: t } : null;
          }),
        );
        for (const item of fetched) {
          if (item) byId.set(item.id, { raw: item.raw, archived: Boolean(item.raw.archivedAt || item.raw.isArchived) });
        }
      }
    }

    for (const threadId of wanted) {
      const rec = botThreads.store.get(threadId);
      const entry = byId.get(threadId);
      const raw = entry?.raw;
      const archived = entry ? entry.archived : false;
      const botId = rec?.botId ?? bots.forThread(threadId)?.id ?? conversationBot(threadId);
      const rawStatus = raw?.status ?? "";
      let status: LiveThreadFact["status"] = "idle";
      if (raw?.hasPendingInteraction || rawStatus === "waiting_for_input" || rawStatus === "needs_attention") {
        status = "needs-you";
      } else if (rawStatus === "running" || rawStatus === "working" || rawStatus === "active") {
        status = "running";
      } else if (rawStatus === "failed" || rawStatus === "error") {
        status = "failed";
      }
      const updatedAt = raw?.updatedAt ?? rec?.updatedAt ?? Date.now();
      const title = raw?.title?.trim() || rec?.title?.trim() || threadId;
      out.set(threadId, {
        threadId,
        title,
        botId,
        botName: botName(botId),
        status,
        archived,
        unread: Boolean(raw?.isUnread),
        updatedAt,
        latest: raw?.lastMessagePreview?.trim() || null,
      });
    }
    return out;
  };

  const store = new StudioProjectStore({
    db,
    changed,
    resolveThreads,
    resolveItem,
    botName,
  });

  const updater = new ProjectStatusUpdater({
    bb,
    store,
    resolveModel: async () => {
      try {
        const pick = (await bots.signedInModel()) as { providerId?: string; model?: string };
        const { primaryHostId } = await bb.sdk.system.config();
        if (!pick.providerId || !primaryHostId) return null;
        return { providerId: pick.providerId, hostId: primaryHostId, ...(pick.model ? { model: pick.model } : {}) };
      } catch {
        return null;
      }
    },
    log: (msg) => bb.log.warn(msg),
  });

  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
    const botId = bots.forThread(thread.id)?.id ?? conversationBot(thread.id);
    updater.onThreadIdle(thread.id, lastAssistantText, botId);
  });

  bb.onDispose(() => updater.dispose());

  const rpc = {
    studio_projects_list: async ({ includeArchived }: { includeArchived?: boolean }) =>
      store.listViews(Boolean(includeArchived)),
    studio_projects_get: async ({ projectId }: { projectId: string }) => ({
      project: await store.detailView(projectId),
    }),
    studio_projects_create: async (input: {
      name: string;
      icon?: string | null;
      color?: string | null;
      brief?: string;
      statusSummary?: string;
      defaultBotId?: string | null;
    }) => {
      const row = store.create(input);
      const detail = await store.detailView(row.id);
      if (!detail) throw new Error("Failed to load created project.");
      return { project: detail };
    },
    studio_projects_update: async (input: {
      projectId: string;
      name?: string;
      icon?: string | null;
      color?: string | null;
      statusSummary?: string;
      brief?: string;
      briefPageId?: string | null;
      defaultBotId?: string | null;
    }) => {
      const { projectId, ...patch } = input;
      const row = store.update(projectId, patch);
      const detail = await store.detailView(row.id);
      if (!detail) throw new Error("Failed to load updated project.");
      return { project: detail };
    },
    studio_projects_archive: ({ projectId, archived }: { projectId: string; archived: boolean }) => {
      store.setArchived(projectId, archived);
      return { ok: true as const };
    },
    studio_projects_delete: ({ projectId }: { projectId: string }) => {
      store.delete(projectId);
      return { ok: true as const };
    },
    studio_projects_attach_thread: ({ projectId, threadId }: { projectId: string; threadId: string }) => {
      store.attachThread(projectId, threadId);
      return { ok: true as const };
    },
    studio_projects_detach_thread: ({ projectId, threadId }: { projectId: string; threadId: string }) => {
      store.detachThread(projectId, threadId);
      return { ok: true as const };
    },
    studio_projects_for_thread: ({ threadId }: { threadId: string }) => ({
      projects: store.projectsForThread(threadId),
    }),
    studio_projects_attach_item: ({ projectId, itemKey }: { projectId: string; itemKey: string }) => {
      store.attachItem(projectId, itemKey);
      return { ok: true as const };
    },
    studio_projects_detach_item: ({ projectId, itemKey }: { projectId: string; itemKey: string }) => {
      store.detachItem(projectId, itemKey);
      return { ok: true as const };
    },
    studio_projects_attach_repo: ({
      projectId,
      bbProjectId,
      repoName,
      repoPath,
    }: {
      projectId: string;
      bbProjectId: string;
      repoName: string;
      repoPath?: string | null;
    }) => {
      store.attachRepo(projectId, bbProjectId, repoName, repoPath ?? null);
      return { ok: true as const };
    },
    studio_projects_detach_repo: ({ projectId, bbProjectId }: { projectId: string; bbProjectId: string }) => {
      store.detachRepo(projectId, bbProjectId);
      return { ok: true as const };
    },
    studio_projects_log_work: ({
      projectId,
      summary,
      threadId,
      botId,
      statusSummary,
    }: {
      projectId: string;
      summary: string;
      threadId?: string;
      botId?: string;
      statusSummary?: string;
    }) => ({
      entry: store.logWork({ projectId, summary, threadId: threadId ?? null, botId: botId ?? null, statusSummary }),
    }),
    studio_projects_refresh_status: async ({ projectId }: { projectId: string }) => ({
      statusSummary: await updater.refreshNow(projectId),
    }),
    studio_projects_reply_thread: async ({ threadId, text }: { threadId: string; text: string }) => {
      await bb.sdk.threads.send({
        threadId,
        mode: "auto",
        input: [{ type: "text", text, mentions: [] }],
      });
      changed();
      return { ok: true as const };
    },
    studio_projects_thread_archive: async ({ threadId, archived }: { threadId: string; archived: boolean }) => {
      if (archived) await bb.sdk.threads.archive({ threadId });
      else await bb.sdk.threads.unarchive({ threadId });
      changed();
      return { ok: true as const };
    },
    studio_projects_thread_stop: async ({ threadId }: { threadId: string }) => {
      await bb.sdk.threads.stop({ threadId });
      changed();
      return { ok: true as const };
    },
    studio_projects_thread_preview: async ({
      projectId,
      threadId,
      limit = 16,
      includeMessages = true,
    }: {
      projectId: string;
      threadId: string;
      limit?: number;
      includeMessages?: boolean;
    }) => {
      const facts = await resolveThreads([threadId]);
      const fact = facts.get(threadId);
      const botDisplay = fact?.botName ?? "Assistant";
      const timeline = await bb.sdk.threads
        .timeline({ threadId, segmentLimit: "8", includeNestedRows: "true" })
        .catch(() => null);

      const messages: Array<{
        id: string;
        role: "user" | "assistant";
        author: string;
        text: string;
        tools: string[];
        createdAt: number;
      }> = [];
      const digest: Array<{ time: number; summary: string; kind: "worklog" | "tool" | "message" }> = [];
      let pendingPrompt: string | null = null;
      let currentActivity: string | null = fact?.latest ?? null;
      let pendingTools: string[] = [];

      const cleanSnippet = (s: string, max = 220) =>
        s
          .replace(/^::[a-z0-9_-]+\{[^}]*\}\s*$/gim, "")
          .replace(/::[a-z0-9_-]+\{[^}]*\}/gi, "")
          .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
          .replace(/[#*_`>]+/g, "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, max);

      const visit = (rows: readonly Record<string, unknown>[]) => {
        for (const row of rows) {
          if (row.kind === "turn" && Array.isArray(row.children)) {
            visit(row.children as Record<string, unknown>[]);
            continue;
          }
          if (row.kind === "work") {
            const wk = typeof row.workKind === "string" ? row.workKind : "";
            const title = typeof row.title === "string" && row.title.trim() ? row.title.trim() : null;
            const summary = typeof row.summary === "string" && row.summary.trim() ? row.summary.trim() : null;
            const toolName = typeof row.toolName === "string" && row.toolName.trim() ? row.toolName.trim() : null;
            const command = typeof row.command === "string" && row.command.trim() ? row.command.trim().split(/\s+/).slice(0, 3).join(" ").slice(0, 36) : null;
            const label = title || toolName || (summary ? summary.slice(0, 48) : null) || command || wk;
            if (label) pendingTools.push(label);
            if (row.status === "pending") {
              if (wk === "question" || wk === "approval" || wk === "form") {
                const q = summary || title || label || "Waiting for your input";
                pendingPrompt = q;
                currentActivity = q;
              } else if (label) {
                currentActivity = `Running ${label}`;
              }
            }
            continue;
          }
          if (row.kind === "conversation") {
            const role = row.role === "user" ? "user" : "assistant";
            const rawText = typeof row.text === "string" ? row.text.trim() : "";
            const createdAt = typeof row.createdAt === "number" ? row.createdAt : Date.now();
            const id = typeof row.id === "string" ? row.id : `${createdAt}-${messages.length}`;
            if (rawText || pendingTools.length > 0) {
              messages.push({
                id,
                role,
                author: role === "user" ? "You" : botDisplay,
                text: rawText.replace(/^::[a-z0-9_-]+\{[^}]*\}\s*$/gim, "").trim().slice(0, 1400),
                tools: role === "assistant" ? [...new Set(pendingTools)].slice(0, 3) : [],
                createdAt,
              });
              if (role === "assistant" && rawText) {
                const snip = cleanSnippet(rawText, 180);
                if (snip) {
                  digest.push({ time: createdAt, summary: snip, kind: "message" });
                  if (!pendingPrompt) currentActivity = snip;
                }
              }
              pendingTools = [];
            }
          }
        }
      };

      if (timeline && "rows" in timeline && Array.isArray(timeline.rows)) {
        visit(timeline.rows as unknown as Record<string, unknown>[]);
      }

      const worklog = store.worklogForThread(projectId, threadId, 6);
      const digestKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 64);
      const seenDigest = new Set<string>();
      const mergedDigest: typeof digest = [
        ...worklog.map((w) => ({ time: w.createdAt, summary: cleanSnippet(w.summary, 180), kind: "worklog" as const })),
        ...digest.slice(-6).reverse(),
      ]
        .filter((item) => item.summary.length > 0)
        .sort((a, b) => b.time - a.time)
        .filter((item) => {
          const k = digestKey(item.summary);
          if (!k || seenDigest.has(k)) return false;
          seenDigest.add(k);
          return true;
        })
        .slice(0, 5);

      return {
        preview: {
          threadId,
          status: pendingPrompt ? "needs-you" : (fact?.status ?? "idle"),
          archived: Boolean(fact?.archived),
          currentActivity,
          pendingPrompt,
          digest: mergedDigest,
          messages: includeMessages ? messages.slice(-limit) : [],
        },
      };
    },
    studio_projects_note_create: (input: {
      projectId: string;
      title: string;
      body?: string;
      isTask?: boolean;
      pinned?: boolean;
      linkedThreadId?: string | null;
    }) => ({ note: store.createNote(input) }),
    studio_projects_note_update: (input: {
      noteId: string;
      title?: string;
      body?: string;
      isTask?: boolean;
      done?: boolean;
      pinned?: boolean;
      linkedThreadId?: string | null;
    }) => {
      const { noteId, ...patch } = input;
      return { note: store.updateNote(noteId, patch) };
    },
    studio_projects_note_delete: ({ noteId }: { noteId: string }) => {
      store.deleteNote(noteId);
      return { ok: true as const };
    },
  };

  const registerTool = () => {
    registerProjectTools(bb, {
      store,
      botForThread: (threadId) => (threadId ? bots.forThread(threadId)?.id ?? conversationBot(threadId) : null),
    });
  };

  return { store, updater, rpc, registerTool };
}
