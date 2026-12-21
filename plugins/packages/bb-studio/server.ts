// bb-studio server: the hub every Studio add-on plugs into.
//
// - Studio finds add-ons through RPC discovery (src/hub.ts) and fans the
//   collection's requests out to their `studio_*` methods.
// - Add-ons call `studio_changed` when their items change; Studio relays it
//   to open collections over realtime.
// - Studio can hide the add-ons' own sidebar entries, since its collection
//   lists their items (src/sidebar.ts).
// - Studio keeps tags, which group items across add-ons (src/tags.ts).
// - Each BB project can have a lead thread with a heartbeat; the personal
//   project's lead is the user's Bot (src/project-lead.ts, src/bot.ts).
// - The query language (src/query.ts) drives the Library, the agent tool and CLI.
// - Studio keeps the sidebar's tabs, one per opened item (src/tabs.ts).
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { registerGroupTool } from "./src/bot/page-state";
import { installToolBook, setupAgentConfig } from "./src/server/agent-config";
import { setupBotCare } from "./src/server/bot-care";
import { setupBotThreadExtras, setupBotThreads } from "./src/server/bot-threads-wiring";
import { registerBotTools } from "./src/server/bot-tools";
import { setupBotsCore } from "./src/server/bots-core";
import { setupBuiltins } from "./src/server/builtins-wiring";
import { setupNeedsYou } from "./src/server/needs-you-wiring";
import { registerStudioCli } from "./src/server/cli";
import { registerCollectionTools } from "./src/server/collection-tools";
import { setupHubWiring } from "./src/server/hub-wiring";
import { registerListTools } from "./src/server/list-tools";
import { setupPlatformLifecycle } from "./src/server/platform-lifecycle";
import { registerStudioRpc } from "./src/server/rpc";
import { setupRunnersAndAutomations } from "./src/server/runners-automations";
import { registerScheduleTools } from "./src/server/schedule-tools";
import { registerBotSkillTools } from "./src/server/skill-tools";
import { bootstrapStorage } from "./src/server/storage-bootstrap";
import { setupMainPush } from "./src/server/main-push-wiring";
import { setupAreas, setupTasks } from "./src/server/tasks-areas";
import { createViewHelpers } from "./src/server/view-helpers";
import { setupMessageReactions } from "./src/reactions/badges-server";
import { registerImageGenTool } from "./src/image-gen";
import { registerBotTellTools } from "./src/bot/tell-tools";
import { registerWorkerSpawnTool } from "./src/bot/worker-spawn";
import { setupDatasetReview } from "./src/dataset-review/server";
import { setupCouncils } from "./src/councils/server";
import { setupStudioProjects } from "./src/projects/server";
import { registerWindowRelay } from "./src/windows/server";

export default async function plugin(bb: BbPluginApi) {
  // 1. Storage, migrations, indexes, trigger engine, scheduler, and services --
  const {
    db, changes, notifyBuiltin, onStudioChangedReady, itemIndex,
    triggers, scheduler, services, recordActivity, isDisposed, markDisposed,
  } = await bootstrapStorage(bb);

  // 2. ToolBook wrapper, built-in kinds, and agent configuration --------------
  const { toolBook, familyDeps, setTypeIsOn, setMergedRegistration } = installToolBook(bb, db);

  let runnerDispatch: (context: { thread: { id: string } }) => Promise<{ action: "reject"; message: string } | null> = async () => null;
  let recentReactionsContext: ((threadId: string) => string | null) | null = null;

  const builtins = await setupBuiltins({
    bb, db, services, changes, itemIndex, notifyBuiltin, recordActivity, setTypeIsOn,
    getSearchIndex: () => hubWiring.searchIndex,
    getBots: () => botsCore.bots,
    getEntryTitle: (kind, id) => views.entryTitle(kind, id),
    getRunnerDispatch: (context) => runnerDispatch(context),
    getExtraInstructions: ({ threadId }) => recentReactionsContext?.(threadId) ?? null,
  });

  const agentConfig = await setupAgentConfig({
    bb, toolBook, familyDeps, setMergedRegistration, itemIndex,
    kindSettings: builtins.kindSettings,
    getKindRoutes: builtins.getKindRoutes,
    getRoutesCheckedAt: builtins.getRoutesCheckedAt,
    refreshRoutes: builtins.refreshRoutes,
    getAppCards: builtins.getAppCards,
    explore: builtins.explore,
    getProjectLeads: () => botsCore.projectLeads,
    getLearning: () => botCare.learning,
    getSideThreads: () => botCare.sideThreads,
    getBotThreads: () => botThreadsWiring.botThreads,
    getBots: () => botsCore.bots,
    getRunners: () => runnersWiring.runners,
    getMemoryService: () => botCare.memoryService,
    getSettingValues: () => builtins.getSettingValues() as Pick<import("./src/settings/schema").StudioSettingValues, "workerProviderId" | "workerModel" | "workerReasoning">,
  });

  // 3. Hub wiring (tags, stars, tabs, search index, thread links) -------------
  const hubWiring = await setupHubWiring({
    bb, db, hub: builtins.hub, changes, services, triggers, onStudioChangedReady,
  });

  // 4. Bots, tasks, runners, automations, areas, recovery & care --------------
  const botsCore = setupBotsCore({
    bb, db, scheduler, pages: builtins.pages, tagsChanged: hubWiring.tagsChanged,
    getLearning: () => botCare.learning,
    getSideThreads: () => botCare.sideThreads,
    getOwnedThreads: () => runnersWiring.ownedThreads,
    getBotThreads: () => botThreadsWiring.botThreads,
    getRunners: () => runnersWiring.runners,
    getAutomations: () => runnersWiring.automations,
  });

  const tasksWiring = setupTasks({
    bb, db, bots: botsCore.bots, scheduler, studioSettings: builtins.studioSettings,
    tagsChanged: hubWiring.tagsChanged, postToBot: botsCore.postToBot,
    getRunners: () => runnersWiring.runners,
    onAreaRunEnd: () => { areasWiring.areaStep("run end", () => areasWiring.areas.sync()); },
  });

  const runnersWiring = setupRunnersAndAutomations({
    bb, db, bots: botsCore.bots, projectLeads: botsCore.projectLeads,
    scheduler, triggers, hostEvents: hubWiring.hostEvents, importedAt: botsCore.importedAt,
    tagsChanged: hubWiring.tagsChanged, automationsChanged: tasksWiring.automationsChanged,
    automationBot: botsCore.automationBot, automationTasks: tasksWiring.automationTasks,
    taskStep: tasksWiring.taskStep,
    onAreaReported: (runnerId, level) => { areasWiring.areaStep("report", () => areasWiring.areas.reported(runnerId, level)); },
    getResumeSweep: () => botCare.resumeSweep,
    getThreadResumeSweep: () => botCare.threadResumeSweep,
    getMaintenance: () => botCare.maintenance,
  });

  const conversationBot = (threadId: string | null | undefined): string | null => botThreadsWiring.botThreads.store.conversationBot(threadId);

  const areasWiring = setupAreas({
    bb, db, bots: botsCore.bots, runners: runnersWiring.runners, automations: runnersWiring.automations,
    studioSettings: builtins.studioSettings, triggers,
    automationTasks: tasksWiring.automationTasks, taskStep: tasksWiring.taskStep,
    syncAutomationTasks: tasksWiring.syncAutomationTasks, linkStore: tasksWiring.linkStore,
    taskThreads: tasksWiring.taskThreads, threadFacts: tasksWiring.threadFacts,
    getBotThreads: () => botThreadsWiring.botThreads, conversationBot,
    getAutomationTableFor: (botId) => views.automationTableFor(botId),
  });

  const botCare = setupBotCare({
    bb, db, bots: botsCore.bots, projectLeads: botsCore.projectLeads,
    runners: runnersWiring.runners, automations: runnersWiring.automations, ownedThreads: runnersWiring.ownedThreads,
    scheduler, triggers, hostEvents: hubWiring.hostEvents, tagsChanged: hubWiring.tagsChanged, isDisposed,
    getSettingValues: () => builtins.getSettingValues() as Pick<import("./src/settings/schema").StudioSettingValues, "workerProviderId" | "workerModel" | "workerReasoning">,
    getBotThreads: () => botThreadsWiring.botThreads,
    getMoveHandoffs: () => botThreadsWiring.moveHandoffs,
  });

  // 5. Bot threads, push notifications & finish -------------------------------
  const botThreadsWiring = setupBotThreads({
    bb, db, bots: botsCore.bots, botSignal: botsCore.botSignal, projectLeads: botsCore.projectLeads,
    runners: runnersWiring.runners, sideThreads: botCare.sideThreads, ownedThreads: runnersWiring.ownedThreads,
    learning: botCare.learning, scheduler, settings: builtins.settings,
    threadWorkspace: builtins.threadWorkspace, itemIndex, kindSettings: builtins.kindSettings,
    recordings: builtins.recordings, services, stars: hubWiring.stars, artifacts: builtins.artifacts,
    isDisposed, getActing: () => acting,
  });

  // When Needs you last pushed about each conversation: its reply push stays quiet for a few minutes after it.
  const needsYouPushedAt = new Map<string, number>();
  setupMainPush({
    bb, bots: botsCore.bots, botThreads: botThreadsWiring.botThreads, triggers, needsYouPushedAt,
    pushRpc: botThreadsWiring.pushRpc, restoreMainFailed: botThreadsWiring.restoreMainFailed,
  });

  const studioProjects = setupStudioProjects({
    bb,
    db,
    bots: botsCore.bots,
    botThreads: botThreadsWiring.botThreads,
    itemIndex,
    conversationBot,
  });
  services.setOnThreadLinked((threadId, ref) => {
    studioProjects.store.autoAttachItemFromThread(threadId, `${ref.pluginId}:${ref.id}`);
  });

  const botThreadExtras = setupBotThreadExtras({
    bb, db, bots: botsCore.bots, botThreads: botThreadsWiring.botThreads,
    botThreadsChanged: botThreadsWiring.botThreadsChanged, threadSeeds: botThreadsWiring.threadSeeds,
    moveHandoffs: botThreadsWiring.moveHandoffs, projectLeads: botsCore.projectLeads,
    runners: runnersWiring.runners, automations: runnersWiring.automations,
    maintenance: botCare.maintenance, learning: botCare.learning, warmer: botCare.warmer,
    triggers, hostEvents: hubWiring.hostEvents, isDisposed, getActing: () => acting,
    extraTurnContext: (threadId) => {
      const parts = [
        builtins.code.turnContext(threadId),
        studioProjects.store.turnContextForThread(threadId),
      ].filter((part): part is string => Boolean(part && part.trim()));
      return parts.length > 0 ? parts.join("\n\n") : null;
    },
  });

  // 6. Collection, sidebar, and New Tab view helpers --------------------------
  const views = createViewHelpers({
    bb, db, hub: builtins.hub, tabs: hubWiring.tabs, stars: hubWiring.stars,
    bots: botsCore.bots, botThreads: botThreadsWiring.botThreads, automations: runnersWiring.automations,
    scheduler, artifacts: builtins.artifacts,
    searchIndex: hubWiring.searchIndex, threadTitles: hubWiring.threadTitles,
    importedAt: botsCore.importedAt, tagsChanged: hubWiring.tagsChanged,
  });

  // 7. Studio RPCs ------------------------------------------------------------
  const datasetReview = setupDatasetReview({ bb, db, deferTool: true });
  registerStudioRpc({
    bb, hub: builtins.hub, searchIndex: hubWiring.searchIndex, tags: hubWiring.tags,
    stars: hubWiring.stars, tabs: hubWiring.tabs, changes, itemIndex, workspace: hubWiring.workspace,
    services, providerComments: hubWiring.providerComments, projectLeads: botsCore.projectLeads,
    bots: botsCore.bots, botThreads: botThreadsWiring.botThreads, mainMoves: botThreadsWiring.mainMoves, botFinish: botThreadExtras.botFinish,
    nudges: botCare.nudges, ownedThreads: runnersWiring.ownedThreads,
    sideThreads: botCare.sideThreads, themes: botsCore.themes, themeService: botsCore.themeService,
    themeGpu: botsCore.themeGpu, presenceService: botsCore.presenceService, presenceChecks: botsCore.presenceChecks,
    maintenance: botCare.maintenance, pageState: botThreadExtras.pageState, warmer: botCare.warmer, cacheHitMonitor: botCare.cacheHitMonitor,
    onboarding: botThreadExtras.onboarding, learning: botCare.learning, automations: runnersWiring.automations,
    runners: runnersWiring.runners, newTabSources: views.newTabSources, newTabSearchSources: views.newTabSearchSources,
    overview: hubWiring.overview, contentSearch: hubWiring.contentSearch,
    deleteItems: hubWiring.deleteItems, tagsChanged: hubWiring.tagsChanged, tabsChanged: hubWiring.tabsChanged,
    starredItems: views.starredItems, automationTableFor: views.automationTableFor,
    learnerId: botThreadExtras.learnerId, pageBotId: botThreadExtras.pageBotId, pageStateView: botThreadExtras.pageStateView,
    cacheThread: views.cacheThread, recentThreads: hubWiring.recentThreads, studioChanged: hubWiring.studioChanged,
    listed: hubWiring.listed, readSidebar: views.readSidebar, tabData: views.tabData, tabViews: views.tabViews,
    itemForPath: views.itemForPath, addonPanels: views.addonPanels, recordActivity,
    studioTools: agentConfig.studioTools,
    datasetReview: datasetReview.rpc,
    studioProjects: studioProjects.rpc,
  });

  // 8. Agent tools ------------------------------------------------------------
  const { listItems, formatList } = registerListTools({
    bb, bots: botsCore.bots, projectLeads: botsCore.projectLeads,
    conversationBot,
    overview: hubWiring.overview, contentSearch: hubWiring.contentSearch,
  });

  const { acting, selfBot, registerStatusTools } = registerBotTools({
    bb, bots: botsCore.bots, runners: runnersWiring.runners,
    themeService: botsCore.themeService, presenceService: botsCore.presenceService,
    getThreadRecord: (threadId) => botThreadsWiring.botThreads.store.get(threadId),
    themeBot: botsCore.themeBot,
  });

  registerWindowRelay(bb);
  registerGroupTool(bb, {
    state: botThreadExtras.pageState,
    acting,
    jobs: async (botId) => (await runnersWiring.automations.list(botId)).map((job) => ({ id: job.id, name: job.name })),
  });
  registerStatusTools();

  const ownBot = (threadId: string | undefined): string => {
    const review = botCare.learning.review(threadId);
    if (review) return review.bot_id;
    const bot = botsCore.bots.forThread(threadId);
    if (bot) return bot.id;
    // Any conversation of a Bot (or an ask) is the Bot: its skills, history and schedules work there too.
    const conversation = conversationBot(threadId);
    if (conversation && botsCore.bots.stored(conversation)) return conversation;
    throw new Error("Only the user's Bot has its own skills and history.");
  };
  registerBotSkillTools({ bb, bots: botsCore.bots, learning: botCare.learning, ownBot });
  ({ runnerDispatch } = registerScheduleTools({
    bb, bots: botsCore.bots, runners: runnersWiring.runners, automations: runnersWiring.automations,
    getThreadRecord: (threadId) => botThreadsWiring.botThreads.store.get(threadId),
    ownBot,
  }));
  const { resolveProject, moveItemsReport } = registerCollectionTools({
    bb, hub: builtins.hub, tags: hubWiring.tags, tabs: hubWiring.tabs, workspace: hubWiring.workspace,
    tagsChanged: hubWiring.tagsChanged, tabsChanged: hubWiring.tabsChanged,
    moveItems: views.moveItems, deleteItems: hubWiring.deleteItems,
  });

  // 9. Health, auth, accounts, platform RPCs, scheduler startup, CLI & merge --
  const { health, auth, accounts, forestWeather, setup, backups, moveProvider } = setupPlatformLifecycle({
    bb, db, changes, itemIndex, searchIndex: hubWiring.searchIndex, kindSettings: builtins.kindSettings,
    refreshRoutes: builtins.refreshRoutes, reactionsImport: builtins.reactionsImport,
    pages: builtins.pages, artifacts: builtins.artifacts, drawings: builtins.drawings, designs: builtins.designs,
    recordings: builtins.recordings, decisions: builtins.decisions,
    triggers, scheduler, bots: botsCore.bots, projectLeads: botsCore.projectLeads,
    automations: runnersWiring.automations, learning: botCare.learning,
    moveHandoffs: botThreadsWiring.moveHandoffs, isClassifier: agentConfig.isClassifier,
    tagsChanged: hubWiring.tagsChanged, leadsReady: botThreadExtras.leadsReady, isDisposed,
  });

  registerStudioCli({
    bb, hub: builtins.hub, moveProvider, toolDelivery: agentConfig.toolDelivery,
    studioSettings: builtins.studioSettings, decisions: builtins.decisions, auth, accounts,
    artifacts: builtins.artifacts, drawings: builtins.drawings, designs: builtins.designs,
    recordings: builtins.recordings, presenceService: botsCore.presenceService,
    themeService: botsCore.themeService, forestWeather,
    explore: builtins.explore, pages: builtins.pages, health, setup, backups,
    searchIndex: hubWiring.searchIndex, selfBot, themeBot: botsCore.themeBot,
    listItems, formatList: formatList as never, overview: hubWiring.overview,
    starredItems: views.starredItems, resolveProject, moveItemsReport, mainMoves: botThreadsWiring.mainMoves,
  });

  // Needs you (src/needs-you/): what waits on the user in a Bot's threads, as a mark on its conversation and one push.
  // Approvals and questions from the background (other plugins' needsYou.ask, a plugin's decision) are asked there too.
  setupNeedsYou({
    bb, db, bots: botsCore.bots, botThreads: botThreadsWiring.botThreads,
    onNeedsYouChanged: botThreadsWiring.onNeedsYouChanged,
    areaAsks: areasWiring.areaAsks, handleAreaItem: areasWiring.handleAreaItem, handleAreaTask: areasWiring.handleAreaTask, pushRpc: botThreadsWiring.pushRpc, triggers,
    pushing: (conversationId) => needsYouPushedAt.set(conversationId, Date.now()),
    onAreasRead: areasWiring.onAreasRead,
  });

  ({ recentReactionsContext } = setupMessageReactions({
    bb,
    db,
    resolveActor: (threadId) => botsCore.bots.forThread(threadId)?.id ?? conversationBot(threadId) ?? "bot",
    getDefaultPack: () => (builtins.getSettingValues().reactionDefaultPack === "emoji" ? "emoji" : "bufo"),
  }));
  registerImageGenTool(bb, {
    artifacts: builtins.artifacts,
    getSettings: () => builtins.getSettingValues() as import("./src/bot/worker-spawn").WorkerSpawnSettings,
  });
  registerBotTellTools({
    bb,
    bots: botsCore.bots,
    callerBotId: selfBot,
  });
  datasetReview.registerTool();
  studioProjects.registerTool();
  setupCouncils({
    bb,
    db,
    resolveBotMember: (botId) => {
      const bot = botsCore.bots.stored(botId);
      if (!bot) return null;
      const modelSel = botsCore.bots.defaultModel(bot.id);
      const memRow = bot.memoryPageId
        ? (db.prepare("SELECT markdown FROM pages WHERE id = ?").get(bot.memoryPageId) as { markdown?: string } | undefined)
        : undefined;
      const memText = memRow?.markdown?.trim() ? `Memory & Bio:\n${memRow.markdown.trim().slice(0, 2400)}` : "";
      const bio = [bot.role ? `Role: ${bot.role}` : "", memText].filter(Boolean).join("\n\n").trim();
      return {
        botId: bot.id,
        name: bot.name,
        providerId: modelSel?.providerId || bot.providerId || "antigravity",
        model: modelSel?.model ?? bot.model ?? null,
        reasoningLevel: modelSel?.reasoning ?? null,
        instructions: bio || null,
      };
    },
    onCouncilCreated: (councilId, studioProjectId) => {
      if (studioProjectId) {
        studioProjects.store.attachItem(studioProjectId, `councils:${councilId}`);
      }
    },
    projectContextFor: (studioProjectId) => {
      const row = studioProjects.store.getRow(studioProjectId);
      if (!row) return null;
      return [
        `[Studio Project Context: ${row.name}]`,
        row.status_summary ? `Status: ${row.status_summary}` : "",
        row.brief ? `Brief:\n${row.brief.slice(0, 2000)}` : "",
      ].filter(Boolean).join("\n");
    },
  });
  registerWorkerSpawnTool({
    bb,
    bots: botsCore.bots,
    getSettings: () => builtins.getSettingValues() as import("./src/bot/worker-spawn").WorkerSpawnSettings,
    callerBotId: selfBot,
  });

  agentConfig.registerMergedTools();

  // BB runs dispose hooks last-registered first, then closes the database. Registered last, this
  // runs first: no scheduled work starts once a reload has begun, and `disposed` guards see it.
  bb.onDispose(markDisposed);
}
