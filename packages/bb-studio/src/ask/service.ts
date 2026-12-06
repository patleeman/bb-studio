// Ask's backend: chats that start on the New page, each with a profile
// (src/ask/profiles.ts).
//
// - Instant (a profile that can't change things): a hidden BB thread in the
//   ask lockdown. The personal workspace (no project checkout, no worktree), no
//   Bot persona, no skills and no Memory block (agent-config.ts gives its
//   session ASK_INSTRUCTIONS and the "ask" tool scope), Codex's read-only
//   sandbox, and of other plugins' tools only Memex's reads. `visibility:
//   "hidden"` keeps it out of BB's sidebar, search and notifications;
//   AskStore.hidden() keeps it out of Studio's own lists. It opens in the main
//   area like any thread; the New page lists and searches it.
// - A profile that can change things starts a normal thread: a conversation of
//   its Bot (on the Bot's or the profile's model), or a plain thread.
// - Hand off to thread makes an Instant chat a thread of its profile's
//   hand-off profile (Work): in place when it can (the same thread, moved to
//   Work's model and permission while still locked, which starts a new
//   provider session; then the ask flags cleared, un-hidden, adopted by the
//   Bot and continued with the user's question; a step that fails is told
//   and the next press finishes it), else as a new conversation seeded with
//   what was asked and answered.
// - Add to thread relays an answer (a /btw chat's) into another thread as a
//   message from the chat, which that thread's agent doesn't answer.
import { PERSONAL_PROJECT_ID } from "../project-lead";
import { readableAnswer, splitUsed, summaryOf, titleOf } from "./answer";
import type { AskDetail, AskView, HandoffMark } from "./contract";
import { emptyState, exchangesOf, foldEvents, requestText, type AskEvent, type ExchangeState } from "./exchanges";
import { aboutNote, ADDED_TO_THREAD_NOTE, HANDOFF_NOTE_START, handoffNote, keptNote, NO_WEB_NOTE, threadContextNote } from "./instructions";
import { handOffTarget, INSTANT_ID, isReadOnly, profileById, type Profile, type ProfileSettings } from "./profiles";
import { ASK_MODEL_PREFERENCES, ASK_PROVIDERS, chooseAskModel, modelForTier, parseModelSetting, routeQuestion, type AskModel, type AskTier, type InstalledModels } from "./route";
import type { RouterResolveInput, RouterResolveOutput } from "../router/contract";
import type { AskOrigin, AskRow, AskStore } from "./store";
import { isWorkerApproval, waitingOn, type Interaction } from "../worker-approvals";

/** The pluginMetadata flag an Instant chat's thread starts with, so its session is set up as one before any row exists. */
export const ASK_METADATA_KEY = "studioAsk";
/**
 * Other plugins' tools an Instant chat may use: Memex's reads, and BB's
 * question tool (on providers without their own). BB Studio's
 * foreign-tool-allowlist seam drops every other plugin's tool and BB's own,
 * so a chat can't drive the user's browser or write to Linkwarden or Zotero.
 */
export const ASK_FOREIGN_TOOLS = ["memex_search", "memex_show", "memex_recent", "AskUserQuestion"] as const;
/**
 * What an Instant chat's thread is spawned with: the ask flag, and three the
 * provider and BB read from the plugin that started the thread (BB Studio's
 * codex-ask-sandbox, codex-computer-use and foreign-tool-allowlist seams;
 * other providers ignore the first two). Codex runs the chat's shell in its
 * read-only sandbox with no network and no escalation, and without Computer
 * Use: a page the chat reads can't act through the shell (Studio's own tools
 * are reads only: tool-scope.ts ASK_READS). Codex's web search still works.
 *
 * And the run lock (BB Studio's thread-run-lock seam): while it is set, the server
 * refuses everyone, Studio too, another model, reasoning level or service
 * tier, a permission above the chat's, session options, un-hiding, a parent,
 * and a fork; it refuses everyone but Studio a provider move and changes to
 * these flags, and Studio's own move only when it says asRunLockOwner. Hand
 * off moves the chat while it is still locked (that move says it), then
 * removes the lock with the rest, and only then shows the chat and sets its
 * reasoning. Studio's other paths ask src/ask/lock.ts first.
 */
export const RUN_LOCK_METADATA_KEY = "experimental_lockedRunSettings";
export const ASK_THREAD_METADATA = { [ASK_METADATA_KEY]: true, experimental_sandbox: "read-only", experimental_computerUse: false, experimental_foreignToolAllowlist: [...ASK_FOREIGN_TOOLS], [RUN_LOCK_METADATA_KEY]: true };
/** The keys Hand off removes: the seams key on their presence, so they go, not just change. */
export const ASK_METADATA_KEYS = Object.keys(ASK_THREAD_METADATA);

export class AskError extends Error {
  constructor(message: string, readonly code: "not_found" | "invalid" | "unavailable" = "invalid") { super(message); }
}

type ThreadFacts = { id: string; title?: string | null; titleFallback?: string | null; status?: string | null; providerId?: string | null; model?: string | null };
type Row = { kind?: string; role?: string; text?: string; children?: Row[] };

/** The slice of bb.sdk a chat uses (a fake in tests). */
export interface AskSdk {
  threads: {
    spawn(args: Record<string, unknown>): Promise<unknown>;
    send(args: Record<string, unknown>): Promise<unknown>;
    get(args: { threadId: string }): Promise<unknown>;
    update(args: Record<string, unknown>): Promise<unknown>;
    archive(args: { threadId: string }): Promise<unknown>;
    updatePluginMetadata?(args: { threadId: string; set?: Record<string, unknown>; remove?: string[] }): Promise<unknown>;
    interactions: { list(args: { threadId: string }): Promise<unknown> };
    timeline(args: Record<string, unknown>): Promise<unknown>;
    events: { list(args: Record<string, unknown>): Promise<unknown> };
  };
  providers: {
    list(args?: Record<string, unknown>): Promise<unknown>;
    models(args: { providerId: string }): Promise<unknown>;
  };
  system: { config(): Promise<unknown> };
  projects?: { defaultExecutionOptions(args: { projectId: string }): Promise<unknown> };
}

/** A Bot as profiles name it. */
export interface AskBot { id: string; name: string }
/** The model a Bot's new conversations start on. */
export interface AskBotModel { providerId: string; model: string; reasoning?: string | null }

/** What core's provider move answered (src/provider-move/register.ts coreMove). */
export type AskMoveResult = { ok: true; status: "moved" | "already-moved" | "would-move" } | { ok: false; code: string; message: string };

/** How a thread of a profile that can change things starts (src/bot/threads-server.ts startConversation when it has a Bot). */
export interface WorkRequest {
  projectId: string;
  environment: Record<string, unknown>;
  input: Record<string, unknown>[];
  providerId?: string;
  model?: string;
  reasoningLevel?: string;
  permissionMode?: string;
  executionInputSources: Record<string, string>;
}

/** What a hand-off starts the target's thread with (workPlan). */
type WorkPlan = { bot: AskBot | null; request: Omit<WorkRequest, "input"> };
/** Where a hand-off in place moves the chat: the target's model and its permission, always explicit. */
type MoveTo = { providerId: string; model: string; permissionMode: string };

export interface AskServiceDeps {
  sdk: AskSdk;
  store: AskStore;
  /** Settings › Profiles. */
  profiles(): Promise<ProfileSettings>;
  /** The user's Bots: the first is the primary. */
  bots(): AskBot[];
  /** A Bot's default model (Studio's Default model); null when it has none. */
  botModel(botId: string): AskBotModel | null;
  /** The project of a Bot's Main, where its conversations live; null for the personal project. */
  botProject(botId: string): Promise<string | null>;
  /** Starts a conversation of a Bot with BB's new-thread request; its thread id. */
  startBotConversation(botId: string, request: WorkRequest): Promise<string>;
  /** Makes a thread a conversation of a Bot (listed in its sidebar). */
  adopt(threadId: string, botId: string): Promise<void>;
  /** Core's provider move of one thread (dryRun answers what it would do); absent on a BB without it. */
  move?(threadId: string, body: { providerId: string; model: string; permissionMode?: string; dryRun?: boolean; asRunLockOwner?: boolean }): Promise<AskMoveResult>;
  /** The moved thread's history for its first turn (src/provider-move/handoff.ts); before the move. */
  prepareMove?(threadId: string, input: { from: { providerId: string; model: string | null }; to: { providerId: string; model: string } }): Promise<{ ok: boolean; error?: string }>;
  /** Tell open views a chat changed. */
  changed(id: string): void;
  /** Capability & Usage Model Router (src/router/). */
  router?: { resolve(input: RouterResolveInput): Promise<RouterResolveOutput> };
  log?(message: string): void;
  now?(): number;
}

const INSTALLED_TTL_MS = 60_000;
/** BB returns at most 100 events a page. */
const EVENT_PAGE = 100;
const MAX_EVENT_PAGES = 50;
const CONTEXT_MESSAGES = 10;
const CONTEXT_CHARS = 8_000;
/** Parsed answers kept in memory; a settled one is read again from its events when it's opened. */
const MAX_STATES = 24;
/** The events an ask's exchanges are read from. */
const EXCHANGE_TYPES = ["client/turn/requested", "item/started", "item/agentMessage/delta", "item/completed", "turn/completed", "system/error"] as const;

/**
 * The permission mode an Instant chat runs in. Never "full": a page it reads
 * could try to steer it. "auto" where the provider has it, else
 * "accept-edits" (its approvals show in the chat); null when the provider
 * names no modes (BB's default); "none" when it offers only "full".
 */
export function askPermissionMode(modes: readonly string[]): "auto" | "accept-edits" | "none" | null {
  if (!modes.length) return null;
  if (modes.includes("auto")) return "auto";
  if (modes.includes("accept-edits")) return "accept-edits";
  return "none";
}

/**
 * The permission BB starts a thread with when nothing is chosen ("As BB starts it"): the project's default when it is
 * for this provider, else auto, else full, else the provider's first (server thread-default-policy.ts).
 */
export function bbDefaultPermission(modes: readonly string[], projectDefault: string | null = null): string {
  if (projectDefault) return projectDefault;
  if (!modes.length || modes.includes("auto")) return "auto";
  return modes.includes("full") ? "full" : modes[0]!;
}

type Catalog = { models: InstalledModels; names: Map<string, string>; modes: Map<string, readonly string[]>; levels: Map<string, readonly string[]> };

type Waiting = "approval" | "question";

/** No provider that keeps an Instant chat read-only is signed in (route.ts ASK_PROVIDERS). */
export const NO_ASK_PROVIDER = "Instant runs only on Codex, which keeps a chat read-only. Sign in to Codex, then check the profile's model in Settings › Profiles.";

/** A provider an ask may fall back to: not one that runs only with full access. */
const usableIn = (catalog: Pick<Catalog, "modes">) => (providerId: string): boolean => askPermissionMode(catalog.modes.get(providerId) ?? []) !== "none";

const asRecord = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? value as Record<string, unknown> : {});

/** Where a hand-off went: the chat's own thread (in place) or a new one. */
export interface HandOffResult { threadId: string; inPlace: boolean }

export class AskService {
  private installedAt = 0;
  private installed: Catalog | null = null;
  private readonly states = new Map<string, ExchangeState>();
  private loading: Promise<Catalog> | null = null;
  /** Asks whose agent waits on the user (BB's interaction.pending), checked again when they're listed. */
  private readonly waits = new Map<string, Waiting>();
  /** Hand-offs in flight, by chat: a second Hand off waits for the first. */
  private readonly handing = new Map<string, Promise<HandOffResult>>();
  private readonly now: () => number;

  constructor(private readonly deps: AskServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Installed, available providers and their models (kept a minute). */
  async catalog(force = false) {
    if (this.installed && !force && this.now() - this.installedAt < INSTALLED_TTL_MS) return this.installed;
    // One load at a time: views opening together share it.
    this.loading ??= this.load().finally(() => { this.loading = null; });
    return this.loading;
  }

  private async load(): Promise<Catalog> {
    const config = asRecord(await this.deps.sdk.system.config().catch(() => null));
    const hostId = typeof config.primaryHostId === "string" ? config.primaryHostId : undefined;
    const providers = await this.deps.sdk.providers.list(hostId ? { hostId } : undefined).catch(() => []) as { id: string; available?: boolean; capabilities?: { permissionModes?: string[] }; reasoningLevels?: { id: string }[] }[];
    const models = new Map<string, Set<string>>();
    const names = new Map<string, string>();
    const modes = new Map<string, readonly string[]>();
    const levels = new Map<string, readonly string[]>();
    for (const provider of Array.isArray(providers) ? providers : []) {
      if (!provider?.id || provider.available === false) continue;
      const listed = asRecord(await this.deps.sdk.providers.models({ providerId: provider.id }).catch(() => null)).models;
      const ids = new Set<string>();
      for (const each of Array.isArray(listed) ? listed as { model?: string; id?: string; displayName?: string }[] : []) {
        const model = each.model ?? each.id;
        if (!model) continue;
        ids.add(model);
        if (each.displayName) names.set(`${provider.id}/${model}`, each.displayName);
      }
      if (!ids.size) continue;
      models.set(provider.id, ids);
      modes.set(provider.id, provider.capabilities?.permissionModes ?? []);
      levels.set(provider.id, (provider.reasoningLevels ?? []).map((level) => level.id));
    }
    this.installed = { models, names, modes, levels };
    this.installedAt = this.now();
    return this.installed;
  }

  private label(providerId: string, model: string): string {
    return this.installed?.names.get(`${providerId}/${model}`) ?? model;
  }

  /** The installed models, for Settings › Profiles. */
  async models(): Promise<{ providerId: string; model: string; label: string }[]> {
    const catalog = await this.catalog(true);
    return [...catalog.models].flatMap(([providerId, models]) => [...models].map((model) => ({ providerId, model, label: this.label(providerId, model) })));
  }

  view(row: AskRow): AskView {
    return {
      id: row.threadId, title: row.title, question: row.question, summary: row.summary, used: row.used, tier: row.tier,
      providerId: row.providerId, model: row.model, modelLabel: this.label(row.providerId, row.model), tools: row.tools,
      contextThreadId: row.contextThreadId, contextTitle: row.contextTitle, origin: row.origin, turns: row.turns,
      kept: row.keptAt != null, keptThreadId: row.keptAt != null ? row.keptThreadId ?? row.threadId : null, waiting: this.waits.get(row.threadId) ?? null, addedTo: row.addedTo, createdAt: row.createdAt, updatedAt: row.updatedAt,
      profileId: row.profileId, handedOffTo: row.handedOffTo,
    };
  }

  /**
   * Gives every open ask the ask metadata of today (ASK_THREAD_METADATA), so
   * one started before a flag existed gets it on its next turn too, even one
   * typed in BB's own composer: its sandbox and its other plugins' tools.
   * Run once at startup; an ask that fails is logged and tried next time.
   */
  async seal(): Promise<number> {
    const update = this.deps.sdk.threads.updatePluginMetadata;
    if (!update) return 0;
    let sealed = 0;
    for (const threadId of this.deps.store.openIds()) {
      try {
        await update.call(this.deps.sdk.threads, { threadId, set: ASK_THREAD_METADATA });
        sealed += 1;
      } catch (error) {
        this.deps.log?.(`Ask: couldn't update ${threadId}'s ask settings: ${String((error as Error)?.message ?? error)}`);
      }
    }
    return sealed;
  }

  private async threadTitle(threadId: string): Promise<string | null> {
    const thread = asRecord(await this.deps.sdk.threads.get({ threadId }).catch(() => null)) as ThreadFacts;
    return thread.title || thread.titleFallback || null;
  }

  /** The last messages of the thread an ask sits beside, oldest first, for its agent-only context. */
  private async transcript(threadId: string): Promise<string> {
    const page = asRecord(await this.deps.sdk.threads.timeline({ threadId, segmentLimit: "4" }).catch(() => null));
    const rows: Row[] = [];
    const walk = (list: unknown) => { for (const each of Array.isArray(list) ? list as Row[] : []) { rows.push(each); walk(each.children); } };
    walk(page.rows);
    const messages = rows.filter((each) => (each.role === "user" || each.role === "assistant") && typeof each.text === "string" && each.text.trim()).slice(-CONTEXT_MESSAGES);
    let budget = CONTEXT_CHARS;
    const lines: string[] = [];
    for (const each of [...messages].reverse()) {
      const text = each.text!.trim();
      const clipped = text.length > 1500 ? `${text.slice(0, 1500)}…` : text;
      if (clipped.length > budget) break;
      budget -= clipped.length;
      lines.unshift(`${each.role === "user" ? "User" : "Agent"}: ${clipped}`);
    }
    return lines.join("\n\n");
  }

  /**
   * The profile a chat starts with: the one asked for, else (/btw, Home's Instant) the first read-only one, else the
   * default for New.
   */
  private async profileFor(profileId: string | undefined, readOnly: boolean): Promise<{ profiles: ProfileSettings; profile: Profile }> {
    const profiles = await this.deps.profiles();
    const profile = profileId
      ? profileById(profiles, profileId)
      // Instant, or any read-only profile when Instant was changed to make changes.
      : readOnly ? [profileById(profiles, INSTANT_ID), ...profiles.profiles].find((each) => !!each && isReadOnly(each)) ?? null : profileById(profiles, profiles.newDefault);
    if (!profile) throw new AskError(profileId ? `No profile ${profileId}. Pick one in the composer.` : "No read-only profile: turn changes off for one in Settings › Profiles.", "not_found");
    if (readOnly && !isReadOnly(profile)) throw new AskError(`${profile.name} can change things; this chat only reads. Pick a read-only profile.`);
    return { profiles, profile };
  }

  /** The model an Instant chat of `profile` answers `text` on, with the tier it routed to. */
  private async instantModel(profile: Profile, text: string, catalog: Catalog): Promise<{ tier: AskTier; model: AskModel } | null> {
    const usable = usableIn(catalog);
    const tier = routeQuestion(text);
    const explicitSetting =
      profile.model.kind === "auto"
        ? profile.model[tier]
        : profile.model.kind === "fixed"
          ? `${profile.model.providerId}/${profile.model.model}`
          : "";
    const parsedExplicit = parseModelSetting(explicitSetting);
    if (parsedExplicit && ASK_PROVIDERS.has(parsedExplicit.providerId) && catalog.models.get(parsedExplicit.providerId)?.has(parsedExplicit.model)) {
      const known = ASK_MODEL_PREFERENCES[tier].find((each) => each.providerId === parsedExplicit.providerId && each.model === parsedExplicit.model);
      const reasoningLevel =
        profile.model.kind === "fixed"
          ? profile.model.reasoningLevel ?? known?.reasoningLevel ?? null
          : known?.reasoningLevel ?? null;
      return { tier, model: { providerId: parsedExplicit.providerId, model: parsedExplicit.model, reasoningLevel } };
    }
    if (this.deps.router) {
      const requires = { permissionMode: "auto" as const, allowedProviders: [...ASK_PROVIDERS] };
      let resolved = null;
      if (tier === "fast") {
        // Probe cheap-fast without logging a spurious miss when cheap-fast has no Codex entry.
        const probe = await this.deps.router.resolve({ role: "cheap-fast", caller: "ask", requires, dryRun: true });
        if (probe.ok && probe.candidate) {
          resolved = await this.deps.router.resolve({ role: "cheap-fast", caller: "ask", requires });
        }
      }
      if (!resolved) {
        resolved = await this.deps.router.resolve({ role: "primary", caller: "ask", requires });
      }
      if (resolved.ok && resolved.candidate) {
        return {
          tier,
          model: {
            providerId: resolved.candidate.providerId,
            model: resolved.candidate.model,
            reasoningLevel: tier === "fast" ? "low" : "max",
          },
        };
      }
      // Fall back to Ask's installed Codex models (e.g. gpt-6-luna) while keeping the hard "auto" permission guard.
      const autoUsable = (providerId: string) => {
        const modes = catalog.modes.get(providerId) ?? [];
        return modes.includes("auto");
      };
      const fallback = modelForTier(tier, "", catalog.models, autoUsable);
      return fallback ? { tier, model: fallback } : null;
    }
    if (profile.model.kind === "auto") return chooseAskModel({ text, settings: { fast: profile.model.fast, strong: profile.model.strong }, installed: catalog.models, usable });
    if (profile.model.kind === "fixed") {
      const setting = `${profile.model.providerId}/${profile.model.model}`;
      const model = modelForTier(tier, setting, catalog.models, usable);
      return model ? { tier, model: model.providerId === profile.model.providerId && model.model === profile.model.model ? { ...model, reasoningLevel: profile.model.reasoningLevel ?? model.reasoningLevel } : model } : null;
    }
    return chooseAskModel({ text, settings: {}, installed: catalog.models, usable });
  }

  /**
   * A new chat. `profileId` picks its profile (the New page's composer); with none, the default for New, or for /btw
   * and Home (`readOnly`) the Instant profile. A read-only profile's chat is an Instant chat (`ask` is its record);
   * another profile's starts a normal thread (`ask` null).
   */
  async start(input: { text: string; profileId?: string; contextThreadId?: string; about?: string; origin?: AskOrigin }): Promise<{ ask: AskView | null; threadId: string }> {
    const text = input.text.trim();
    if (!text) throw new AskError("Type a question.");
    const readOnly = input.origin === "btw" || input.origin === "home" || input.origin === "item" || !!input.contextThreadId || !!input.about;
    const { profile } = await this.profileFor(input.profileId, readOnly);
    if (!isReadOnly(profile)) return { ask: null, threadId: await this.startWork(profile, [{ type: "text", text, mentions: [] }]) };
    const catalog = await this.catalog();
    const chosen = await this.instantModel(profile, text, catalog);
    if (!chosen) throw new AskError(NO_ASK_PROVIDER, "unavailable");
    // A chat beside another chat reads nothing: only a real thread is context.
    const contextThreadId = input.contextThreadId && !this.deps.store.hidden(input.contextThreadId) ? input.contextThreadId : null;
    const [contextTitle, transcript, config] = await Promise.all([
      contextThreadId ? this.threadTitle(contextThreadId) : Promise.resolve(null),
      contextThreadId ? this.transcript(contextThreadId) : Promise.resolve(""),
      this.deps.sdk.system.config().catch(() => null),
    ]);
    const hostId = asRecord(config).primaryHostId;
    const { model } = chosen;
    const modes = catalog.modes.get(model.providerId) ?? [];
    const levels = catalog.levels.get(model.providerId) ?? [];
    const mode = askPermissionMode(modes);
    if (mode === "none") throw new AskError(`${this.label(model.providerId, model.model)} runs only with full access, which Instant doesn't use. Pick another model in Settings › Profiles.`, "unavailable");
    const permissionMode = mode ?? undefined;
    const reasoningLevel = model.reasoningLevel && levels.includes(model.reasoningLevel) ? model.reasoningLevel : undefined;
    const title = titleOf(text);
    const agentOnly = (note: string) => ({ type: "text", text: note, mentions: [], visibility: "agent-only" });
    const input2 = [
      { type: "text", text, mentions: [] },
      ...(contextThreadId ? [agentOnly(threadContextNote({ threadId: contextThreadId, title: contextTitle ?? "this thread", transcript }))] : []),
      ...(input.about?.trim() ? [agentOnly(aboutNote(input.about))] : []),
      ...(profile.webSearch ? [] : [agentOnly(NO_WEB_NOTE)]),
    ];
    const spawned = this.deps.store.beginSpawn({ title, providerId: model.providerId });
    let made: Record<string, unknown>;
    try {
      made = asRecord(await this.deps.sdk.threads.spawn({
        projectId: PERSONAL_PROJECT_ID,
        visibility: "hidden",
        title,
        environment: typeof hostId === "string" ? { type: "host", hostId, workspace: { type: "personal" } } : { type: "project-default" },
        input: input2,
        providerId: model.providerId,
        model: model.model,
        ...(reasoningLevel ? { reasoningLevel } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        executionInputSources: { providerId: "explicit", model: "explicit", ...(reasoningLevel ? { reasoningLevel: "explicit" } : {}), ...(permissionMode ? { permissionMode: "explicit" } : {}) },
        pluginMetadata: ASK_THREAD_METADATA,
      }));
    } catch (error) { spawned(); throw error; }
    const threadId = typeof made.id === "string" ? made.id : null;
    if (!threadId) { spawned(); throw new AskError("BB didn't start the chat.", "unavailable"); }
    const row = this.deps.store.insert({
      threadId, title, question: text, tier: chosen.tier, providerId: model.providerId, model: model.model,
      contextThreadId, contextTitle, origin: input.origin ?? (contextThreadId ? "btw" : "new"), profileId: profile.id,
    });
    spawned();
    this.deps.changed(threadId);
    return { ask: this.view(row), threadId };
  }

  /** How a thread of `profile` (one that can change things) starts: its Bot, project, model and permission. */
  private async workPlan(profile: Profile): Promise<WorkPlan> {
    const bots = this.deps.bots();
    const bot = profile.bot === "none" ? null : profile.bot === "primary" ? bots[0] ?? null : bots.find((each) => each.id === profile.bot) ?? null;
    if (profile.bot !== "none" && !bot) throw new AskError(profile.bot === "primary" ? "Make your Bot first." : `${profile.name}'s Bot is gone: pick another in Settings › Profiles.`, "unavailable");
    const permissionMode = profile.changes === "default" || profile.changes === "off" ? undefined : profile.changes;
    let chosen: AskBotModel | null = profile.model.kind === "fixed" ? { providerId: profile.model.providerId, model: profile.model.model, reasoning: profile.model.reasoningLevel }
      : bot ? this.deps.botModel(bot.id) : null;
    if (!chosen && this.deps.router) {
      const routed = await this.deps.router.resolve({
        role: "primary",
        caller: "ask:work",
        ...(permissionMode ? { requires: { permissionMode } } : {}),
      }).catch(() => null);
      if (routed?.ok && routed.candidate) {
        chosen = { providerId: routed.candidate.providerId, model: routed.candidate.model, reasoning: null };
      }
    }
    // A level the provider doesn't list is left to BB (its default), so the thread still starts.
    const levels = chosen?.reasoning ? (await this.catalog()).levels.get(chosen.providerId) ?? [] : [];
    const preset = chosen ? { ...chosen, reasoning: chosen.reasoning && (!levels.length || levels.includes(chosen.reasoning)) ? chosen.reasoning : null } : null;
    let projectId = PERSONAL_PROJECT_ID;
    let environment: Record<string, unknown> = { type: "project-default" };
    if (profile.workspace === "bot" && bot) projectId = (await this.deps.botProject(bot.id).catch(() => null)) ?? PERSONAL_PROJECT_ID;
    else {
      const hostId = asRecord(await this.deps.sdk.system.config().catch(() => null)).primaryHostId;
      if (typeof hostId === "string") environment = { type: "host", hostId, workspace: { type: "personal" } };
    }
    return {
      bot,
      request: {
        projectId, environment,
        ...(preset ? { providerId: preset.providerId, model: preset.model, ...(preset.reasoning ? { reasoningLevel: preset.reasoning } : {}) } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        executionInputSources: { ...(preset ? { providerId: "explicit", model: "explicit", ...(preset.reasoning ? { reasoningLevel: "explicit" } : {}) } : {}), ...(permissionMode ? { permissionMode: "explicit" } : {}) },
      },
    };
  }

  /** What BB would start a thread of `providerId` in `projectId` with, when nothing is chosen. */
  private async startPermission(projectId: string, providerId: string): Promise<string> {
    const project = asRecord(await this.deps.sdk.projects?.defaultExecutionOptions({ projectId }).catch(() => null));
    const projectDefault = project.providerId === providerId && typeof project.permissionMode === "string" ? project.permissionMode : null;
    return bbDefaultPermission((await this.catalog()).modes.get(providerId) ?? [], projectDefault);
  }

  /** A thread of a profile that can change things, with this first input: its Bot's conversation, or a plain thread. */
  private async startWork(profile: Profile, input: Record<string, unknown>[], plan?: WorkPlan): Promise<string> {
    const { bot, request } = plan ?? await this.workPlan(profile);
    if (bot) return await this.deps.startBotConversation(bot.id, { ...request, input });
    const made = asRecord(await this.deps.sdk.threads.spawn({ ...request, input }));
    if (typeof made.id !== "string") throw new AskError("BB didn't start the thread.", "unavailable");
    return made.id;
  }

  private need(id: string): AskRow {
    const row = this.deps.store.get(id);
    if (!row) throw new AskError(`No ask ${id}.`, "not_found");
    return row;
  }

  async list(input: { query?: string; limit?: number; before?: number }): Promise<{ asks: AskView[] }> {
    const rows = this.deps.store.list({ query: input.query ?? null, limit: input.limit ?? 20, before: input.before ?? null });
    // Only the ones BB said were waiting: an answered approval sends no event.
    await Promise.all(rows.filter((row) => this.waits.has(row.threadId)).map((row) => this.recheck(row.threadId)));
    return { asks: rows.map((row) => this.view(row)) };
  }

  /** Whether an ask's agent still waits on the user. */
  private async recheck(id: string): Promise<void> {
    const listed = await this.deps.sdk.threads.interactions.list({ threadId: id }).catch(() => null);
    if (!Array.isArray(listed)) return;
    const now = waitingOn((listed as Interaction[]).map((each) => ({ ...each, status: each.status ?? "pending" })));
    if (now) this.waits.set(id, now); else this.waits.delete(id);
  }

  /** BB's interaction.pending on an ask: its row on the New page says it waits. */
  pending(threadId: string, interaction: unknown): void {
    if (!this.deps.store.hidden(threadId)) return;
    const waiting: Waiting = isWorkerApproval(asRecord(interaction) as Pick<Interaction, "payload">) ? "approval" : "question";
    if (this.waits.get(threadId) === waiting) return;
    this.waits.set(threadId, waiting);
    this.deps.changed(threadId);
  }

  /** BB's thread.active on an ask (a follow-up typed in its composer): open views read it again, so Add to thread waits for the answer. */
  active(threadId: string): void {
    const row = this.deps.store.get(threadId);
    if (!row || row.keptAt != null) return;
    this.deps.changed(threadId);
  }

  /** Folds the ask's newer events into its kept parse. */
  private async read(id: string): Promise<ExchangeState> {
    const state = this.states.get(id) ?? emptyState();
    for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
      const events = await this.deps.sdk.threads.events.list({ threadId: id, order: "asc", limit: String(EVENT_PAGE), types: [...EXCHANGE_TYPES], ...(state.seq ? { afterSeq: String(state.seq) } : {}) }) as AskEvent[];
      if (!Array.isArray(events) || !events.length) break;
      foldEvents(state, events);
      if (events.length < EVENT_PAGE) break;
    }
    this.remember(id, state);
    return state;
  }

  /** The exchanges before an event seq (a chat's own, before the turn it was handed off with), uncached. */
  private async readBefore(id: string, before: number): Promise<ExchangeState> {
    const state = emptyState();
    for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
      const events = await this.deps.sdk.threads.events.list({ threadId: id, order: "asc", limit: String(EVENT_PAGE), types: [...EXCHANGE_TYPES], ...(state.seq ? { afterSeq: String(state.seq) } : {}) }) as AskEvent[];
      if (!Array.isArray(events) || !events.length) break;
      const kept = events.filter((event) => Number(event.seq) < before);
      foldEvents(state, kept);
      if (kept.length < events.length || events.length < EVENT_PAGE) break;
    }
    return state;
  }

  /** Keeps the newest parses; a settled answer is the first to go. */
  private remember(id: string, state: ExchangeState): void {
    this.states.delete(id);
    this.states.set(id, state);
    if (this.states.size <= MAX_STATES) return;
    const settled = [...this.states].find(([key, each]) => key !== id && exchangesOf(each).every((exchange) => exchange.done));
    this.states.delete(settled ? settled[0] : this.states.keys().next().value!);
  }

  private async working(id: string): Promise<boolean> {
    const thread = asRecord(await this.deps.sdk.threads.get({ threadId: id }).catch(() => null));
    return thread.status === "active" || thread.status === "starting";
  }

  /**
   * One ask, read once: its record, its exchanges so far, and whether it's
   * answering (BB's thread status: the event log can miss a turn's end).
   * BB's own chat streams the answer; views read this again when
   * ASK_CHANGED_CHANNEL says so.
   */
  async get(input: { id: string }): Promise<AskDetail> {
    const row = this.need(input.id);
    await this.catalog().catch(() => null);
    const [state, working] = await Promise.all([
      this.read(row.threadId),
      this.working(row.threadId),
      this.waits.has(row.threadId) ? this.recheck(row.threadId) : Promise.resolve(),
    ]);
    const exchanges = exchangesOf(state);
    const latest = exchanges.at(-1);
    if (latest?.done && row.keptAt == null) this.settle(row, exchanges);
    return { ask: this.view(this.need(row.threadId)), exchanges, working };
  }

  /** Records a finished answer: the summary and Used line the list shows, the tools, and the answers' text for search. */
  private settle(row: AskRow, exchanges: ReturnType<typeof exchangesOf>, notify = true): void {
    const latest = exchanges.at(-1);
    if (!latest?.done || !latest.answer) return;
    const summary = summaryOf(latest.answer);
    const { used } = splitUsed(latest.answer);
    const tools = exchanges.flatMap((each) => each.tools);
    const answer = exchanges.map((each) => `${each.question}\n${each.answer}`).join("\n\n");
    if (summary === row.summary && (used ?? row.used) === row.used && tools.every((tool) => row.tools.includes(tool))) return;
    this.deps.store.answered(row.threadId, { answer, summary, used, tools });
    if (notify) this.deps.changed(row.threadId);
  }

  /** A thread went idle: an ask's answer, its turns and its model now are recorded even when no view is open, and open views read it again. */
  async idle(threadId: string): Promise<void> {
    const row = this.deps.store.get(threadId);
    if (!row || row.keptAt != null) return;
    this.waits.delete(threadId);
    const [exchanges, thread] = await Promise.all([
      this.read(threadId).then(exchangesOf),
      this.deps.sdk.threads.get({ threadId }).then(asRecord, () => ({} as Record<string, unknown>)),
    ]);
    const providerId = typeof thread.providerId === "string" && thread.providerId ? thread.providerId : row.providerId;
    const model = typeof thread.model === "string" && thread.model ? thread.model : row.model;
    if (exchanges.length > row.turns || providerId !== row.providerId || model !== row.model) this.deps.store.turned(threadId, { turns: exchanges.length, providerId, model });
    this.settle(row, exchanges, false);
    this.deps.changed(threadId);
  }

  /**
   * Hand off to thread: the chat becomes a thread of its profile's hand-off
   * profile (Work), which can make the change Instant couldn't. In place
   * when it can (handOffInPlace); when the target would run on the very
   * model and permission the chat runs on, a move can't start a new provider
   * session, so it starts a new conversation seeded with the chat instead
   * (handOffSeeded). A second Hand off while the first runs gets the same
   * answer; a chat handed off already answers where it went.
   */
  async handOff(id: string): Promise<HandOffResult> {
    const row = this.need(id);
    if (row.keptAt != null) return { threadId: row.keptThreadId ?? row.threadId, inPlace: (row.keptThreadId ?? row.threadId) === row.threadId };
    const running = this.handing.get(row.threadId);
    if (running) return running;
    const handing = this.handOffOnce(row).finally(() => this.handing.delete(row.threadId));
    this.handing.set(row.threadId, handing);
    return handing;
  }

  private async handOffOnce(row: AskRow): Promise<HandOffResult> {
    // Mid-turn, the thread would miss the answer.
    if (await this.working(row.threadId)) throw new AskError("Wait for the answer to finish, then hand it off.");
    const profiles = await this.deps.profiles();
    // Moved already (a step after the move failed): finish it, for the profile it was moved to, or (that one deleted) the chat's hand-off profile now.
    let resuming: Profile | null = null;
    if (row.handedOffTo != null) {
      if (!this.deps.sdk.threads.updatePluginMetadata) throw new AskError("This BB can't finish the hand-off: it can't change a thread's plugin settings.", "unavailable");
      resuming = profileById(profiles, row.handedOffTo) ?? handOffTarget(profiles, row.profileId);
      if (!resuming) throw new AskError("No profile can change things: turn changes on for one in Settings › Profiles, then hand it off again to finish.", "unavailable");
      if (isReadOnly(resuming)) throw new AskError(`${resuming.name} can't change things now: turn its changes back on in Settings › Profiles, then hand it off again to finish.`, "unavailable");
    }
    const target = resuming ?? handOffTarget(profiles, row.profileId);
    if (!target) throw new AskError("No profile can change things: add one in Settings › Profiles.", "unavailable");
    const plan = await this.workPlan(target);
    const exchanges = exchangesOf(await this.read(row.threadId)).filter((each) => each.question.trim());
    const latest = exchanges.at(-1)?.question.trim() || row.question;
    if (resuming) {
      const result = await this.finishInPlace(row.threadId, resuming, plan, latest);
      this.states.delete(row.threadId);
      this.waits.delete(row.threadId);
      this.deps.changed(row.threadId);
      return result;
    }
    const thread = asRecord(await this.deps.sdk.threads.get({ threadId: row.threadId }).catch(() => null)) as ThreadFacts;
    // Always the target's permission, said outright (for "As BB starts it", what BB would start it with): a move left to itself keeps Instant's.
    const to: MoveTo | null = plan.request.providerId && plan.request.model
      ? { providerId: plan.request.providerId, model: plan.request.model, permissionMode: plan.request.permissionMode ?? await this.startPermission(plan.request.projectId, plan.request.providerId) }
      : null;
    let inPlace = false;
    if (to && this.deps.move && this.deps.sdk.threads.updatePluginMetadata) {
      // Studio moves its own locked chat on purpose: BB Studio refuses any other move of it, Studio's bulk move too.
      const dry = await this.deps.move(row.threadId, { ...to, dryRun: true, asRunLockOwner: true })
        .catch((error: unknown): AskMoveResult => ({ ok: false, code: "error", message: String((error as Error)?.message ?? error) }));
      inPlace = dry.ok && dry.status === "would-move";
      if (!dry.ok) this.deps.log?.(`Ask: ${row.threadId} can't move to ${to.providerId}/${to.model} (${dry.code}: ${dry.message}); handing it off as a new conversation.`);
    }
    const result = inPlace && to
      ? await this.handOffInPlace(row, target, plan, to, { providerId: thread.providerId ?? row.providerId, model: thread.model ?? row.model }, latest)
      : await this.handOffSeeded(row, target, plan, exchanges, latest);
    this.states.delete(row.threadId);
    this.waits.delete(row.threadId);
    this.deps.changed(row.threadId);
    return result;
  }

  /**
   * The same thread becomes the target's. Studio builds the chat's history
   * for the new session (src/provider-move/handoff.ts), then core moves it to
   * the target's model and permission while it is still locked (the ask
   * flags keep the sandbox, Computer Use and allowlist seams shut). A failed
   * move changes nothing: it is an Instant chat still. The move clears the
   * provider session, so the next turn starts a new one; finishInPlace makes
   * it the target's thread before that turn.
   */
  private async handOffInPlace(row: AskRow, target: Profile, plan: WorkPlan, to: MoveTo, from: { providerId: string; model: string }, latest: string): Promise<HandOffResult> {
    try {
      const prepared = await this.deps.prepareMove?.(row.threadId, { from, to: { providerId: to.providerId, model: to.model } });
      if (prepared && !prepared.ok) throw new AskError(`Couldn't carry the chat's history over (${prepared.error ?? "no handoff"}).`, "unavailable");
      const moved = await this.deps.move!(row.threadId, { ...to, asRunLockOwner: true });
      if (!moved.ok) throw new AskError(`Couldn't move the chat to ${target.name} (${moved.message}).`, "unavailable");
      if (moved.status !== "moved") throw new AskError(`Couldn't move the chat to ${target.name}: it ${moved.status === "already-moved" ? "is on that model already" : "didn't move"}.`, "unavailable");
    } catch (error) {
      this.deps.log?.(`Ask: handing ${row.threadId} off in place failed: ${String((error as Error)?.message ?? error)}`);
      throw error instanceof AskError ? error : new AskError("Couldn't hand it off. Try again.", "unavailable");
    }
    this.deps.store.moved(row.threadId, target.id);
    return await this.finishInPlace(row.threadId, target, plan, latest);
  }

  /**
   * After the move (or on the next press, when one of these steps failed):
   * the ask flags go and the Bot's persona is set (tried twice), the row
   * stops hiding it, it is shown in the sidebar, takes the target's reasoning
   * level (the move keeps Instant's), the Bot adopts it, and a turn continues
   * it with the user's latest question, shown again in their words (the
   * divider sits above it). Only then is it handed off. Each step can run
   * again; a failure is told, and the next press does what's left.
   */
  private async finishInPlace(threadId: string, target: Profile, plan: WorkPlan, latest: string): Promise<HandOffResult> {
    const step = async (what: string, work: () => Promise<unknown>, tries = 1): Promise<void> => {
      for (let attempt = 1; ; attempt += 1) {
        try { await work(); return; } catch (error) {
          const message = String((error as Error)?.message ?? error);
          this.deps.log?.(`Ask: handing ${threadId} off: ${what} failed (attempt ${attempt}): ${message}`);
          if (attempt >= tries) throw new AskError(`Moved to ${target.name}, but couldn't ${what} (${message}). Hand it off again to finish.`, "unavailable");
        }
      }
    };
    await step("unlock it", () => this.deps.sdk.threads.updatePluginMetadata!({ threadId, remove: ASK_METADATA_KEYS, ...(plan.bot ? { set: { botConversation: plan.bot.id } } : {}) }), 2);
    this.deps.store.unlocked(threadId);
    await step("show it in the sidebar", () => this.deps.sdk.threads.update({ threadId, visibility: "visible" }));
    const reasoningLevel = plan.request.reasoningLevel;
    if (reasoningLevel) await step(`set its reasoning to ${reasoningLevel}`, () => this.deps.sdk.threads.update({ threadId, reasoningLevel }));
    if (plan.bot) await step(`make it ${plan.bot.name}'s conversation`, () => this.deps.adopt(threadId, plan.bot!.id));
    // A send that went through but didn't answer (its retry) isn't sent twice: the thread's latest message is it already.
    let sent: Record<string, unknown> = await this.handoffSent(threadId, latest);
    if (typeof sent.messageSequence !== "number") await step("send your question", async () => {
      sent = asRecord(await this.deps.sdk.threads.send({
        threadId, mode: "auto",
        input: [
          { type: "text", text: latest, mentions: [] },
          { type: "text", text: handoffNote({ profile: target.name, bot: plan.bot?.name ?? null }), mentions: [], visibility: "agent-only" },
        ],
      }));
    });
    this.deps.store.handedOff(threadId, threadId, target.id);
    if (typeof sent.messageSequence === "number") this.deps.store.handoffAt(threadId, sent.messageSequence);
    return { threadId, inPlace: true };
  }

  /** The hand-off's turn when it is the thread's latest message already (`latest`, with the hand-off note): its seq. */
  private async handoffSent(threadId: string, latest: string): Promise<Record<string, unknown>> {
    const events = await this.deps.sdk.threads.events.list({ threadId, order: "desc", limit: "1", types: ["client/turn/requested"] }).catch(() => null) as AskEvent[] | null;
    const last = Array.isArray(events) ? events[0] : undefined;
    if (!last || requestText(last.data) !== latest.trim()) return {};
    const input = asRecord(last.data).input;
    const noted = Array.isArray(input) && input.some((part) => asRecord(part).visibility === "agent-only" && String(asRecord(part).text ?? "").startsWith(HANDOFF_NOTE_START));
    return noted ? { messageSequence: Number(last.seq) } : {};
  }

  /**
   * A new thread of the target (its Bot's conversation, with the Bot's full
   * setup and tools on every provider) whose visible first message is the
   * user's latest question, in their words; its agent also reads what was
   * asked and answered, quoted as data (keptNote), and the conversation shows
   * the earlier questions and answers above its first message. The chat is
   * archived and its row points at the thread. A failure leaves it a chat,
   * with no stray thread, and says so.
   */
  private async handOffSeeded(row: AskRow, target: Profile, plan: WorkPlan, exchanges: ReturnType<typeof exchangesOf>, latest: string): Promise<HandOffResult> {
    let keptId: string | null = null;
    try {
      keptId = await this.startWork(target, [
        { type: "text", text: latest, mentions: [] },
        { type: "text", text: keptNote(exchanges.map((each) => ({ question: each.question, answer: readableAnswer(splitUsed(each.answer).body) }))), mentions: [], visibility: "agent-only" },
      ], plan);
      this.deps.store.handedOff(row.threadId, keptId, target.id);
    } catch (error) {
      this.deps.log?.(`Ask: handing ${row.threadId} off as a new thread failed: ${String((error as Error)?.message ?? error)}`);
      if (keptId) {
        const stray = keptId;
        await this.deps.sdk.threads.archive({ threadId: stray }).catch((archiveError: unknown) => this.deps.log?.(`Ask: couldn't archive the unused thread ${stray}: ${String((archiveError as Error)?.message ?? archiveError)}`));
      }
      throw new AskError(error instanceof AskError ? error.message : "Couldn't hand it off. Try again.", "unavailable");
    }
    // The divider and the earlier questions sit above the new thread's first message.
    const first = await this.deps.sdk.threads.events.list({ threadId: keptId, order: "asc", limit: "1", types: ["client/turn/requested"] }).catch(() => null);
    const seq = Array.isArray(first) ? Number((first[0] as AskEvent | undefined)?.seq) : NaN;
    if (Number.isFinite(seq)) this.deps.store.handoffAt(row.threadId, seq);
    // The chat itself is done; it stays hidden and listed under New.
    await this.deps.sdk.threads.archive({ threadId: row.threadId }).catch((error: unknown) => this.deps.log?.(`Ask: handed ${row.threadId} off, but couldn't archive it: ${String((error as Error)?.message ?? error)}`));
    return { threadId: keptId, inPlace: false };
  }

  /**
   * The "Handed off to" divider for a thread: above the hand-off turn's
   * message (in place) or the new thread's first message (seeded, with the
   * chat's earlier questions and answers). Null for any other thread.
   */
  async handoffMark(threadId: string): Promise<HandoffMark | null> {
    const row = this.deps.store.ofThread(threadId);
    if (!row || row.keptAt == null || row.handoffSeq == null || row.keptThreadId !== threadId) return null;
    const profiles = await this.deps.profiles().catch(() => null);
    const target = profiles ? profileById(profiles, row.handedOffTo) : null;
    const bot = target && target.bot !== "none" ? (target.bot === "primary" ? this.deps.bots()[0] : this.deps.bots().find((each) => each.id === target.bot)) ?? null : null;
    const inPlace = row.keptThreadId === row.threadId;
    // In place, BB's timeline starts at the move's context clear: the chat's own questions and answers before it show here instead.
    const read = inPlace ? await this.readBefore(row.threadId, row.handoffSeq) : await this.read(row.threadId);
    const earlier = exchangesOf(read).filter((each) => each.question.trim() && each.done)
      .map((each) => ({ question: each.question, answer: readableAnswer(splitUsed(each.answer).body) }));
    return { seq: row.handoffSeq, profile: target ? { name: target.name, icon: target.icon } : null, bot: bot?.name ?? null, inPlace, earlier };
  }

  async addToThread(id: string, threadId: string): Promise<{ ok: true }> {
    const row = this.need(id);
    if (this.deps.store.hidden(threadId)) throw new AskError("Add an answer to a thread, not to another Instant chat.");
    const exchanges = exchangesOf(await this.read(row.threadId));
    const latest = [...exchanges].reverse().find((each) => each.done && each.answer);
    if (!latest) throw new AskError("The answer isn't done yet.");
    const { body } = splitUsed(latest.answer);
    await this.deps.sdk.threads.send({
      threadId, mode: "queue-if-active", senderThreadId: row.threadId,
      input: [
        { type: "text", text: `btw: ${latest.question}\n\n${body}`, mentions: [] },
        { type: "text", text: ADDED_TO_THREAD_NOTE, mentions: [], visibility: "agent-only" },
      ],
    });
    this.deps.store.addedTo(row.threadId, threadId);
    this.deps.changed(row.threadId);
    return { ok: true };
  }
}
