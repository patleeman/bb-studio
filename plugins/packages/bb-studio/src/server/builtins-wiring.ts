import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { registerArtifacts } from "../artifacts/server";
import { displayTitle as artifactTitle, versionType as artifactVersionType } from "../artifacts/server/store";
import type { Bots } from "../bot/bot";
import type { ChangeLog } from "../changes";
import { registerCode } from "../code/server";
import { leanFor, type LeanStore } from "../context-lean";
import { registerDashboards } from "../dashboards/server";
import { registerDecisions } from "../decisions/server";
import { registerDesign } from "../design/server";
import { moveOrphanDrawings, registerDraw } from "../draw/server";
import { registerExploreBuiltin } from "../explore/server";
import { errorText, StudioHub } from "../hub";
import type { ItemIndex } from "../item-index";
import { itemType, type ItemType } from "../item-model";
import { builtinOn, KindSettingsStore, resolveKinds, routeProviders, type KindRoute } from "../kinds";
import { STUDIO_PLUGIN_ID } from "../kit/contract";
import { hostApproval } from "../kit/host-approval";
import { indexItem } from "../kit/server/studio-index";
import { MIGRATIONS } from "../migrations";
import { registerMinis } from "../minis/server";
import { registerPages } from "../pages/server";
import { refreshProviderFamilies } from "../provider-family";
import { importReactionsSettings } from "../reactions/server";
import { registerRouter } from "../router/register";
import type { SearchIndex } from "../search-index";
import type { StudioServices } from "../services";
import { registerSettings } from "../settings/register";
import { STUDIO_SETTINGS } from "../settings/schema";
import { createSkillsRegistryGate } from "../skills-registry";
import { skillsRegistryContract } from "../skills-registry-contract";
import { studioDataContract } from "../studio-data/contract";
import { studioDataStatus } from "../studio-data/preview";
import { registerTalk, type TalkSettingsHandle } from "../talk/server";
import { registerThreadExportHook } from "../thread-export-hook";
import { registerWorkbenchAgent } from "../workbench-agent/server";

export interface BuiltinsWiringDeps {
  bb: BbPluginApi;
  db: ReturnType<BbPluginApi["storage"]["database"]>;
  services: StudioServices;
  changes: ChangeLog;
  itemIndex: ItemIndex;
  notifyBuiltin: (pluginId: string, ids?: string[]) => Promise<void>;
  recordActivity: (event: Parameters<StudioServices["recordActivity"]>[0]) => ReturnType<StudioServices["recordActivity"]>;
  setTypeIsOn: (fn: (type: ItemType) => boolean) => void;
  getSearchIndex: () => SearchIndex;
  getBots: () => Bots;
  getEntryTitle: (kind: "automation" | "todo", id: string) => Promise<string | null>;
  getRunnerDispatch: (context: { thread: { id: string } }) => Promise<{ action: "reject"; message: string } | null>;
  getLeanStore: () => LeanStore | null;
}

/**
 * Registers all built-in Studio kinds (artifacts, whiteboards, designs,
 * dashboards, mini apps, code, workbench, pages, recordings), settings,
 * decisions, model router, explore, reactions import, skills registry gate,
 * kind settings, and the StudioHub instance.
 */
export async function setupBuiltins({
  bb,
  db,
  services,
  changes,
  itemIndex,
  notifyBuiltin,
  recordActivity,
  setTypeIsOn,
  getSearchIndex,
  getBots,
  getEntryTitle,
  getRunnerDispatch,
  getLeanStore,
}: BuiltinsWiringDeps) {
  // Kinds built into Studio (docs/merging-add-ons.md); the hub calls them in-process.
  let appCards = false;
  const artifacts = registerArtifacts(bb, db, services, notifyBuiltin, () => appCards);
  bb.onDispose(() => artifacts.dispose());
  const drawings = registerDraw(bb, db, services, notifyBuiltin);
  bb.onDispose(() => drawings.dispose());
  const designs = registerDesign(bb, db, services, notifyBuiltin);
  bb.onDispose(() => designs.dispose());
  const dashboards = registerDashboards(bb, db, notifyBuiltin);
  bb.onDispose(() => dashboards.dispose());
  // Mini apps' `playground.bb.studio.list` reads the collection through the hub, made below.
  const minis = registerMinis(bb, db, services, notifyBuiltin, {
    appCards: () => appCards,
    artifactSource: (id) => {
      const artifact = artifacts.store.get(id);
      if (!artifact) return null;
      if (artifactVersionType(artifact.version) !== "html") throw new Error("Only an HTML artifact can become a mini app.");
      const bytes = artifacts.store.bytes(artifact.version.sha256);
      if (!bytes) return null;
      return { title: artifactTitle(artifact), html: bytes.toString("utf8"), state: artifacts.liveState(id), projectId: artifact.project_id };
    },
    studioList: async ({ query, kind, limit }) => {
      const { items } = await hub.overview();
      const needle = query?.trim().toLowerCase() ?? "";
      return items
        .filter((item) => !item.archived && (!kind || item.kind === kind) && (!needle || item.title.toLowerCase().includes(needle)))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, limit)
        .map((item) => ({ id: `${item.pluginId}:${item.id}`, kind: item.kind, title: item.title, href: item.href ?? null, updatedAt: item.updatedAt ?? null }));
    },
  });
  bb.onDispose(() => minis.dispose());
  // Studio's settings (src/settings): BB draws only the API keys; everything
  // else is in Studio's own storage, shown in Studio's grouped sections. On the
  // first load after the move, the old values migrate once. `settings` merges
  // both under the keys Talk, Pages, Explore, Reactions, Decisions,
  // thread resume, hands-free voice and Todos always used.
  const { settings, store: studioSettings } = await registerSettings(bb, STUDIO_PLUGIN_ID);
  const code = registerCode(bb, db);
  // Talk recordings live in TalkStore, not ItemIndex; assign once registerTalk initializes.
  let recordingTitle: (id: string) => string | null = () => null;
  const threadWorkspace = registerWorkbenchAgent(bb, db, {
    itemTitle: (id) => itemIndex.get(id)?.title ?? recordingTitle(id) ?? getSearchIndex().titleOf(id),
    // `bots` is made further down; a tool is only called once the plugin has loaded.
    botName: (id) => getBots().stored(id)?.name ?? null,
    entryTitle: (kind, id) => getEntryTitle(kind, id),
  });
  // BB allows one message.dispatch hook per plugin; Decisions owns it and asks
  // the runner guard (assigned below, once runners exist) first.
  const decisions = await registerDecisions(bb, settings, (context) => getRunnerDispatch(context));
  // The model router (src/router): Auto in the pickers, rules picked by Jev, the usage-limit notice.
  // Auto reports whether its pick runs lean (Settings › Agent context); the lean settings load further down.
  // Which providers are ACP agents (src/provider-family.ts): the router, Lean and moves ask synchronously.
  // Not awaited: BB answers `providers.list` only once every plugin has loaded, this one included.
  void refreshProviderFamilies(bb.sdk.providers, true);
  const modelRouter = await registerRouter(bb, { systemOne: decisions.ask.systemOne }, { lean: (providerId, model) => leanFor(getLeanStore()?.current ?? {}, providerId, model) });
  let settingValues: Record<string, unknown> = await settings.get();
  appCards = settingValues.appCards === true;
  const explore = registerExploreBuiltin(bb, db, settingValues);
  settings.onChange((next) => {
    settingValues = next;
    appCards = next.appCards === true;
    explore.update(next);
  });
  registerThreadExportHook(bb, () => ({ enabled: settingValues.exportDeletedThreads === true, folder: typeof settingValues.exportDeletedThreadsFolder === "string" ? settingValues.exportDeletedThreadsFolder : "" }));
  const skillsRegistry = createSkillsRegistryGate({ hooks: (bb as { experimental_hooks?: object }).experimental_hooks, kv: bb.storage.kv, approval: hostApproval(bb) });
  bb.rpc.register(studioDataContract, {
    "studioData.status": () => studioDataStatus(bb.server.experimental_dataDir, db, MIGRATIONS),
  });
  bb.rpc.register(skillsRegistryContract, {
    "skillsRegistry.state": () => skillsRegistry.state(),
    "skillsRegistry.set": ({ enabled }) => skillsRegistry.set(enabled),
  });
  // Reactions keep only settings: copy the old plugin's once, in the background.
  const reactionsImport = {
    plugins: bb.sdk.plugins,
    kv: bb.storage.kv,
    settings: { get: () => settings.get(), set: (values: Record<string, unknown>) => settings.experimental_set(values) },
  };
  void importReactionsSettings(reactionsImport).then((applied) => { if (applied) bb.log.info(`Copied Studio Reactions settings (${applied.join(", ") || "none changed"}).`); })
    .catch((error) => bb.log.warn(`Couldn't copy Studio Reactions settings: ${errorText(error)}`));
  const pages = registerPages(bb, db, {
    snapshotsPerPage: () => Number(settingValues.snapshotsPerPage ?? STUDIO_SETTINGS.snapshotsPerPage.default),
  }, {
    created: (ref, threadId) => services.created(ref, threadId),
    linkThread: (thread) => services.linkThread(thread),
    replaceLinks: (ref, source, links) => services.replaceLinks(ref, source, links),
    recordActivity,
    threads: (ref) => services.threads(ref),
  }, notifyBuiltin, {
    items: async () => {
      const { items, providers } = await hub.overview();
      return items.filter((item) => item.pluginId !== "pages" && !item.archived)
        .map((item) => indexItem(item.pluginId, item, providers.find((provider) => provider.pluginId === item.pluginId)!))
        .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 500);
    },
    create: async (pluginId, kind, projectId) => {
      const [{ item }, info] = await Promise.all([
        hub.call(pluginId, "studio_create", { kind, projectId }),
        hub.call(pluginId, "studio_describe", null),
      ]);
      return indexItem(pluginId, item, info);
    },
    drawing: drawings.getDrawing,
    saveDrawing: drawings.saveDrawing,
    artifact: artifacts.getArtifact,
    artifactText: artifacts.readText,
    recording: (id) => {
      const recording = recordings.store.recording(id);
      return recording ? { recording, segments: recordings.store.segments(id) } : null;
    },
  });
  bb.onDispose(() => pages.dispose());
  // Whiteboards: drawings live in pages. Drawings in no page move into a
  // "Drawings" page, once each (src/draw/server/whiteboards.ts).
  drawings.connectPages(pages.whiteboards);
  await moveOrphanDrawings(bb, drawings, pages.whiteboards).catch((error) => bb.log.warn(`Couldn't move drawings into a Drawings page: ${errorText(error)}`));
  const recordings = await registerTalk(bb, db, settings as unknown as TalkSettingsHandle, pages.notes, notifyBuiltin);
  recordingTitle = (id) => recordings.store.recording(id)?.title ?? null;
  bb.onDispose(() => recordings.dispose());

  // Setup → Kinds: built-in kinds the user turned off, and who opens and
  // creates each (src/kinds.ts).
  const kindSettings = new KindSettingsStore(bb.storage.kv as never);
  await kindSettings.load();
  setTypeIsOn((type) => builtinOn(kindSettings.current, itemType(type)!.pluginId));
  const hub = new StudioHub(bb.sdk, [
    { pluginId: "studio-code", name: "VS Code", handlers: code.provider },
    { pluginId: "pages", name: "Pages", handlers: pages.provider },
    { pluginId: "artifacts", name: "Artifacts", handlers: artifacts.provider },
    { pluginId: "excalidraw", name: "Whiteboards", handlers: drawings.provider },
    { pluginId: "design", name: "Designs", handlers: designs.provider },
    { pluginId: "talk", name: "Recordings", handlers: recordings.provider },
    { pluginId: "minis", name: "Mini apps", handlers: minis.provider },
  ], {
    builtinOn: (pluginId) => builtinOn(kindSettings.current, pluginId),
    route: (providers) => routeProviders(providers, kindSettings.current),
    itemTypes: (pluginId) => itemIndex.types(pluginId),
    version: () => changes.current(),
  });
  // The agent configuration is synchronous, so it reads the last resolved
  // routes; they refresh in the background at most every 30 seconds.
  let kindRoutes: KindRoute[] = resolveKinds([], kindSettings.current);
  let routesCheckedAt = 0;
  let routesRefresh: Promise<KindRoute[]> | null = null;
  const refreshRoutes = (): Promise<KindRoute[]> => routesRefresh ??= hub.providers()
    .then((providers) => { kindRoutes = resolveKinds(providers, kindSettings.current); routesCheckedAt = Date.now(); return kindRoutes; })
    .catch(() => kindRoutes)
    .finally(() => { routesRefresh = null; });
  void refreshRoutes();

  return {
    artifacts,
    drawings,
    designs,
    dashboards,
    minis,
    settings,
    studioSettings,
    getSettingValues: () => settingValues,
    setSettingValues: (next: Record<string, unknown>) => { settingValues = next; },
    getAppCards: () => appCards,
    code,
    threadWorkspace,
    decisions,
    modelRouter,
    explore,
    reactionsImport,
    pages,
    recordings,
    kindSettings,
    hub,
    refreshRoutes,
    getKindRoutes: () => kindRoutes,
    getRoutesCheckedAt: () => routesCheckedAt,
  };
}
