import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { createLiveBbPool, registerAccounts } from "../accounts/register";
import { registerRouter } from "../router/register";
import type { registerArtifacts } from "../artifacts/server";
import { registerAuth } from "../auth/register";
import type { Automations } from "../automations";
import type { Bots } from "../bot/bot";
import type { ChangeLog } from "../changes";
import type { registerDecisions } from "../decisions/server";
import type { registerDesign } from "../design/server";
import type { registerDraw } from "../draw/server";
import { HealthMonitor } from "../health";
import { healthContract } from "../health-contract";
import { errorText } from "../hub";
import type { ItemIndex } from "../item-index";
import type { KindRoute, KindSettingsStore } from "../kinds";
import { HEALTH_REALTIME_CHANNEL, healthSchemas } from "../kit/health";
import type { registerMinis } from "../minis/server";
import { createMoveProvider } from "../provider-move/register";
import type { registerPages } from "../pages/server";
import type { ProjectLeads } from "../project-lead";
import type { MoveHandoffs } from "../provider-move/handoff";
import type { SearchIndex } from "../search-index";
import type { SkillLearning } from "../skill-learning";
import type { registerTalk } from "../talk/server";
import type { TriggerEngine } from "../triggers/engine";
import { moveToScheduler } from "../triggers/migrate";
import type { EngineScheduler } from "../triggers/scheduler";
import { registerPlatformRpcs } from "./platform-rpcs";

/** How often Studio re-checks plugin health on its own. */
const HEALTH_INTERVAL_MS = 3 * 60_000;

export interface PlatformLifecycleDeps {
  bb: BbPluginApi;
  db: ReturnType<BbPluginApi["storage"]["database"]>;
  changes: ChangeLog;
  itemIndex: ItemIndex;
  searchIndex: SearchIndex;
  kindSettings: KindSettingsStore;
  refreshRoutes: () => Promise<KindRoute[]>;
  reactionsImport: {
    plugins: BbPluginApi["sdk"]["plugins"];
    kv: BbPluginApi["storage"]["kv"];
    settings: { get: () => Promise<Record<string, unknown>>; set: (values: Record<string, unknown>) => Promise<unknown> };
  };
  pages: ReturnType<typeof registerPages>;
  artifacts: ReturnType<typeof registerArtifacts>;
  drawings: ReturnType<typeof registerDraw>;
  designs: ReturnType<typeof registerDesign>;
  recordings: Awaited<ReturnType<typeof registerTalk>>;
  minis: ReturnType<typeof registerMinis>;
  decisions: Awaited<ReturnType<typeof registerDecisions>>;
  triggers: TriggerEngine;
  scheduler: EngineScheduler;
  bots: Bots;
  projectLeads: ProjectLeads;
  automations: Automations;
  learning: SkillLearning;
  moveHandoffs: MoveHandoffs;
  isClassifier: (title: string | null | undefined) => boolean;
  /** An ask's hidden thread (src/ask/): Studio's own, not moved. */
  isAsk: (threadId: string) => boolean;
  /** The Instant chats among these threads, by row or metadata (src/ask/lock.ts). */
  lockedAsks: (threadIds: readonly string[]) => Promise<ReadonlySet<string>>;
  tagsChanged: () => void;
  leadsReady: () => Promise<void>;
  isDisposed: () => boolean;
}

/**
 * Registers plugin health monitoring, auth/accounts, platform RPCs, starts
 * the scheduler after one-time schedule migration, and sets up move-provider.
 */
export function setupPlatformLifecycle({
  bb,
  db,
  changes,
  itemIndex,
  searchIndex,
  kindSettings,
  refreshRoutes,
  reactionsImport,
  pages,
  artifacts,
  drawings,
  designs,
  recordings,
  minis,
  decisions,
  triggers,
  scheduler,
  bots,
  projectLeads,
  automations,
  learning,
  moveHandoffs,
  isClassifier,
  isAsk,
  lockedAsks,
  tagsChanged,
  leadsReady,
  isDisposed,
}: PlatformLifecycleDeps) {
  // Plugin health: the sidebar footer shows problems; see src/health.ts.
  const health = new HealthMonitor({
    sdk: bb.sdk,
    schemas: healthSchemas(z),
    kv: bb.storage.kv,
    changed: (summary) => bb.realtime.publish(HEALTH_REALTIME_CHANNEL, summary),
  });
  bb.rpc.register(healthContract, {
    "health.summary": ({ maxAgeMs }) => health.summary(maxAgeMs),
    "health.hide": ({ key, hidden }) => health.hide(key, hidden),
    "health.disable": ({ pluginId }) => health.disable(pluginId),
  });
  const liveBb = createLiveBbPool(bb.server.experimental_dataDir, bb.server.loopbackBaseUrl);
  const auth = registerAuth(bb, undefined, liveBb.signIn());
  const accounts = registerAccounts(bb, db, auth, liveBb);
  const router = registerRouter(bb, db, accounts.service, decisions);
  const { forestWeather, setup, backups } = registerPlatformRpcs({
    bb,
    db,
    health,
    changes,
    itemIndex,
    searchIndex,
    kindSettings,
    refreshRoutes,
    reactionsImport,
    pages,
    artifacts,
    drawings,
    designs,
    recordings,
    minis,
  });
  triggers.every("plugin-health", HEALTH_INTERVAL_MS, () => health.check().then(() => {}).catch((error) => bb.log.warn(`Plugin health check failed: ${errorText(error)}`)));
  bb.onDispose(() => { health.dispose(); });

  // Every schedule is registered by now: start the one tick.
  // First, once: check-ins, runners and reminders still on BB's automations
  // move to Studio's scheduler (src/triggers/migrate.ts). The engine starts
  // after, so nothing fires half-moved; it starts even when the move fails.
  void moveToScheduler({ db, sdk: bb.sdk, scheduler, leadOf: (key) => bots.threadForRunKey(key) ?? projectLeads.storedLead(key), warn: (message) => bb.log.warn(message) })
    .then((moved) => { if (moved) { bb.log.info(`Moved ${moved} schedule(s) from BB automations to Studio's scheduler.`); tagsChanged(); } })
    .catch((error) => bb.log.warn(`Moving schedules to Studio's scheduler failed; retrying next startup: ${errorText(error)}`))
    .finally(() => {
      if (isDisposed()) return;
      triggers.start();
      void leadsReady();
      void automations.tick().catch((error) => bb.log.warn(`Automations startup failed: ${errorText(error)}`));
    });

  // Move threads to another provider (src/provider-move): `bbs studio move-provider`, and its watcher.
  const moveProvider = createMoveProvider({
    bb,
    db,
    // Studio's own sessions (Decisions classifier threads, skill reviews, asks) aren't the user's to move.
    internal: (thread) => isClassifier(thread.title) || !!learning.review(thread.id) || isAsk(thread.id),
    isAsk,
    lockedAsks,
    bots: () => bots.list().map((bot) => ({ id: bot.id, name: bot.name, threadId: bot.threadId, defaultModel: bot.defaultModel ? { providerId: bot.defaultModel.providerId, model: bot.defaultModel.model } : null })),
    botThreads: async (botId) => [...new Set([...bots.chain(botId), ...(await bots.started(botId)).map((thread) => thread.id)])],
    setBotDefault: async (botId, providerId, model) => { await bots.setDefaultModel({ botId, providerId, model }); },
    leadThreads: () => projectLeads.list().flatMap((lead) => (lead.leadThreadId ? [lead.leadThreadId] : [])),
    // The handoff (src/provider-move/handoff.ts): built at move time; delivered when the first turn after the move got it
    // (not just its header). "Stored handoff gone" isn't the signal: it is forgotten only on the turn after.
    prepare: (threadId, input) => moveHandoffs.prepare(threadId, input),
    handoffDelivered: async (threadId, moveAt) => (await moveHandoffs.delivered(threadId, moveAt))?.kind === "handoff",
  });
  bb.onDispose(() => moveProvider.dispose());

  // Phase 2 Model Router: fluent in-place migration on quota depletion (429 / >=95%) and model refusals.
  const routerMigration = router.attachMigration({
    moveProvider,
    shouldSkipThread: (thread) => isClassifier(thread.title) || !!learning.review(thread.id) || isAsk(thread.id),
  });
  triggers.every("router-proactive-quota", 60_000, () =>
    routerMigration.checkRunningThreadsQuota().catch((error) => bb.log.warn(`Model router proactive quota check failed: ${errorText(error)}`)),
  );
  bb.onDispose(() => routerMigration.dispose());

  return {
    health,
    auth,
    accounts,
    router,
    forestWeather,
    setup,
    backups,
    moveProvider,
  };
}
