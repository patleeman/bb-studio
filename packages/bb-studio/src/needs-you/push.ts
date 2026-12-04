// The phone push for a new ask (src/needs-you/marks.ts): the one push a
// conversation that needs the user sends. It goes through Studio Mobile's
// `notify` as a "needs-you" push about the conversation; a tap opens the
// thread, and the lock screen offers Handled (clears the mark) and Snooze.
// Its own collapse key (one per ask) keeps it out of the conversation's reply
// window: it always goes out, held only while the user is at the desk.
// `badge` sets the app icon to how many conversations need the user across
// all their Bots (Studio Mobile counts again when it sends a push it held at
// the desk). For the agent's own mark (`quietsReply`), the reply of the turn
// running when it went out stays quiet for a few minutes: it says the same
// thing.
import { createHash } from "node:crypto";

const TITLE_MAX = 120;
const BODY_MAX = 200;
const THREAD_LINK = /^\/threads\/([^/?#]+)/u;

export type NeedsYouPushInput = {
  title: string;
  body: string;
  kind: "needs-you";
  threadId: string;
  conversationId: string;
  botId: string;
  projectId: string;
  coalesceKey: string;
  /** The ask the push is about (src/needs-you/marks.ts askRef): the lock screen's Handled sends it back. */
  askRef?: string;
  quietsReply: boolean;
  badge?: number;
};

export interface NeedsYouPushDeps {
  projectOf(threadId: string): Promise<string | null>;
  notify(input: NeedsYouPushInput): Promise<void>;
  /** How many conversations need the user across all their Bots: the app's badge. */
  needsYouCount?(): number;
  /** The Bot a conversation belongs to, when the ask didn't say. */
  botOf?(threadId: string): string | null;
  /**
   * Before a push that quiets the running turn's reply goes out: Main's
   * reply push for this conversation checks it (src/main-push.ts). Recorded
   * first, so a reply push already on its way can't slip in ahead of it.
   */
  pushing?(conversationId: string): void;
  defaultProjectId: string;
}

/** The thread an app link (`/threads/<id>`) names, or null. */
export function linkedThread(href: string | null | undefined): string | null {
  const match = href ? THREAD_LINK.exec(href) : null;
  if (!match) return null;
  try { return decodeURIComponent(match[1]!); } catch { return null; }
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

export class NeedsYouPushes {
  constructor(private readonly deps: NeedsYouPushDeps) {}

  async push(ask: { key: string; askRef?: string; title: string; body: string; botId: string | null }, conversationId: string, quietsReply = false): Promise<void> {
    const botId = ask.botId ?? this.deps.botOf?.(conversationId) ?? null;
    if (!botId) return;
    if (quietsReply) this.deps.pushing?.(conversationId);
    const projectId = (await this.deps.projectOf(conversationId).catch(() => null)) || this.deps.defaultProjectId;
    // A count that fails leaves the badge as it is; the push still goes out.
    let badge: number | undefined;
    try { badge = this.deps.needsYouCount?.(); } catch { badge = undefined; }
    await this.deps.notify({
      title: clip(ask.title, TITLE_MAX), body: clip(ask.body, BODY_MAX), kind: "needs-you",
      threadId: conversationId, conversationId, botId, projectId,
      coalesceKey: `needs-you:${createHash("sha256").update(ask.key).digest("hex").slice(0, 24)}`, ...(ask.askRef ? { askRef: ask.askRef } : {}), quietsReply, ...(badge !== undefined ? { badge } : {}),
    });
  }
}
