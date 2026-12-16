import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createConnection, SQLITE_MMAP_SIZE_BYTES } from "../src/connection.js";
import {
  LINUX_OVERLAYFS_SUPER_MAGIC,
  resolveSqliteMmapSize,
  SQLITE_MMAP_SIZE_ENV,
  type SqliteDatabaseLike,
} from "../src/mmap-size.fork.js";

const EXT4_SUPER_MAGIC = 0xef53;
const BTRFS_SUPER_MAGIC = 0x9123683e;

function fakeDb(file: string): SqliteDatabaseLike {
  return {
    pragma(source: string) {
      if (source === "database_list") {
        return [{ seq: 0, name: "main", file }];
      }
      return [];
    },
  };
}

describe("resolveSqliteMmapSize", () => {
  it("returns 0 on Linux only when statfs on the opened main database file reports overlayfs", () => {
    expect(
      resolveSqliteMmapSize(fakeDb("/srv/bb-studio/bb.db"), SQLITE_MMAP_SIZE_BYTES, {
        env: {},
        platform: "linux",
        statFsType: () => LINUX_OVERLAYFS_SUPER_MAGIC,
      }),
    ).toBe(0);

    for (const fsMagic of [EXT4_SUPER_MAGIC, BTRFS_SUPER_MAGIC]) {
      expect(
        resolveSqliteMmapSize(fakeDb("/mnt/data/bb.db"), SQLITE_MMAP_SIZE_BYTES, {
          env: {},
          platform: "linux",
          statFsType: () => fsMagic,
        }),
      ).toBe(SQLITE_MMAP_SIZE_BYTES);
    }
  });

  it("leaves non-Linux platforms, in-memory databases and statfs errors on the default", () => {
    expect(
      resolveSqliteMmapSize(fakeDb("/srv/bb-studio/bb.db"), SQLITE_MMAP_SIZE_BYTES, {
        env: {},
        platform: "darwin",
        statFsType: () => LINUX_OVERLAYFS_SUPER_MAGIC,
      }),
    ).toBe(SQLITE_MMAP_SIZE_BYTES);

    expect(
      resolveSqliteMmapSize(fakeDb(""), SQLITE_MMAP_SIZE_BYTES, {
        env: {},
        platform: "linux",
        statFsType: () => LINUX_OVERLAYFS_SUPER_MAGIC,
      }),
    ).toBe(SQLITE_MMAP_SIZE_BYTES);

    expect(
      resolveSqliteMmapSize(fakeDb("/srv/bb-studio/bb.db"), SQLITE_MMAP_SIZE_BYTES, {
        env: {},
        platform: "linux",
        statFsType: () => {
          throw new Error("ENOENT");
        },
      }),
    ).toBe(SQLITE_MMAP_SIZE_BYTES);
  });

  it("honours a valid BB_SQLITE_MMAP_SIZE override and falls through to overlayfs detection when malformed", () => {
    expect(
      resolveSqliteMmapSize(fakeDb("/mnt/data/bb.db"), SQLITE_MMAP_SIZE_BYTES, {
        env: { [SQLITE_MMAP_SIZE_ENV]: "0" },
        platform: "darwin",
      }),
    ).toBe(0);
    expect(
      resolveSqliteMmapSize(fakeDb("/srv/bb-studio/bb.db"), SQLITE_MMAP_SIZE_BYTES, {
        env: { [SQLITE_MMAP_SIZE_ENV]: "268435456" },
        platform: "linux",
        statFsType: () => LINUX_OVERLAYFS_SUPER_MAGIC,
      }),
    ).toBe(268_435_456);
    for (const invalid of ["-1", "abc", "1.5", ""]) {
      expect(
        resolveSqliteMmapSize(fakeDb("/mnt/data/bb.db"), SQLITE_MMAP_SIZE_BYTES, {
          env: { [SQLITE_MMAP_SIZE_ENV]: invalid },
          platform: "darwin",
        }),
      ).toBe(SQLITE_MMAP_SIZE_BYTES);
      expect(
        resolveSqliteMmapSize(fakeDb("/srv/bb-studio/bb.db"), SQLITE_MMAP_SIZE_BYTES, {
          env: { [SQLITE_MMAP_SIZE_ENV]: invalid },
          platform: "linux",
          statFsType: () => LINUX_OVERLAYFS_SUPER_MAGIC,
        }),
      ).toBe(0);
    }
  });

  it("wires BB_SQLITE_MMAP_SIZE=0 through createConnection", () => {
    const dir = mkdtempSync(join(tmpdir(), "bb-db-mmap-override-"));
    const previous = process.env[SQLITE_MMAP_SIZE_ENV];
    process.env[SQLITE_MMAP_SIZE_ENV] = "0";
    const db = createConnection(join(dir, "bb.db"));
    try {
      expect(
        db.$client.prepare("PRAGMA mmap_size").get() as { mmap_size: number },
      ).toEqual({ mmap_size: 0 });
    } finally {
      db.$client.close();
      if (previous === undefined) delete process.env[SQLITE_MMAP_SIZE_ENV];
      else process.env[SQLITE_MMAP_SIZE_ENV] = previous;
      rmSync(dir, { force: true, recursive: true });
    }
  });
});
