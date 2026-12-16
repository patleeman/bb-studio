// BB Studio fork: a plugin that rewrites its files during an export must not
// break the archive (account-pool rewrites hub-token-*.json at any time).
import { existsSync } from "node:fs";
import {
  mkdir,
  readFile,
  rename,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { extractServerArchive } from "@bb/server-archive";
import { makeTempDir } from "@bb/test-helpers";
import { describe, expect, it } from "vitest";
import { exportServerArchive } from "../../src/services/server-move/export.js";
import { snapshotServerFile } from "../../src/services/server-move/snapshot-file.fork.js";
import { withTestHarness } from "../helpers/test-app.js";

function tokenVersion(index: number): string {
  // Versions of different lengths, so a mixed read cannot pass as valid.
  return JSON.stringify({ token: `t${index}`, pad: "x".repeat(index % 97) });
}

describe("server archive export with a concurrent writer", () => {
  it("writes a valid archive while a plugin rewrites its token file", () =>
    withTestHarness(async (harness) => {
      const dataDir = harness.config.dataDir;
      const secretDir = join(dataDir, "plugins", "account-pool", "secrets");
      await mkdir(secretDir, { recursive: true });
      const tokenPath = join(secretDir, "hub-token-host-one.json");
      await writeFile(tokenPath, tokenVersion(0), { mode: 0o600 });
      for (let index = 0; index < 200; index += 1) {
        await writeFile(join(secretDir, `other-${index}.json`), "{}");
      }

      // Rewrites the token as account-pool does (temp file, then rename), on
      // every turn of the event loop until the export settles.
      let stop = false;
      let rewrites = 0;
      const writer = (async () => {
        while (!stop) {
          rewrites += 1;
          const temporary = join(secretDir, `.hub-token-${rewrites}.tmp`);
          await writeFile(temporary, tokenVersion(rewrites), { mode: 0o600 });
          await rename(temporary, tokenPath);
        }
      })();

      let archivePath: string;
      try {
        const archive = await exportServerArchive({
          appVersion: harness.config.appVersion,
          dataDir,
          db: harness.db,
          fileName: "server.tar.gz",
          logger: harness.deps.logger,
          now: 1_700_000_000_000,
          sourceServerHostId: null,
          workDir: join(dataDir, "server-export", "export-1"),
        });
        archivePath = archive.path;
      } finally {
        stop = true;
        await writer;
      }

      expect(rewrites).toBeGreaterThan(1);
      const destination = await makeTempDir();
      const manifest = await extractServerArchive({
        archivePath,
        destinationDir: destination,
      });
      const tokenEntry = "plugins/account-pool/secrets/hub-token-host-one.json";
      expect(manifest.entries.map((entry) => entry.path)).toContain(tokenEntry);
      const exported = await readFile(
        join(destination, "files", ...tokenEntry.split("/")),
        "utf8",
      );
      const parsed = JSON.parse(exported) as { token: string };
      expect(exported).toBe(tokenVersion(Number(parsed.token.slice(1))));
    }));
});

describe("snapshotServerFile", () => {
  it("copies the file with its mode", async () => {
    const dir = await makeTempDir();
    await writeFile(join(dir, "a.json"), "{}", { mode: 0o640 });
    expect(
      await snapshotServerFile(join(dir, "a.json"), join(dir, "out", "a")),
    ).toBe("copied");
    expect(await readFile(join(dir, "out", "a"), "utf8")).toBe("{}");
  });

  it("reports a file that disappeared and logs its name only", async () => {
    const dir = await makeTempDir();
    const warnings: unknown[] = [];
    expect(
      await snapshotServerFile(join(dir, "gone.json"), join(dir, "out"), {
        name: "plugins/tasks/gone.json",
        logger: { warn: (object) => warnings.push(object) },
      }),
    ).toBe("missing");
    expect(warnings).toEqual([{ path: "plugins/tasks/gone.json" }]);
    expect(existsSync(join(dir, "out"))).toBe(false);
  });

  it("copies a read-only file", async () => {
    const dir = await makeTempDir();
    await writeFile(join(dir, "ro.json"), "{}", { mode: 0o400 });
    expect(
      await snapshotServerFile(join(dir, "ro.json"), join(dir, "out", "ro")),
    ).toBe("copied");
    expect((await stat(join(dir, "out", "ro"))).mode & 0o777).toBe(0o400);
  });

  it("refuses a symbolic link", async () => {
    const dir = await makeTempDir();
    await writeFile(join(dir, "target"), "secret");
    await symlink(join(dir, "target"), join(dir, "link"));
    await expect(
      snapshotServerFile(join(dir, "link"), join(dir, "out")),
    ).rejects.toThrow(/symbolic link/u);
  });
});
