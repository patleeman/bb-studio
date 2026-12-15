// Shared read-only SQLite opener and `fork-import.json` reader for features
// that inspect BB's or a source install's local databases without writing.
import Database from "better-sqlite3";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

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

/** Reads `fork-import.json` from `dataDir` and returns its `sourceDataDir`, if valid. */
export function readForkImportSourceDir(dataDir: string): string | null {
  try {
    const state = JSON.parse(readFileSync(join(dataDir, "fork-import.json"), "utf8")) as {
      version?: number;
      sourceDataDir?: unknown;
    };
    return state.version === 1 && typeof state.sourceDataDir === "string" ? state.sourceDataDir : null;
  } catch {
    return null;
  }
}
