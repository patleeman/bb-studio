import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { MAIN_HEAL_MS, type Bots } from "../bot/bot";
import { conversationTitle, workerStatus } from "../bot/threads";
import type { registerBotThreads } from "../bot/threads-server";
import type { registerDecisions } from "../decisions/server";
import { errorText } from "../hub";
import { fromAnotherThread, MainPushes } from "../main-push";
import { PERSONAL_PROJECT_ID } from "../project-lead";
import { pushLevels, quietByDefault, repliesAllowed } from "../push-levels";
import type { StudioSettingsStore } from "../settings/store";
import { STRAND_PUSH_ACTIVE_MS, STRAND_PUSH_EVERY_MS, STRAND_PUSH_KEY, StrandPushes } from "../strands/push";
import { registerStrands } from "../strands/register";
import { cardNeedsUser, TaskStore } from "../tasks/store";
import type { TriggerEngine } from "../triggers/engine";

const WORKER_LEVELS_KEY = "push-levels:workers-input-only";

export interface StrandsPushDeps {
  bb: BbPluginApi;
  db: ReturnType<BbPluginApi["storage"]["database"]>;
  bots: Bots;
  botThreads: ReturnType<typeof registerBotThreads>;
  studioSettings: StudioSettingsStore;
  decisions: Awaited<ReturnType<typeof registerDecisions>>;
  triggers: TriggerEngine;
  taskPushedAt: Map<string, number>;
  areaAsks: (threadId: string) => { id: string; kind: "area"; label: string; at: number }[];
  knownSecrets: () => Promise<string[]>;
  pushRpc: (call: Parameters<BbPluginApi["sdk"]["plugins"]["callRpc"]>[0]) => ReturnType<BbPluginApi["sdk"]["plugins"]["callRpc"]>;
  restoreMainFailed: (error: unknown) => void;
  setToolGatewayRequested: (fn: () => void) => void;
}

/**
 * Registers Strands (`strand_note`), periodic Main healing, one-time worker
 * quiet-push migration, Main reply pushes, and Strand "needs you" pushes.
 */
export function setupStrandsAndPush({
  bb,
  db,
  bots,
  botThreads,
  studioSettings,
  decisions,
  triggers,
  taskPushedAt,
  areaAsks,
  knownSecrets,
  pushRpc,
  restoreMainFailed,
  setToolGatewayRequested,
}: StrandsPushDeps) {
  // Strands (src/strands): each turn of a Bot's conversations sorted into a line of work, with live states.
  const strands = registerStrands(bb, db, {
    richSorting: () => studioSettings.current().strands_richSorting,
    // An area's item that needs the user, and the conversation's flag (bot_needs_you): "needs you" on their strand.
    extraAsks: (threadId) => {
      const flag = botThreads.store.get(threadId)?.needsYou ?? null;
      return [...areaAsks(threadId), ...(flag ? [{ id: `flag:${threadId}:${flag.at}`, kind: "flag" as const, label: flag.reason, at: flag.at }] : [])];
    },
    conversationOfWorker: (threadId) => { const rec = botThreads.store.get(threadId); return rec?.kind === "worker" ? rec.ownerConversationId : null; },
    decisions: decisions.ask,
    conversation: (threadId) => {
      const rec = botThreads.store.get(threadId);
      return rec && rec.kind === "conversation" && !rec.archivedAt ? { botId: rec.botId, lastActiveAt: Math.max(rec.activityAt ?? 0, rec.latest?.at ?? 0, rec.createdAt) } : null;
    },
    conversationsOf: async (botId) => {
      const recs = botThreads.store.listed(botId).filter((rec) => rec.kind === "conversation" && !rec.archivedAt);
      const facts = await botThreads.store.facts(recs.map((rec) => rec.threadId)).catch(() => new Map());
      return recs.map((rec) => ({ threadId: rec.threadId, title: conversationTitle(rec, facts.get(rec.threadId)), isMain: rec.isMain, lastActiveAt: Math.max(rec.activityAt ?? 0, rec.latest?.at ?? 0, rec.createdAt) }));
    },
    workers: async (threadId) => {
      const records = botThreads.store.workersOf(threadId);
      const facts = await botThreads.store.facts(records.map((rec) => rec.threadId));
      return records.map((rec) => {
        const fact = facts.get(rec.threadId);
        const status = workerStatus(fact);
        return {
          threadId: rec.threadId,
          title: rec.title?.trim() || fact?.title?.trim() || "Worker",
          status,
          createdAt: rec.createdAt,
          endedAt: status === "done" || status === "failed" ? rec.activityAt ?? fact?.updatedAt ?? rec.updatedAt : null,
        };
      });
    },
    scope: {
      botOf: (threadId) => botThreads.store.get(threadId)?.botId ?? bots.list().find((bot) => bot.threadId === threadId)?.id ?? null,
      mainOf: (botId) => bots.stored(botId)?.threadId ?? null,
      defaultMain: () => (bots.list().find((bot) => bot.primary) ?? bots.list()[0])?.threadId ?? null,
    },
    secrets: knownSecrets,
    log: (message) => bb.log.warn(message),
  });
  // Startup, and every 5 minutes: a Bot whose Main was deleted or archived while Studio was off, or
  // when a new Main couldn't start (no host connected yet), gets a new Main. One thread read per Bot.
  const healMains = () => void bots.restoreMains((message) => bb.log.warn(message)).catch(restoreMainFailed);
  healMains();
  triggers.every("main-heal", MAIN_HEAL_MS, healMains);
  // Workers from before that default get it once, after the first classification settles.
  const quietWorkersOnce = setTimeout(() => void (async () => {
    if (await bb.storage.kv.get(WORKER_LEVELS_KEY)) return;
    const set = await quietByDefault(pushRpc, botThreads.store.listed().flatMap((rec) => (rec.kind === "worker" ? [rec.threadId] : [])));
    if (set === null) return;
    await bb.storage.kv.set(WORKER_LEVELS_KEY, { at: Date.now(), set: set.length });
  })().catch((error) => bb.log.warn(`Worker push levels: ${errorText(error)}`)), 60_000);
  quietWorkersOnce.unref?.();
  bb.onDispose(() => clearTimeout(quietWorkersOnce));
  // Main is hidden, so BB never pushes it: Studio pushes its replies meant for the user (src/main-push.ts).
  const mainPushes = new MainPushes({
    mainOf: (threadId) => { const bot = bots.list().find((each) => each.threadId === threadId); return bot ? { botId: bot.id, name: bot.name } : null; },
    thread: (threadId) => bb.sdk.threads.get({ threadId }).catch(() => null),
    lastRequest: async (threadId) => ((await bb.sdk.threads.events.list({ threadId, types: ["client/turn/requested"], order: "desc", limit: "1" } as never)) as { data?: unknown }[])[0]?.data ?? null,
    allowed: (threadId) => repliesAllowed(pushRpc, threadId),
    notify: async (input) => { await bb.sdk.plugins.callRpc({ pluginId: "mobile", method: "notify", outputSchema: z.unknown(), input: input as never }); },
    needsUser: (card) => { const store = new TaskStore(db); return cardNeedsUser(store.find(card.id), card.kind, store.find(card.id) ? store.history(card.id) : []); },
    pushedTaskSince: (botId, since) => (taskPushedAt.get(botId) ?? 0) >= since,
    // Only a reply that needs the user pushes (src/strands/reply.ts); untagged in time, it pushes as before.
    ...(strands.service ? {
      lastRequestSeq: (threadId: string) => strands.service!.newestRequest(threadId),
      replyTag: (threadId: string, requestSeq: number | null) => strands.service!.replyPush(threadId, 20_000, requestSeq),
    } : {}),
    defaultProjectId: PERSONAL_PROJECT_ID,
    log: (message) => bb.log.warn(message),
  });
  bb.onDispose(() => mainPushes.dispose());
  // One push when a strand turns "needs you" (src/strands/push.ts), checked a little after anything that can
  // make one need the user, and every few minutes.
  if (strands.service) {
    const service = strands.service;
    const strandPushes = new StrandPushes({
      bots: () => bots.list().map((bot) => ({ id: bot.id, name: bot.name })),
      overview: (botId) => service.needsYouCheck(botId, Date.now() - STRAND_PUSH_ACTIVE_MS),
      strandThread: (strandId) => service.store.get(strandId)?.threadId ?? null,
      // BB pushes a question or approval in a thread it shows, at the thread's level; a muted thread pushes nothing at all.
      bbPushesAsks: async (threadId) => {
        const level = (await pushLevels(pushRpc, [threadId]))?.get(threadId);
        if (level && [level.own, level.cap].includes("muted")) return true;
        const thread = await bb.sdk.threads.get({ threadId }).catch(() => null) as { visibility?: string } | null;
        return !!thread && thread.visibility !== "hidden";
      },
      startedByAnotherThread: async (threadId) => fromAnotherThread(((await bb.sdk.threads.events.list({ threadId, types: ["client/turn/requested"], order: "desc", limit: "1" } as never)) as { data?: unknown }[])[0]?.data ?? null),
      projectOf: async (threadId) => ((await bb.sdk.threads.get({ threadId }).catch(() => null)) as { projectId?: string | null } | null)?.projectId ?? null,
      notify: async (input) => { await bb.sdk.plugins.callRpc({ pluginId: "mobile", method: "notify", outputSchema: z.unknown(), input: input as never }); },
      load: async () => (await bb.storage.kv.get<string[]>(STRAND_PUSH_KEY)) ?? null,
      save: async (ids) => { await bb.storage.kv.set(STRAND_PUSH_KEY, ids); },
      defaultProjectId: PERSONAL_PROJECT_ID,
      pushed: (botId) => taskPushedAt.set(botId, Date.now()),
      log: (message) => bb.log.warn(message),
    });
    bb.onDispose(() => strandPushes.dispose());
    for (const event of ["interaction.pending", "thread.idle", "thread.failed"] as const) bb.events.on(event, () => strandPushes.poke());
    triggers.every("strands-push", STRAND_PUSH_EVERY_MS, () => strandPushes.poke());
    setToolGatewayRequested(() => strandPushes.poke());
  }
  bb.events.on("thread.idle", (event) => mainPushes.idle(event));

  return { strands };
}
