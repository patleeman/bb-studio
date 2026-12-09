#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertStudioVersion,
  parseStudioRelease,
} from "../../apps/desktop/scripts/studio-release.fork.mjs";

export const REQUIRED_SERVER_TARBALL_ENTRIES = [
  "package/package.json",
  "package/dist/bb-app.js",
  "package/dist/bb-server.js",
  "package/dist/bb-host-daemon.js",
  "package/dist/bb.js",
  "package/host-daemon/dist/bb",
  "package/host-daemon/dist/bbs",
  "package/host-daemon/dist/bb-studio",
  "package/host-daemon/dist/daemon-bundle.mjs",
  "package/server/dist/builtin-plugins/bb-studio/package.json",
  "package/server/dist/builtin-plugins/bb-studio/dist/server.js",
  "package/server/dist/builtin-plugins/bb-studio/dist/server.meta.json",
  "package/server/dist/builtin-plugins/bb-studio/dist/app.js",
  "package/server/dist/builtin-plugins/bb-studio/dist/app.meta.json",
];

export function serverTarballName(version) {
  assertStudioVersion(version, "server tarball version");
  return `BB-Studio-Server-${version}.tgz`;
}

export function missingServerTarballEntries(entries) {
  const present = new Set(entries.map((entry) => entry.trim()).filter(Boolean));
  return REQUIRED_SERVER_TARBALL_ENTRIES.filter((entry) => !present.has(entry));
}

export function stripNestedPackIgnoreFiles(builtinPluginsDir) {
  if (!existsSync(builtinPluginsDir)) return;
  for (const entry of readdirSync(builtinPluginsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pluginDir = join(builtinPluginsDir, entry.name);
    for (const ignoreName of [".gitignore", ".npmignore"]) {
      rmSync(join(pluginDir, ignoreName), { force: true });
    }
  }
}

export function withPreservedFile(filePath, work) {
  const existed = existsSync(filePath);
  const original = existed ? readFileSync(filePath) : null;
  try {
    return work();
  } finally {
    if (original === null) {
      rmSync(filePath, { force: true });
    } else if (
      !existsSync(filePath) ||
      Buffer.compare(readFileSync(filePath), original) !== 0
    ) {
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, original);
    }
  }
}

export function packPreparedBbApp({
  bbAppDir,
  outDir,
  version,
  execPack = (cwd, destination) =>
    execFileSync("npm", ["pack", "--pack-destination", destination], {
      cwd,
      encoding: "utf8",
    }),
  listTarEntries = (tarballPath) =>
    execFileSync("tar", ["-tzf", tarballPath], { encoding: "utf8" }).split(
      /\r?\n/u,
    ),
}) {
  stripNestedPackIgnoreFiles(join(bbAppDir, "server/dist/builtin-plugins"));
  mkdirSync(outDir, { recursive: true });
  const stageDir = mkdtempSync(join(outDir, ".pack-server-"));
  try {
    const stdout = execPack(bbAppDir, stageDir);
    const packedFile = stdout.trim().split(/\r?\n/u).at(-1);
    if (!packedFile) {
      throw new Error("npm pack did not report a tarball filename");
    }
    const stagedPath = join(stageDir, packedFile);
    const missing = missingServerTarballEntries(listTarEntries(stagedPath));
    if (missing.length > 0) {
      throw new Error(
        `${serverTarballName(version)} is missing required server entries: ${missing.join(", ")}`,
      );
    }
    const targetPath = join(outDir, serverTarballName(version));
    renameSync(stagedPath, targetPath);
    return targetPath;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

function fail(message) {
  console.error(`pack-server: ${message}`);
  process.exit(1);
}

function runChecked(cwd, command, argv) {
  const result = spawnSync(command, argv, { cwd, stdio: "inherit" });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${argv.join(" ")} failed (exit ${result.status})`,
    );
  }
}

function main(argv) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const option = (name) => {
    const index = argv.indexOf(name);
    return index === -1 ? null : (argv[index + 1] ?? null);
  };
  const flag = (name) => argv.includes(name);
  const packages = option("--packages");
  const out = option("--out");
  const skipBuild = flag("--skip-build");

  if (flag("--help") || out === null || (!skipBuild && packages === null)) {
    console.log(`Build and pack BB Studio's headless server tarball (bb-app + bundled Studio).

  node scripts/fork/pack-server.mjs --packages <monorepo plugins/packages> --out <dir> [--version <x.y.z>]
  node scripts/fork/pack-server.mjs --skip-build --out <dir> [--version <x.y.z>]

Builds @bb/cli and bb-app, bundles bb-studio into packages/bb-app/server/dist/builtin-plugins,
and writes BB-Studio-Server-<version>.tgz to --out.`);
    process.exit(flag("--help") ? 0 : 2);
  }

  try {
    const releaseJsonPath = join(root, "apps/desktop/studio-release.fork.json");
    const version =
      option("--version") ??
      parseStudioRelease(readFileSync(releaseJsonPath, "utf8")).version;
    assertStudioVersion(version, "--version");

    const bbAppDir = join(root, "packages/bb-app");
    if (!existsSync(join(bbAppDir, "package.json"))) {
      throw new Error(`${bbAppDir}/package.json is missing`);
    }

    if (!skipBuild) {
      withPreservedFile(join(root, "apps/web/src/routeTree.gen.ts"), () => {
        runChecked(root, "pnpm", [
          "exec",
          "turbo",
          "run",
          "build",
          "--filter=@bb/cli",
          "--filter=bb-app",
        ]);
        runChecked(root, process.execPath, [
          "scripts/fork/bundle-studio-plugins.mjs",
          "--packages",
          resolve(packages),
          "--out",
          join(bbAppDir, "server/dist/builtin-plugins"),
        ]);
      });
    }

    const tarball = packPreparedBbApp({
      bbAppDir,
      outDir: resolve(out),
      version,
    });
    console.log(`packed ${tarball}`);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
