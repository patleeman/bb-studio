// The Feed tells the phone: a new item with priority "high" pushes once
// (FeedService calls pushNew only for a created item, never an update, a
// reopen or a snooze wake). The push goes through Studio Mobile's `notify`
// as a "needs-you" push about a Bot conversation, so the relay's at-the-desk
// hold and its one-push-per-conversation window apply; `feedItemId` lets the
// phone open the item itself.
//
// The conversation is the one the item's link names, else the conversation
// of the thread that published it (a worker's: the conversation that started
// it), else the Bot's Main.
import type { FeedItem } from "./contract";

const TITLE_MAX = 120;
const BODY_MAX = 200;
const THREAD_LINK = /^\/threads\/([^/?#]+)/u;

export type FeedPushInput = {
  title: string;
  body: string;
  kind: "needs-you";
  threadId: string;
  conversationId: string;
  botId: string;
  projectId: string;
  feedItemId: string;
};

export interface FeedPushDeps {
  /** The Bot conversation (Main included) a thread belongs to for `botId`: itself, a worker's owner, or null. */
  conversationOf(threadId: string, botId: string): string | null;
  mainOf(botId: string): string | null;
  projectOf(threadId: string): Promise<string | null>;
  notify(input: FeedPushInput): Promise<void>;
  /** After a push: Main's own reply push stays quiet a few minutes (src/main-push.ts). */
  pushed?(botId: string): void;
  defaultProjectId: string;
  log?(message: string): void;
}

/** The thread an app link (`/threads/<id>`) names, or null. */
export function linkedThread(href: string | null | undefined): string | null {
  const match = href ? THREAD_LINK.exec(href) : null;
  if (!match) return null;
  try { return decodeURIComponent(match[1]!); } catch { return null; }
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

export class FeedPushes {
  constructor(private readonly deps: FeedPushDeps) {}

  /** The conversation a pushed item is about, or null when its Bot has none. */
  conversationFor(item: FeedItem, threadId: string | null): string | null {
    for (const candidate of [linkedThread(item.link?.href), threadId]) {
      const conversation = candidate ? this.deps.conversationOf(candidate, item.botId) : null;
      if (conversation) return conversation;
    }
    return this.deps.mainOf(item.botId);
  }

  async push(item: FeedItem, threadId: string | null): Promise<boolean> {
    const conversationId = this.conversationFor(item, threadId);
    if (!conversationId) { this.deps.log?.(`Feed push for ${item.id}: its Bot has no conversation to open.`); return false; }
    const projectId = (await this.deps.projectOf(conversationId).catch(() => null)) || this.deps.defaultProjectId;
    await this.deps.notify({
      title: clip(item.title, TITLE_MAX), body: clip(item.summary, BODY_MAX), kind: "needs-you",
      threadId: conversationId, conversationId, botId: item.botId, projectId, feedItemId: item.id,
    });
    this.deps.pushed?.(item.botId);
    return true;
  }
}
