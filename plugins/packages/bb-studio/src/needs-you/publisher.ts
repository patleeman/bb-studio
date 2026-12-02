// "Needs you": Studio's own feed publisher for what waits on the user in a
// Bot's threads, and the only thing in Studio that pushes a Feed item to the
// phone. One Feed item per open ask:
//
// - a pending BB question or approval in one of the threads the Bot owns
//   (Main, a conversation, a worker, a runner or a thread one started that
//   raised a mark), read from BB on each check;
// - a conversation's mark (bot_needs_you_flags): the agent's bot_needs_you or
//   the user's own mark, each its own item (a mark a waiting thread raised is
//   that thread's pending interaction, listed once, above);
// - an area's open item that needs the user.
//
// Each check reads the open asks, publishes an item for each new one and
// resolves the items whose ask is gone (answered, cleared, the area moved
// on): the Feed closes them by itself. When any source can't be read, the
// check publishes and resolves nothing, and a BB ask closes only when its
// thread was read and the interaction is gone. A closed key never comes back; a new
// raise has a new key.
//
// An item's one finish is Handled: it clears the mark or tells the area's
// thread, and stands in Done's place (Done, its key and swipe, run it; Done
// from an older client does the same through the close callback). Won't do
// does that too, saying the user won't do it, with their reason. An ask pushes once, when its item is new, and only
// when nothing else tells the phone: `pushTo` names the conversation the push
// is about, or is null (BB pushes a visible thread's ask, Studio a worker's
// approval, the user raised it themselves, or the thread is muted).
//
// The first check after the switch from Strands publishes quietly: what is
// open then was already pushed.
import { createHash } from "node:crypto";
import type { FeedCallbackInput, FeedItem, FeedPublishSpec } from "../feed/contract";
import { dataBlock } from "../feed/service";
import type { AskRead } from "./asks";
import { linkedThread } from "./push";

export const NEEDS_YOU_PUBLISHER = "studio-needs-you";
export const NEEDS_YOU_TITLE = "Needs you";
export const NEEDS_YOU_CALLBACK = "needs-you.act";
export const NEEDS_YOU_SEEDED_KEY = "needs-you.seeded";
export const NEEDS_YOU_DELAY_MS = 1_000;
export const NEEDS_YOU_EVERY_MS = 3 * 60_000;
export const HANDLED_ACTION = "handled";

export type NeedsYouAsk =
  /** One raiser's mark on a conversation ("bot" or "user"); `at` is when it was first raised (it stays while the mark is set). */
  | { kind: "flag"; botId: string; threadId: string; source: string; conversation: string; reason: string; at: number; pushTo: string | null }
  /** A pending BB question or approval in `threadId` (Main, a conversation or a worker). */
  | { kind: "ask"; botId: string; threadId: string; interactionId: string; title: string; label: string; pushTo: string | null }
  | { kind: "area"; botId: string | null; threadId: string; area: string; item: string; ref: string; at: number; pushTo: string | null };

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

export function askKey(ask: NeedsYouAsk): string {
  if (ask.kind === "flag") return `flag:${ask.threadId}:${ask.source}:${ask.at}`;
  if (ask.kind === "ask") return `ask:${ask.threadId}:${ask.interactionId}`;
  return `area:${hash(ask.ref)}:${ask.at}`;
}

export function askSpec(ask: NeedsYouAsk): FeedPublishSpec {
  const link = { label: ask.kind === "ask" ? "Open thread" : "Open conversation", href: `/threads/${encodeURIComponent(ask.threadId)}` };
  const primary = { id: HANDLED_ACTION, label: "Handled", finishes: true };
  const priority = ask.pushTo ? "high" as const : "normal" as const;
  if (ask.kind === "flag") {
    return {
      key: askKey(ask), kind: "task", title: ask.conversation, summary: ask.reason, reason: "Waiting on you in this conversation",
      payload: { text: ask.reason, notes: `In ${ask.conversation}` }, primary, link, priority, notifyOnClose: true,
    };
  }
  if (ask.kind === "ask") {
    return {
      key: askKey(ask), kind: "task", title: ask.title, summary: ask.label, reason: "A question or approval waits on you",
      payload: { text: ask.label, notes: `In ${ask.title}` }, primary, link, priority, notifyOnClose: true,
    };
  }
  return {
    key: askKey(ask), kind: "task", title: ask.area, summary: ask.item, reason: `An open item of ${ask.area} that needs you`,
    payload: { text: ask.item, notes: `From ${ask.area}` }, primary, link, priority, notifyOnClose: true,
  };
}

/** What publishing did: the Feed's answer, or "off" when the user turned this publisher off (nothing to do, nothing to log). */
export type Published = { status: "created" | "updated" | "reopened" | "closed"; item: FeedItem } | { status: "capped" | "off" };

export interface NeedsYouDeps {
  /**
   * Every open ask now (src/needs-you/asks.ts), reading too the threads of
   * open ask items; null when any source couldn't be read (nothing is
   * published or resolved then).
   */
  asks(open: { threadId: string; botId: string }[]): Promise<AskRead | null>;
  publish(spec: FeedPublishSpec, botId: string | null): Promise<Published>;
  /**
   * The phone push for a new item, about `conversationId` (src/needs-you/push.ts).
   * `quietsReply`: the agent's own mark, so the reply of the turn it was raised in says nothing new.
   */
  push(item: FeedItem, conversationId: string, quietsReply: boolean): Promise<void>;
  /** This publisher's open items, every Bot. */
  open(): FeedItem[];
  resolve(item: FeedItem, ok: boolean, note: string): void;
  /** Clears one raiser's mark on a conversation if it is still the one raised at `at`. */
  clearFlag(threadId: string, source: string, at: number): void;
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
    const openAsks = this.deps.open().flatMap((item) => {
      const [kind, threadId] = item.key.split(":");
      return kind === "ask" && threadId ? [{ threadId, botId: item.botId }] : [];
    });
    const read = await this.deps.asks(openAsks);
    if (this.disposed || !read) return;
    const quiet = !(await this.deps.seeded());
    const keys = new Set<string>(read.keep);
    for (const ask of read.asks) {
      if (this.disposed) return;
      const spec = askSpec(ask);
      keys.add(spec.key);
      const published = await this.deps.publish(spec, ask.botId).catch((error: unknown) => {
        this.deps.log?.(`Needs you: publishing ${spec.key} failed: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      });
      // One push, when the item is new; an update (a new reason) never pushes again.
      if (quiet || !ask.pushTo || published?.status !== "created") continue;
      await this.deps.push(published.item, ask.pushTo, ask.kind === "flag").catch((error: unknown) => this.deps.log?.(`Needs you: the push for ${spec.key} failed: ${error instanceof Error ? error.message : String(error)}`));
    }
    if (quiet) await this.deps.markSeeded();
    for (const item of this.deps.open()) {
      if (keys.has(item.key)) continue;
      // A BB ask closes only once its thread was read and the interaction is gone.
      const [kind, threadId] = item.key.split(":");
      if (kind === "ask" && (!threadId || !read.checked.has(threadId))) continue;
      this.deps.resolve(item, true, "Answered");
    }
  }

  /**
   * The user finished an item. Handled (an action): its work, then the item
   * resolves. Done or Won't do in the feed (the close callback, the item
   * already closed): the same work, nothing to resolve.
   */
  async act(input: FeedCallbackInput, item: FeedItem | null): Promise<void> {
    if (!item) return;
    if (input.actionId === HANDLED_ACTION) {
      try {
        await this.finish(item, null);
        this.deps.resolve(item, true, "Handled");
      } catch (error) {
        this.deps.resolve(item, false, error instanceof Error ? error.message.slice(0, 300) : "Couldn't mark it handled.");
      }
      return;
    }
    const how = input.actionId === "closed" ? input.closed?.how : undefined;
    if (how !== "done" && how !== "wont_do") return;
    try {
      await this.finish(item, how === "wont_do" ? { reason: input.closed?.reason ?? null } : null);
    } catch (error) {
      this.deps.log?.(`Needs you: finishing ${item.key} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Handled (`wontDo` null) or Won't do: a mark is cleared, and the agent
   * that raised it hears a Won't do; an area's thread hears either, to update
   * the area. A BB question or approval stays in its thread; only the item closes.
   */
  private async finish(item: FeedItem, wontDo: { reason: string | null } | null): Promise<void> {
    const threadId = linkedThread(item.link?.href);
    const [kind, , source, at] = item.key.split(":");
    const text = JSON.stringify(typeof item.payload.text === "string" ? item.payload.text : item.summary);
    const reason = wontDo?.reason ? dataBlock("reason", "the user's reason", { reason: wontDo.reason }) : [];
    if (kind === "flag" && threadId && source) {
      this.deps.clearFlag(threadId, source, Number(at));
      if (wontDo && source === "bot") {
        await this.deps.tell(threadId, [`[bb feed] The user won't do what you marked as needing them here: ${text}. Their mark is cleared; don't raise it again.`, ...reason].join("\n"));
      }
    } else if (kind === "area" && threadId) {
      await this.deps.tell(threadId, wontDo
        ? [`[bb feed] The user won't do this open item of ${item.title}: ${text}. Close it in the area as won't do and don't raise it again.`, ...reason].join("\n")
        : `[bb feed] The user marked this open item of ${item.title} handled: ${text}. Update the area to match.`);
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
