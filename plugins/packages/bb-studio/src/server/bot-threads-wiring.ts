import type { AskStore } from "../ask/store";
import { askSpawn } from "../ask/hidden";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { registerArtifacts } from "../artifacts/server";
import { versionType as artifactVersionType } from "../artifacts/server/store";
import type { Automations } from "../automations";
import type { Bots } from "../bot/bot";
import type { BotCacheWarmer } from "../bot/cache";
import { registerBotFinish } from "../bot/finish";
import type { BotMaintenance } from "../bot/maintenance";
import type { BotOwnedThreads } from "../bot/owned";
import { BotPageState } from "../bot/page-state";
import type { SideThreads } from "../bot/side-threads";
import type { BotChange, BotSignal } from "../bot/signal";
import { recordingFiles, registerBotThreads } from "../bot/threads-server";
import { registerBotTrash, TRASH_PURGE_EVERY_MS } from "../bot/trash";
import { registerContinueNew } from "../continue-new";
import { isSingleThreadBot, isSingleThreadProvider } from "../bot/single-thread";
import type { ModelSelection } from "../decisions/contract";
import { errorText } from "../hub";
import type { ItemIndex } from "../item-index";
import { builtinOn, type KindSettingsStore } from "../kinds";
import { STUDIO_REALTIME_CHANNEL } from "../kit/contract";
import { askModel } from "../kit/decisions";
import { registerLiveActivity } from "../live-activity";
import { readMirroredSince, readMirrorLive } from "../mirror-live";
import { registerOnboarding } from "../onboarding-register";
import { PERSONAL_PROJECT_ID, type ProjectLeads } from "../project-lead";
import { moveProviderContract, moveProviderHandlers } from "../provider-move/contract";
import { buildHandoff, MoveHandoffs, type HandoffDeps } from "../provider-move/handoff";
import { readFile, rm } from "node:fs/promises";
import { MainMoves, MOVE_HISTORY_TOKENS } from "../bot/main-move";
import { automationsPluginOff } from "../automations-plugin";
import type { SignalsService } from "../signals/service";
import { quietByDefault } from "../push-levels";
import type { Runners } from "../runners";
import type { StudioServices } from "../services";
import { STUDIO_KEY_SETTINGS } from "../settings/keys";
import type { SkillLearning } from "../skill-learning";
import type { StarStore } from "../stars";
import type { registerTalk } from "../talk/server";
import { ThreadSeeds } from "../thread-seeds";
import type { TriggerEngine } from "../triggers/engine";
import type { EngineScheduler } from "../triggers/scheduler";
import { studioThreadSchedules, WorkerSchedules } from "../worker-schedules";
import type { registerWorkbenchAgent } from "../workbench-agent/server";
import type { RefuseAsk } from "../ask/lock";
import type { ModelRouterService } from "../router/service";

export interface BotThreadsDeps {
  bb: BbPluginApi;
  db: ReturnType<BbPluginApi["storage"]["database"]>;
  bots: Bots;
  botSignal: BotSignal;
  projectLeads: ProjectLeads;
  runners: Runners;
  sideThreads: SideThreads;
  ownedThreads: BotOwnedThreads;
  learning: SkillLearning;
  scheduler: EngineScheduler;
  settings: { get: () => Promise<Record<string, unknown>> };
  threadWorkspace: ReturnType<typeof registerWorkbenchAgent>;
  itemIndex: ItemIndex;
  kindSettings: KindSettingsStore;
  recordings: Awaited<ReturnType<typeof registerTalk>>;
  services: StudioServices;
  stars: StarStore;
  artifacts: ReturnType<typeof registerArtifacts>;
  isDisposed: () => boolean;
  getActing: () => (threadId: string | undefined) => Promise<{ botId: string } | null>;
  /** Ask v1 (src/ask/store.ts): asks' hidden threads, out of every list of the Bot's. */
  asks: AskStore;
  /** Refuses an Instant chat (src/ask/lock.ts) in every path here that changes a thread it is given. */
  refuseAsk: RefuseAsk;
  /** Capability & Usage Model Router (src/router/). */
  getRouter?: () => ModelRouterService | null;
}

/**
 * Wires Bot conversation/worker tracking (`registerBotThreads`), Main healing
 * listeners, scheduler rescue hooks, thread seeds, provider-move handoffs, and
 * worker schedule tracking.
 */
export function setupBotThreads({
  bb,
  db,
  bots,
  botSignal,
  projectLeads,
  runners,
  sideThreads,
  ownedThreads,
  learning,
  scheduler,
  settings,
  threadWorkspace,
  itemIndex,
  kindSettings,
  recordings,
  services,
  stars,
  artifacts,
  isDisposed,
  getActing,
  asks,
  refuseAsk,
  getRouter,
}: BotThreadsDeps) {
  // One Bot, many conversations (src/bot-threads.ts): every thread's Bot and
  // kind, filled once from what exists, kept current from BB's events, and
  // Studio's own facts (chats, side threads, runners, leads) applied again
  // every two minutes.
  type ForkPoint = (threadId: string) => Promise<{ sourceThreadId: string; sourceTurnId: string | null } | null>;
  const forkPointHook = (): ForkPoint | null => {
    const hooks = (bb as { experimental_hooks?: object }).experimental_hooks;
    const lookup = hooks ? Object.entries(hooks).find(([key]) => key === "experimental_threadForkPoint")?.[1] : undefined;
    return typeof lookup === "function" ? (threadId) => (lookup as ForkPoint).call(hooks, threadId) : null;
  };
  let botThreadsSignal: ReturnType<typeof setTimeout> | null = null;
  bb.onDispose(() => { if (botThreadsSignal) clearTimeout(botThreadsSignal); });
  // Who hears that a conversation's needs-you flag changed (the Needs you feed publisher).
  const needsYouListeners = new Set<() => void>();
  const botThreadsChanged = (changes: readonly BotChange[]) => {
    // Work that finishes after a reload changes nothing on screen: the new instance publishes.
    if (isDisposed()) return;
    botThreadsSignal ??= setTimeout(() => { botThreadsSignal = null; bb.realtime.publish(STUDIO_REALTIME_CHANNEL, { pluginId: "studio" }); }, 250);
    botSignal.add(changes);
    if (changes.some((change) => change.kinds.includes("needs-you"))) for (const listener of needsYouListeners) listener();
  };
  // A Bot's Main deleted or archived (from anywhere: BB's menu, the CLI, a tool): a new Main
  // takes over, and its heartbeat, check-ins and runner reports go there. At startup too, and
  // when a due run finds its Main gone (the scheduler asks before it turns the run off).
  const restoreMainFailed = (error: unknown) => bb.log.warn(`Couldn't start a new Main: ${errorText(error)}`);
  const mainGone = ({ thread }: { thread: { id: string } }) => {
    const bot = bots.list().find((each) => each.threadId === thread.id);
    if (bot) void bots.heal(bot.id, thread.id, (message) => bb.log.warn(message)).catch(restoreMainFailed);
  };
  bb.events.on("thread.deleted", mainGone);
  bb.events.on("thread.archived", mainGone);
  // A run's thread is gone: a Bot's Main gets a new Main, a runner a new thread (src/runners.ts rescue).
  scheduler.onThreadGone(async (threadId) => (await bots.rescueMain(threadId)) ?? (await runners.rescue(threadId).catch(() => null)) ?? (await projectLeads.leadGone(threadId).catch(() => null)));
  // A run's thread with no model falls back on its Bot's default model (src/thread-model.ts).
  scheduler.preferModel((threadId) => { const bot = bots.forThread(threadId); return bot ? bots.defaultModel(bot.id) : bots.defaultModel(); });
  const threadSeeds = new ThreadSeeds(db);
  // Secret values scrubbed from what Studio sends or keeps (the move handoff's transcript).
  const knownSecrets = async () => {
    const values = await settings.get().catch(() => ({} as Record<string, unknown>));
    return Object.keys(STUDIO_KEY_SETTINGS).map((key) => values[key]).filter((value): value is string => typeof value === "string");
  };
  // A thread moved to another provider (src/provider-move/handoff.ts): its catch-up, prepared at move
  // time by the move command and handed over on the first turn after it. The transcript goes in the
  // thread's storage folder when it's on this machine, else in Studio's own folder.
  const moveHandoffs = new MoveHandoffs({
    listEvents: async ({ threadId, afterSeq, limit, types }) => await bb.sdk.threads.events.list({ threadId, afterSeq: String(afterSeq), order: "asc", limit: String(limit), types: [...types] as unknown as NonNullable<Parameters<typeof bb.sdk.threads.events.list>[0]["types"]> }) as { seq?: number; type?: string; createdAt?: number; data?: unknown }[],
    dirFor: async (threadId) => {
      const location = await bb.sdk.threads.storageLocation({ threadId }).catch(() => null);
      const root = location?.storageRootPath;
      return root && existsSync(root) ? join(root, "studio-move", threadId) : join(dirname(db.name), "move-provider", threadId);
    },
    secrets: knownSecrets,
    kv: bb.storage.kv,
    log: (message) => bb.log.warn(message),
  });
  // A Bot's Main (and conversations) moved to another machine (src/bot/main-move.ts): the same history handoff, under its own heading.
  const handoffDeps: HandoffDeps = {
    listEvents: async ({ threadId, afterSeq, limit, types }) => await bb.sdk.threads.events.list({ threadId, afterSeq: String(afterSeq), order: "asc", limit: String(limit), types: [...types] as unknown as NonNullable<Parameters<typeof bb.sdk.threads.events.list>[0]["types"]> }) as { seq?: number; type?: string; createdAt?: number; data?: unknown }[],
    dirFor: async (threadId) => {
      const location = await bb.sdk.threads.storageLocation({ threadId }).catch(() => null);
      const root = location?.storageRootPath;
      return root && existsSync(root) ? join(root, "studio-move", threadId) : join(dirname(db.name), "move-provider", threadId);
    },
    secrets: knownSecrets,
    kv: bb.storage.kv,
    log: (message) => bb.log.warn(message),
  };
  // Signals starts later (server.ts attaches it): a move before then has no Signals to re-point.
  let signalsService: SignalsService | null = null;
  const mainMoves = new MainMoves({
    db, sdk: bb.sdk, kv: bb.storage.kv, refuseAsk,
    bot: (ref) => ref ? bots.stored(ref) ?? bots.list().find((each) => each.name.toLowerCase() === ref.trim().toLowerCase()) ?? null : bots.stored(),
    pointMain: (botId, threadId, previous) => bots.moveMain(botId, threadId, previous),
    conversation: (threadId) => { const rec = botThreads.store.get(threadId); return rec ? { botId: rec.botId, kind: rec.kind, isMain: rec.isMain } : null; },
    recordConversation: (threadId, botId) => { botThreads.store.recordConversation(threadId, botId); },
    history: async (threadId, input) => {
      const built = await buildHandoff(handoffDeps, { threadId, from: { providerId: input.providerId, model: input.model }, to: { providerId: input.providerId, model: input.model }, historyTokens: MOVE_HISTORY_TOKENS, headline: { title: input.title, detail: input.detail } });
      // The text goes into the new thread's first message; the transcript stays for it to grep.
      try { return await readFile(built.handoffPath, "utf8"); } finally { await rm(built.handoffPath, { force: true }).catch(() => undefined); }
    },
    signals: () => signalsService,
    automationsOff: automationsPluginOff(bb.sdk),
    changed: () => botThreadsChanged(bots.list().map((bot) => ({ botId: bot.id, kinds: ["conversations"] as const }))),
  });
  bb.rpc.register(moveProviderContract, moveProviderHandlers(refuseAsk, (threadId, input) => moveHandoffs.prepare(threadId, input)));
  const pushRpc = (call: Parameters<typeof bb.sdk.plugins.callRpc>[0]) => bb.sdk.plugins.callRpc(call);
  // The schedules that wake threads (src/worker-schedules.ts): Studio's read on each view, bb's
  // refreshed in the background. A change in bb's tells every Bot's sidebar.
  const workerSchedules = new WorkerSchedules({
    studio: () => studioThreadSchedules(db, scheduler.nextRuns()),
    bbOverview: () => bb.sdk.plugins.callRpc({ pluginId: "automations", method: "automations_overview", input: null as never, outputSchema: z.unknown() }),
    changed: () => botThreadsChanged(bots.list().map((bot) => ({ botId: bot.id, kinds: ["workers"] as const }))),
  });
  void workerSchedules.refresh();
  const botThreads = registerBotThreads(bb, db, {
    refuseAsk,
    workerSchedules: () => workerSchedules.current(),
    tabCounts: (threadIds) => threadWorkspace.store.tabCounts(threadIds),
    bots: () => bots.list().map((bot) => ({ id: bot.id, name: bot.name, avatar: bot.avatar, shape: bot.shape ?? null, color: bot.color ?? null, primary: !!bot.primary, threadId: bot.threadId, appearance: bot.appearance ?? null, presence: bots.presenceOf(bot.id), state: bot.state, providerId: bot.providerId ?? null, defaultModel: bot.defaultModel ?? null })),
    signals: () => ({
      bots: bots.list().map((bot) => ({ id: bot.id, threadId: bot.threadId, chain: bots.chain(bot.id) })),
      sideThread: (threadId) => sideThreads.forThread(threadId),
      runnerBot: (threadId) => runners.forThread(threadId)?.bot_id ?? null,
      leadThreads: new Set(projectLeads.list().flatMap((lead) => (lead.projectId !== PERSONAL_PROJECT_ID && lead.leadThreadId ? [lead.leadThreadId] : []))),
      internal: learning.reviewThreads(),
      ask: (thread) => asks.hidden(thread.id) || askSpawn(thread, asks.spawning()),
      managedBot: (threadId) => ownedThreads.ownerOf(threadId),
    }),
    isAsk: (threadId) => asks.hidden(threadId),
    items: () => [...itemIndex.list({ limit: 2000 }), ...(builtinOn(kindSettings.current, "talk") ? recordingFiles(recordings.store.list({ limit: 500 })) : [])],
    originThreads: () => services.originThreads(),
    creatorThreads: () => services.creatorThreads(),
    starred: () => new Set(stars.map().keys()),
    fileFormats: () => new Map(artifacts.store.list().map((artifact) => [`artifacts:${artifact.id}`, artifactVersionType(artifact.version)] as const)),
    botItems: () => new Map(bots.list().flatMap((bot) => (bot.memoryPageId ? [[`pages:${bot.memoryPageId}`, bot.id] as const] : []))),
    // Many events in a row reload open views once.
    changed: botThreadsChanged,
    // A Bot's new lead, runner or agent thread pushes only questions and errors (src/push-levels.ts).
    becameWorker: (threadId) => void quietByDefault(pushRpc, [threadId]).catch(() => null),
    log: (message) => bb.log.warn(message),
    actingBot: async (threadId) => (await getActing()(threadId))?.botId ?? null,
    // Where BB forked a thread: the fork's `experimental_threadForkPoint`, read by name as src/kit/quiet-turns.ts reads its hooks.
    ...(typeof forkPointHook() === "function" ? { forkPoint: (threadId: string) => forkPointHook()!(threadId) } : {}),
    // What bb is doing with the threads BB Studio mirrors: their copies here always look idle (src/mirror-live.ts).
    mirrorLive: (threadIds) => readMirrorLive(bb.server.experimental_dataDir, threadIds),
    mirrored: (since) => readMirroredSince(bb.server.experimental_dataDir, since),
    sideThreads,
    seeds: threadSeeds,
    defaultModel: (botId) => bots.defaultModel(botId),
    botRole: (botId) => bots.routerRole(botId),
    resolveRole: async (input) => {
      const router = getRouter?.();
      if (!router) return null;
      const res = await router.resolve(input);
      return res.ok && res.candidate ? { providerId: res.candidate.providerId, model: res.candidate.model } : null;
    },
    classifyTurn1: async (prompt) => {
      const router = getRouter?.();
      if (router) return router.classifyTurn1(prompt);
      const { classifyTurn1Role } = await import("../router/classify");
      return classifyTurn1Role(prompt);
    },
    onThreadRouted: (threadId, state) => {
      const router = getRouter?.();
      if (!router) return;
      router.setThreadPinned(threadId, state.pinned, state.role);
    },
  });

  return {
    botThreads,
    botThreadsChanged,
    restoreMainFailed,
    threadSeeds,
    moveHandoffs,
    mainMoves,
    attachSignals: (service: SignalsService) => { signalsService = service; },
    pushRpc,
    onNeedsYouChanged: (listener: () => void) => { needsYouListeners.add(listener); return () => { needsYouListeners.delete(listener); }; },
  };
}

export interface BotThreadExtrasDeps {
  bb: BbPluginApi;
  db: ReturnType<BbPluginApi["storage"]["database"]>;
  bots: Bots;
  botThreads: ReturnType<typeof registerBotThreads>;
  botThreadsChanged: (changes: readonly BotChange[]) => void;
  threadSeeds: ThreadSeeds;
  moveHandoffs: MoveHandoffs;
  projectLeads: ProjectLeads;
  runners: Runners;
  automations: Automations;
  maintenance: BotMaintenance;
  learning: SkillLearning;
  warmer: BotCacheWarmer;
  triggers: TriggerEngine;
  hostEvents: { listening: boolean };
  isDisposed: () => boolean;
  getActing: () => (threadId: string | undefined) => Promise<{ botId: string } | null>;
  /** Ask v1 (src/ask/store.ts): an ask's turns get no digest. */
  asks: AskStore;
}

/**
 * Wires conversation continuation, onboarding, live activity, bot finish/trash,
 * page state helpers, skill-learning thread listeners, periodic automations
 * ticks, and project lead repair.
 */
export function setupBotThreadExtras({
  bb,
  db,
  bots,
  botThreads,
  botThreadsChanged,
  threadSeeds,
  moveHandoffs,
  projectLeads,
  runners,
  automations,
  maintenance,
  learning,
  warmer,
  triggers,
  hostEvents,
  isDisposed,
  getActing,
  asks,
}: BotThreadExtrasDeps) {
  registerContinueNew(bb, {
    conversation: (threadId) => { const rec = botThreads.store.get(threadId); return rec ? { botId: rec.botId, kind: rec.kind, isMain: rec.isMain, title: rec.title } : null; },
    thread: async (threadId) => await bb.sdk.threads.get({ threadId }).catch(() => null) as { projectId?: string | null; environmentId?: string | null; providerId?: string | null; model?: string | null } | null,
    timeline: async (threadId) => ((await bb.sdk.threads.timeline({ threadId, segmentLimit: 40 } as never)) as unknown as { rows?: { kind?: string; role?: string; messageSeq?: number; initiator?: string }[] }).rows ?? [],
    defaultModel: (botId) => bots.defaultModel(botId),
    isSingleThread: (botId) => {
      const bot = bots.list().find((each) => each.id === botId);
      return isSingleThreadBot(bot) || isSingleThreadProvider(bots.defaultModel(botId)?.providerId);
    },
    spawn: async (request) => await bb.sdk.threads.spawn(request as never) as { id: string; projectId?: string | null },
    recordConversation: (threadId, botId) => { botThreads.store.recordConversation(threadId, botId); },
    focus: (botId) => botThreads.store.setFocus(botId),
    changed: (threadId) => botThreads.threadChanged(threadId),
  });
  const onboarding = registerOnboarding(bb, { db, bots, errorText });
  // Awareness (src/live-activity.ts): what each conversation and worker is
  // doing now, the per-turn digest of the others, and bot_activity_lookup.
  const liveActivity = registerLiveActivity(bb, db, {
    isAsk: (threadId) => asks.hidden(threadId),
    holdMove: (threadId) => asks.movedLocked(threadId),
    threads: botThreads.store,
    actingBot: async (threadId) => (await getActing()(threadId))?.botId ?? null,
    log: (message) => bb.log.warn(message),
    seeds: threadSeeds,
    moves: moveHandoffs,
  });
  // Finishing a conversation (src/bot-finish.ts): its summary to memory, Main gets the card, then archived.
  const botFinish = registerBotFinish(bb, {
    db,
    threads: botThreads.store,
    mainOf: (botId) => bots.stored(botId)?.threadId ?? null,
    isBotThread: (threadId) => bots.list().some((bot) => bots.chain(bot.id).includes(threadId)),
    changed: botThreadsChanged,
    log: (message) => bb.log.warn(message),
    reviewBeforeArchive: (botId, threadId) => learning.reviewBeforeArchive(botId, threadId),
    keepThroughArchive: (forkId, archive) => learning.keepThroughArchive(forkId, archive),
    providerReady: async (providerId) => {
      const { primaryHostId } = await bb.sdk.system.config();
      const state = (await bb.sdk.system.providerStates(primaryHostId ? { hostId: primaryHostId } : undefined)).providers.find((each) => each.providerId === providerId);
      return !state || state.status === "ready";
    },
    summarize: async ({ threadId, prompt }) => {
      const pick = await bots.signedInModel() as { providerId?: string; model?: string; reasoningLevel?: string };
      const { primaryHostId } = await bb.sdk.system.config();
      if (!pick.providerId || !primaryHostId) return null;
      const modelSelection = pick.model ? { providerId: pick.providerId, model: pick.model, reasoningLevel: (pick.reasoningLevel ?? null) as ModelSelection["reasoningLevel"] } : undefined;
      const result = await askModel(bb, { caller: "finish", requestId: threadId, hostId: primaryHostId, providerId: pick.providerId, prompt, ...(modelSelection ? { modelSelection } : {}) }, AbortSignal.timeout(120_000));
      return result.text;
    },
  });
  const botThreadsStart = setTimeout(() => void botThreads.start().then(() => liveActivity.start()).catch((error) => bb.log.warn(`Conversations and workers start: ${errorText(error)}`)), 5_000);
  bb.onDispose(() => clearTimeout(botThreadsStart));
  triggers.every("bot-threads", 2 * 60_000, () => botThreads.reconcile());
  triggers.every("mirror-catch-up", 60_000, () => void botThreads.catchUp().catch((error) => { if (!isDisposed()) bb.log.warn(`Mirrored threads catch-up: ${errorText(error)}`); }));
  triggers.every("bot-finish", 60_000, () => botFinish.finish.sweep());
  // Recently deleted (src/bot-trash.ts): deletes from the phone, the desktop and the CLI, kept 30 days, then deleted in BB.
  const botTrash = registerBotTrash(bb, {
    db,
    threads: botThreads.store,
    botOrCurrent: (botId) => botThreads.botOrCurrent(botId),
    isBotThread: (threadId) => bots.list().some((bot) => bots.chain(bot.id).includes(threadId)),
    isFinishing: (threadId) => botFinish.finish.state(threadId) === "finishing",
    changed: botThreadsChanged,
    log: (message) => bb.log.warn(message),
  });
  triggers.every("bot-trash", TRASH_PURGE_EVERY_MS, () => botTrash.trash.purge());
  /** A Studio bot's id for its learning settings (the primary without one). */
  const pageState = new BotPageState(db);
  const pageBotId = (botId?: string) => { const bot = bots.stored(botId); if (!bot) throw new Error(botId ? `No Bot "${botId}".` : "Make your Bot first."); return bot.id; };
  const pageStateView = (botId: string) => ({ groupNames: pageState.groupNames(botId), dismissed: pageState.dismissed(botId) });
  const learnerId = (botId?: string) => { const bot = bots.stored(botId); if (!bot) throw new Error(botId ? `No Bot "${botId}".` : "Make your Bot first."); bots.requireStudio(bot.id, "skill learning"); return bot.id; };
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => void learning.idle(thread, lastAssistantText).catch((error) => bb.log.warn(`Skill learning: ${errorText(error)}`)));
  // A cache-warming ping isn't a new turn by the user: it leaves a running review alone.
  bb.events.on("thread.active", ({ thread }) => { if (!warmer.pinging(thread.id)) void learning.active(thread.id).catch(() => {}); });
  bb.events.on("thread.failed", ({ thread, error }) => void learning.failed(thread.id, error).catch(() => {}));
  // Watchers' findings and end dates, once a minute; Maintenance and stuck reviews too.
  void runners.checkMachines().catch((error) => bb.log.warn(`Runner machines: ${errorText(error)}`));
  void runners.retryCleanup().catch((error) => { if (!isDisposed()) bb.log.warn(`Runner cleanup: ${errorText(error)}`); });
  triggers.every("automations", 60_000, () => {
    if (!hostEvents.listening) void runners.checkMachines().catch((error) => bb.log.warn(`Runner machines: ${errorText(error)}`));
    void runners.retryCleanup().catch((error) => { if (!isDisposed()) bb.log.warn(`Runner cleanup: ${errorText(error)}`); });
    void automations.tick().catch((error) => bb.log.warn(`Automations tick failed: ${errorText(error)}`));
    void maintenance.tick().catch((error) => bb.log.warn(`Maintenance tick failed: ${errorText(error)}`));
    void learning.tick().catch((error) => bb.log.warn(`Skill learning tick failed: ${errorText(error)}`));
  });
  // Moves Spaces' leads to projects, retires old heartbeat automations and turns
  // migrated heartbeats back on; whatever fails is retried next startup.
  // It waits for the move to Studio's scheduler (below), which reads the same rows.
  const leadsReady = () => projectLeads.finishMoves()
    .then(() => projectLeads.runs.repair((key) => bots.threadForRunKey(key) ?? projectLeads.storedLead(key)))
    // An enabled check-in picks up the current prompt (botHeartbeat), same schedule.
    .then(async () => {
      const run = projectLeads.runs.get(PERSONAL_PROJECT_ID);
      if (run?.enabled && bots.stored()) await projectLeads.setRun(PERSONAL_PROJECT_ID, run);
    })
    .catch((error) => console.warn("[studio] heartbeat repair failed; retrying next startup", error));

  return {
    onboarding,
    botFinish,
    botTrash,
    pageState,
    pageBotId,
    pageStateView,
    learnerId,
    leadsReady,
  };
}
