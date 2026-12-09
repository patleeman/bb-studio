import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { isStudioCliPath } from "@bb/config/cli-command";
import { createBbAppArtifactService } from "../../src/services/install/bb-app-artifact.js";

const execFileAsync = promisify(execFile);

describe("bb-app artifact service Studio CLI aliases", () => {
  it("packs executable bbs and bb-studio aliases beside bb for enrolled remote hosts", async () => {
    const root = await mkdtemp(join(tmpdir(), "bb-studio-artifact-"));
    try {
      const serverEntry = join(root, "server/dist/server.js");
      await mkdir(dirname(serverEntry), { recursive: true });
      await mkdir(join(root, "dist"), { recursive: true });
      await mkdir(join(root, "host-daemon/dist/bb-chunks"), { recursive: true });
      await writeFile(serverEntry, "");
      await writeFile(
        join(root, "package.json"),
        JSON.stringify({
          name: "bb-app",
          version: "0.51.0",
          type: "module",
          os: ["darwin", "linux"],
          engines: { node: ">=22.19.0" },
          dependencies: {
            "@parcel/watcher": "2.6.0",
            "fs-native-extensions": "1.5.0",
            "node-pty": "1.2.0-beta.15",
            pino: "9.14.0",
            "pino-pretty": "13.2.0",
            "pino-roll": "4.0.0",
          },
        }),
      );
      for (const fileName of ["bb-app.js", "bb-host-daemon.js", "bb.js"]) {
        await writeFile(join(root, "dist", fileName), "#!/usr/bin/env node\n");
      }
      for (const fileName of [
        "bb",
        "bb.cmd",
        "bb-parcel-watcher-child.mjs",
        "bb-plugin-host-worker.mjs",
        "bb-provider-bridge-worker.mjs",
        "daemon-bundle.mjs",
      ]) {
        await writeFile(join(root, "host-daemon/dist", fileName), fileName);
      }
      await writeFile(
        join(root, "host-daemon/dist/bb-chunks/chunk-TEST.js"),
        "export {};\n",
      );

      const service = createBbAppArtifactService({
        dataDir: join(root, "data"),
        serverEntryUrl: pathToFileURL(serverEntry).href,
      });
      const artifact = await service.getArtifact();

      const extracted = join(root, "extracted");
      await mkdir(extracted, { recursive: true });
      await execFileAsync("tar", ["-xzf", artifact.path, "-C", extracted]);

      const daemonDir = join(extracted, "package/host-daemon/dist");
      expect(isStudioCliPath(join(daemonDir, "bb"))).toBe(true);
      if (process.platform !== "win32") {
        expect((await stat(join(daemonDir, "bbs"))).mode & 0o111).toBe(0o111);
        expect((await stat(join(daemonDir, "bb-studio"))).mode & 0o111).toBe(
          0o111,
        );
      }
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
