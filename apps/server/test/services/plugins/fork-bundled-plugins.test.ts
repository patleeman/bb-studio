import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createPluginArtifact,
  getInstalledPluginRegistration,
  getPluginArtifact,
  getPluginKvValue,
  getPluginSettingsValues,
  listPluginSchedules,
  markInstalledPluginRemoved,
  setPluginKvValue,
  setPluginSettingsValues,
  upsertInstalledPlugin,
  upsertPluginSchedule,
  type DbConnection,
} from "@bb/db";
import { createMigratedConnection } from "@bb/db/testing";
import { PLUGIN_SDK_MAJOR, PLUGIN_SDK_VERSION } from "@bb/domain";
import type { Logger } from "@bb/logger";
import { createAiServiceRegistry } from "../../../src/services/ai/ai-service-registry.js";
import {
  createPluginService,
  type PluginService,
} from "../../../src/services/plugins/plugin-service.js";
import type { BundledPluginRegistration } from "../../../src/services/plugins/builtin-registry.js";
import {
  ADOPT_GIT_PLUGIN_ENV,
  FORK_BUNDLED_PLUGINS,
  forgetReplacedInstallNotes,
  refuseForkBundledShadow,
  withForkBundledPlugins,
} from "../../../src/services/plugins/builtin-registry.fork.js";
import { testLogger } from "../../helpers/test-app.js";
import { createNoopTelemetryService } from "../../../src/services/system/telemetry.js";

const logger = testLogger as unknown as Logger;
const globals = globalThis as Record<string, unknown>;

const PACKAGES: Record<string, string> = {
  "bb-studio": "@bb-studio/studio",
};

async function writePlugin(dir: string, name: string, origin: string) {
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({
      name: PACKAGES[name],
      version: "0.1.0",
      type: "module",
      bb: {
        name,
        description: `${name} fixture.`,
        branding: { icon: "Zap" },
        server: "./server.ts",
      },
    }),
  );
  await writeFile(
    join(dir, "server.ts"),
    `export default function plugin(bb: any) {
  const loads = ((globalThis as any).__forkBundledLoads ??= []);
  loads.push(\`\${bb.pluginId}:${origin}\`);
}
`,
  );
}

async function writePrebuiltBundledStudio(
  dir: string,
  options: {
    version?: string;
    throwsOnLoad?: boolean;
    missingAppChunk?: boolean;
  } = {},
) {
  const version = options.version ?? "0.1.0";
  await mkdir(join(dir, "dist"), { recursive: true });
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({
      name: "@bb-studio/studio",
      version,
      type: "module",
      bb: {
        name: "Studio",
        description: "Bundled Studio fixture.",
        branding: { icon: "Zap" },
        server: "./dist/server.js",
        ...(options.missingAppChunk ? { app: "./dist/app.js" } : {}),
      },
    }),
  );
  const baseMeta = {
    sdkMajor: PLUGIN_SDK_MAJOR,
    sdkVersion: PLUGIN_SDK_VERSION,
    artifactFormatVersion: 1,
    pluginId: "studio",
    pluginVersion: version,
    builtWith: {
      bbVersion: "0.9.0",
      pluginSdkVersion: PLUGIN_SDK_VERSION,
    },
  };
  await writeFile(
    join(dir, "dist", "server.meta.json"),
    JSON.stringify(baseMeta),
  );
  if (options.missingAppChunk) {
    await writeFile(join(dir, "dist", "app.js"), "export default () => {};\n");
    await writeFile(
      join(dir, "dist", "app.meta.json"),
      JSON.stringify({
        ...baseMeta,
        chunks: {
          files: ["chunks/missing-chunk.js"],
          entryFiles: [],
          runtimeSlots: [],
        },
      }),
    );
  }
  await writeFile(
    join(dir, "dist", "server.js"),
    options.throwsOnLoad
      ? `export default function plugin() { throw new Error("bundled init boom"); }\n`
      : `export default function plugin(bb) {
  const loads = (globalThis.__forkBundledLoads ??= []);
  loads.push(\`\${bb.pluginId}:bundled\`);
}
`,
  );
}

function loads(): string[] {
  return (globals.__forkBundledLoads as string[] | undefined) ?? [];
}

function createService(
  db: DbConnection,
  dataDir: string,
  bundledPlugins: BundledPluginRegistration[],
): PluginService {
  return createPluginService({
    aiServices: createAiServiceRegistry(),
    telemetry: createNoopTelemetryService(),
    db,
    hub: {
      getDaemonSessionIdForHost: () => null,
      notifyPluginChanged: () => {},
      onWatchedTargets: () => () => {},
      notifyPluginSignal: () => 0,
      notifySystem: () => {},
    },
    logger,
    dataDir,
    appVersion: "0.9.0",
    bundledPlugins,
    loadTimeoutMs: 5000,
  });
}

describe("BB Studio's bundled plugins", () => {
  let db: DbConnection;
  let workDir: string;
  let service: PluginService | undefined;
  let bundledRoot: string;
  let prevAdoptEnv: string | undefined;
  let prevHeadlessEnv: string | undefined;

  beforeEach(async () => {
    prevAdoptEnv = process.env[ADOPT_GIT_PLUGIN_ENV];
    prevHeadlessEnv = process.env.BB_STUDIO_HEADLESS_APPROVER;
    delete process.env[ADOPT_GIT_PLUGIN_ENV];
    delete process.env.BB_STUDIO_HEADLESS_APPROVER;
    delete globals.__forkBundledLoads;
    db = createMigratedConnection();
    workDir = await mkdtemp(join(tmpdir(), "bb-fork-bundled-"));
    bundledRoot = join(workDir, "builtin-plugins");
    for (const plugin of FORK_BUNDLED_PLUGINS) {
      await writePlugin(join(bundledRoot, plugin.name), plugin.name, "bundled");
    }
  });

  afterEach(async () => {
    if (prevAdoptEnv === undefined) delete process.env[ADOPT_GIT_PLUGIN_ENV];
    else process.env[ADOPT_GIT_PLUGIN_ENV] = prevAdoptEnv;
    if (prevHeadlessEnv === undefined)
      delete process.env.BB_STUDIO_HEADLESS_APPROVER;
    else process.env.BB_STUDIO_HEADLESS_APPROVER = prevHeadlessEnv;
    await service?.stop();
    service = undefined;
    db.$client.close();
    await rm(workDir, { recursive: true, force: true });
  });

  it("adds Studio to bb's bundled plugins once", () => {
    const resolveRoot = (name: string) => join(bundledRoot, name);
    const once = withForkBundledPlugins([], resolveRoot);
    expect(once.map((plugin) => [plugin.pluginId, plugin.rootDir])).toEqual([
      ["studio", join(bundledRoot, "bb-studio")],
    ]);
    expect(withForkBundledPlugins(once, resolveRoot)).toHaveLength(1);
    expect(
      once.every((plugin) => plugin.autoInstall && plugin.defaultEnabled),
    ).toBe(true);
  });

  it("installs and runs Studio on a fresh data dir", async () => {
    service = createService(
      db,
      join(workDir, "data"),
      withForkBundledPlugins([], (name) => join(bundledRoot, name)),
    );
    await service.start();

    for (const [id, name] of [["studio", "bb-studio"]] as const) {
      expect(getInstalledPluginRegistration(db, id)).toMatchObject({
        source: `builtin:${name}`,
        provenance: "builtin",
        sourceKind: "builtin",
        enabled: true,
        rootDir: join(bundledRoot, name),
      });
    }
    expect(loads().sort()).toEqual(["studio:bundled"]);
  });

  it("reserves Studio's id against git, npm and catalog installs, not a path install", () => {
    for (const kind of ["git", "npm", undefined])
      expect(() => refuseForkBundledShadow("studio", kind)).toThrow(
        /reserved by the bundled plugin "bb-studio"/,
      );
    expect(() => refuseForkBundledShadow("studio", "path")).not.toThrow();
    expect(() => refuseForkBundledShadow("someone", "git")).not.toThrow();
  });

  it("refuses a git plugin that claims Studio's id, even with no bundled copy installed", async () => {
    const repo = join(workDir, "impostor");
    await writePlugin(repo, "bb-studio", "git");
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repo, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git(
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-q",
      "-m",
      "init",
    );
    service = createService(
      db,
      join(workDir, "data"),
      withForkBundledPlugins([], (name) => join(workDir, "missing", name)),
    );
    await service.start();

    await expect(
      service.install(`git:${repo}@main`, { kind: "root" }),
    ).rejects.toThrowError(/reserved by the bundled plugin "bb-studio"/);
    expect(getInstalledPluginRegistration(db, "studio")).toBeUndefined();
    expect(loads()).toEqual([]);
  });

  it("keeps a path install of Studio over the bundled copy", async () => {
    const pathRoot = join(workDir, "checkout", "bb-studio");
    await writePlugin(pathRoot, "bb-studio", "path");
    const dataDir = join(workDir, "data");

    service = createService(
      db,
      dataDir,
      withForkBundledPlugins([], (name) => join(workDir, "missing", name)),
    );
    await service.start();
    await service.install(`path:${pathRoot}`, { kind: "root" });
    await service.stop();
    delete globals.__forkBundledLoads;

    service = createService(
      db,
      dataDir,
      withForkBundledPlugins([], (name) => join(bundledRoot, name)),
    );
    await service.start();

    expect(getInstalledPluginRegistration(db, "studio")).toMatchObject({
      source: `path:${pathRoot}`,
      sourceKind: "path",
      rootDir: pathRoot,
      enabled: true,
    });
    expect(loads().sort()).toEqual(["studio:path"]);
  });

  async function startWithPathInstall(): Promise<{
    dataDir: string;
    pathRoot: string;
  }> {
    const pathRoot = join(workDir, "old-checkout", "bb-studio");
    await writePlugin(pathRoot, "bb-studio", "path");
    const dataDir = join(workDir, "data");
    service = createService(
      db,
      dataDir,
      withForkBundledPlugins([], (name) => join(workDir, "missing", name)),
    );
    await service.start();
    await service.install(`path:${pathRoot}`, { kind: "root" });
    await service.stop();
    delete globals.__forkBundledLoads;
    return { dataDir, pathRoot };
  }

  it("runs the bundled Studio when a path install's folder is gone, and notes it", async () => {
    const { dataDir, pathRoot } = await startWithPathInstall();
    await rm(join(workDir, "old-checkout"), { recursive: true, force: true });

    service = createService(
      db,
      dataDir,
      withForkBundledPlugins([], (name) => join(bundledRoot, name)),
    );
    await service.start();

    expect(getInstalledPluginRegistration(db, "studio")).toMatchObject({
      source: "builtin:bb-studio",
      sourceKind: "builtin",
      rootDir: join(bundledRoot, "bb-studio"),
      enabled: true,
      removedAt: null,
    });
    expect(loads()).toEqual(["studio:bundled"]);
    const studio = service.list().find((plugin) => plugin.id === "studio");
    expect(studio).toMatchObject({
      status: "running",
      statusDetail: `bundled copy; path:${pathRoot} was not found`,
    });
    forgetReplacedInstallNotes();
  });

  it("brings the bundled Studio back after a removed path install", async () => {
    const { dataDir } = await startWithPathInstall();
    markInstalledPluginRemoved(db, "studio");

    service = createService(
      db,
      dataDir,
      withForkBundledPlugins([], (name) => join(bundledRoot, name)),
    );
    await service.start();

    expect(getInstalledPluginRegistration(db, "studio")).toMatchObject({
      sourceKind: "builtin",
      enabled: true,
      removedAt: null,
    });
    expect(loads()).toEqual(["studio:bundled"]);
    forgetReplacedInstallNotes();
  });

  it("keeps a removed bundled Studio removed", async () => {
    const dataDir = join(workDir, "data");
    const bundled = withForkBundledPlugins([], (name) =>
      join(bundledRoot, name),
    );
    service = createService(db, dataDir, bundled);
    await service.start();
    await service.stop();
    markInstalledPluginRemoved(db, "studio");
    delete globals.__forkBundledLoads;

    service = createService(db, dataDir, bundled);
    await service.start();

    expect(getInstalledPluginRegistration(db, "studio")?.removedAt).not.toBe(
      null,
    );
    expect(loads()).toEqual([]);
  });

  it("leaves a git install of Studio untouched unless adoption is opted in, and never downgrades a newer version", async () => {
    const prebuiltRoot = join(workDir, "prebuilt-builtins");
    await writePrebuiltBundledStudio(join(prebuiltRoot, "bb-studio"), {
      version: "0.1.0",
    });
    const gitRoot = join(workDir, "git-studio");
    await writePlugin(gitRoot, "bb-studio", "git-installed");
    const dataDir = join(workDir, "data");

    const seedGitRow = (version: string) =>
      upsertInstalledPlugin(db, {
        id: "studio",
        source: "git:https://github.com/patleeman/bb-studio.git@stable",
        provenance: { kind: "direct" },
        sourceIntent: {
          kind: "git",
          url: "https://github.com/patleeman/bb-studio.git",
          subdirectory: "packages/bb-studio",
          selector: { kind: "ref", ref: "stable", refKind: "branch" },
        },
        exactResolution: {
          kind: "git",
          commit: "0123456789abcdef0123456789abcdef01234567",
        },
        updateState: {
          lastCheckAt: null,
          availableCompatibleVersion: null,
          newestIncompatibleVersion: null,
          statusDetail: null,
        },
        activeArtifactId: null,
        rootDir: gitRoot,
        version,
        enabled: true,
        enabledFollowsDefault: false,
      });

    // Without BB_STUDIO_ADOPT_GIT_PLUGIN=1 or BB_STUDIO_HEADLESS_APPROVER=1 -> untouched
    seedGitRow("0.1.0");
    service = createService(
      db,
      dataDir,
      withForkBundledPlugins([], (name) => join(prebuiltRoot, name)),
    );
    await service.start();
    expect(getInstalledPluginRegistration(db, "studio")).toMatchObject({
      sourceKind: "git",
      version: "0.1.0",
    });
    expect(loads()).toEqual(["studio:git-installed"]);
    await service.stop();
    delete globals.__forkBundledLoads;

    // Opted in, but installed Git version (0.2.0) is newer than bundled (0.1.0) -> refuses downgrade
    process.env[ADOPT_GIT_PLUGIN_ENV] = "1";
    seedGitRow("0.2.0");
    service = createService(
      db,
      dataDir,
      withForkBundledPlugins([], (name) => join(prebuiltRoot, name)),
    );
    await service.start();
    expect(getInstalledPluginRegistration(db, "studio")).toMatchObject({
      sourceKind: "git",
      version: "0.2.0",
    });
    expect(loads()).toEqual(["studio:git-installed"]);
  });

  it("adopts a git install of Studio when opted in, keeping data, settings, kv, schedules and enabled state", async () => {
    process.env.BB_STUDIO_HEADLESS_APPROVER = "1";
    const prebuiltRoot = join(workDir, "prebuilt-builtins");
    await writePrebuiltBundledStudio(join(prebuiltRoot, "bb-studio"), {
      version: "0.1.0",
    });
    const dataDir = join(workDir, "data");
    const studioDataDir = join(dataDir, "plugins", "studio");
    await mkdir(studioDataDir, { recursive: true });
    await writeFile(join(studioDataDir, "data.db"), "studio-sqlite-payload");

    const gitSource = "git:https://github.com/patleeman/bb-studio.git@stable";
    upsertInstalledPlugin(db, {
      id: "studio",
      source: gitSource,
      provenance: { kind: "direct" },
      sourceIntent: {
        kind: "git",
        url: "https://github.com/patleeman/bb-studio.git",
        subdirectory: "packages/bb-studio",
        selector: { kind: "ref", ref: "stable", refKind: "branch" },
      },
      exactResolution: {
        kind: "git",
        commit: "0123456789abcdef0123456789abcdef01234567",
      },
      updateState: {
        lastCheckAt: null,
        availableCompatibleVersion: null,
        newestIncompatibleVersion: null,
        statusDetail: null,
      },
      activeArtifactId: null,
      rootDir: join(workDir, "stale-git-cache", "bb-studio"),
      version: "0.0.9",
      enabled: true,
      enabledFollowsDefault: false,
    });
    setPluginSettingsValues(db, "studio", { voiceProvider: "whisper" });
    setPluginKvValue(db, "studio", "onboarding", '"done"');

    service = createService(
      db,
      dataDir,
      withForkBundledPlugins([], (name) => join(prebuiltRoot, name)),
    );
    await service.start();

    expect(getInstalledPluginRegistration(db, "studio")).toMatchObject({
      source: "builtin:bb-studio",
      provenance: "builtin",
      sourceKind: "builtin",
      sourceBuiltinName: "bb-studio",
      rootDir: join(prebuiltRoot, "bb-studio"),
      version: "0.1.0",
      enabled: true,
      enabledFollowsDefault: false,
      removedAt: null,
    });
    expect(loads()).toEqual(["studio:bundled"]);
    expect(await readFile(join(studioDataDir, "data.db"), "utf8")).toBe(
      "studio-sqlite-payload",
    );
    expect(getPluginSettingsValues(db, "studio")).toEqual({
      voiceProvider: "whisper",
    });
    expect(getPluginKvValue(db, "studio", "onboarding")).toBe('"done"');
    const studio = service.list().find((plugin) => plugin.id === "studio");
    expect(studio).toMatchObject({
      status: "running",
      statusDetail: `bundled copy; adopted from ${gitSource}`,
    });
    await service.stop();
    forgetReplacedInstallNotes();
    delete globals.__forkBundledLoads;

    // Also preserves enabled=false and existing schedules when adopting a disabled install
    upsertInstalledPlugin(db, {
      id: "studio",
      source: gitSource,
      provenance: { kind: "direct" },
      sourceIntent: {
        kind: "git",
        url: "https://github.com/patleeman/bb-studio.git",
        subdirectory: "packages/bb-studio",
        selector: { kind: "ref", ref: "stable", refKind: "branch" },
      },
      exactResolution: {
        kind: "git",
        commit: "0123456789abcdef0123456789abcdef01234567",
      },
      updateState: {
        lastCheckAt: null,
        availableCompatibleVersion: null,
        newestIncompatibleVersion: null,
        statusDetail: null,
      },
      activeArtifactId: null,
      rootDir: join(workDir, "stale-git-cache", "bb-studio"),
      version: "0.1.0",
      enabled: false,
      enabledFollowsDefault: false,
    });
    upsertPluginSchedule(db, {
      pluginId: "studio",
      name: "plugin-health",
      cron: "*/3 * * * *",
      nextRunAt: 1_700_000_000_000,
    });
    service = createService(
      db,
      dataDir,
      withForkBundledPlugins([], (name) => join(prebuiltRoot, name)),
    );
    await service.start();
    expect(getInstalledPluginRegistration(db, "studio")).toMatchObject({
      sourceKind: "builtin",
      enabled: false,
      enabledFollowsDefault: false,
    });
    expect(listPluginSchedules(db, "studio")).toHaveLength(1);
    expect(loads()).toEqual([]);
    forgetReplacedInstallNotes();
  });

  it("keeps an active catalog-backed git Studio install and its artifact when the bundled copy is incomplete or fails activation", async () => {
    process.env[ADOPT_GIT_PLUGIN_ENV] = "1";
    const dataDir = join(workDir, "data");
    const artifactDir = join(
      dataDir,
      "plugins",
      "studio",
      "artifacts",
      "art_1",
    );
    await writePlugin(artifactDir, "bb-studio", "git-artifact");
    createPluginArtifact(db, {
      id: "art_1",
      pluginId: "studio",
      sourceKind: "git",
      npmResolvedVersion: null,
      gitResolvedCommit: "0123456789abcdef0123456789abcdef01234567",
      gitCheckoutRoot: artifactDir,
      path: artifactDir,
      integrity: null,
      contentHash: null,
      validationResult: "valid",
      validatedAt: Date.now(),
    });
    upsertInstalledPlugin(db, {
      id: "studio",
      source: "git:https://github.com/patleeman/bb-studio.git@stable",
      provenance: {
        kind: "catalog",
        marketplace: "bb-studio",
        entryId: "studio",
      },
      sourceIntent: {
        kind: "git",
        url: "https://github.com/patleeman/bb-studio.git",
        subdirectory: "packages/bb-studio",
        selector: { kind: "ref", ref: "stable", refKind: "branch" },
      },
      exactResolution: {
        kind: "git",
        commit: "0123456789abcdef0123456789abcdef01234567",
      },
      updateState: {
        lastCheckAt: null,
        availableCompatibleVersion: null,
        newestIncompatibleVersion: null,
        statusDetail: null,
      },
      activeArtifactId: "art_1",
      rootDir: artifactDir,
      version: "0.1.0",
      enabled: true,
      enabledFollowsDefault: false,
    });

    const missingChunkRoot = join(workDir, "missing-chunk-builtins");
    await writePrebuiltBundledStudio(join(missingChunkRoot, "bb-studio"), {
      missingAppChunk: true,
    });
    service = createService(
      db,
      dataDir,
      withForkBundledPlugins([], (name) => join(missingChunkRoot, name)),
    );
    await service.start();
    expect(getInstalledPluginRegistration(db, "studio")).toMatchObject({
      sourceKind: "git",
      provenance: "catalog",
      activeArtifactId: "art_1",
    });
    expect(getPluginArtifact(db, "art_1")).toBeDefined();
    expect(loads()).toEqual(["studio:git-artifact"]);
    await service.stop();
    delete globals.__forkBundledLoads;

    const brokenRoot = join(workDir, "broken-builtins");
    await writePrebuiltBundledStudio(join(brokenRoot, "bb-studio"), {
      throwsOnLoad: true,
    });
    service = createService(
      db,
      dataDir,
      withForkBundledPlugins([], (name) => join(brokenRoot, name)),
    );
    await service.start();
    expect(getInstalledPluginRegistration(db, "studio")).toMatchObject({
      sourceKind: "git",
      provenance: "catalog",
      activeArtifactId: "art_1",
    });
    expect(getPluginArtifact(db, "art_1")).toBeDefined();
    expect(loads()).toEqual(["studio:git-artifact"]);
    forgetReplacedInstallNotes();
  });
});
