// Ask v1's backend: a quick question runs in a lightweight hidden BB thread.
//
// - Light: the personal workspace (no project checkout, no worktree), no Bot
//   persona, no skills and no Memory block (agent-config.ts gives an ask's
//   session ASK_INSTRUCTIONS and the "ask" tool scope), so the first words
//   come fast. Tools stay full: web, Memex, Memory, mail, threads, Studio.
// - Hidden: `visibility: "hidden"` keeps it out of BB's sidebar, search and
//   notifications; AskStore.hidden() keeps it out of Studio's own lists.
// - Kept forever in the asks table; the sidebar field lists and searches it.
// - Keep as thread starts a normal conversation of the current Bot (the Bot's
//   full setup and tools, on any provider) with the ask's first question and,
//   for its agent only, what was asked and answered; the ask is archived. Add
//   to thread relays the answer into another thread as a message from the ask,
//   which that thread's agent doesn't answer.
import { PERSONAL_PROJECT_ID } from "../project-lead";
import { splitUsed, summaryOf, titleOf } from "./answer";
import type { AskDetail, AskModelOption, AskView } from "./contract";
import { emptyState, exchangesOf, foldEvents, type AskEvent, type ExchangeState } from "./exchanges";
import { aboutNote, ADDED_TO_THREAD_NOTE, followUpNote, keptNote, threadContextNote } from "./instructions";
import { ASK_MODEL_PREFERENCES, ASK_TIERS, canRunAsks, chooseAskModel, modelForTier, type AskModel, type AskTier, type InstalledModels } from "./route";
import type { AskOrigin, AskRow, AskStore } from "./store";
import { isWorkerApproval, waitingOn, type Interaction } from "../worker-approvals";

/** The pluginMetadata flag an ask's thread starts with, so its session is set up as an ask before any row exists. */
export const ASK_METADATA_KEY = "studioAsk";
/**
 * What an ask's thread is spawned with: the ask flag, and two the provider reads from the plugin that started the
 * thread (BB Studio's codex-ask-sandbox and codex-computer-use seams; others ignore them). Codex runs the ask's shell
 * in its read-only sandbox with no network and no escalation, and without Computer Use: a page the ask reads can't
 * act through the shell (Studio's own tools are reads only: tool-scope.ts ASK_READS). Codex's web search still works.
 */
/**
 * Other plugins' tools an ask may use: Memex's reads, and BB's question tool
 * (on providers without their own). BB Studio's foreign-tool-allowlist seam
 * drops every other plugin's tool and BB's own, so an ask can't drive the
 * user's browser or write to Linkwarden or Zotero.
 */
export const ASK_FOREIGN_TOOLS = ["memex_search", "memex_show", "memex_recent", "AskUserQuestion"] as const;
export const ASK_THREAD_METADATA = { [ASK_METADATA_KEY]: true, experimental_sandbox: "read-only", experimental_computerUse: false, experimental_foreignToolAllowlist: [...ASK_FOREIGN_TOOLS] };

export class AskError extends Error {
  constructor(message: string, readonly code: "not_found" | "invalid" | "unavailable" = "invalid") { super(message); }
}

type ThreadFacts = { id: string; title?: string | null; titleFallback?: string | null; status?: string | null; providerId?: string | null; model?: string | null };
type Row = { kind?: string; role?: string; text?: string; children?: Row[] };

/** The slice of bb.sdk an ask uses (a fake in tests). */
export interface AskSdk {
  threads: {
    spawn(args: Record<string, unknown>): Promise<unknown>;
    send(args: Record<string, unknown>): Promise<unknown>;
    get(args: { threadId: string }): Promise<unknown>;
    update(args: Record<string, unknown>): Promise<unknown>;
    archive(args: { threadId: string }): Promise<unknown>;
    updatePluginMetadata?(args: { threadId: string; set: Record<string, unknown> }): Promise<unknown>;
    stop(args: { threadId: string }): Promise<unknown>;
    interactions: { list(args: { threadId: string }): Promise<unknown> };
    timeline(args: Record<string, unknown>): Promise<unknown>;
    events: { list(args: Record<string, unknown>): Promise<unknown> };
  };
  providers: {
    list(args?: Record<string, unknown>): Promise<unknown>;
    models(args: { providerId: string }): Promise<unknown>;
  };
  system: { config(): Promise<unknown> };
}

export interface AskServiceDeps {
  sdk: AskSdk;
  store: AskStore;
  /** Settings › Ask: each tier's "provider/model" ("" for the default). */
  settings(): Partial<Record<AskTier, string>>;
  /**
   * A normal conversation of the current Bot with this first message; its thread id. ⌘↵ in the field, and Keep as
   * thread, which adds what the ask asked and answered as agent-only `context`.
   */
  startConversation(text: string, context?: string): Promise<string>;
  /** Tell open views an ask changed. */
  changed(id: string): void;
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

/** The field's command, as BB lists it among the keybindings. */
export const ASK_COMMAND = "plugin:studio/ask";

type Binding = { command?: unknown; shortcut?: { key?: unknown; mod?: unknown; alt?: unknown; shift?: unknown; control?: unknown; meta?: unknown } | null };
const isModJ = (shortcut: Binding["shortcut"]): boolean =>
  !!shortcut && typeof shortcut.key === "string" && shortcut.key.toLowerCase() === "j" && shortcut.mod === true && !shortcut.alt && !shortcut.shift && !shortcut.control && !shortcut.meta;

/** Whether Mod+J is the Ask field's: no other command holds it, and the field's own binding (when BB lists it) is still Mod+J. */
export function askOwnsModJ(bindings: readonly unknown[]): boolean {
  const list = bindings.filter((each): each is Binding => !!each && typeof each === "object");
  if (list.some((each) => each.command !== ASK_COMMAND && isModJ(each.shortcut))) return false;
  const ours = list.filter((each) => each.command === ASK_COMMAND);
  return !ours.length || ours.some((each) => isModJ(each.shortcut));
}

/**
 * The permission mode an ask runs in. Never "full": an ask runs where nobody
 * watches, and a page it reads could try to steer it. "auto" where the
 * provider has it, else "accept-edits" (its approvals show in the ask's
 * view); null when the provider names no modes (BB's default); "none" when
 * it offers only "full".
 */
export function askPermissionMode(modes: readonly string[]): "auto" | "accept-edits" | "none" | null {
  if (!modes.length) return null;
  if (modes.includes("auto")) return "auto";
  if (modes.includes("accept-edits")) return "accept-edits";
  return "none";
}

type Catalog = { models: InstalledModels; names: Map<string, string>; modes: Map<string, readonly string[]>; levels: Map<string, readonly string[]> };

type Waiting = "approval" | "question";

/** No provider that keeps an ask read-only is signed in (route.ts ASK_PROVIDERS). */
export const NO_ASK_PROVIDER = "Ask runs only on Codex, which keeps an ask read-only. Sign in to Codex, then check its models in Settings › Ask.";

/** A provider an ask may fall back to: not one that runs only with full access. */
const usableIn = (catalog: Pick<Catalog, "modes">) => (providerId: string): boolean => askPermissionMode(catalog.modes.get(providerId) ?? []) !== "none";

const asRecord = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? value as Record<string, unknown> : {});

export class AskService {
  private installedAt = 0;
  private installed: Catalog | null = null;
  private readonly states = new Map<string, ExchangeState>();
  private loading: Promise<Catalog> | null = null;
  /** Asks whose agent waits on the user (BB's interaction.pending), checked again when they're listed. */
  private readonly waits = new Map<string, Waiting>();
  /** Keeps in flight, by ask thread: a second Keep waits for the first. */
  private readonly keeping = new Map<string, Promise<{ threadId: string }>>();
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

  view(row: AskRow): AskView {
    return {
      id: row.threadId, title: row.title, question: row.question, summary: row.summary, used: row.used, tier: row.tier,
      providerId: row.providerId, model: row.model, modelLabel: this.label(row.providerId, row.model), tools: row.tools,
      contextThreadId: row.contextThreadId, contextTitle: row.contextTitle, origin: row.origin, turns: row.turns,
      kept: row.keptAt != null, keptThreadId: row.keptAt != null ? row.keptThreadId ?? row.threadId : null, waiting: this.waits.get(row.threadId) ?? null, addedTo: row.addedTo, createdAt: row.createdAt, updatedAt: row.updatedAt,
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

  async models(): Promise<{ fast: AskModelOption | null; strong: AskModelOption | null; options: AskModelOption[] }> {
    const catalog = await this.catalog();
    const { models } = catalog;
    const usable = usableIn(catalog);
    const settings = this.deps.settings();
    const option = (model: AskModel | null, tier: AskTier | null): AskModelOption | null => model ? { providerId: model.providerId, model: model.model, label: this.label(model.providerId, model.model), tier } : null;
    const fast = option(modelForTier("fast", settings.fast, models, usable), "fast");
    const strong = option(modelForTier("strong", settings.strong, models, usable), "strong");
    const options: AskModelOption[] = [];
    const add = (each: AskModelOption | null) => { if (each && !options.some((known) => known.providerId === each.providerId && known.model === each.model)) options.push(each); };
    add(fast); add(strong);
    for (const tier of ASK_TIERS) for (const each of ASK_MODEL_PREFERENCES[tier]) if (usable(each.providerId) && models.get(each.providerId)?.has(each.model)) add(option(each, null));
    return { fast, strong, options };
  }

  /**
   * Whether ⌘J (Ctrl+J) reaches the Ask field: BB lists each command's live
   * binding, and on a BB where another command (the side panel) holds Mod+J
   * the field's default was dropped, so the field shows no hint.
   */
  async shortcut(): Promise<{ modJ: boolean }> {
    const config = asRecord(await this.deps.sdk.system.config().catch(() => null));
    return { modJ: askOwnsModJ(Array.isArray(config.keybindings) ? config.keybindings : []) };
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

  /** `followUpOf` is internal: a follow-up on another provider starts a new ask that's told about the earlier one. */
  async start(input: { text: string; tier?: AskTier; pick?: { providerId: string; model: string }; contextThreadId?: string; about?: string; origin?: AskOrigin; asThread?: boolean; followUpOf?: { question: string; summary: string | null } }): Promise<{ ask: AskView | null; threadId: string }> {
    const text = input.text.trim();
    if (!text) throw new AskError("Type a question.");
    if (input.asThread) return { ask: null, threadId: await this.deps.startConversation(text) };
    const catalog = await this.catalog();
    const route = { text, tier: input.tier ?? null, pick: input.pick ?? null, settings: this.deps.settings(), installed: catalog.models };
    const chosen = chooseAskModel({ ...route, usable: usableIn(catalog) });
    if (!chosen) throw new AskError(NO_ASK_PROVIDER, "unavailable");
    // An ask beside another ask reads nothing: only a real thread is context.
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
    if (mode === "none") throw new AskError(`${this.label(model.providerId, model.model)} runs only with full access, which Ask doesn't use. Pick another model in Settings › Ask.`, "unavailable");
    const permissionMode = mode ?? undefined;
    const reasoningLevel = model.reasoningLevel && levels.includes(model.reasoningLevel) ? model.reasoningLevel : undefined;
    const title = titleOf(text);
    const input2 = [
      { type: "text", text, mentions: [] },
      ...(contextThreadId ? [{ type: "text", text: threadContextNote({ threadId: contextThreadId, title: contextTitle ?? "this thread", transcript }), mentions: [], visibility: "agent-only" }] : []),
      ...(input.about?.trim() ? [{ type: "text", text: aboutNote(input.about), mentions: [], visibility: "agent-only" }] : []),
      ...(input.followUpOf ? [{ type: "text", text: followUpNote(input.followUpOf), mentions: [], visibility: "agent-only" }] : []),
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
    if (!threadId) { spawned(); throw new AskError("BB didn't start the ask.", "unavailable"); }
    const row = this.deps.store.insert({
      threadId, title, question: text, tier: chosen.tier, providerId: model.providerId, model: model.model,
      contextThreadId, contextTitle, origin: input.origin ?? (contextThreadId ? "btw" : "field"),
    });
    spawned();
    this.deps.changed(threadId);
    return { ask: this.view(row), threadId };
  }

  private need(id: string): AskRow {
    const row = this.deps.store.get(id);
    if (!row) throw new AskError(`No ask ${id}.`, "not_found");
    return row;
  }

  async send(input: { id: string; text: string; tier?: AskTier; pick?: { providerId: string; model: string } }): Promise<{ ask: AskView }> {
    const row = this.need(input.id);
    const text = input.text.trim();
    if (!text) throw new AskError("Type a question.");
    let model = { providerId: row.providerId, model: row.model, tier: row.tier };
    // An ask from before Ask ran only on Codex moves its follow-up to Codex.
    const sandboxed = canRunAsks(row.providerId);
    if (input.tier || input.pick || !sandboxed) {
      const catalog = await this.catalog();
      const chosen = chooseAskModel({ text, tier: input.tier ?? null, pick: input.pick ?? null, settings: this.deps.settings(), installed: catalog.models, usable: usableIn(catalog) });
      if (!chosen && !sandboxed) throw new AskError(NO_ASK_PROVIDER, "unavailable");
      if (chosen && chosen.model.providerId !== row.providerId) {
        // A thread can't change provider: the follow-up starts a new ask that reads this one.
        const started = await this.start({ text, pick: chosen.model, origin: row.origin, followUpOf: { question: row.question, summary: row.summary }, ...(row.contextThreadId ? { contextThreadId: row.contextThreadId } : {}) });
        return { ask: started.ask! };
      }
      if (chosen) model = { providerId: chosen.model.providerId, model: chosen.model.model, tier: chosen.tier };
    }
    await this.deps.sdk.threads.send({
      threadId: row.threadId, mode: "queue-if-active",
      input: [{ type: "text", text, mentions: [] }],
      ...(model.model !== row.model ? { model: model.model, executionInputSources: { model: "explicit" } } : {}),
    });
    this.deps.store.followUp(row.threadId, model);
    this.deps.changed(row.threadId);
    return { ask: this.view(this.need(row.threadId)) };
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

  /** BB's interaction.pending on an ask: its row in the field says it waits. */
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
   * Keep as thread: a normal conversation of the current Bot, so it has the
   * Bot's full setup and tools on every provider (a fork would keep the ask's:
   * Codex keeps a fork's source tools). Its visible first message is the
   * user's latest question, in their words; its agent also reads what was
   * asked and answered, quoted as data (keptNote), and makes the change that
   * question asked for. The ask is archived and its row points at the
   * conversation. A failure leaves it an ask, with no stray conversation, and
   * says so. A second Keep while the first runs gets the same conversation.
   */
  async keep(id: string): Promise<{ threadId: string }> {
    const row = this.need(id);
    if (row.keptAt != null) return { threadId: row.keptThreadId ?? row.threadId };
    const running = this.keeping.get(row.threadId);
    if (running) return running;
    const keeping = this.keepOnce(row).finally(() => this.keeping.delete(row.threadId));
    this.keeping.set(row.threadId, keeping);
    return keeping;
  }

  private async keepOnce(row: AskRow): Promise<{ threadId: string }> {
    // Mid-turn, the conversation would miss the answer.
    if (await this.working(row.threadId)) throw new AskError("Wait for the answer to finish, then keep it.");
    const exchanges = exchangesOf(await this.read(row.threadId)).filter((each) => each.question.trim());
    let keptId: string | null = null;
    try {
      const latest = exchanges.at(-1)?.question.trim() || row.question;
      keptId = await this.deps.startConversation(latest, keptNote(exchanges.map((each) => ({ question: each.question, answer: splitUsed(each.answer).body }))));
      this.deps.store.kept(row.threadId, keptId);
    } catch (error) {
      this.deps.log?.(`Ask: keeping ${row.threadId} as a conversation failed: ${String((error as Error)?.message ?? error)}`);
      if (keptId) {
        const stray = keptId;
        await this.deps.sdk.threads.archive({ threadId: stray }).catch((archiveError: unknown) => this.deps.log?.(`Ask: couldn't archive the unused conversation ${stray}: ${String((archiveError as Error)?.message ?? archiveError)}`));
      }
      throw new AskError(error instanceof AskError ? error.message : "Couldn't keep it as a thread. Try again.", "unavailable");
    }
    this.states.delete(row.threadId);
    this.waits.delete(row.threadId);
    // The ask itself is done; it stays hidden and listed in the field.
    await this.deps.sdk.threads.archive({ threadId: row.threadId }).catch((error: unknown) => this.deps.log?.(`Ask: kept ${row.threadId}, but couldn't archive it: ${String((error as Error)?.message ?? error)}`));
    this.deps.changed(row.threadId);
    return { threadId: keptId };
  }

  async addToThread(id: string, threadId: string): Promise<{ ok: true }> {
    const row = this.need(id);
    if (this.deps.store.hidden(threadId)) throw new AskError("Add an answer to a thread, not to another ask.");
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

  async stop(id: string): Promise<{ ok: true }> {
    const row = this.need(id);
    await this.deps.sdk.threads.stop({ threadId: row.threadId }).catch(() => undefined);
    return { ok: true };
  }
}
