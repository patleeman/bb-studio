import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import semver from "semver";
import {
  deleteInstalledPlugin,
  getInstalledPlugin,
  getInstalledPluginRegistration,
  upsertInstalledPlugin,
  type DbConnection,
  type InstalledPluginRow,
} from "@bb/db";
import type { PluginRuntimeStatus } from "@bb/server-contract";
import { uiTokenConfigured } from "../fork-import/bring-over/ui-token.js";
import {
  loadPluginAppBundle,
  validatePluginArtifactMeta,
} from "./app-bundle.js";
import {
  resolveBuiltinPluginRootPath,
  type BundledPluginDefinition,
  type BundledPluginRegistration,
} from "./builtin-registry.js";
import { readPluginManifest, type PluginManifest } from "./manifest.js";
import {
  isPluginSdkRangeSatisfied,
  pluginSdkRangeProblem,
} from "./sdk-compat.js";

export const FORK_BUNDLED_PLUGINS: readonly BundledPluginDefinition[] = [
  {
    name: "bb-studio",
    pluginId: "studio",
    autoInstall: true,
    defaultEnabled: true,
  },
];

export const ADOPT_GIT_PLUGIN_ENV = "BB_STUDIO_ADOPT_GIT_PLUGIN";
const HEADLESS_APPROVER_ENV = "BB_STUDIO_HEADLESS_APPROVER";

export function withForkBundledPlugins(
  registrations: readonly BundledPluginRegistration[],
  resolveRoot: (name: string) => string = resolveBuiltinPluginRootPath,
): BundledPluginRegistration[] {
  const names = new Set(registrations.map((plugin) => plugin.name));
  return [
    ...registrations,
    ...FORK_BUNDLED_PLUGINS.filter((plugin) => !names.has(plugin.name)).map(
      (plugin) => ({ ...plugin, rootDir: resolveRoot(plugin.name) }),
    ),
  ];
}

const replacedInstalls = new Map<string, string>();

function shouldAdoptForkBundledInstalls(env: NodeJS.ProcessEnv): boolean {
  if (
    env[ADOPT_GIT_PLUGIN_ENV] !== "1" &&
    env[HEADLESS_APPROVER_ENV] !== "1"
  ) {
    return false;
  }
  if (env.BB_APP_SURFACE?.trim().toLowerCase() === "desktop") {
    return false;
  }
  if ((env.BB_STUDIO_UI_TOKEN_SHA256?.trim().length ?? 0) > 0) {
    return false;
  }
  // If the desktop app gave this server a UI token hash (and headless mode has
  // not claimed the app-window check), keep desktop startup untouched.
  if (uiTokenConfigured() && env[HEADLESS_APPROVER_ENV] !== "1") {
    return false;
  }
  return true;
}

async function bundledAdoptionProblem(args: {
  rootDir: string;
  manifest: PluginManifest;
  installedVersion: string;
  appVersion: string | undefined;
}): Promise<string | null> {
  const { rootDir, manifest, installedVersion, appVersion } = args;
  if (
    semver.valid(manifest.version) === null ||
    semver.valid(installedVersion) === null
  ) {
    return `invalid semver (${installedVersion} -> ${manifest.version})`;
  }
  if (semver.lt(manifest.version, installedVersion)) {
    return `bundled version ${manifest.version} is older than installed ${installedVersion}`;
  }
  if (
    manifest.bbEngineRange !== undefined &&
    appVersion !== undefined &&
    !semver.satisfies(appVersion, manifest.bbEngineRange)
  ) {
    return `requires bb ${manifest.bbEngineRange}, running ${appVersion}`;
  }
  if (
    manifest.bbPluginSdkRange !== undefined &&
    !isPluginSdkRangeSatisfied(manifest.bbPluginSdkRange)
  ) {
    return pluginSdkRangeProblem(manifest.bbPluginSdkRange);
  }
  const expectedServer = resolve(rootDir, "dist", "server.js");
  if (manifest.serverEntry !== expectedServer || !existsSync(expectedServer)) {
    return "bundled server.js is not prebuilt";
  }
  const validateArtifact = async (
    artifact: "server" | "app" | "host",
  ): Promise<string | null> => {
    let raw: string;
    try {
      raw = await readFile(join(rootDir, "dist", `${artifact}.meta.json`), "utf8");
    } catch {
      return `missing dist/${artifact}.meta.json`;
    }
    return validatePluginArtifactMeta({
      artifact,
      raw,
      pluginId: manifest.id,
      pluginVersion: manifest.version,
    });
  };
  const serverProblem = await validateArtifact("server");
  if (serverProblem !== null) return serverProblem;
  if (manifest.appEntry !== undefined) {
    const expectedApp = resolve(rootDir, "dist", "app.js");
    if (manifest.appEntry !== expectedApp || !existsSync(expectedApp)) {
      return "bundled app.js is not prebuilt";
    }
    const appProblem = await validateArtifact("app");
    if (appProblem !== null) return appProblem;
    const appSnapshot = await loadPluginAppBundle(manifest.id, rootDir);
    if (
      appSnapshot.assets === null ||
      appSnapshot.state.bundle?.compatible !== true
    ) {
      return "bundled app bundle or one of its chunks is missing or incompatible";
    }
  }
  if (manifest.hostEntry !== undefined) {
    const expectedHost = resolve(rootDir, "dist", "host.js");
    if (manifest.hostEntry !== expectedHost || !existsSync(expectedHost)) {
      return "bundled host.js is not prebuilt";
    }
    const hostProblem = await validateArtifact("host");
    if (hostProblem !== null) return hostProblem;
  }
  return null;
}

/**
 * A bundled plugin's id can also hold a path install, which wins while its
 * folder is there. A path install whose folder is gone, or a removed install
 * from another source, gives the id back to the bundled copy: its row is
 * dropped here, before bb reconciles the bundled plugins, so reconciling
 * installs the bundled copy in its place. When opted in on a headless server
 * (`BB_STUDIO_ADOPT_GIT_PLUGIN=1` or `BB_STUDIO_HEADLESS_APPROVER=1`), an
 * active git or npm install of Studio is promoted in place once its semver,
 * engine ranges and prebuilt bundles check out; rollbackFailedBundledAdoptions
 * restores the prior row before artifact GC if activation fails.
 */
export async function releaseDeadBundledInstalls(args: {
  db: DbConnection;
  bundledPlugins: readonly BundledPluginRegistration[];
  appVersion?: string;
  env?: NodeJS.ProcessEnv;
  logger: { warn(message: string): void };
}): Promise<Map<string, InstalledPluginRow>> {
  const adoptedPrior = new Map<string, InstalledPluginRow>();
  const adoptAllowed = shouldAdoptForkBundledInstalls(args.env ?? process.env);
  for (const bundled of args.bundledPlugins) {
    let manifest: PluginManifest;
    try {
      manifest = await readPluginManifest(bundled.rootDir);
    } catch {
      continue;
    }
    const id = manifest.id;
    const row = getInstalledPluginRegistration(args.db, id);
    if (row === undefined || row.sourceKind === "builtin") continue;
    const removed = row.removedAt !== null;
    const shadowedForkBundled =
      adoptAllowed &&
      !removed &&
      row.sourceKind !== "path" &&
      FORK_BUNDLED_PLUGINS.some((plugin) => plugin.pluginId === id);
    if (shadowedForkBundled) {
      const problem = await bundledAdoptionProblem({
        rootDir: bundled.rootDir,
        manifest,
        installedVersion: row.version,
        appVersion: args.appVersion,
      });
      if (problem !== null) {
        args.logger.warn(
          `plugin ${id}: keeping ${row.source}; bundled copy was not adopted (${problem})`,
        );
        continue;
      }
      adoptedPrior.set(id, row);
      upsertInstalledPlugin(args.db, {
        id,
        source: `builtin:${bundled.name}`,
        provenance: { kind: "builtin" },
        sourceIntent: { kind: "builtin", name: bundled.name },
        exactResolution: { kind: "builtin" },
        updateState: {
          lastCheckAt: null,
          availableCompatibleVersion: null,
          newestIncompatibleVersion: null,
          statusDetail: null,
        },
        activeArtifactId: null,
        rootDir: bundled.rootDir,
        version: manifest.version,
        enabled: row.enabled,
        enabledFollowsDefault: row.enabledFollowsDefault,
      });
      const note = `bundled copy; adopted from ${row.source}`;
      replacedInstalls.set(id, note);
      args.logger.warn(`plugin ${id}: ${note}`);
      continue;
    }
    const missing =
      row.sourceKind === "path" &&
      !existsSync(join(row.rootDir, "package.json"));
    if (!removed && !missing) continue;
    deleteInstalledPlugin(args.db, id);
    const note = `bundled copy; ${row.source} was ${removed ? "removed" : "not found"}`;
    replacedInstalls.set(id, note);
    args.logger.warn(`plugin ${id}: ${note}`);
  }
  return adoptedPrior;
}

export async function rollbackFailedBundledAdoptions(args: {
  db: DbConnection;
  adoptedPrior: ReadonlyMap<string, InstalledPluginRow>;
  statuses: ReadonlyMap<
    string,
    { status: PluginRuntimeStatus; detail: string | null }
  >;
  disposeOne: (id: string) => Promise<void>;
  restoreRegistration: (row: InstalledPluginRow) => void;
  loadOne: (row: InstalledPluginRow) => Promise<string | null>;
  logger: { warn(message: string): void };
}): Promise<void> {
  for (const [id, prior] of args.adoptedPrior) {
    if (!prior.enabled) continue;
    const status = args.statuses.get(id);
    if (status?.status === "running") continue;
    await args.disposeOne(id);
    args.restoreRegistration(prior);
    replacedInstalls.delete(id);
    args.logger.warn(
      `plugin ${id}: bundled adoption failed (${status?.detail ?? status?.status ?? "not running"}); restored ${prior.source}`,
    );
    await args.loadOne(getInstalledPlugin(args.db, id) ?? prior);
  }
}

export function forkReplacedInstallNote(id: string): string | null {
  return replacedInstalls.get(id) ?? null;
}

export function forgetReplacedInstallNotes(): void {
  replacedInstalls.clear();
}

/**
 * The fork's bundled plugin ids (studio, …) are reserved like bb's own: an
 * install from git, npm or a catalog can't claim one (Studio alone may keep
 * deleted threads, by id). A path install still may: that is how a local
 * Studio checkout replaces the bundled copy (see releaseDeadBundledInstalls).
 */
export function refuseForkBundledShadow(
  pluginId: string,
  sourceKind: string | undefined,
): void {
  if (sourceKind === "path") return;
  const bundled = FORK_BUNDLED_PLUGINS.find(
    (plugin) => plugin.pluginId === pluginId,
  );
  if (bundled === undefined) return;
  throw new Error(
    `install refused: plugin id "${pluginId}" is reserved by the bundled plugin "${bundled.name}"; install "builtin:${bundled.name}" instead`,
  );
}
