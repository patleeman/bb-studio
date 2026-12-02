import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { MAIN_HEAL_MS, type Bots } from "../bot/bot";
import type { registerBotThreads } from "../bot/threads-server";
import { errorText } from "../hub";
import { MainPushes, turnRequest } from "../main-push";
import { PERSONAL_PROJECT_ID } from "../project-lead";
import { quietByDefault, repliesAllowed } from "../push-levels";
import type { TriggerEngine } from "../triggers/engine";

const WORKER_LEVELS_KEY = "push-levels:workers-input-only";

export interface MainPushDeps {
  bb: BbPluginApi;
  bots: Bots;
  botThreads: ReturnType<typeof registerBotThreads>;
  triggers: TriggerEngine;
  /** When the agent's own Needs you mark last pushed about each conversation: the reply of the turn then running stays quiet. */
  feedPushedAt: Map<string, number>;
  pushRpc: (call: Parameters<BbPluginApi["sdk"]["plugins"]["callRpc"]>[0]) => ReturnType<BbPluginApi["sdk"]["plugins"]["callRpc"]>;
  restoreMainFailed: (error: unknown) => void;
  /** Studio's record of a Feed action carrying the user's typed words (FeedStore isReply). */
  feedReply: (threadId: string, sequence: number) => boolean;
}

/**
 * Periodic Main healing, the one-time worker quiet-push migration and Main
 * reply pushes. "Needs you" pushes come from the Feed (src/needs-you).
 */
export function setupMainPush({ bb, bots, botThreads, triggers, feedPushedAt, pushRpc, restoreMainFailed, feedReply }: MainPushDeps): void {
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
    // A provider retry is judged by the request it retries (turnRequest).
    lastRequest: async (threadId) => turnRequest((await bb.sdk.threads.events.list({ threadId, types: ["client/turn/requested"], order: "desc", limit: "20" } as never)) as { data?: unknown; createdAt?: number; seq?: number }[]),
    feedReply: (threadId, sequence) => feedReply(threadId, sequence),
    allowed: (threadId) => repliesAllowed(pushRpc, threadId),
    notify: async (input) => { await bb.sdk.plugins.callRpc({ pluginId: "mobile", method: "notify", outputSchema: z.unknown(), input: input as never }); },
    needsYouPushedAt: (conversationId) => feedPushedAt.get(conversationId) ?? null,
    defaultProjectId: PERSONAL_PROJECT_ID,
    log: (message) => bb.log.warn(message),
  });
  bb.onDispose(() => mainPushes.dispose());
  bb.events.on("thread.idle", (event) => mainPushes.idle(event));
}
