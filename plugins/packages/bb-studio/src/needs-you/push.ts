// The phone push for a new Needs you item (src/needs-you/publisher.ts). Only
// that publisher pushes: no other Feed item does, whatever its priority. It
// goes through Studio Mobile's `notify` as a "needs-you" push about the
// item's conversation, so the relay's at-the-desk hold and its
// one-push-per-conversation window apply, and the relay keeps the
// conversation's reply pushes quiet for a few minutes after it;
// `feedItemId` lets the phone open the item itself.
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
};

export interface NeedsYouPushDeps {
  projectOf(threadId: string): Promise<string | null>;
  notify(input: NeedsYouPushInput): Promise<void>;
  /**
   * Before the push goes out: Main's reply push for this conversation stays
   * quiet for a few minutes (src/main-push.ts). Recorded first, so a reply
   * push already on its way can't slip in ahead of it.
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

  async push(item: FeedItem, conversationId: string): Promise<void> {
    this.deps.pushing?.(conversationId);
    const projectId = (await this.deps.projectOf(conversationId).catch(() => null)) || this.deps.defaultProjectId;
    await this.deps.notify({
      title: clip(item.title, TITLE_MAX), body: clip(item.summary, BODY_MAX), kind: "needs-you",
      threadId: conversationId, conversationId, botId: item.botId, projectId, feedItemId: item.id,
    });
  }
}
