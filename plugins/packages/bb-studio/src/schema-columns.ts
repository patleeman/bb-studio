// Columns Studio adds by checking whether they are there, not by migration
// index. BB's migrate (bb.storage.migrate) records each statement's index and
// refuses to load when a database already has that index with a different
// statement, which happens when a build from another branch appended its own
// migration at the same position. A column added here can't collide that way:
// ensureColumns runs after the migrations at every start, adds what is
// missing and leaves the rest. Each column is nullable, so adding it later is
// always safe.
import type Database from "better-sqlite3";

/** Table → [column, type] added when missing. */
export const ENSURED_COLUMNS: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  // The model a Bot's Main last ran on (src/bot.ts), saved whenever Studio reads it, so a new
  // Main can start on it after the old one is deleted and can't be read any more.
  bots: [["main_provider_id", "TEXT"], ["main_model", "TEXT"], ["main_reasoning", "TEXT"]],
  // The feed (src/feed/store.ts; FeedStore ensures these too): Won't do's one-line reason, the
  // card's actions as published (src/feed/actions.ts) and how a closed item ended (its outcome).
  feed_items: [["close_reason", "TEXT"], ["action_list", "TEXT"], ["closed_as", "TEXT"],
    // Home (src/feed/home.ts): the anchor (JSON) and when a meeting ends (it leaves then), the tags and own filter ids (JSON), the unread mark
    // (1 unread; NULL, an item from before it, reads as read), when it last came to the Inbox, and the
    // owner Ask goes to by default (a Signals source's owner: a thread id, or a runner id read at Ask time), and an older
    // digest's entries the user undid (JSON ids: each is undone once) and cleared from Handled for you (JSON ids; ⇧E's Undo
    // takes them back).
    ["anchor", "TEXT"], ["ends_at", "INTEGER"], ["tags", "TEXT"], ["filter_ids", "TEXT"], ["unread", "INTEGER"], ["surfaced_at", "INTEGER"], ["owner_thread", "TEXT"],
    ["digest_undone", "TEXT"], ["digest_cleared", "TEXT"]],
  // Signals (src/signals/store.ts; SignalsStore ensures it too): the card key a card's wake named
  // when it was delivered (its owner may then put one draft on that card unasked).
  signals_events: [["wake_card", "TEXT"]],
};

/**
 * Each raiser's own needs-you mark on a conversation (src/bot/threads.ts
 * setNeedsYou): the agent's, the user's, a waiting thread's.
 * bot_threads.needs_you_* shows the newest. BotThreads ensures it too, and
 * copies in the marks from before it (NEEDS_YOU_FLAGS_BACKFILL).
 */
export const NEEDS_YOU_FLAGS_TABLE = `CREATE TABLE IF NOT EXISTS bot_needs_you_flags (
     thread_id TEXT NOT NULL,
     source TEXT NOT NULL,
     reason TEXT NOT NULL,
     at INTEGER NOT NULL,
     PRIMARY KEY (thread_id, source)
   )`;

/**
 * The Feed actions Studio sent that carry words the user typed into an item
 * (src/feed/service.ts): their thread and the sequence BB gave the request.
 * Only Studio writes it, so a reply push can trust it (src/main-push.ts,
 * Studio Mobile through needsYou.feedReply). Rows older than a week go.
 */
export const FEED_REPLIES_TABLE = `CREATE TABLE IF NOT EXISTS feed_replies (
     thread_id TEXT NOT NULL,
     sequence INTEGER NOT NULL,
     at INTEGER NOT NULL,
     PRIMARY KEY (thread_id, sequence)
   )`;

/**
 * The filters each publisher declared for Home's chips (src/feed/home.ts).
 * `scope`: a part of the publisher with its own filters (a Signals source),
 * '' for the whole publisher; `scope_prefix` binds them to that part's keys.
 */
export const FEED_FILTERS_TABLE = `CREATE TABLE IF NOT EXISTS feed_filters (
     publisher_type TEXT NOT NULL,
     publisher_id TEXT NOT NULL,
     scope TEXT NOT NULL,
     filter_id TEXT NOT NULL,
     spec TEXT NOT NULL,
     scope_prefix TEXT,
     position INTEGER NOT NULL,
     declared_at INTEGER NOT NULL,
     PRIMARY KEY (publisher_type, publisher_id, scope, filter_id)
   )`;

/**
 * Handled for you (src/feed/store.ts): what a publisher did for the user,
 * shown until the day ends. `entry_id` is the publisher's id for it.
 */
export const FEED_HANDLED_TABLE = `CREATE TABLE IF NOT EXISTS feed_handled (
     id TEXT PRIMARY KEY,
     bot_id TEXT NOT NULL,
     publisher_type TEXT NOT NULL,
     publisher_id TEXT NOT NULL,
     publisher_title TEXT NOT NULL,
     entry_id TEXT NOT NULL,
     text TEXT NOT NULL,
     who TEXT,
     at INTEGER NOT NULL,
     undo INTEGER NOT NULL,
     link TEXT,
     callback TEXT,
     thread_id TEXT,
     undone_at INTEGER,
     cleared_at INTEGER,
     UNIQUE (bot_id, publisher_type, publisher_id, entry_id)
   )`;

/** The thread Ask about this goes to, per Bot, for one publisher's items or one filter's (scope "publisher:<type>:<id>" or "filter:<id>"). */
export const FEED_ASK_DEFAULTS_TABLE = `CREATE TABLE IF NOT EXISTS feed_ask_defaults (
     bot_id TEXT NOT NULL,
     scope TEXT NOT NULL,
     thread_id TEXT NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (bot_id, scope)
   )`;

/** Marks from before bot_needs_you_flags, kept only in bot_threads.needs_you_*, copied in (a no-op once they are there). */
export const NEEDS_YOU_FLAGS_BACKFILL = `INSERT OR IGNORE INTO bot_needs_you_flags (thread_id, source, reason, at)
     SELECT thread_id, COALESCE(needs_you_source, 'bot'), needs_you_reason, COALESCE(needs_you_at, updated_at)
     FROM bot_threads WHERE needs_you_reason IS NOT NULL AND kind = 'conversation' AND archived_at IS NULL`;

/**
 * Tables Studio creates when missing, for the same reason: no migration
 * index to collide on. Each statement is `CREATE … IF NOT EXISTS`, so it is
 * safe to run at every start; later columns go in ENSURED_COLUMNS.
 */
export const ENSURED_TABLES: readonly string[] = [
  NEEDS_YOU_FLAGS_TABLE,
  FEED_REPLIES_TABLE,
  FEED_FILTERS_TABLE,
  FEED_HANDLED_TABLE,
  `CREATE INDEX IF NOT EXISTS feed_handled_day ON feed_handled (bot_id, at)`,
  FEED_ASK_DEFAULTS_TABLE,
  // A conversation's Workspace (src/workbench-agent/store.ts): its tabs, open and closed, and its state.
  `CREATE TABLE IF NOT EXISTS thread_workbench_tabs (
     thread_id TEXT NOT NULL,
     tab_id TEXT NOT NULL,
     position INTEGER,
     ref TEXT NOT NULL,
     item TEXT NOT NULL,
     title TEXT NOT NULL,
     opened_by TEXT NOT NULL,
     opened_at INTEGER NOT NULL,
     dismissed_at INTEGER,
     closed_by TEXT,
     PRIMARY KEY (thread_id, tab_id)
   )`,
  `CREATE INDEX IF NOT EXISTS thread_workbench_tabs_item ON thread_workbench_tabs (thread_id, item)`,
  `CREATE TABLE IF NOT EXISTS thread_workbench_state (
     thread_id TEXT PRIMARY KEY,
     active_tab_id TEXT,
     panel_open INTEGER,
     layout TEXT,
     version INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   )`,
];

/** Creates each missing table and index. */
export function ensureTables(db: Database.Database, tables: readonly string[] = ENSURED_TABLES): void {
  for (const statement of tables) db.exec(statement);
}

/** Adds each missing column (a table that isn't there yet is left alone); returns what it added. */
export function ensureColumns(db: Database.Database, columns: Readonly<Record<string, readonly (readonly [string, string])[]>> = ENSURED_COLUMNS): string[] {
  const added: string[] = [];
  for (const [table, wanted] of Object.entries(columns)) {
    const have = new Set((db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((column) => column.name));
    if (!have.size) continue;
    for (const [name, type] of wanted) {
      if (have.has(name)) continue;
      db.exec(`ALTER TABLE "${table}" ADD COLUMN "${name}" ${type}`);
      added.push(`${table}.${name}`);
    }
  }
  return added;
}
