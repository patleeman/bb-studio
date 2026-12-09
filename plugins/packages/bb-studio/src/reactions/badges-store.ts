// Persistent emoji reactions on thread messages (Dots-style tapbacks).
// Both the user ("user") and bots/agents ("bot" or a botId) can attach emoji
// badges to any message without sending an extra chat message.
import type Database from "better-sqlite3";
import type { MessageReactionBadge } from "./contract";

export const USER_REACTION_ACTOR = "user";
export const DEFAULT_BOT_REACTION_ACTOR = "bot";
export const MAX_REACTION_EMOJI_LENGTH = 32;

interface ReactionRow {
  message_id: string;
  actor: string;
  emoji: string;
  created_at: number;
}

export function normalizeReactionEmoji(raw: string): string {
  const emoji = raw.trim();
  if (!emoji) throw new Error("Emoji cannot be empty.");
  if (emoji.length > MAX_REACTION_EMOJI_LENGTH) {
    throw new Error(`Emoji must be at most ${MAX_REACTION_EMOJI_LENGTH} characters.`);
  }
  return emoji;
}

function normalizeId(raw: string, label: string): string {
  const value = raw.trim();
  if (!value) throw new Error(`${label} cannot be empty.`);
  return value;
}

function groupMessageRows(rows: readonly Pick<ReactionRow, "actor" | "emoji">[]): MessageReactionBadge[] {
  const byEmoji = new Map<string, string[]>();
  for (const row of rows) {
    let actors = byEmoji.get(row.emoji);
    if (!actors) {
      actors = [];
      byEmoji.set(row.emoji, actors);
    }
    if (!actors.includes(row.actor)) actors.push(row.actor);
  }
  const out: MessageReactionBadge[] = [];
  for (const [emoji, actors] of byEmoji) {
    out.push({
      emoji,
      count: actors.length,
      actors,
      userReacted: actors.includes(USER_REACTION_ACTOR),
    });
  }
  return out;
}

export class MessageReactionStore {
  constructor(
    private readonly db: Database.Database,
    private readonly now: () => number = Date.now,
  ) {}

  /** Grouped reactions for every reacted message in a thread, keyed by messageId. */
  listForThread(threadId: string): Record<string, MessageReactionBadge[]> {
    const cleanThreadId = normalizeId(threadId, "threadId");
    const rows = this.db
      .prepare(
        "SELECT message_id, actor, emoji, created_at FROM message_reactions WHERE thread_id = ? ORDER BY created_at ASC, emoji ASC, actor ASC",
      )
      .all(cleanThreadId) as ReactionRow[];
    const byMessage = new Map<string, ReactionRow[]>();
    for (const row of rows) {
      let list = byMessage.get(row.message_id);
      if (!list) {
        list = [];
        byMessage.set(row.message_id, list);
      }
      list.push(row);
    }
    const result: Record<string, MessageReactionBadge[]> = {};
    for (const [messageId, list] of byMessage) {
      result[messageId] = groupMessageRows(list);
    }
    return result;
  }

  /** Grouped reactions for a single message. */
  listForMessage(threadId: string, messageId: string): MessageReactionBadge[] {
    const cleanThreadId = normalizeId(threadId, "threadId");
    const cleanMessageId = normalizeId(messageId, "messageId");
    const rows = this.db
      .prepare(
        "SELECT actor, emoji FROM message_reactions WHERE thread_id = ? AND message_id = ? ORDER BY created_at ASC, emoji ASC, actor ASC",
      )
      .all(cleanThreadId, cleanMessageId) as Pick<ReactionRow, "actor" | "emoji">[];
    return groupMessageRows(rows);
  }

  /** Toggle an actor's emoji on a message (delete if present, insert if absent). */
  toggle(input: {
    threadId: string;
    messageId: string;
    actor: string;
    emoji: string;
  }): { added: boolean; reactions: MessageReactionBadge[] } {
    const threadId = normalizeId(input.threadId, "threadId");
    const messageId = normalizeId(input.messageId, "messageId");
    const actor = normalizeId(input.actor, "actor");
    const emoji = normalizeReactionEmoji(input.emoji);

    const removed = this.db
      .prepare("DELETE FROM message_reactions WHERE thread_id = ? AND message_id = ? AND actor = ? AND emoji = ?")
      .run(threadId, messageId, actor, emoji);

    let added = false;
    if (removed.changes === 0) {
      this.db
        .prepare("INSERT OR IGNORE INTO message_reactions (thread_id, message_id, actor, emoji, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(threadId, messageId, actor, emoji, this.now());
      added = true;
    }

    return {
      added,
      reactions: this.listForMessage(threadId, messageId),
    };
  }

  /** Idempotent add (default) or remove (`remove: true`) for an actor's emoji on a message. */
  set(input: {
    threadId: string;
    messageId: string;
    actor: string;
    emoji: string;
    remove?: boolean;
  }): { changed: boolean; reactions: MessageReactionBadge[] } {
    const threadId = normalizeId(input.threadId, "threadId");
    const messageId = normalizeId(input.messageId, "messageId");
    const actor = normalizeId(input.actor, "actor");
    const emoji = normalizeReactionEmoji(input.emoji);

    let changed = false;
    if (input.remove) {
      const result = this.db
        .prepare("DELETE FROM message_reactions WHERE thread_id = ? AND message_id = ? AND actor = ? AND emoji = ?")
        .run(threadId, messageId, actor, emoji);
      changed = result.changes > 0;
    } else {
      const result = this.db
        .prepare("INSERT OR IGNORE INTO message_reactions (thread_id, message_id, actor, emoji, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(threadId, messageId, actor, emoji, this.now());
      changed = result.changes > 0;
    }

    return {
      changed,
      reactions: this.listForMessage(threadId, messageId),
    };
  }
}
