// The feed's behavior on top of its store: publishing (validation, cap,
// dedupe), the user's verbs (act, edit, snooze, done, dismiss, reopen,
// feedback), routing actions back to the publisher, snooze wake-ups on the
// trigger engine, expiry, probation, and the feed-changed signal.
//
// The feed performs no side effects of its own: an action is a message to the
// publishing thread, or a call to the publishing plugin's callback, and the
// publisher resolves the item when it has done the work.
import { FEED_PUBLISHER_CAP, type FeedCallbackInput, type FeedItem, type FeedPublishSpec } from "./contract";
import type { FeedStore, PublishResult, PublisherRef } from "./store";
import { validatePublish } from "./validate";

export const FEED_TRIGGER_OWNER = "feed";
export const FEED_ACTION_MARKER = "[bb feed action]";

/** The part of Studio's trigger engine the feed uses. */
export interface FeedTriggers {
  handle(owner: string, handler: (trigger: { ownerId: string }) => void | Promise<void>): void;
  upsert(input: { owner: string; ownerId: string; spec: { kind: "at"; at: number } }): unknown;
  remove(owner: string, ownerId: string): void;
  every(name: string, everyMs: number, work: () => unknown): void;
}

export interface FeedDeps {
  store: FeedStore;
  triggers: FeedTriggers;
  now?: () => number;
  /** The Bot whose feed a thread publishes to; null when the thread has none. */
  botForThread(threadId: string): string | null;
  /** The Bot a plugin publishes to without `botId`, and the client's current Bot. */
  defaultBot(): string | null;
  /** Whether a Bot exists. */
  botExists(botId: string): boolean;
  threadTitle(threadId: string): Promise<string> | string;
  pluginTitle(pluginId: string): Promise<string> | string;
  sendToThread(threadId: string, text: string): Promise<void>;
  callPlugin(pluginId: string, method: string, input: FeedCallbackInput): Promise<void>;
  /** feed-changed: the feed of `botId` changed. */
  changed(botId: string, itemIds: string[]): void;
  /** Start of the local day, for "done today". */
  startOfDay?(now: number): number;
  warn?(message: string): void;
}

export class FeedError extends Error {
  constructor(message: string, readonly code: "not_found" | "refused" | "capped" | "closed" = "refused") {
    super(message);
    this.name = "FeedError";
  }
}

const localStartOfDay = (now: number) => { const date = new Date(now); date.setHours(0, 0, 0, 0); return date.getTime(); };

/** The message a thread publisher gets when the user acts. The JSON line is for the agent to parse. */
export function actionMessage(item: FeedItem, actionId: string, edits: Record<string, unknown>): string {
  const action = [item.primary, ...item.secondary].find((candidate) => candidate.id === actionId);
  const data = JSON.stringify({ itemId: item.id, key: item.key, kind: item.kind, actionId, edits });
  return [
    `${FEED_ACTION_MARKER} ${data}`,
    `The user chose "${action?.label ?? actionId}" on your feed item "${item.title}".${Object.keys(edits).length ? " Apply their edits above." : ""}`,
    `Do it now, then call feed_resolve with id "${item.id}" (ok: true; or ok: false with a short note if it couldn't be done).`,
  ].join("\n");
}

export class FeedService {
  private readonly now: () => number;

  constructor(private readonly deps: FeedDeps) {
    this.now = deps.now ?? Date.now;
    deps.triggers.handle(FEED_TRIGGER_OWNER, ({ ownerId }) => { this.wake([ownerId]); });
    deps.triggers.every("feed-expiry", 60_000, () => { this.sweep(); });
  }

  get store(): FeedStore { return this.deps.store; }

  // Publishers --------------------------------------------------------------

  /** A thread publishes to its Bot's feed. */
  async publishFromThread(threadId: string, input: unknown): Promise<PublishResult & { botId: string }> {
    const botId = this.deps.botForThread(threadId) ?? this.deps.defaultBot();
    if (!botId) throw new FeedError("This thread has no Bot, so it has no feed.");
    const publisher: PublisherRef = { type: "thread", id: threadId, title: await this.deps.threadTitle(threadId) };
    return { ...this.publish(botId, publisher, input, null), botId };
  }

  /** A plugin publishes (feed.publish); `callback` is the plugin method that receives actions. */
  async publishFromPlugin(pluginId: string, input: unknown, callback: string, botId?: string): Promise<PublishResult & { botId: string }> {
    const target = botId ?? this.deps.defaultBot();
    if (!target || !this.deps.botExists(target)) throw new FeedError(botId ? `No Bot ${botId}.` : "There is no Bot to publish to.");
    const publisher: PublisherRef = { type: "plugin", id: pluginId, title: await this.deps.pluginTitle(pluginId) };
    return { ...this.publish(target, publisher, input, callback), botId: target };
  }

  private publish(botId: string, publisher: PublisherRef, input: unknown, callback: string | null): PublishResult {
    const spec = validatePublish(input, this.now());
    const result = this.deps.store.publish(botId, publisher, spec, { cap: FEED_PUBLISHER_CAP, callback });
    if (result.status !== "capped" && result.status !== "closed") {
      this.syncSnoozeTrigger(result.item);
      this.deps.changed(botId, [result.item.id]);
    }
    return result;
  }

  /** feed_update: changes some fields of a thread's own item (by id or key); the rest stay. */
  async updateFromThread(threadId: string, ref: { id?: string; key?: string }, changes: Partial<FeedPublishSpec>): Promise<FeedItem> {
    const item = this.ownItem(threadId, ref);
    const spec: FeedPublishSpec = {
      key: item.key, kind: changes.kind ?? item.kind, title: changes.title ?? item.title, summary: changes.summary ?? item.summary,
      reason: changes.reason ?? item.reason ?? undefined, payload: changes.payload ?? item.payload,
      primary: changes.primary ?? item.primary, secondary: changes.secondary ?? item.secondary,
      doneLabel: changes.doneLabel ?? item.doneLabel ?? undefined, link: changes.link ?? item.link ?? undefined,
      priority: changes.priority ?? item.priority, expiresAt: changes.expiresAt ?? item.expiresAt ?? undefined,
    };
    const result = await this.publishFromThread(threadId, spec);
    if (result.status === "capped") throw new FeedError("The feed is full for this publisher.", "capped");
    return result.item;
  }

  /** feed_resolve from a thread: only its own items. */
  resolveFromThread(threadId: string, ref: { id?: string; key?: string }, ok: boolean, note: string | null): FeedItem {
    return this.resolve(this.ownItem(threadId, ref).id, ok, note)!;
  }

  /** feed.resolve from a plugin, by key. */
  resolveFromPlugin(pluginId: string, key: string, ok: boolean, note: string | null, botId?: string): FeedItem | null {
    const target = botId ?? this.deps.defaultBot();
    const item = target ? this.deps.store.byKey(target, { type: "plugin", id: pluginId }, key) : null;
    return item ? this.resolve(item.id, ok, note) : null;
  }

  private ownItem(threadId: string, ref: { id?: string; key?: string }): FeedItem {
    const item = ref.id
      ? this.deps.store.get(ref.id)
      : ref.key ? this.deps.store.openOf({ type: "thread", id: threadId }).find((candidate) => candidate.key === ref.key)
        ?? this.byKeyAnyState(threadId, ref.key) : null;
    if (!item || item.publisher.type !== "thread" || item.publisher.id !== threadId) {
      throw new FeedError(`No feed item ${ref.id ?? ref.key} from this thread.`, "not_found");
    }
    return item;
  }

  private byKeyAnyState(threadId: string, key: string): FeedItem | null {
    const botId = this.deps.botForThread(threadId) ?? this.deps.defaultBot();
    return botId ? this.deps.store.byKey(botId, { type: "thread", id: threadId }, key) : null;
  }

  private resolve(id: string, ok: boolean, note: string | null): FeedItem | null {
    const item = this.deps.store.resolve(id, ok, note);
    if (item) {
      if (ok) this.deps.triggers.remove(FEED_TRIGGER_OWNER, id);
      this.deps.changed(item.botId, [id]);
    }
    return item;
  }

  // The user's verbs ----------------------------------------------------------

  private open(id: string): FeedItem {
    const item = this.deps.store.get(id);
    if (!item) throw new FeedError(`No feed item ${id}.`, "not_found");
    return item;
  }

  /** Sends an action to the publisher. The item shows Working… until the publisher resolves it. */
  async act(id: string, actionId: string, edits: Record<string, unknown> = {}): Promise<FeedItem> {
    const item = this.open(id);
    if (item.state !== "new" && item.state !== "snoozed") throw new FeedError(`This item is ${item.state}.`, "closed");
    const action = [item.primary, ...item.secondary].find((candidate) => candidate.id === actionId);
    if (!action) throw new FeedError(`This item has no action ${actionId}.`);
    if (action.href) throw new FeedError(`${action.label} is a link; the app opens it.`);
    if (item.kind === "digest" && actionId === "undo" && typeof edits.entry !== "string") throw new FeedError("Undo needs edits.entry.");
    const merged = { ...item.edits, ...edits };
    if (Object.keys(edits).length) this.deps.store.mergeEdits(id, edits);
    if (item.state === "snoozed") { this.deps.store.setState(id, "new"); this.deps.triggers.remove(FEED_TRIGGER_OWNER, id); }
    const working = this.deps.store.startWorking(id, actionId)!;
    this.deps.store.signal(item.botId, item.publisher, "acted");
    this.deps.changed(item.botId, [id]);
    try {
      if (item.publisher.type === "thread") {
        await this.deps.sendToThread(item.publisher.id, actionMessage(working, actionId, merged));
      } else {
        const callback = this.deps.store.callback(id);
        if (!callback) throw new Error("The plugin gave no callback.");
        await this.deps.callPlugin(item.publisher.id, callback, { itemId: id, key: item.key, actionId, edits: merged });
      }
    } catch (error) {
      const note = `Couldn't reach ${item.publisher.title}: ${error instanceof Error ? error.message : String(error)}`;
      this.deps.warn?.(`feed: ${note}`);
      return this.resolve(id, false, note.slice(0, 1000))!;
    }
    return this.deps.store.get(id)!;
  }

  edit(id: string, edits: Record<string, unknown>): FeedItem {
    const item = this.open(id);
    const next = this.deps.store.mergeEdits(id, edits)!;
    this.deps.changed(item.botId, [id]);
    return next;
  }

  snooze(id: string, until: number): FeedItem {
    const item = this.open(id);
    if (item.state !== "new" && item.state !== "snoozed") throw new FeedError(`This item is ${item.state}.`, "closed");
    if (until <= this.now()) throw new FeedError("Snooze until a time in the future.");
    const next = this.deps.store.setState(id, "snoozed", until)!;
    this.syncSnoozeTrigger(next);
    this.deps.changed(item.botId, [id]);
    return next;
  }

  /** Done without acting: closed, the publisher isn't told, and it isn't a 👎. */
  done(id: string): FeedItem { return this.close(id, "done"); }

  dismiss(id: string): FeedItem { return this.close(id, "dismissed"); }

  private close(id: string, state: "done" | "dismissed"): FeedItem {
    const item = this.open(id);
    const next = this.deps.store.setState(id, state)!;
    this.deps.triggers.remove(FEED_TRIGGER_OWNER, id);
    this.deps.changed(item.botId, [id]);
    return next;
  }

  /** Undo for Snooze, Done and Dismiss. */
  reopen(id: string): FeedItem {
    const item = this.open(id);
    const next = this.deps.store.setState(id, "new")!;
    this.deps.triggers.remove(FEED_TRIGGER_OWNER, id);
    this.deps.changed(item.botId, [id]);
    return next;
  }

  feedback(id: string, value: "up" | "down" | null, reason?: string, note?: string): { item: FeedItem; probation: boolean } {
    const item = this.open(id);
    const next = this.deps.store.setFeedback(id, value, value === "down" ? reason ?? null : null, value === "down" ? note ?? null : null)!;
    const probation = value && value !== item.feedback
      ? this.deps.store.signal(item.botId, item.publisher, value)
      : this.deps.store.onProbation(item.botId, item.publisher);
    this.deps.changed(item.botId, [id]);
    return { item: next, probation };
  }

  // Reads ---------------------------------------------------------------------

  overview(botId?: string) {
    const target = botId ?? this.deps.defaultBot();
    if (!target) return { botId: null, items: [], held: [], snoozed: [], doneToday: 0 };
    this.sweep();
    const open = this.deps.store.list(target, ["new"]);
    const items: FeedItem[] = [];
    const held = new Map<string, { publisher: FeedItem["publisher"]; items: FeedItem[] }>();
    for (const item of open) {
      if (!this.deps.store.onProbation(target, item.publisher)) { items.push(item); continue; }
      const key = `${item.publisher.type}:${item.publisher.id}`;
      const group = held.get(key) ?? { publisher: item.publisher, items: [] };
      group.items.push(item);
      held.set(key, group);
    }
    const now = this.now();
    return {
      botId: target,
      items,
      held: [...held.values()],
      snoozed: this.deps.store.list(target, ["snoozed"]),
      doneToday: this.deps.store.doneSince(target, (this.deps.startOfDay ?? localStartOfDay)(now)),
    };
  }

  // Time ----------------------------------------------------------------------

  private syncSnoozeTrigger(item: FeedItem) {
    if (item.state === "snoozed" && item.snoozeUntil) {
      this.deps.triggers.upsert({ owner: FEED_TRIGGER_OWNER, ownerId: item.id, spec: { kind: "at", at: item.snoozeUntil } });
    } else {
      this.deps.triggers.remove(FEED_TRIGGER_OWNER, item.id);
    }
  }

  /** Snoozed items due now open again (a trigger fired, or a sweep found them). */
  wake(ids?: string[]): FeedItem[] {
    const woken = this.deps.store.wake(ids);
    this.announce(woken);
    return woken;
  }

  /** Wakes snoozed items whose trigger was missed and expires items past their time. */
  sweep(): void {
    this.wake();
    this.announce(this.deps.store.expire());
  }

  private announce(items: FeedItem[]) {
    const byBot = new Map<string, string[]>();
    for (const item of items) byBot.set(item.botId, [...(byBot.get(item.botId) ?? []), item.id]);
    for (const [botId, ids] of byBot) this.deps.changed(botId, ids);
  }
}
