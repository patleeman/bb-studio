// "Needs you": what waits on the user in a Bot's threads, shown as a mark on
// the conversation it belongs to (src/bot/threads.ts setNeedsYou). The
// sidebar and the phone's Conversations tab show the mark on the row, the app
// badge counts the conversations, and each ask pushes the phone once. Nothing
// about it goes to the feed: the feed is for information.
//
// The asks (src/needs-you/asks.ts):
// - a conversation's own mark (bot_needs_you_flags): the agent's
//   bot_needs_you or the user's own mark; it is the mark already;
// - a pending BB question or approval in one of the threads the Bot owns
//   (Main, a conversation, a worker, a runner, or a plugin's background
//   approval, src/needs-you/plugin-asks.ts): it marks its conversation, with
//   the waiting thread as the mark's source;
// - an area's open item that needs the user: it marks the conversation the
//   area reports into (else Main), with `area:<item>` as the source.
//
// Each check reads the open asks, marks what is new, and clears the marks
// whose ask is gone (answered, the area moved on). When any source can't be
// read, the check marks and clears nothing; a waiting thread's mark clears
// only once its thread was read. The user's reply clears the agent's and
// their own mark (repliedSince); the agent clears its own with
// bot_needs_you(null).
//
// One push per ask, when it is first seen, and only when nothing else tells
// the phone: `pushTo` names the conversation the push is about, or is null
// (BB pushes a visible thread's ask, Studio a worker's approval, the user
// raised it themselves, or the thread is muted). Handled (the lock screen's,
// the desktop's row and header) clears the conversation's marks (a waiting
// question's or an area's is set aside while that ask stays open). The area
// items it handles are only those the user saw: on the lock screen the one
// its push was about (`askRef`), at the desk those marked when they acted
// (one a check finds new then stays marked). Each closes its task, as the
// user, when the task is theirs and tied to the area, and stays off the
// area's open list while the area lists it (src/areas/areas.ts handleItem);
// the thread that keeps the area (a runner's own) hears of it. There is no
// un-handle: a task the user closed stays closed (an agent can't reopen it),
// and an item the area drops and lists again shows again.
// needsYou.itemHandled does the same for the items behind one task, by its id. Snooze
// takes the conversation out of the badge and the sidebar until its time,
// then pushes again if it still needs the user; a new ask there ends it
// early. What the user set aside or snoozed is the conversation's hold
// (`hold`), which the sidebar reads so BB's waiting question doesn't mark the
// row again.
//
// The first check after the move from the feed (or on a fresh install) is
// quiet: what is open then was already pushed.
import { createHash } from "node:crypto";
import type { AreaTaskClose } from "../areas/contract";
import type { AskRead } from "./asks";
import { AREA_SOURCE } from "./asks";

export const NEEDS_YOU_STATE_KEY = "needs-you.marks";
export const NEEDS_YOU_DELAY_MS = 1_000;
export const NEEDS_YOU_EVERY_MS = 3 * 60_000;
/** How long the pushed and set-aside keys of asks that are gone are kept: a late read can't push them again. */
export const NEEDS_YOU_FORGET_MS = 7 * 24 * 60 * 60_000;
const REASON_MAX = 200;
/** How long after a snooze's time its check runs, and the longest setTimeout wait. */
const SNOOZE_END_SLACK_MS = 25;
const MAX_TIMER_MS = 2 ** 31 - 1;

export type NeedsYouAsk =
  /** One raiser's mark on a conversation ("bot" or "user"); `at` is when it was first raised (it stays while the mark is set). */
  | { kind: "flag"; botId: string; threadId: string; source: string; conversation: string; reason: string; at: number; pushTo: string | null }
  /**
   * A pending BB question or approval in `threadId` (Main, a conversation or a
   * worker); `conversation` is the one it marks. `ref`: a plugin ask's own id
   * (src/needs-you/plugin-asks.ts), kept when its form opens again.
   */
  | { kind: "ask"; botId: string; threadId: string; conversation: string | null; interactionId: string; ref?: string; title: string; label: string; pushTo: string | null }
  /**
   * An area's open item. `areaId`, `taskId`: the area and the task behind the
   * item, which Handled closes; `tellThread`: the thread that keeps the area
   * (a runner's own), told when the user handles it (else `threadId`).
   */
  | { kind: "area"; botId: string | null; threadId: string; conversation: string | null; area: string; item: string; ref: string; at: number; pushTo: string | null; areaId?: string; taskId?: string | null; tellThread?: string };

type AreaItemAsk = Extract<NeedsYouAsk, { kind: "area" }>;

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

export function askKey(ask: NeedsYouAsk): string {
  if (ask.kind === "flag") return `flag:${ask.threadId}:${ask.source}:${ask.at}`;
  // A plugin ask is keyed on its own id: its form opened again (a restart, a stopped thread) never pushes again.
  if (ask.kind === "ask") return ask.ref ? `plugin-ask:${ask.ref}` : `ask:${ask.threadId}:${ask.interactionId}`;
  return `area:${hash(ask.ref)}:${ask.at}`;
}

/** The conversation an ask marks, the mark's source and its reason; null for none (no conversation, or the mark itself). */
export function askMark(ask: NeedsYouAsk): { conversation: string; source: string; reason: string } | null {
  if (ask.kind === "flag") return null;
  if (!ask.conversation) return null;
  if (ask.kind === "ask") return { conversation: ask.conversation, source: ask.threadId, reason: clip(ask.label, REASON_MAX) };
  return { conversation: ask.conversation, source: `${AREA_SOURCE}${hash(ask.ref)}`, reason: clip(`${ask.area}: ${ask.item}`, REASON_MAX) };
}

/** The id a needs-you push carries for its ask (the same for its snoozed push): the lock screen's Handled sends it back. */
export const askRef = (ask: NeedsYouAsk): string => createHash("sha256").update(askKey(ask)).digest("hex").slice(0, 24);

/** What a push says: a title and a line. */
export function askPush(ask: NeedsYouAsk): { title: string; body: string } {
  if (ask.kind === "flag") return { title: ask.conversation, body: ask.reason };
  if (ask.kind === "ask") return { title: ask.title, body: ask.label };
  return { title: ask.area, body: ask.item };
}

/** What Needs you remembers between checks (plugin kv). */
export type MarksState = {
  /** Ask keys already pushed (or seen in a quiet check), with when they were last seen open. */
  pushed: Record<string, number>;
  /** Ask keys the user set aside with Handled, with when they were last seen open. */
  aside: Record<string, number>;
  /** Conversations snoozed until this time: out of the badge and the sidebar, pushed again then (Snooze). */
  snoozed: Record<string, number>;
};

export const emptyState = (): MarksState => ({ pushed: {}, aside: {}, snoozed: {} });

export type NeedsYouMark = { threadId: string; source: string; reason: string; at: number };

/**
 * Why a conversation shows no mark although something there may still wait:
 * "aside", the user marked its own waiting question handled (it stays in the
 * thread); "snoozed", until `until`.
 */
export type NeedsYouHold = { kind: "aside" } | { kind: "snoozed"; until: number };

export interface NeedsYouDeps {
  /** Every open ask now (src/needs-you/asks.ts); null when any source couldn't be read (nothing is marked or cleared then). */
  asks(): Promise<AskRead | null>;
  /** Every mark on the Bots' conversations. */
  marks(): NeedsYouMark[];
  /** Sets (`reason`) or clears (null) one source's mark on a conversation; `source` null clears the agent's and the user's. */
  setMark(conversationId: string, reason: string | null, source: string | null): void;
  /** Whether this is a live (listed, not archived) conversation. */
  live(conversationId: string): boolean;
  /** Pushes the phone once about `conversationId` (src/needs-you/push.ts); `quietsReply`: the agent's own mark. */
  push(push: { key: string; askRef: string; title: string; body: string; botId: string | null }, conversationId: string, quietsReply: boolean): Promise<void>;
  /** Tells the thread an area reports into that the user handled one of its items. */
  tell(threadId: string, text: string): Promise<void>;
  /**
   * Handled on one area item (src/areas/areas.ts handleItem): what happened to
   * its task (null: it has none), or null when the item isn't open now or the
   * areas can't be read.
   */
  handleAreaItem?(item: { areaId: string; title: string; taskId: string | null }): { task: AreaTaskClose | null } | null;
  /** Handled on the area items behind one task (src/areas/areas.ts handleTask); null when the areas can't be read. */
  handleAreaTask?(taskId: string): { task: AreaTaskClose; items: { areaId: string; title: string }[] } | null;
  load(): Promise<MarksState | null>;
  save(state: MarksState): Promise<void>;
  /** False until the first check has run on this install (or after the move from the feed): that check is quiet. */
  seeded(): Promise<boolean>;
  markSeeded(): Promise<void>;
  /** The conversations held now (set aside or snoozed), after every check, Handled and Snooze. */
  hold?(holds: ReadonlyMap<string, NeedsYouHold>): void;
  log?(message: string): void;
  now?(): number;
  delayMs?: number;
}

export class NeedsYouMarks {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private disposed = false;
  /** The asks the last check read, for Handled and Snooze. */
  private lastAsks: NeedsYouAsk[] = [];
  /** The conversations set aside or snoozed (syncHolds). */
  private holds = new Map<string, NeedsYouHold>();
  /** Runs a check when the soonest snooze ends (armSnoozeEnd). */
  private snoozeEnd: { timer: ReturnType<typeof setTimeout>; at: number } | null = null;

  constructor(private readonly deps: NeedsYouDeps) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  /** Something may have raised or cleared an ask: check soon. */
  poke(): void {
    if (this.disposed || this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; void this.check(); }, this.deps.delayMs ?? NEEDS_YOU_DELAY_MS);
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** One check now; one asked for while it runs follows it. */
  async check(): Promise<void> {
    if (this.disposed) return;
    if (this.running) { this.again = true; return this.running; }
    this.running = this.run().catch((error: unknown) => {
      if (!this.disposed) this.deps.log?.(`Needs you: ${error instanceof Error ? error.message : String(error)}`);
    }).finally(() => { this.running = null; });
    await this.running;
    if (this.again && !this.disposed) { this.again = false; await this.check(); }
  }

  /** How many conversations need the user, across all their Bots: the app badge. A snoozed one doesn't count until its time. */
  count(): number {
    return new Set(this.deps.marks().map((mark) => mark.threadId).filter((threadId) => this.deps.live(threadId) && !this.snoozed(threadId))).size;
  }

  /** Whether a conversation needs the user now (a snoozed one doesn't until its time). */
  needs(conversationId: string): boolean {
    return this.marked(conversationId) && !this.snoozed(conversationId);
  }

  private marked(conversationId: string): boolean {
    return this.deps.live(conversationId) && this.deps.marks().some((mark) => mark.threadId === conversationId);
  }

  private snoozed(conversationId: string): boolean {
    const hold = this.holds.get(conversationId);
    return hold?.kind === "snoozed" && hold.until > this.now();
  }

  /**
   * The conversations held now: snoozed until a later time, or whose own
   * waiting question the user set aside (the question stays in the thread,
   * so BB still says it waits). Told through `hold` when it changes.
   */
  private syncHolds(state: MarksState): void {
    const now = this.now();
    const next = new Map<string, NeedsYouHold>();
    for (const ask of this.lastAsks) {
      if (ask.kind === "ask" && ask.conversation === ask.threadId && askKey(ask) in state.aside) next.set(ask.threadId, { kind: "aside" });
    }
    for (const [conversation, until] of Object.entries(state.snoozed)) if (until > now) next.set(conversation, { kind: "snoozed", until });
    const same = next.size === this.holds.size && [...next].every(([id, hold]) => JSON.stringify(this.holds.get(id)) === JSON.stringify(hold));
    this.holds = next;
    if (!same) this.deps.hold?.(next);
    this.armSnoozeEnd(state);
  }

  /**
   * A check runs when the soonest snooze ends, so the conversation shows
   * and pushes again then, not on the next periodic check. Armed again
   * whenever the snoozes change (every syncHolds).
   */
  private armSnoozeEnd(state: MarksState): void {
    const now = this.now();
    const soonest = Math.min(...Object.values(state.snoozed).filter((until) => until > now));
    const at = Number.isFinite(soonest) ? soonest : null;
    if (this.snoozeEnd?.at === at) return;
    if (this.snoozeEnd) clearTimeout(this.snoozeEnd.timer);
    this.snoozeEnd = null;
    if (at === null || this.disposed) return;
    // A little after the time, so the check finds it over; setTimeout's longest wait caps it (it re-arms then).
    const timer = setTimeout(() => { this.snoozeEnd = null; void this.check(); }, Math.min(at - now + SNOOZE_END_SLACK_MS, MAX_TIMER_MS));
    (timer as { unref?: () => void }).unref?.();
    this.snoozeEnd = { timer, at };
  }

  private async state(): Promise<MarksState> {
    const saved = await this.deps.load().catch(() => null);
    return { ...emptyState(), ...(saved ?? {}) };
  }

  private async run(): Promise<void> {
    const read = await this.deps.asks();
    if (this.disposed || !read) return;
    const now = this.now();
    const state = await this.state();
    const quiet = !(await this.deps.seeded());
    this.lastAsks = read.asks;

    // Mark what each ask names, unless the user set it aside.
    const wanted = new Set<string>();
    const pair = (conversation: string, source: string) => `${conversation}\u0000${source}`;
    for (const ask of read.asks) {
      const key = askKey(ask);
      const mark = askMark(ask);
      if (key in state.aside) { state.aside[key] = now; continue; }
      if (!mark) continue;
      wanted.add(pair(mark.conversation, mark.source));
      this.deps.setMark(mark.conversation, mark.reason, mark.source);
    }
    // Clear the marks whose ask is gone: an area's at once, a waiting thread's once its thread was read.
    for (const mark of this.deps.marks()) {
      if (mark.source === "bot" || mark.source === "user" || wanted.has(pair(mark.threadId, mark.source))) continue;
      if (mark.source.startsWith(AREA_SOURCE) || read.checked.has(mark.source)) this.deps.setMark(mark.threadId, null, mark.source);
    }

    // One push per ask, when it is first seen.
    for (const ask of read.asks) {
      const key = askKey(ask);
      const seen = key in state.pushed;
      state.pushed[key] = now;
      // A new ask in a snoozed conversation ends the snooze: it shows (and pushes) at once.
      const marks = ask.kind === "flag" ? ask.threadId : askMark(ask)?.conversation;
      if (!seen && marks && marks in state.snoozed && !(key in state.aside)) delete state.snoozed[marks];
      if (seen || quiet || !ask.pushTo || key in state.aside) continue;
      await this.deps.push({ key, askRef: askRef(ask), ...askPush(ask), botId: ask.botId }, ask.pushTo, ask.kind === "flag")
        .catch((error: unknown) => this.deps.log?.(`Needs you: the push for ${key} failed: ${error instanceof Error ? error.message : String(error)}`));
    }

    // Snoozed conversations push again when their time comes, if they still need the user.
    for (const [conversation, until] of Object.entries(state.snoozed)) {
      if (until > now) continue;
      delete state.snoozed[conversation];
      const open = read.asks.filter((each) => !(askKey(each) in state.aside));
      // Its pushed ask, else its own (a visible thread's question pushes nothing when it is new, but its snooze ends with one).
      const ask = open.find((each) => each.pushTo === conversation)
        ?? open.find((each) => (each.kind === "flag" ? each.threadId : each.conversation) === conversation);
      if (!ask || !this.needs(conversation)) continue;
      await this.deps.push({ key: `${askKey(ask)}:snoozed:${until}`, askRef: askRef(ask), ...askPush(ask), botId: ask.botId }, conversation, false)
        .catch((error: unknown) => this.deps.log?.(`Needs you: the snoozed push for ${conversation} failed: ${error instanceof Error ? error.message : String(error)}`));
    }

    // Keys of asks that are gone are forgotten after a while.
    const open = new Set(read.asks.map(askKey));
    for (const bag of [state.pushed, state.aside]) {
      for (const [key, at] of Object.entries(bag)) if (!open.has(key) && now - at > NEEDS_YOU_FORGET_MS) delete bag[key];
    }
    await this.deps.save(state);
    this.syncHolds(state);
    if (quiet) await this.deps.markSeeded();
  }

  /**
   * Handled (the lock screen's on a needs-you push, the desktop's row and
   * header): the conversation's marks clear. The agent's and the user's go; a
   * waiting question's or an area's is set aside while that ask stays open
   * (its question stays in its thread). Area items are handled only as the
   * user saw them: `askRef` (the lock screen's push) names the one, and the
   * conversation's other area items stay marked; without it, those marked
   * when the user acted. An area item that a check here finds new stays
   * marked, and is neither handled nor set aside.
   */
  async handled(conversationId: string, ref?: string): Promise<boolean> {
    if (!this.deps.live(conversationId)) return false;
    const shown = new Set(this.deps.marks().filter((mark) => mark.threadId === conversationId).map((mark) => mark.source));
    await this.check();
    const state = await this.state();
    const now = this.now();
    this.deps.setMark(conversationId, null, null);
    const handled: AreaItemAsk[] = [];
    for (const ask of this.lastAsks) {
      const mark = askMark(ask);
      if (!mark || mark.conversation !== conversationId) continue;
      const key = askKey(ask);
      const pushed = ref !== undefined && askRef(ask) === ref;
      // The lock screen's Handled is about its push's item: the conversation's other area items stay marked.
      if (ask.kind === "area" && (ref !== undefined ? !pushed : !shown.has(mark.source))) continue;
      if (!(key in state.aside)) {
        state.aside[key] = now;
        this.deps.setMark(conversationId, null, mark.source);
      }
      if (ask.kind === "area" && (ref === undefined || pushed)) handled.push(ask);
    }
    delete state.snoozed[conversationId];
    await this.deps.save(state);
    this.syncHolds(state);
    if (await this.areaItemsHandled(handled.map((ask) => ({ ask, task: this.handleItem(ask) })))) this.poke();
    return true;
  }

  /**
   * Handled on the area items behind one task, named by its id
   * (needsYou.itemHandled): its task closes as the user, each item's ask is
   * set aside and its mark cleared, and the threads that keep those areas
   * hear of it. A task closed already or gone is fine (ok); one that isn't
   * the user's, isn't tied to an area listing it, or is behind no open item
   * that needs the user is refused, and nothing changes.
   */
  async itemHandled(taskId: string): Promise<{ ok: boolean; task: AreaTaskClose | null }> {
    await this.check();
    let out: ReturnType<NonNullable<NeedsYouDeps["handleAreaTask"]>> = null;
    try { out = this.deps.handleAreaTask?.(taskId) ?? null; } catch (error) {
      this.deps.log?.(`Needs you: handling task ${taskId} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!out || out.task === "refused") return { ok: false, task: out?.task ?? null };
    const items = new Set(out.items.map((item) => `${item.areaId}\u0000${item.title}`));
    const asks = this.lastAsks.filter((ask): ask is AreaItemAsk => ask.kind === "area" && ask.taskId === taskId && items.has(`${ask.areaId}\u0000${ask.item}`));
    const state = await this.state();
    const now = this.now();
    for (const ask of asks) {
      const mark = askMark(ask);
      if (!(askKey(ask) in state.aside)) state.aside[askKey(ask)] = now;
      if (mark) this.deps.setMark(mark.conversation, null, mark.source);
    }
    await this.deps.save(state);
    this.syncHolds(state);
    await this.areaItemsHandled(asks.map((ask) => ({ ask, task: out.task })));
    this.poke();
    return { ok: true, task: out.task };
  }

  /** Handles one area item where the areas are kept; null when it isn't open now, has no task, or the areas can't be read. */
  private handleItem(ask: AreaItemAsk): AreaTaskClose | null {
    if (!ask.areaId || !this.deps.handleAreaItem) return null;
    try { return this.deps.handleAreaItem({ areaId: ask.areaId, title: ask.item, taskId: ask.taskId ?? null })?.task ?? null; } catch (error) {
      this.deps.log?.(`Needs you: handling ${ask.area}'s item failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /**
   * Tells the thread that keeps each handled item's area (a runner's own,
   * else the one it reports into) that the user handled it, and what became
   * of its task; when the task closed, the threads of other areas listing it
   * hear too. Handled succeeds whatever the telling does. True when a task
   * closed.
   */
  private async areaItemsHandled(handled: { ask: AreaItemAsk; task: AreaTaskClose | null }[]): Promise<boolean> {
    const told = new Set<string>();
    const tell = async (ask: AreaItemAsk, task: AreaTaskClose | null) => {
      const threadId = ask.tellThread ?? ask.threadId;
      if (told.has(`${threadId}\u0000${ask.ref}`)) return;
      told.add(`${threadId}\u0000${ask.ref}`);
      const what = task === "closed" || task === "already-closed" ? " Its task is closed." : task === "refused" ? " Its task was left open: it isn't the user's task in this area." : "";
      await this.deps.tell(threadId, `[bb needs you] The user marked this open item of ${ask.area} handled: ${JSON.stringify(ask.item)}.${what} Update the area to match.`)
        .catch((error: unknown) => this.deps.log?.(`Needs you: telling ${threadId} failed: ${error instanceof Error ? error.message : String(error)}`));
    };
    for (const { ask, task } of handled) await tell(ask, task);
    const closed = handled.filter(({ ask, task }) => task === "closed" && ask.taskId);
    for (const { ask } of closed) {
      for (const other of this.lastAsks) if (other.kind === "area" && other.taskId === ask.taskId && other.ref !== ask.ref) await tell(other, "closed");
    }
    return closed.length > 0;
  }

  /**
   * Snooze (the lock screen's, the desktop's): the conversation leaves the
   * badge and the sidebar until `until`, then its push comes again if it
   * still needs the user. Snoozing again moves the time.
   */
  async snooze(conversationId: string, until: number): Promise<boolean> {
    if (!this.marked(conversationId)) await this.check();
    if (!this.marked(conversationId)) return false;
    const state = await this.state();
    state.snoozed[conversationId] = until;
    await this.deps.save(state);
    this.syncHolds(state);
    return true;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.snoozeEnd) clearTimeout(this.snoozeEnd.timer);
    this.snoozeEnd = null;
  }
}
