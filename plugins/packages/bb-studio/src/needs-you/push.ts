// The phone push for a new Needs you item (src/needs-you/publisher.ts). Only
// that publisher pushes: no other Feed item does, whatever its priority. It
// goes through Studio Mobile's `notify` as a "needs-you" push about the
// item's conversation. Its own collapse key (one per item) keeps it out of the
// conversation's reply window: it always goes out, held only while the user
// is at the desk. `feedItemId` lets the phone open the item itself (and gives
// the push Handled and Snooze), and `badge` sets the app icon to how many
// items need the user across all their Bots (Studio Mobile counts again when
// it sends a push it held at the desk). For the agent's own mark (`quietsReply`), the reply of the turn running when it
// went out stays quiet for a few minutes: it says the same thing.
import type { FeedItem } from "../feed/contract";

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
  feedItemId: string;
  coalesceKey: string;
  quietsReply: boolean;
  badge?: number;
};

export interface NeedsYouPushDeps {
  projectOf(threadId: string): Promise<string | null>;
  notify(input: NeedsYouPushInput): Promise<void>;
  /** How many items need the user across all their Bots: the app's badge. */
  needsYouCount?(): number;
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

  async push(item: FeedItem, conversationId: string, quietsReply = false): Promise<void> {
    if (quietsReply) this.deps.pushing?.(conversationId);
    const projectId = (await this.deps.projectOf(conversationId).catch(() => null)) || this.deps.defaultProjectId;
    // A count that fails leaves the badge as it is; the push still goes out.
    let badge: number | undefined;
    try { badge = this.deps.needsYouCount?.(); } catch { badge = undefined; }
    await this.deps.notify({
      title: clip(item.title, TITLE_MAX), body: clip(item.summary, BODY_MAX), kind: "needs-you",
      threadId: conversationId, conversationId, botId: item.botId, projectId, feedItemId: item.id,
      coalesceKey: `needs-you:${item.id}`, quietsReply, ...(badge !== undefined ? { badge } : {}),
    });
  }
}
