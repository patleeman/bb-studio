// Shared read-only SQLite opener and `fork-import.json` reader for features
// that inspect BB's or a source install's local databases without writing.
import Database from "better-sqlite3";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const FORK_IMPORT_TTL_MS = 30_000;
const FORK_IMPORT_CACHE_MAX = 64;
const DB_IDLE_TTL_MS = 60_000;

const sourceDirCache = new Map<string, { value: string | null; expiresAt: number }>();

interface CachedDb {
  db: Database.Database;
  ino: number;
  dev: number;
  timer: ReturnType<typeof setTimeout>;
}

const cachedDbs = new Map<string, CachedDb>();

function evictDb(path: string): void {
  const entry = cachedDbs.get(path);
  if (!entry) return;
  clearTimeout(entry.timer);
  cachedDbs.delete(path);
  try {
    if (entry.db.open) entry.db.close();
  } catch {
    // Already closed.
  }
}

function scheduleIdleClose(path: string): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => evictDb(path), DB_IDLE_TTL_MS);
  timer.unref?.();
  return timer;
}

/** Closes all lazily-cached read-only SQLite handles. */
export function closeReadOnlyDbs(): void {
  for (const path of [...cachedDbs.keys()]) evictDb(path);
}

/** Clears cached `fork-import.json` lookups and closes cached read-only DB handles. */
export function resetForkImportCache(): void {
  sourceDirCache.clear();
  closeReadOnlyDbs();
}

/** Opens a SQLite database read-only with a short busy timeout, or returns null. */
export function openReadOnlyDb(path: string): Database.Database | null {
  if (!existsSync(path)) return null;
  try {
    const db = new Database(path, { readonly: true, fileMustExist: true });
    db.pragma("busy_timeout = 1000");
    return db;
  } catch {
    return null;
  }
}

/**
 * Runs `read` against a lazily-opened, idle-evicted read-only SQLite handle
 * for `path`. Detects deleted/replaced files via inode checks and reopens once
 * on query error; returns null if the file is absent or unreadable.
 */
export function withReadOnlyDb<T>(path: string, read: (db: Database.Database) => T): T | null {
  let stat: { ino: number; dev: number };
  try {
    stat = statSync(path);
  } catch {
    evictDb(path);
    return null;
  }
  const existing = cachedDbs.get(path);
  if (existing && existing.db.open && existing.ino === stat.ino && existing.dev === stat.dev) {
    clearTimeout(existing.timer);
    existing.timer = scheduleIdleClose(path);
    try {
      return read(existing.db);
    } catch {
      evictDb(path);
      // Reopen once in case the handle went stale.
    }
  } else if (existing) {
    evictDb(path);
  }
  let freshStat: { ino: number; dev: number };
  try {
    freshStat = statSync(path);
  } catch {
    return null;
  }
  const db = openReadOnlyDb(path);
  if (!db) return null;
  cachedDbs.set(path, { db, ino: freshStat.ino, dev: freshStat.dev, timer: scheduleIdleClose(path) });
  try {
    return read(db);
  } catch {
    evictDb(path);
    return null;
  }
}

/** Reads `fork-import.json` from `dataDir` and returns its `sourceDataDir`, if valid. Cached for 30s (including misses). */
export function readForkImportSourceDir(dataDir: string): string | null {
  const now = Date.now();
  const cached = sourceDirCache.get(dataDir);
  if (cached && cached.expiresAt > now) return cached.value;
  let value: string | null = null;
  try {
    const state = JSON.parse(readFileSync(join(dataDir, "fork-import.json"), "utf8")) as {
      version?: number;
      sourceDataDir?: unknown;
    };
    value = state.version === 1 && typeof state.sourceDataDir === "string" ? state.sourceDataDir : null;
  } catch {
    value = null;
  }
  if (sourceDirCache.size >= FORK_IMPORT_CACHE_MAX && !sourceDirCache.has(dataDir)) {
    const oldest = sourceDirCache.keys().next().value;
    if (oldest !== undefined) sourceDirCache.delete(oldest);
  }
  sourceDirCache.set(dataDir, { value, expiresAt: now + FORK_IMPORT_TTL_MS });
  return value;
}
