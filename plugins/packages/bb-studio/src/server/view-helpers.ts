import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { join } from "node:path";
import { z } from "zod";
import type { registerArtifacts } from "../artifacts/server";
import { versionType as artifactVersionType } from "../artifacts/server/store";
import { FILE_KIND_LABELS, isArtifactId } from "../artifacts/shared";
import { automationTable, bbFromFile, bbFromOverview, readStudioEntries, readThreadOwners } from "../automation-table";
import { automationRefId, parseAutomationRefId } from "../automation-table-contract";
import type { Automations } from "../automations";
import type { Bots } from "../bot/bot";
import { activityOf } from "../bot/threads";
import type { registerBotThreads } from "../bot/threads-server";
import { builtinItemAt } from "../builtins";
import type { SidebarView, StarredItemView, TabView } from "../contract";
import { errorText, type HubItem, type StudioHub } from "../hub";
import { STUDIO_PLUGIN_ID } from "../kit/contract";
import { untitled } from "../kit/format";
import { planMove } from "../move-items";
import { type EntryRow, type NewTabSearchSources, type NewTabSources } from "../newtab";
import { externalResults } from "../search-external";
import type { SearchHit, SearchIndex } from "../search-index";
import { isPanelVisible } from "../sidebar";
import type { StarStore } from "../stars";
import { ITEM_KINDS, type TabKindId } from "../tab-kinds";
import { itemAtPath, type TabStore } from "../tabs";
import type { ItemRef } from "../tags";
import { taskTitle } from "../tasks/store";
import type { ThreadTitles } from "../thread-titles";
import { scheduleKey, type EngineScheduler } from "../triggers/scheduler";

const ORDER_KEY = "sidebar.pluginPanelOrder";
const VISIBLE_KEY = "sidebar.visiblePluginPanels";

export interface ViewHelpersDeps {
  bb: BbPluginApi;
  db: ReturnType<BbPluginApi["storage"]["database"]>;
  hub: StudioHub;
  tabs: TabStore;
  stars: StarStore;
  bots: Bots;
  botThreads: ReturnType<typeof registerBotThreads>;
  automations: Automations;
  scheduler: EngineScheduler;
  artifacts: ReturnType<typeof registerArtifacts>;
  searchIndex: SearchIndex;
  threadTitles: ThreadTitles;
  importedAt: () => number | null;
  tagsChanged: () => void;
}

/**
 * Builds the collection, tab, sidebar, automation-table, and New Tab view
 * helpers shared by Studio's RPCs, tools, and CLI.
 */
export function createViewHelpers({
  bb,
  db,
  hub,
  tabs,
  stars,
  bots,
  botThreads,
  automations,
  scheduler,
  artifacts,
  searchIndex,
  threadTitles,
  importedAt,
  tagsChanged,
}: ViewHelpersDeps) {
  /**
   * Moves items to a project. Items already there stay; kinds that can't move
   * are listed as failed.
   */
  const moveItems = async (refs: readonly ItemRef[], { projectId }: { projectId: string | null }) => {
    const { items, providers } = await hub.overview();
    const movable = new Set(providers.flatMap((provider) => provider.kinds.filter((kind) => kind.capabilities?.move).map((kind) => `${provider.pluginId}:${kind.id}`)));
    const byKey = new Map(items.map((item) => [`${item.pluginId}:${item.id}`, item]));
    const known = refs.flatMap((ref) => {
      const item = byKey.get(`${ref.pluginId}:${ref.id}`);
      return item ? [{ pluginId: item.pluginId, id: item.id, title: untitled(item.title), projectId: item.projectId ?? null, kind: item.kind }] : [];
    });
    const plan = planMove(known, { projectId }, (item) => item.pluginId !== STUDIO_PLUGIN_ID && movable.has(`${item.pluginId}:${item.kind}`));
    const titleOf = (pluginId: string, id: string) => byKey.get(`${pluginId}:${id}`)?.title || id;
    const failed = [
      ...refs.filter((ref) => !byKey.has(`${ref.pluginId}:${ref.id}`)).map((ref) => ({ ...ref, title: ref.id, error: "Not found" })),
      ...plan.refused.map((item) => ({ pluginId: item.pluginId, id: item.id, title: item.title, error: "Can't be moved" })),
    ];
    const moved: { pluginId: string; id: string; title: string }[] = [];
    for (const [pluginId, ids] of plan.byPlugin) {
      try {
        const result = await hub.call(pluginId, "studio_move", { ids, projectId });
        moved.push(...result.done.map((id) => ({ pluginId, id, title: untitled(titleOf(pluginId, id)) })));
        failed.push(...result.failed.map(({ id, error }) => ({ pluginId, id, title: untitled(titleOf(pluginId, id)), error })));
      } catch (error) {
        failed.push(...ids.map((id) => ({ pluginId, id, title: untitled(titleOf(pluginId, id)), error: errorText(error) })));
      }
    }
    if (moved.length) tagsChanged();
    return { moved, unchanged: plan.unchanged, failed, projectId };
  };

  const tabViews = ({ providers, items, refs }: { providers: Awaited<ReturnType<typeof hub.providers>>; items: HubItem[]; refs?: ReturnType<TabStore["list"]> }): TabView[] => {
    const kindIcons = new Map(providers.flatMap((provider) => provider.kinds.map((kind) => [`${provider.pluginId}:${kind.id}`, kind.icon])));
    const byKey = new Map(items.map((item) => [`${item.pluginId}:${item.id}`, item]));
    // A tab whose add-on is down stays open but isn't shown until it's back.
    return (refs ?? tabs.list()).flatMap((ref) => {
      const item = byKey.get(`${ref.pluginId}:${ref.id}`);
      if (!item) return [];
      return [{ pluginId: item.pluginId, id: item.id, title: untitled(item.title), icon: item.icon, kindIcon: kindIcons.get(`${item.pluginId}:${item.kind}`) ?? "File", href: item.href, pinned: ref.pinned }];
    });
  };

  /**
   * Starred items, newest-starred first, with their current titles. An item
   * whose add-on is down keeps its star but isn't listed until it's back.
   */
  const starredItems = async (): Promise<StarredItemView[]> => {
    const refs = stars.list();
    if (!refs.length) return [];
    const providers = await hub.providers();
    const kindIcons = new Map(providers.flatMap((provider) => provider.kinds.map((kind) => [`${provider.pluginId}:${kind.id}`, kind.icon])));
    const items = (await Promise.all([...new Set(refs.map((ref) => ref.pluginId))].map((pluginId) =>
      hub.get(pluginId, refs.filter((ref) => ref.pluginId === pluginId).map((ref) => ref.id)).catch(() => []),
    ))).flat();
    const byKey = new Map(items.map((item) => [`${item.pluginId}:${item.id}`, item]));
    return refs.flatMap((ref) => {
      const item = byKey.get(`${ref.pluginId}:${ref.id}`);
      if (!item) return [];
      return [{ pluginId: item.pluginId, id: item.id, title: untitled(item.title), icon: item.icon, kind: item.kind, kindIcon: kindIcons.get(`${item.pluginId}:${item.kind}`) ?? "File", href: item.href, projectId: item.projectId, starredAt: ref.starredAt }];
    });
  };

  const tabData = async () => {
    const refs = tabs.list();
    if (!refs.length) return { providers: [] as Awaited<ReturnType<typeof hub.providers>>, items: [] as HubItem[], refs };
    const providers = await hub.providers();
    const items = (await Promise.all([...new Set(refs.map((ref) => ref.pluginId))].map((pluginId) =>
      hub.get(pluginId, refs.filter((ref) => ref.pluginId === pluginId).map((ref) => ref.id)).catch(() => []),
    ))).flat();
    return { providers, items, refs };
  };

  const itemForPath = async (path: string) => {
    // A built-in's Studio address, or its old add-on address.
    const builtin = builtinItemAt(path);
    if (builtin) return itemAtPath(await hub.get(builtin.pluginId, [builtin.id]).catch(() => []), builtin.href);
    const parts = path.split(/[?#]/)[0]!.split("/");
    const pluginId = parts[2];
    const id = parts[4];
    if (!pluginId || !id) return null;
    const items = await hub.get(pluginId, [decodeURIComponent(id)]).catch(() => []);
    return itemAtPath(items, path);
  };

  const addonPanels = async () =>
    (await hub.providers())
      .filter((provider) => provider.panel)
      .map((provider) => ({ id: `${provider.pluginId}/${provider.panel}`, label: provider.name }));

  const readSidebar = async (): Promise<SidebarView> => {
    const [panels, { preferences }] = await Promise.all([addonPanels(), bb.sdk.system.uiPreferences.list()]);
    const order = preferences[ORDER_KEY].value;
    const visible = preferences[VISIBLE_KEY].value;
    return { panels: panels.map((panel) => ({ ...panel, visible: isPanelVisible(order, visible, panel.id) })) };
  };

  /** The thread a cache RPC is about: the one given, else the Bot's chat. */
  const cacheThread = (threadId: string | undefined, botId: string | undefined): string => {
    if (threadId) return threadId;
    const bot = bots.stored(botId);
    if (!bot?.threadId) throw new Error(bot ? `${bot.name} has no chat.` : "Make your Bot first.");
    return bot.threadId;
  };
  // Studio's rows on the side panel's New Tab page (src/newtab.ts): every kind of the tab kinds registry the server can list.
  const NEW_TAB_ITEM_KINDS = ITEM_KINDS.map((each) => each.tabKind as string);
  const itemKindsOf = (kinds: readonly TabKindId[]) => ITEM_KINDS.filter((each) => kinds.includes(each.id)).map((each) => each.tabKind as string);
  const fileKindName = (id: string) => {
    const artifact = isArtifactId(id) ? artifacts.store.get(id) : null;
    return artifact ? FILE_KIND_LABELS[artifactVersionType(artifact.version)] : null;
  };
  const itemRows = (hits: readonly SearchHit[]) => hits.map((hit) => ({ id: hit.ref.id, title: hit.title, updatedAt: hit.updatedAt, kindName: fileKindName(hit.ref.id) }));
  const botThreadRows = async (records: readonly { threadId: string; kind: "conversation" | "worker"; title: string | null; updatedAt: number; isMain?: boolean }[]) => {
    const titles = await threadTitles.titles(records.filter((rec) => !rec.title?.trim()).map((rec) => rec.threadId));
    return records.map((rec) => ({ threadId: rec.threadId, kind: rec.kind, title: rec.title?.trim() || titles.get(rec.threadId) || "", updatedAt: rec.updatedAt, isMain: rec.isMain === true }));
  };
  const botRows = () => bots.list().map((bot) => ({ id: bot.id, name: bot.name, updatedAt: bot.updatedAt ?? 0 }));
  const AUTOMATIONS_OVERVIEW_TTL_MS = 5_000;
  let automationsOverviewCache: { value: { value: unknown } | null; expiresAt: number } | null = null;
  let automationsOverviewInFlight: Promise<{ value: unknown } | null> | null = null;
  const readAutomationsOverview = (): Promise<{ value: unknown } | null> => {
    const now = Date.now();
    if (automationsOverviewCache && automationsOverviewCache.expiresAt > now) {
      return Promise.resolve(automationsOverviewCache.value);
    }
    if (automationsOverviewInFlight) return automationsOverviewInFlight;
    const promise = bb.sdk.plugins
      .callRpc({ pluginId: "automations", method: "automations_overview", input: null as never, outputSchema: z.unknown() })
      .then((value) => ({ value }), () => null)
      .then((result) => {
        automationsOverviewCache = { value: result, expiresAt: Date.now() + AUTOMATIONS_OVERVIEW_TTL_MS };
        return result;
      })
      .finally(() => {
        if (automationsOverviewInFlight === promise) automationsOverviewInFlight = null;
      });
    automationsOverviewInFlight = promise;
    return promise;
  };
  const buildAutomationTable = (botId: string | undefined, overview: { value: unknown } | null) => {
    const bot = bots.stored(botId);
    if (!bot) throw new Error(botId ? `No Bot "${botId}".` : "Make your Bot first.");
    const all = bots.list();
    const dataDir = bb.server.experimental_dataDir;
    const scheduleStatus = (id: string) => { const key = scheduleKey(id); if (!key || !scheduler.has(key)) return null; const status = scheduler.status(key); return { lastRunAt: status.lastRunAt, lastRunStatus: status.lastRunStatus }; };
    return automationTable({
      botId: bot.id,
      primaryBotId: bots.primaryId(),
      bots: all,
      studio: [...automations.builtinEntries(bot.id), ...readStudioEntries(db, scheduleStatus)],
      bb: overview ? bbFromOverview(overview.value) : bbFromFile(join(dataDir, "plugins", "automations", "data.db")),
      threadOwners: readThreadOwners(db, all.map((each) => ({ botId: each.id, threadId: each.threadId }))),
      importedAt: importedAt(),
      bbPlugin: overview ? "on" : "off",
    });
  };
  const automationTableFor = async (botId?: string) => buildAutomationTable(botId, await readAutomationsOverview());
  const entryTitle = async (kind: "automation" | "todo", id: string): Promise<string | null> => {
    if (kind === "todo") return taskTitle(db, id);
    const ref = parseAutomationRefId(id);
    if (!ref || !bots.list().some((bot) => bot.id === ref.botId)) return null;
    return (await automationTableFor(ref.botId)).rows.find((row) => row.id === ref.rowId)?.name ?? null;
  };
  const entryRows = async (query: string, _limit: number): Promise<EntryRow[]> => {
    if (!query.trim()) return [];
    const all = bots.list();
    if (!all.length) return [];
    const overview = await readAutomationsOverview();
    const todos: EntryRow[] = [];
    const rows = all.flatMap((bot) => {
      try {
        const table = buildAutomationTable(bot.id, overview);
        return table.rows.map((row): EntryRow => ({ kind: "automation", id: automationRefId(table.botId, row.id), title: row.name, updatedAt: row.lastRunAt ?? 0 }));
      } catch {
        return [];
      }
    });
    return [...todos, ...rows];
  };
  const newTabSources: NewTabSources = {
    items: (limit) => itemRows(searchIndex.recent(limit, { kinds: NEW_TAB_ITEM_KINDS })),
    botThreads: async (limit) => botThreadRows(botThreads.store.recent(limit).map((rec) => ({ ...rec, updatedAt: activityOf(rec, null) }))),
    bots: botRows,
  };
  const newTabSearchSources: NewTabSearchSources = {
    items: (query, limit) => searchIndex.search(query, { kinds: NEW_TAB_ITEM_KINDS, limit }).map((hit) => ({ row: { id: hit.ref.id, title: hit.title, updatedAt: hit.updatedAt, kindName: fileKindName(hit.ref.id) }, score: hit.score })),
    itemsOfKinds: (kinds, limit) => kinds.length ? itemRows(searchIndex.recent(limit, { kinds: itemKindsOf(kinds) })) : [],
    botThreads: async (query, limit) => {
      const hits = await externalResults(bb, query, { kinds: ["thread"], limit: limit * 3 });
      const found = hits.flatMap((hit) => {
        const rec = botThreads.store.get(hit.ref.id);
        return rec && rec.archivedAt === null ? [{ hit, rec }] : [];
      });
      const rows = await botThreadRows(found.map(({ hit, rec }) => ({ threadId: rec.threadId, kind: rec.kind, title: rec.title ?? hit.title, updatedAt: hit.updatedAt, isMain: rec.isMain })));
      return rows.map((row, index) => ({ row, score: found[index]!.hit.score }));
    },
    bots: botRows,
    entries: entryRows,
  };

  return {
    moveItems,
    tabViews,
    starredItems,
    tabData,
    itemForPath,
    addonPanels,
    readSidebar,
    cacheThread,
    automationTableFor,
    entryTitle,
    newTabSources,
    newTabSearchSources,
  };
}
