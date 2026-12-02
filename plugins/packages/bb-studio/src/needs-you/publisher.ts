// "Needs you": Studio's own feed publisher for what waits on the user in a
// Bot's conversations. One Feed item per open ask:
//
// - a conversation's flag (bot_threads.needs_you_*): the agent's
//   bot_needs_you, the user's own mark, or Studio's nudge when a thread the
//   Bot owns waits on an answer (a BB question or approval);
// - an area's open item that needs the user, in the conversation the area
//   reports into.
//
// Each check reads the open asks, publishes an item for each new one and
// resolves the items whose ask is gone (the user replied, the worker stopped
// waiting, the agent cleared it, the area moved on): the Feed closes them by
// itself. A closed key never comes back; a new raise has a new time, so a new
// key. An item is "high" (the Feed pushes it once, src/feed/push.ts) unless
// the phone already hears of it otherwise: BB pushes a visible thread's own
// question or approval, Studio pushes a worker's approval, the user raised
// the flag themselves, or the conversation is muted. Those stay "normal".
//
// The first check after the switch from Strands publishes quietly: what is
// open then was already pushed.
import { createHash } from "node:crypto";
import type { FeedCallbackInput, FeedItem, FeedPublishSpec } from "../feed/contract";
import { linkedThread } from "../feed/push";

export const NEEDS_YOU_PUBLISHER = "studio-needs-you";
export const NEEDS_YOU_TITLE = "Needs you";
export const NEEDS_YOU_CALLBACK = "needs-you.act";
export const NEEDS_YOU_SEEDED_KEY = "needs-you.seeded";
export const NEEDS_YOU_DELAY_MS = 1_000;
export const NEEDS_YOU_EVERY_MS = 3 * 60_000;
export const HANDLED_ACTION = "handled";

export type NeedsYouAsk =
  | { kind: "flag"; botId: string; threadId: string; conversation: string; reason: string; at: number; push: boolean }
  | { kind: "area"; botId: string | null; threadId: string; area: string; item: string; ref: string; at: number };

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

export function askKey(ask: NeedsYouAsk): string {
  return ask.kind === "flag" ? `flag:${ask.threadId}:${ask.at}` : `area:${hash(ask.ref)}:${ask.at}`;
}

export function askSpec(ask: NeedsYouAsk): FeedPublishSpec {
  const link = { label: "Open conversation", href: `/threads/${encodeURIComponent(ask.threadId)}` };
  const primary = { id: HANDLED_ACTION, label: "Handled" };
  if (ask.kind === "flag") {
    return {
      key: askKey(ask), kind: "task", title: ask.conversation, summary: ask.reason, reason: "Waiting on you in this conversation",
      payload: { text: ask.reason, notes: `In ${ask.conversation}` }, primary, link, priority: ask.push ? "high" : "normal",
    };
  }
  return {
    key: askKey(ask), kind: "task", title: ask.area, summary: ask.item, reason: `An open item of ${ask.area} that needs you`,
    payload: { text: ask.item, notes: `From ${ask.area}` }, primary, link, priority: "high",
  };
}

export type PublishStatus = "created" | "updated" | "reopened" | "closed" | "capped";

export interface NeedsYouDeps {
  /** Every open ask now; null when they couldn't all be read (nothing resolves then). */
  asks(): Promise<NeedsYouAsk[] | null>;
  publish(spec: FeedPublishSpec, botId: string | null, quiet: boolean): Promise<PublishStatus>;
  /** This publisher's open items, every Bot. */
  open(): FeedItem[];
  resolve(item: FeedItem, ok: boolean, note: string): void;
  /** Clears a conversation's flag if it is still the one raised at `at`. */
  clearFlag(threadId: string, at: number): void;
  /** Tells the thread an area reports into that the user handled one of its items. */
  tell(threadId: string, text: string): Promise<void>;
  seeded(): Promise<boolean>;
  markSeeded(): Promise<void>;
  log?(message: string): void;
  delayMs?: number;
}

export class NeedsYouFeed {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private disposed = false;

  constructor(private readonly deps: NeedsYouDeps) {}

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

  private async run(): Promise<void> {
    const asks = await this.deps.asks();
    if (this.disposed || !asks) return;
    const quiet = !(await this.deps.seeded());
    const keys = new Set<string>();
    for (const ask of asks) {
      if (this.disposed) return;
      const spec = askSpec(ask);
      keys.add(spec.key);
      await this.deps.publish(spec, ask.botId, quiet).catch((error: unknown) => this.deps.log?.(`Needs you: publishing ${spec.key} failed: ${error instanceof Error ? error.message : String(error)}`));
    }
    if (quiet) await this.deps.markSeeded();
    for (const item of this.deps.open()) {
      if (!keys.has(item.key)) this.deps.resolve(item, true, "Answered");
    }
  }

  /** The user acted on an item: Handled clears the flag, or tells the area's thread. */
  async act(input: FeedCallbackInput, item: FeedItem | null): Promise<void> {
    if (!item || input.actionId !== HANDLED_ACTION) return;
    const threadId = linkedThread(item.link?.href);
    const [kind, , at] = item.key.split(":");
    try {
      if (kind === "flag" && threadId) this.deps.clearFlag(threadId, Number(at));
      else if (kind === "area" && threadId) {
        const text = typeof item.payload.text === "string" ? item.payload.text : item.summary;
        await this.deps.tell(threadId, `[bb feed] The user marked this open item of ${item.title} handled: ${JSON.stringify(text)}. Update the area to match.`);
      }
      this.deps.resolve(item, true, "Handled");
    } catch (error) {
      this.deps.resolve(item, false, error instanceof Error ? error.message.slice(0, 300) : "Couldn't mark it handled.");
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
