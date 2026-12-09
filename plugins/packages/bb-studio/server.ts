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
import type { SearchHit } from "./src/search-index";
import { installToolBook, setupAgentConfig } from "./src/server/agent-config";
import { AskStore } from "./src/ask/store";
import { askLock } from "./src/ask/lock";
import { isAskSession, setupAsk } from "./src/server/ask-wiring";
import { setupBotCare } from "./src/server/bot-care";
import { setupBotThreadExtras, setupBotThreads } from "./src/server/bot-threads-wiring";
import { registerBotTools } from "./src/server/bot-tools";
import { setupBotsCore } from "./src/server/bots-core";
import { setupBuiltins } from "./src/server/builtins-wiring";
import { setupFeed } from "./src/server/feed-wiring";
import { setupNeedsYou } from "./src/server/needs-you-wiring";
import { setupSignals } from "./src/server/signals-wiring";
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
import { AreasDashboardService } from "./src/areas/dashboard";
import { setupAreas, setupTasks } from "./src/server/tasks-areas";
import { createViewHelpers } from "./src/server/view-helpers";
import { setupVoiceLive } from "./src/server/voice-live";
import { setupMessageReactions } from "./src/reactions/badges-server";
import { registerImageGenTool } from "./src/image-gen";
import { registerBotTellTools } from "./src/bot/tell-tools";
import { registerWindowRelay } from "./src/windows/server";
import type { ModelRouterService } from "./src/router/service";

export default async function plugin(bb: BbPluginApi) {
  // 1. Storage, migrations, indexes, trigger engine, scheduler, and services --
  const {
    db, changes, notifyBuiltin, onStudioChangedReady, itemIndex,
    triggers, scheduler, services, recordActivity, isDisposed, markDisposed,
  } = await bootstrapStorage(bb);
  // Ask v1 (src/ask/): quick questions in hidden threads. Made first so every list below leaves asks out from the first event.
  const asks = new AskStore(db);
  // Studio's paths that change a thread they're given refuse an Instant chat (src/ask/lock.ts); only Ask's Hand off acts on one.
  const askGuard = askLock(asks, () => bb.sdk as never);
  const refuseAsk = askGuard.refuse;

  // 2. ToolBook wrapper, built-in kinds, and agent configuration --------------
  const { toolBook, familyDeps, setTypeIsOn, setMergedRegistration } = installToolBook(bb, db);

  let runnerDispatch: (context: { thread: { id: string } }) => Promise<{ action: "reject"; message: string } | null> = async () => null;
  let voiceSearch: ((query: string, limit: number) => SearchHit[]) | null = null;
  let routerService: ModelRouterService | null = null;
  let feedService: ReturnType<typeof setupFeed>["feed"] | null = null;
  let askWiring: ReturnType<typeof setupAsk> | null = null;

  const builtins = await setupBuiltins({
    bb, db, services, changes, itemIndex, notifyBuiltin, recordActivity, setTypeIsOn,
    getSearchIndex: () => hubWiring.searchIndex,
    getBots: () => botsCore.bots,
    getEntryTitle: (kind, id) => views.entryTitle(kind, id),
    getRunnerDispatch: (context) => runnerDispatch(context),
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
    isAskSession: (threadId, pluginMetadata, thread) => isAskSession(asks, threadId, pluginMetadata, thread),
  });

  // 3. Hub wiring (tags, stars, tabs, search index, thread links) -------------
  const hubWiring = await setupHubWiring({
    bb, db, hub: builtins.hub, changes, services, triggers, onStudioChangedReady,
  });

  // 4. Bots, tasks, runners, automations, areas, recovery & care --------------
  const botsCore = setupBotsCore({
    refuseAsk,
    bb, db, scheduler, pages: builtins.pages, tagsChanged: hubWiring.tagsChanged,
    getLearning: () => botCare.learning,
    getSideThreads: () => botCare.sideThreads,
    getOwnedThreads: () => runnersWiring.ownedThreads,
    getBotThreads: () => botThreadsWiring.botThreads,
    getRunners: () => runnersWiring.runners,
    getAutomations: () => runnersWiring.automations,
    getAskProfiles: () => askWiring?.profiles ?? null,
  });

  const tasksWiring = setupTasks({
    bb, db, bots: botsCore.bots, scheduler, studioSettings: builtins.studioSettings,
    tagsChanged: hubWiring.tagsChanged, postToBot: botsCore.postToBot,
    getRunners: () => runnersWiring.runners,
    onAreaRunEnd: () => { areasWiring.areaStep("run end", () => areasWiring.areas.sync()); },
  });

  const runnersWiring = setupRunnersAndAutomations({
    refuseAsk,
    bb, db, bots: botsCore.bots, projectLeads: botsCore.projectLeads,
    scheduler, triggers, hostEvents: hubWiring.hostEvents, importedAt: botsCore.importedAt,
    tagsChanged: hubWiring.tagsChanged, automationsChanged: tasksWiring.automationsChanged,
    automationBot: botsCore.automationBot, automationTasks: tasksWiring.automationTasks,
    taskStep: tasksWiring.taskStep,
    onAreaReported: (runnerId, level) => { areasWiring.areaStep("report", () => areasWiring.areas.reported(runnerId, level)); },
    getResumeSweep: () => botCare.resumeSweep,
    getThreadResumeSweep: () => botCare.threadResumeSweep,
    getMaintenance: () => botCare.maintenance,
    getRouter: () => routerService,
  });

  // An ask (src/ask/) is the user's quick question to their Bot: for the Bot's
  // own tools (schedules, skills, history, profile, feed, areas) it counts as
  // one of the Bot's conversations, as a normal conversation would.
  const askBot = (threadId: string | null | undefined): string | null => (threadId && asks.hidden(threadId) ? botThreadsWiring.botThreads.botOrCurrent(undefined) : null);
  const conversationBot = (threadId: string | null | undefined): string | null => botThreadsWiring.botThreads.store.conversationBot(threadId) ?? askBot(threadId);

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
    refuseAsk,
    bb, db, bots: botsCore.bots, projectLeads: botsCore.projectLeads,
    runners: runnersWiring.runners, automations: runnersWiring.automations, ownedThreads: runnersWiring.ownedThreads,
    scheduler, triggers, hostEvents: hubWiring.hostEvents, tagsChanged: hubWiring.tagsChanged, isDisposed,
    getSettingValues: builtins.getSettingValues,
    getBotThreads: () => botThreadsWiring.botThreads,
    getMoveHandoffs: () => botThreadsWiring.moveHandoffs,
  });

  // 5. Bot threads, push notifications, finish & trash ------------------------
  const botThreadsWiring = setupBotThreads({
    refuseAsk,
    bb, db, bots: botsCore.bots, botSignal: botsCore.botSignal, projectLeads: botsCore.projectLeads,
    runners: runnersWiring.runners, sideThreads: botCare.sideThreads, ownedThreads: runnersWiring.ownedThreads,
    learning: botCare.learning, scheduler, settings: builtins.settings,
    threadWorkspace: builtins.threadWorkspace, itemIndex, kindSettings: builtins.kindSettings,
    recordings: builtins.recordings, services, stars: hubWiring.stars, artifacts: builtins.artifacts,
    isDisposed, getActing: () => acting,
    asks,
    getRouter: () => routerService,
  });

  // When Needs you last pushed about each conversation: its reply push stays quiet for a few minutes after it.
  const feedPushedAt = new Map<string, number>();
  // The Feed's record of the user's typed replies, set once the feed is wired below.
  let feedReply: (threadId: string, sequence: number) => boolean = () => false;
  setupMainPush({
    bb, bots: botsCore.bots, botThreads: botThreadsWiring.botThreads, triggers, feedPushedAt,
    pushRpc: botThreadsWiring.pushRpc, restoreMainFailed: botThreadsWiring.restoreMainFailed,
    feedReply: (threadId, sequence) => feedReply(threadId, sequence),
  });

  const botThreadExtras = setupBotThreadExtras({
    bb, db, bots: botsCore.bots, botThreads: botThreadsWiring.botThreads,
    botThreadsChanged: botThreadsWiring.botThreadsChanged, threadSeeds: botThreadsWiring.threadSeeds,
    moveHandoffs: botThreadsWiring.moveHandoffs, projectLeads: botsCore.projectLeads,
    runners: runnersWiring.runners, automations: runnersWiring.automations,
    maintenance: botCare.maintenance, learning: botCare.learning, warmer: botCare.warmer,
    triggers, hostEvents: hubWiring.hostEvents, isDisposed, getActing: () => acting,
    asks,
  });

  // 6. Collection, sidebar, and New Tab view helpers --------------------------
  const views = createViewHelpers({
    bb, db, hub: builtins.hub, tabs: hubWiring.tabs, stars: hubWiring.stars,
    bots: botsCore.bots, botThreads: botThreadsWiring.botThreads, automations: runnersWiring.automations,
    scheduler, loops: tasksWiring.loops, artifacts: builtins.artifacts,
    searchIndex: hubWiring.searchIndex, threadTitles: hubWiring.threadTitles,
    importedAt: botsCore.importedAt, tagsChanged: hubWiring.tagsChanged,
  });

  // 7. Studio RPCs ------------------------------------------------------------
  const areasDashboard = new AreasDashboardService({
    areas: () => areasWiring.areaStep("dashboard", () => areasWiring.areas.list()) ?? [],
    pins: () => areasWiring.areas.store.pins(),
    setPin: (areaId, pinned) => areasWiring.areas.store.setPin(areaId, pinned),
    machines: () => runnersWiring.runners.machines(),
    routerStatus: () => (routerService ? routerService.status(false) : Promise.resolve(null)),
    threads: async (botId) => {
      const targetBots = botId
        ? botsCore.bots.list().filter((b) => b.id === botId)
        : botsCore.bots.list();
      const views = await Promise.all(
        targetBots.map((bot) =>
          botThreadsWiring.botThreads.rpc.bot_threads_view({ botId: bot.id }).catch(() => ({ conversations: [], workers: [] })),
        ),
      );
      return {
        conversations: views.flatMap((v) => v.conversations),
        workers: views.flatMap((v) => v.workers),
      };
    },
    feedItems: (botId) => {
      if (!feedService) return [];
      const targetBots = botId
        ? botsCore.bots.list().filter((b) => b.id === botId)
        : botsCore.bots.list();
      return targetBots.flatMap((bot) => feedService!.store.list(bot.id, ["new"]));
    },
    latestAssistantMessage: async (threadId) => {
      const events = await bb.sdk.threads.events
        .list({ threadId, order: "desc", limit: "12", types: ["item/completed"] } as never)
        .catch(() => []) as { sequence?: number; data?: { item?: { type?: string; text?: string } } }[];
      const match = events.find((ev) => ev.data?.item?.type === "agentMessage" && typeof ev.data.item.text === "string" && ev.data.item.text.trim().length > 0);
      if (!match?.data?.item?.text) return null;
      return {
        text: match.data.item.text,
        seq: typeof match.sequence === "number" ? match.sequence : null,
      };
    },
    refuseAsk,
    getThread: async (threadId) => {
      try {
        return (await bb.sdk.threads.get({ threadId })) as { id?: string; visibility?: string | null; archivedAt?: unknown; deletedAt?: unknown } | null;
      } catch {
        return null;
      }
    },
    sendThread: async (threadId, text) => {
      const sent = await bb.sdk.threads.send({
        threadId,
        mode: "steer-if-active",
        input: [{ type: "text", text, mentions: [] }],
      } as never) as { messageSequence?: number | null } | undefined;
      return { messageSeq: typeof sent?.messageSequence === "number" ? sent.messageSequence : null };
    },
  });

  registerStudioRpc({
    bb, hub: builtins.hub, searchIndex: hubWiring.searchIndex, tags: hubWiring.tags,
    stars: hubWiring.stars, tabs: hubWiring.tabs, changes, itemIndex, workspace: hubWiring.workspace,
    services, providerComments: hubWiring.providerComments, projectLeads: botsCore.projectLeads,
    bots: botsCore.bots, botThreads: botThreadsWiring.botThreads, mainMoves: botThreadsWiring.mainMoves, botFinish: botThreadExtras.botFinish,
    botTrash: botThreadExtras.botTrash, nudges: botCare.nudges, ownedThreads: runnersWiring.ownedThreads,
    sideThreads: botCare.sideThreads, themes: botsCore.themes, themeService: botsCore.themeService,
    themeGpu: botsCore.themeGpu, presenceService: botsCore.presenceService, presenceChecks: botsCore.presenceChecks,
    maintenance: botCare.maintenance, pageState: botThreadExtras.pageState, warmer: botCare.warmer,
    onboarding: botThreadExtras.onboarding, learning: botCare.learning, automations: runnersWiring.automations,
    runners: runnersWiring.runners, newTabSources: views.newTabSources, newTabSearchSources: views.newTabSearchSources,
    getVoiceSearch: () => voiceSearch, overview: hubWiring.overview, contentSearch: hubWiring.contentSearch,
    deleteItems: hubWiring.deleteItems, tagsChanged: hubWiring.tagsChanged, tabsChanged: hubWiring.tabsChanged,
    starredItems: views.starredItems, automationTableFor: views.automationTableFor,
    learnerId: botThreadExtras.learnerId, pageBotId: botThreadExtras.pageBotId, pageStateView: botThreadExtras.pageStateView,
    cacheThread: views.cacheThread, recentThreads: hubWiring.recentThreads, studioChanged: hubWiring.studioChanged,
    listed: hubWiring.listed, readSidebar: views.readSidebar, tabData: views.tabData, tabViews: views.tabViews,
    itemForPath: views.itemForPath, addonPanels: views.addonPanels, recordActivity,
    studioTools: agentConfig.studioTools, areasDashboard,
  });

  // 8. Agent tools & hands-free voice -----------------------------------------
  const { listItems, formatList } = registerListTools({
    bb, bots: botsCore.bots, projectLeads: botsCore.projectLeads,
    conversationBot,
    overview: hubWiring.overview, contentSearch: hubWiring.contentSearch,
  });

  const { acting, selfBot, registerStatusTools } = registerBotTools({
    bb, bots: botsCore.bots, runners: runnersWiring.runners,
    themeService: botsCore.themeService, presenceService: botsCore.presenceService,
    getThreadRecord: (threadId) => botThreadsWiring.botThreads.store.get(threadId),
    themeBot: botsCore.themeBot, askBot,
  });

  ({ voiceSearch } = setupVoiceLive({
    bb, db, bots: botsCore.bots, pages: builtins.pages, projectLeads: botsCore.projectLeads,
    runners: runnersWiring.runners, automations: runnersWiring.automations, ownedThreads: runnersWiring.ownedThreads,
    getSettingValues: builtins.getSettingValues,
    saveSettings: async (values) => { builtins.setSettingValues(await builtins.settings.experimental_set(values)); },
    botPushIds: botCare.botPushIds,
  }));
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
  const { health, auth, accounts, router, forestWeather, setup, backups, moveProvider } = setupPlatformLifecycle({
    bb, db, changes, itemIndex, searchIndex: hubWiring.searchIndex, kindSettings: builtins.kindSettings,
    refreshRoutes: builtins.refreshRoutes, reactionsImport: builtins.reactionsImport,
    pages: builtins.pages, artifacts: builtins.artifacts, drawings: builtins.drawings, designs: builtins.designs,
    recordings: builtins.recordings, minis: builtins.minis, decisions: builtins.decisions,
    triggers, scheduler, bots: botsCore.bots, projectLeads: botsCore.projectLeads,
    automations: runnersWiring.automations, learning: botCare.learning,
    moveHandoffs: botThreadsWiring.moveHandoffs, isClassifier: agentConfig.isClassifier, isAsk: (threadId) => asks.hidden(threadId), lockedAsks: (threadIds) => askGuard.lockedOf(threadIds),
    tagsChanged: hubWiring.tagsChanged, leadsReady: botThreadExtras.leadsReady, isDisposed,
  });
  routerService = router.service;

  registerStudioCli({
    bb, hub: builtins.hub, moveProvider, toolDelivery: agentConfig.toolDelivery,
    studioSettings: builtins.studioSettings, decisions: builtins.decisions, auth, accounts, router,
    artifacts: builtins.artifacts, drawings: builtins.drawings, designs: builtins.designs,
    minis: builtins.minis, recordings: builtins.recordings, presenceService: botsCore.presenceService,
    themeService: botsCore.themeService, forestWeather,
    explore: builtins.explore, pages: builtins.pages, health, setup, backups,
    searchIndex: hubWiring.searchIndex, selfBot, themeBot: botsCore.themeBot,
    listItems, formatList: formatList as never, overview: hubWiring.overview,
    starredItems: views.starredItems, resolveProject, moveItemsReport, mainMoves: botThreadsWiring.mainMoves,
  });

  // The feed (src/feed/): its tools come after the others so the earlier order, and prompt caches, stay.
  const feedWiring = setupFeed({
    bb, db, triggers, getBots: () => botsCore.bots, getThreadStore: () => botThreadsWiring.botThreads.store,
    runnerBot: (threadId) => runnersWiring.runners.forThread(threadId)?.bot_id ?? null,
    sideThreadBot: (threadId) => botCare.sideThreads.forThread(threadId)?.botId ?? null,
    runners: runnersWiring.runners,
    claimThread: (threadId, botId) => runnersWiring.ownedThreads.claim(threadId, botId, "automation"),
    createPage: (input) => builtins.pages.createPage(input),
  });
  feedService = feedWiring.feed;
  feedReply = (threadId, sequence) => feedWiring.feed.store.isReply(threadId, sequence);

  // Needs you (src/needs-you/): what waits on the user in a Bot's threads, as a mark on its conversation and one push.
  // Approvals and questions from the background (other plugins' needsYou.ask, a plugin's decision) are asked there too.
  const needsYouWiring = setupNeedsYou({
    bb, db, bots: botsCore.bots, botThreads: botThreadsWiring.botThreads, feed: feedWiring.feed,
    onNeedsYouChanged: botThreadsWiring.onNeedsYouChanged,
    areaAsks: areasWiring.areaAsks, handleAreaItem: areasWiring.handleAreaItem, handleAreaTask: areasWiring.handleAreaTask, pushRpc: botThreadsWiring.pushRpc, triggers,
    pushing: (conversationId) => feedPushedAt.set(conversationId, Date.now()),
    onAreasRead: areasWiring.onAreasRead,
  });
  feedWiring.countBadge(() => needsYouWiring.needsYou.count());

  // Signals (src/signals/): outside events into the feed, as Studio's own publisher.
  const signalsWiring = setupSignals({
    bb, db, feed: feedWiring.feed, registerLocalPublisher: feedWiring.registerLocalPublisher,
    runners: runnersWiring.runners, systemOne: (input, signal) => builtins.decisions.ask.systemOne(input as never, signal) as never,
    defaultBot: () => botsCore.bots.stored()?.id ?? null, isDisposed,
  });
  botThreadsWiring.attachSignals(signalsWiring.signals);

  askWiring = setupAsk({ bb, asks, bots: botsCore.bots, getBotThreads: () => botThreadsWiring.botThreads, moveHandoffs: botThreadsWiring.moveHandoffs, router: router.service });
  setupMessageReactions({
    bb,
    db,
    resolveActor: (threadId) => botsCore.bots.forThread(threadId)?.id ?? conversationBot(threadId) ?? "bot",
    getDefaultPack: () => (builtins.getSettingValues().reactionDefaultPack === "emoji" ? "emoji" : "bufo"),
  });
  registerImageGenTool(bb, {
    artifacts: builtins.artifacts,
    getSettings: builtins.getSettingValues,
    isAskThread: (threadId) => asks.hidden(threadId),
  });
  registerBotTellTools({
    bb,
    bots: botsCore.bots,
    callerBotId: selfBot,
    isAskCaller: (threadId) => askGuard.locked(threadId),
    refuseAsk,
  });

  agentConfig.registerMergedTools();

  // BB runs dispose hooks last-registered first, then closes the database. Registered last, this
  // runs first: no scheduled work starts once a reload has begun, and `disposed` guards see it.
  bb.onDispose(markDisposed);
}
