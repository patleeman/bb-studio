import { statfsSync } from "node:fs";

export const SQLITE_MMAP_SIZE_ENV = "BB_SQLITE_MMAP_SIZE";
/** Linux `<linux/magic.h>` OVERLAYFS_SUPER_MAGIC (`statfs(2)` `f_type`). */
export const LINUX_OVERLAYFS_SUPER_MAGIC = 0x794c7630;

export interface SqliteDatabaseLike {
  pragma(source: string): unknown;
}

export interface ResolveSqliteMmapSizeOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  statFsType?: (filePath: string) => number;
}

function mainDatabaseFile(sqlite: SqliteDatabaseLike): string | null {
  const list = sqlite.pragma("database_list");
  if (!Array.isArray(list)) return null;
  for (const entry of list) {
    if (
      entry !== null &&
      typeof entry === "object" &&
      ("name" in entry ? entry.name === "main" : "seq" in entry && entry.seq === 0) &&
      "file" in entry &&
      typeof entry.file === "string" &&
      entry.file.length > 0
    ) {
      return entry.file;
    }
  }
  return null;
}

/**
 * Returns the SQLite `mmap_size` pragma in bytes. Keeps upstream's default
 * everywhere except when a valid `BB_SQLITE_MMAP_SIZE` overrides it or Linux
 * `statfs` on the opened main database file reports `OVERLAYFS_SUPER_MAGIC`
 * (`0` selects SQLite's standard pread/pwrite path). Invalid overrides fall
 * through to detection, and any error falls back to `defaultBytes`.
 */
export function resolveSqliteMmapSize(
  sqlite: SqliteDatabaseLike,
  defaultBytes: number,
  options: ResolveSqliteMmapSizeOptions = {},
): number {
  try {
    const env = options.env ?? process.env;
    const rawOverride = env[SQLITE_MMAP_SIZE_ENV]?.trim();
    if (rawOverride !== undefined && /^\d+$/u.test(rawOverride)) {
      const parsed = Number(rawOverride);
      if (Number.isSafeInteger(parsed) && parsed >= 0) {
        return parsed;
      }
    }

    const platform = options.platform ?? process.platform;
    if (platform !== "linux") {
      return defaultBytes;
    }

    const filePath = mainDatabaseFile(sqlite);
    if (filePath === null) {
      return defaultBytes;
    }

    const fsType = (options.statFsType ?? ((path) => statfsSync(path).type))(
      filePath,
    );
    return fsType === LINUX_OVERLAYFS_SUPER_MAGIC ? 0 : defaultBytes;
  } catch {
    return defaultBytes;
  }
}
