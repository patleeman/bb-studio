import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  missingServerTarballEntries,
  packPreparedBbApp,
  REQUIRED_SERVER_TARBALL_ENTRIES,
  serverTarballName,
  stripNestedPackIgnoreFiles,
  withPreservedFile,
} from "./pack-server.mjs";

test("names the headless server tarball with the Studio version", () => {
  assert.equal(serverTarballName("1.0.26"), "BB-Studio-Server-1.0.26.tgz");
  assert.throws(() => serverTarballName("../bad"), /plain x\.y\.z version/);
});

test("checks that bundled Studio bundles, metadata and Studio CLI aliases are in the tarball", () => {
  assert.deepEqual(
    missingServerTarballEntries(REQUIRED_SERVER_TARBALL_ENTRIES),
    [],
  );
  const withoutStudio = REQUIRED_SERVER_TARBALL_ENTRIES.filter(
    (entry) => !entry.includes("builtin-plugins/bb-studio"),
  );
  assert.deepEqual(missingServerTarballEntries(withoutStudio), [
    "package/server/dist/builtin-plugins/bb-studio/package.json",
    "package/server/dist/builtin-plugins/bb-studio/dist/server.js",
    "package/server/dist/builtin-plugins/bb-studio/dist/server.meta.json",
    "package/server/dist/builtin-plugins/bb-studio/dist/app.js",
    "package/server/dist/builtin-plugins/bb-studio/dist/app.meta.json",
  ]);
});

test("strips nested plugin .gitignore files before npm pack and validates in a staging folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "pack-server-"));
  try {
    const studioBuiltin = join(dir, "server/dist/builtin-plugins/bb-studio");
    mkdirSync(join(studioBuiltin, "dist"), { recursive: true });
    writeFileSync(join(studioBuiltin, ".gitignore"), "dist/\n");
    writeFileSync(join(studioBuiltin, "dist/server.js"), "export {};\n");

    const out = packPreparedBbApp({
      bbAppDir: dir,
      outDir: dir,
      version: "1.0.26",
      execPack: (_cwd, destination) => {
        assert.ok(!existsSync(join(studioBuiltin, ".gitignore")));
        writeFileSync(join(destination, "bb-app-0.51.0.tgz"), "good-tgz");
        return "bb-app-0.51.0.tgz\n";
      },
      listTarEntries: () => REQUIRED_SERVER_TARBALL_ENTRIES,
    });
    assert.equal(out, join(dir, "BB-Studio-Server-1.0.26.tgz"));
    assert.equal(readFileSync(out, "utf8"), "good-tgz");

    assert.throws(
      () =>
        packPreparedBbApp({
          bbAppDir: dir,
          outDir: dir,
          version: "1.0.26",
          execPack: (_cwd, destination) => {
            writeFileSync(join(destination, "bb-app-0.51.0.tgz"), "bad-tgz");
            return "bb-app-0.51.0.tgz\n";
          },
          listTarEntries: () => ["package/package.json"],
        }),
      /missing required server entries/,
    );
    assert.ok(existsSync(out));
    assert.equal(readFileSync(out, "utf8"), "good-tgz");

    stripNestedPackIgnoreFiles(join(dir, "missing-dir"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("withPreservedFile restores exact prior bytes across both success and failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "pack-server-preserve-"));
  const target = join(dir, "routeTree.gen.ts");
  try {
    writeFileSync(target, "local-edits\n");
    withPreservedFile(target, () => {
      writeFileSync(target, "clobbered-by-build\n");
    });
    assert.equal(readFileSync(target, "utf8"), "local-edits\n");

    assert.throws(() => {
      withPreservedFile(target, () => {
        writeFileSync(target, "clobbered-before-crash\n");
        throw new Error("build failed");
      });
    }, /build failed/);
    assert.equal(readFileSync(target, "utf8"), "local-edits\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
