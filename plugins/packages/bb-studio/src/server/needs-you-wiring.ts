// Wires the Needs you feed publisher (src/needs-you/publisher.ts): its asks
// (src/needs-you/asks.ts) from BB's pending interactions, the conversations'
// flags and the areas; its place among Studio's own feed publishers; its
// phone push (src/needs-you/push.ts); and when it checks.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { Bots } from "../bot/bot";
import type { registerBotThreads } from "../bot/threads-server";
import type { FeedCallbackInput } from "../feed/contract";
import type { FeedService } from "../feed/service";
import { errorText } from "../hub";
import { PERSONAL_PROJECT_ID } from "../project-lead";
import { pushLevels } from "../push-levels";
import { readAsks, type AreaAsk } from "../needs-you/asks";
import { NEEDS_YOU_CALLBACK, NEEDS_YOU_EVERY_MS, NEEDS_YOU_PUBLISHER, NEEDS_YOU_SEEDED_KEY, NEEDS_YOU_TITLE, NeedsYouFeed } from "../needs-you/publisher";
import { NeedsYouPushes } from "../needs-you/push";
import { threadHolds } from "../thread-holds";
import type { TriggerEngine } from "../triggers/engine";
import type { Interaction } from "../worker-approvals";

/**
 * What Studio Mobile asks Studio: before it sends a needs-you push it held
 * at the desk, whether its item is still open and how many items need the
 * user now (the badge); and whether a turn was the user's typed Feed reply.
 */
export const needsYouRpcContract = defineRpcContract({
  "needsYou.open": {
    input: z.object({ itemIds: z.array(z.string().min(1).max(200)).max(50) }),
    output: z.object({ open: z.array(z.string()) }),
  },
  /** How many items need the user across all their Bots: the badge a held push carries when it goes out. */
  "needsYou.count": {
    input: z.object({}),
    output: z.object({ count: z.number().int().min(0) }),
  },
  /** Studio Mobile asks whether a turn's request is a Feed action carrying words the user typed (only Studio records those): its reply then pushes. */
  "needsYou.feedReply": {
    input: z.object({ threadId: z.string().min(1).max(200), sequence: z.number().int().min(0) }),
    output: z.object({ feedReply: z.boolean() }),
  },
});

export interface NeedsYouWiringDeps {
  bb: BbPluginApi;
  bots: Bots;
  botThreads: ReturnType<typeof registerBotThreads>;
  feed: FeedService;
  registerLocalPublisher(pluginId: string, publisher: { title: string; callback(method: string, input: FeedCallbackInput): Promise<void> }): () => void;
  onNeedsYouChanged(listener: () => void): () => void;
  areaAsks(): AreaAsk[] | null;
  pushRpc: (call: Parameters<BbPluginApi["sdk"]["plugins"]["callRpc"]>[0]) => ReturnType<BbPluginApi["sdk"]["plugins"]["callRpc"]>;
  triggers: TriggerEngine;
  /** Before a push that quiets the running turn's reply goes out about a conversation (src/main-push.ts). */
  pushing(conversationId: string): void;
  /** Registers a check to run when the areas are read at start (src/server/tasks-areas.ts). */
  onAreasRead(listener: () => void): void;
}

export function setupNeedsYou({ bb, bots, botThreads, feed, registerLocalPublisher, onNeedsYouChanged, areaAsks, pushRpc, triggers, pushing, onAreasRead }: NeedsYouWiringDeps) {
  const store = botThreads.store;
  const publisherRef = { type: "plugin" as const, id: NEEDS_YOU_PUBLISHER };
  const pushes = new NeedsYouPushes({
    projectOf: async (threadId) => ((await bb.sdk.threads.get({ threadId }).catch(() => null)) as { projectId?: string | null } | null)?.projectId ?? null,
    notify: async (input) => { await bb.sdk.plugins.callRpc({ pluginId: "mobile", method: "notify", outputSchema: z.unknown(), input: input as never }); },
    pushing,
    needsYouCount: () => feed.needsYouTotal(),
    defaultProjectId: PERSONAL_PROJECT_ID,
  });

  const publisher = new NeedsYouFeed({
    asks: (open) => readAsks({
      bots: () => bots.list().map((bot) => ({ id: bot.id, mainThreadId: bot.threadId ?? null })),
      threadsOf: (botId) => store.listed(botId),
      record: (threadId) => store.get(threadId),
      marks: () => store.needsYouFlags(),
      facts: (threadIds) => store.facts(threadIds, { strict: true }),
      pending: async (threadId) => ((await bb.sdk.threads.interactions.list({ threadId })) as unknown as Interaction[]).filter((each) => each.status === undefined || each.status === "pending"),
      muted: async (threadId) => {
        const level = (await pushLevels(pushRpc, [threadId]))?.get(threadId);
        return !!level && [level.own, level.cap].includes("muted");
      },
      areaAsks,
      botOf: (threadId) => bots.forThread(threadId)?.id ?? store.get(threadId)?.botId ?? null,
    }, open).catch((error: unknown) => { bb.log.warn(`Needs you: reading what waits on the user failed: ${errorText(error)}`); return null; }),
    publish: async (spec, botId) => {
      const target = botId ?? bots.stored()?.id ?? null;
      // The user turned Needs you off in the feed: nothing to publish, nothing to log.
      if (target && feed.store.isOff(target, publisherRef)) return { status: "off" };
      return await feed.publishFromStudio(NEEDS_YOU_PUBLISHER, spec, NEEDS_YOU_CALLBACK, target ?? undefined, null);
    },
    push: (item, conversationId, quietsReply) => pushes.push(item, conversationId, quietsReply),
    open: () => feed.store.openOf(publisherRef),
    resolve: (item, ok, note) => { feed.resolveFromPlugin(NEEDS_YOU_PUBLISHER, item.key, ok, note, item.botId); },
    clearFlag: (threadId, source, at) => {
      if (store.needsYouFlags().some((mark) => mark.threadId === threadId && mark.source === source && mark.at === at)) store.setNeedsYou(threadId, null, source);
    },
    tell: async (threadId, text) => {
      await bb.sdk.threads.send({ threadId: await threadHolds.redirect(threadId), mode: "steer-if-active", input: [{ type: "text", text, mentions: [] }] } as never);
    },
    seeded: async () => !!(await bb.storage.kv.get(NEEDS_YOU_SEEDED_KEY)),
    markSeeded: async () => { await bb.storage.kv.set(NEEDS_YOU_SEEDED_KEY, { at: Date.now() }); },
    log: (message) => bb.log.warn(message),
  });
  const unregister = registerLocalPublisher(NEEDS_YOU_PUBLISHER, {
    title: NEEDS_YOU_TITLE,
    callback: async (method, input) => {
      if (method === NEEDS_YOU_CALLBACK) await publisher.act(input, feed.store.get(input.itemId));
    },
  });
  bb.rpc.register(needsYouRpcContract, {
    "needsYou.feedReply": ({ threadId, sequence }) => ({ feedReply: feed.store.isReply(threadId, sequence) }),
    "needsYou.count": () => ({ count: feed.needsYouTotal() }),
    "needsYou.open": ({ itemIds }) => ({
      open: itemIds.filter((id) => {
        const item = feed.store.get(id);
        return item?.publisher.type === "plugin" && item.publisher.id === NEEDS_YOU_PUBLISHER && (item.state === "new" || item.state === "snoozed");
      }),
    }),
  });
  const stop = onNeedsYouChanged(() => publisher.poke());
  onAreasRead(() => publisher.poke());
  // A question or approval starts waiting; a thread's turn ends (the wait may be over, an area run ended); and every few minutes.
  for (const event of ["interaction.pending", "thread.active", "thread.idle", "thread.failed"] as const) bb.events.on(event, () => publisher.poke());
  triggers.every("needs-you", NEEDS_YOU_EVERY_MS, () => publisher.poke());
  publisher.poke();
  bb.onDispose(() => { stop(); unregister(); publisher.dispose(); });
  return { needsYou: publisher };
}
