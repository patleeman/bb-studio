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
  // Worker model override columns let each Bot inherit Studio's worker model, opt out to its
  // orchestrator model, or pin a custom worker model.
  bots: [
    ["main_provider_id", "TEXT"],
    ["main_model", "TEXT"],
    ["main_reasoning", "TEXT"],
    ["worker_provider_id", "TEXT"],
    ["worker_model", "TEXT"],
    ["worker_reasoning", "TEXT"],
    ["worker_mode", "TEXT"],
  ],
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

/**
 * Covering and lookup indexes created when their target table exists.
 * Added here rather than in `MIGRATIONS` so existing databases receive them
 * automatically on boot without migration-index collisions.
 */
export const ENSURED_INDEXES: readonly (readonly [table: string, sql: string])[] = [
  [
    "pages",
    `CREATE INDEX IF NOT EXISTS pages_tree_cover ON pages (project_id, position, created_at, id, parent_id, title, icon, updated_at, updated_by, archived_at, template)`,
  ],
  [
    "items",
    `CREATE INDEX IF NOT EXISTS items_active_updated ON items (archived_at, template, updated_at DESC, id)`,
  ],
  [
    "bot_threads",
    `CREATE INDEX IF NOT EXISTS bot_threads_bot_active ON bot_threads (bot_id, archived_at) WHERE archived_at IS NULL`,
  ],
  [
    "bot_threads",
    `CREATE INDEX IF NOT EXISTS bot_threads_owner_workers ON bot_threads (owner_conversation_id, kind, archived_at, created_at DESC)`,
  ],
  [
    "bot_threads",
    `CREATE INDEX IF NOT EXISTS bot_threads_missing_activity ON bot_threads (created_at DESC) WHERE activity_at IS NULL`,
  ],
  [
    "bot_needs_you_flags",
    `CREATE INDEX IF NOT EXISTS bot_needs_you_flags_source ON bot_needs_you_flags (source)`,
  ],
  [
    "bot_needs_you_flags",
    `CREATE INDEX IF NOT EXISTS bot_needs_you_flags_thread_at ON bot_needs_you_flags (thread_id, at DESC)`,
  ],
  [
    "item_threads",
    `CREATE INDEX IF NOT EXISTS item_threads_role_item ON item_threads (role, plugin_id, item_id, created_at, thread_id)`,
  ],
  [
    "bot_cache_compactions",
    `CREATE INDEX IF NOT EXISTS bot_cache_compactions_bot_at ON bot_cache_compactions (bot_id, at)`,
  ],
];

/** Creates each missing index whose target table exists. */
export function ensureIndexes(db: Database.Database, indexes: readonly (readonly [string, string])[] = ENSURED_INDEXES): void {
  const existingTables = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((row) => row.name),
  );
  for (const [table, statement] of indexes) {
    if (!existingTables.has(table)) continue;
    try {
      db.exec(statement);
    } catch {
      // Partial or older test schema missing a column on this table.
    }
  }
}

/** Creates each missing table and index. */
export function ensureTables(db: Database.Database, tables: readonly string[] = ENSURED_TABLES): void {
  for (const statement of tables) db.exec(statement);
  if (tables === ENSURED_TABLES) ensureIndexes(db);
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
