// Persistent emoji reactions on thread messages (Dots-style tapbacks).
// Both the user ("user") and bots/agents ("bot" or a botId) can attach emoji
// badges to any message without sending an extra chat message.
import type Database from "better-sqlite3";
import type { MessageReactionBadge } from "./contract";

export const USER_REACTION_ACTOR = "user";
export const DEFAULT_BOT_REACTION_ACTOR = "bot";
export const MAX_REACTION_EMOJI_LENGTH = 128;
export const MAX_REACTION_ACTOR_LENGTH = 120;

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

interface ReactionRow {
  message_id: string;
  actor: string;
  emoji: string;
  created_at: number;
}

export interface RecentUserReaction {
  messageId: string;
  emoji: string;
  createdAt: number;
}

export function normalizeReactionEmoji(raw: string): string {
  if (CONTROL_CHARS.test(raw)) {
    throw new Error("Emoji cannot contain control characters.");
  }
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

function normalizeActor(raw: string): string {
  const actor = normalizeId(raw, "actor");
  if (actor.length > MAX_REACTION_ACTOR_LENGTH) {
    throw new Error(`actor must be at most ${MAX_REACTION_ACTOR_LENGTH} characters.`);
  }
  return actor;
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

  /** Most recent reactions from the user in a thread, ordered newest-first. */
  listRecentUserReactions(threadId: string, limit = 8): RecentUserReaction[] {
    const cleanThreadId = normalizeId(threadId, "threadId");
    const safeLimit = Number.isFinite(limit) ? Math.min(50, Math.max(0, Math.floor(limit))) : 8;
    if (safeLimit === 0) return [];
    const rows = this.db
      .prepare(
        "SELECT message_id, emoji, created_at FROM message_reactions WHERE thread_id = ? AND actor = ? ORDER BY created_at DESC, emoji ASC LIMIT ?",
      )
      .all(cleanThreadId, USER_REACTION_ACTOR, safeLimit) as Pick<ReactionRow, "message_id" | "emoji" | "created_at">[];
    return rows.map((row) => ({
      messageId: row.message_id,
      emoji: row.emoji,
      createdAt: row.created_at,
    }));
  }

  /** Toggle an actor's emoji on a message atomically (delete if present, insert if absent). */
  toggle(input: {
    threadId: string;
    messageId: string;
    actor: string;
    emoji: string;
  }): { added: boolean; reactions: MessageReactionBadge[] } {
    const threadId = normalizeId(input.threadId, "threadId");
    const messageId = normalizeId(input.messageId, "messageId");
    const actor = normalizeActor(input.actor);
    const emoji = normalizeReactionEmoji(input.emoji);

    const run = this.db.transaction(() => {
      const removed = this.db
        .prepare("DELETE FROM message_reactions WHERE thread_id = ? AND message_id = ? AND actor = ? AND emoji = ?")
        .run(threadId, messageId, actor, emoji);

      let added = false;
      if (removed.changes === 0) {
        const inserted = this.db
          .prepare("INSERT OR IGNORE INTO message_reactions (thread_id, message_id, actor, emoji, created_at) VALUES (?, ?, ?, ?, ?)")
          .run(threadId, messageId, actor, emoji, this.now());
        added = inserted.changes > 0;
      }

      return {
        added,
        reactions: this.listForMessage(threadId, messageId),
      };
    });

    return run();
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
    const actor = normalizeActor(input.actor);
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
