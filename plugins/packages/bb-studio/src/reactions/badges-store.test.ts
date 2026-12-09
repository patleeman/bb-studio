import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { MIGRATIONS } from "../migrations";
import { MessageReactionStore } from "./badges-store";

function createTestDb() {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS.filter(Boolean)) {
    db.exec(sql);
  }
  return db;
}

describe("MessageReactionStore and migration", () => {
  it("creates the message_reactions table in MIGRATIONS without a redundant secondary index", () => {
    const db = createTestDb();
    try {
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'message_reactions'")
        .get();
      const redundantIndex = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'message_reactions_thread_message'")
        .get();
      expect(table).toEqual({ name: "message_reactions" });
      expect(redundantIndex).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("toggles reactions on and off for an actor", () => {
    const db = createTestDb();
    try {
      let tick = 1000;
      const store = new MessageReactionStore(db, () => ++tick);

      const first = store.toggle({ threadId: "thr_1", messageId: "msg_1", actor: "user", emoji: "👍" });
      expect(first).toEqual({
        added: true,
        reactions: [{ emoji: "👍", count: 1, actors: ["user"], userReacted: true }],
      });

      const second = store.toggle({ threadId: "thr_1", messageId: "msg_1", actor: "user", emoji: "👍" });
      expect(second).toEqual({
        added: false,
        reactions: [],
      });

      expect(store.listForThread("thr_1")).toEqual({});
    } finally {
      db.close();
    }
  });

  it("supports idempotent set and remove with actor deduplication across messages", () => {
    const db = createTestDb();
    try {
      let tick = 100;
      const store = new MessageReactionStore(db, () => ++tick);

      // Bot reacts with 🐸 on msg_user
      const r1 = store.set({ threadId: "thr_1", messageId: "msg_user", actor: "bot_main", emoji: "🐸" });
      expect(r1.changed).toBe(true);
      expect(r1.reactions).toEqual([{ emoji: "🐸", count: 1, actors: ["bot_main"], userReacted: false }]);

      // Duplicate set by same actor is idempotent
      const r1Dup = store.set({ threadId: "thr_1", messageId: "msg_user", actor: "bot_main", emoji: "🐸" });
      expect(r1Dup.changed).toBe(false);
      expect(r1Dup.reactions).toEqual([{ emoji: "🐸", count: 1, actors: ["bot_main"], userReacted: false }]);

      // User also reacts with 🐸 on the same message -> count becomes 2, userReacted becomes true
      const r2 = store.toggle({ threadId: "thr_1", messageId: "msg_user", actor: "user", emoji: "🐸" });
      expect(r2.added).toBe(true);
      expect(r2.reactions).toEqual([{ emoji: "🐸", count: 2, actors: ["bot_main", "user"], userReacted: true }]);

      // Another message in the same thread + another thread (should be isolated)
      store.set({ threadId: "thr_1", messageId: "msg_asst", actor: "user", emoji: "🩷" });
      store.set({ threadId: "thr_2", messageId: "msg_other", actor: "user", emoji: "✅" });

      expect(store.listForThread("thr_1")).toEqual({
        msg_user: [{ emoji: "🐸", count: 2, actors: ["bot_main", "user"], userReacted: true }],
        msg_asst: [{ emoji: "🩷", count: 1, actors: ["user"], userReacted: true }],
      });

      // Remove bot reaction -> user reaction remains
      const removed = store.set({
        threadId: "thr_1",
        messageId: "msg_user",
        actor: "bot_main",
        emoji: "🐸",
        remove: true,
      });
      expect(removed.changed).toBe(true);
      expect(removed.reactions).toEqual([{ emoji: "🐸", count: 1, actors: ["user"], userReacted: true }]);

      // Removing again is a no-op
      const removedAgain = store.set({
        threadId: "thr_1",
        messageId: "msg_user",
        actor: "bot_main",
        emoji: "🐸",
        remove: true,
      });
      expect(removedAgain.changed).toBe(false);
    } finally {
      db.close();
    }
  });

  it("supports Bufo shortcodes up to 128 characters and rejects longer ones", () => {
    const db = createTestDb();
    try {
      const store = new MessageReactionStore(db);
      const longShortcode = `:${"b".repeat(126)}:`;
      expect(longShortcode).toHaveLength(128);
      const res = store.toggle({ threadId: "thr_1", messageId: "msg_1", actor: "user", emoji: longShortcode });
      expect(res.added).toBe(true);
      expect(res.reactions).toEqual([{ emoji: longShortcode, count: 1, actors: ["user"], userReacted: true }]);

      const tooLong = `:${"b".repeat(127)}:`;
      expect(tooLong).toHaveLength(129);
      expect(() =>
        store.toggle({ threadId: "thr_1", messageId: "msg_1", actor: "user", emoji: tooLong }),
      ).toThrow(/128/);
    } finally {
      db.close();
    }
  });

  it("rejects empty emoji, control characters, and overly long actor identifiers", () => {
    const db = createTestDb();
    try {
      const store = new MessageReactionStore(db);
      expect(() => store.toggle({ threadId: "thr_1", messageId: "msg_1", actor: "user", emoji: "   " })).toThrow(/empty/i);
      expect(() => store.toggle({ threadId: "thr_1", messageId: "msg_1", actor: "user", emoji: "👍\n" })).toThrow(/control/i);
      expect(() => store.toggle({ threadId: "thr_1", messageId: "msg_1", actor: "user", emoji: "👍\x00" })).toThrow(/control/i);
      expect(() => store.toggle({ threadId: "thr_1", messageId: "msg_1", actor: "a".repeat(121), emoji: "👍" })).toThrow(/120/);
    } finally {
      db.close();
    }
  });

  it("lists recent user reactions newest-first, excludes bots/other threads, and respects limit", () => {
    const db = createTestDb();
    try {
      let tick = 1000;
      const store = new MessageReactionStore(db, () => tick);

      store.set({ threadId: "thr_1", messageId: "msg_1", actor: "user", emoji: "👍" });
      store.set({ threadId: "thr_1", messageId: "msg_1", actor: "bot_main", emoji: "🐸" });
      store.set({ threadId: "thr_other", messageId: "msg_x", actor: "user", emoji: "🔥" });

      tick = 2000;
      // Same timestamp tie-break: emoji ASC
      store.set({ threadId: "thr_1", messageId: "msg_2", actor: "user", emoji: ":bufo-yes:" });
      store.set({ threadId: "thr_1", messageId: "msg_2", actor: "user", emoji: ":bufo-approve:" });

      tick = 3000;
      store.set({ threadId: "thr_1", messageId: "msg_3", actor: "user", emoji: "🩷" });

      expect(store.listRecentUserReactions("thr_1")).toEqual([
        { messageId: "msg_3", emoji: "🩷", createdAt: 3000 },
        { messageId: "msg_2", emoji: ":bufo-approve:", createdAt: 2000 },
        { messageId: "msg_2", emoji: ":bufo-yes:", createdAt: 2000 },
        { messageId: "msg_1", emoji: "👍", createdAt: 1000 },
      ]);

      expect(store.listRecentUserReactions("thr_1", 2)).toEqual([
        { messageId: "msg_3", emoji: "🩷", createdAt: 3000 },
        { messageId: "msg_2", emoji: ":bufo-approve:", createdAt: 2000 },
      ]);

      expect(store.listRecentUserReactions("thr_1", 0)).toEqual([]);
      expect(store.listRecentUserReactions("thr_1", -5)).toEqual([]);
      expect(store.listRecentUserReactions("thr_1", Number.NaN)).toHaveLength(4);
      expect(store.listRecentUserReactions("thr_1", Number.POSITIVE_INFINITY)).toHaveLength(4);
      expect(store.listRecentUserReactions("thr_empty")).toEqual([]);

      // Clamps large limits to 50
      for (let i = 0; i < 60; i++) {
        tick += 1;
        store.set({ threadId: "thr_many", messageId: `msg_${i}`, actor: "user", emoji: "👍" });
      }
      expect(store.listRecentUserReactions("thr_many", 100)).toHaveLength(50);
    } finally {
      db.close();
    }
  });
});
