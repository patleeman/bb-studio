// Wires the Needs you feed publisher (src/needs-you/publisher.ts): its asks
// from the Bot conversations' flags and the areas, its place among Studio's
// own feed publishers, and when it checks.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Bots } from "../bot/bot";
import { conversationTitle } from "../bot/threads";
import type { registerBotThreads } from "../bot/threads-server";
import type { FeedCallbackInput } from "../feed/contract";
import type { FeedService } from "../feed/service";
import { pushLevels } from "../push-levels";
import { NEEDS_YOU_CALLBACK, NEEDS_YOU_EVERY_MS, NEEDS_YOU_PUBLISHER, NEEDS_YOU_SEEDED_KEY, NEEDS_YOU_TITLE, NeedsYouFeed, type NeedsYouAsk } from "../needs-you/publisher";
import { threadHolds } from "../thread-holds";
import type { TriggerEngine } from "../triggers/engine";
import { errorText } from "../hub";

export interface NeedsYouWiringDeps {
  bb: BbPluginApi;
  bots: Bots;
  botThreads: ReturnType<typeof registerBotThreads>;
  feed: FeedService;
  registerLocalPublisher(pluginId: string, publisher: { title: string; callback(method: string, input: FeedCallbackInput): Promise<void> }): () => void;
  onNeedsYouChanged(listener: () => void): () => void;
  areaAsks(): { threadId: string; ref: string; area: string; item: string; at: number }[];
  pushRpc: (call: Parameters<BbPluginApi["sdk"]["plugins"]["callRpc"]>[0]) => ReturnType<BbPluginApi["sdk"]["plugins"]["callRpc"]>;
  triggers: TriggerEngine;
}

export function setupNeedsYou({ bb, bots, botThreads, feed, registerLocalPublisher, onNeedsYouChanged, areaAsks, pushRpc, triggers }: NeedsYouWiringDeps) {
  const store = botThreads.store;
  const muted = async (threadId: string) => {
    const level = (await pushLevels(pushRpc, [threadId]))?.get(threadId);
    return !!level && [level.own, level.cap].includes("muted");
  };
  /**
   * Whether a flag pushes through the Feed: not when the user raised it, the
   * conversation is muted, a worker raised it (BB pushes a visible worker's
   * ask, Studio a worker's approval) or a visible thread's own ask did (BB
   * pushes it). The agent's flag, and a hidden thread's ask (Main's), do.
   */
  const flagPushes = async (threadId: string, source: string | null) => {
    if (source === "user" || await muted(threadId)) return false;
    if (!source || source === "bot") return true;
    if (store.get(source)?.kind === "worker") return false;
    const thread = await bb.sdk.threads.get({ threadId: source }).catch(() => null) as { visibility?: string } | null;
    return !thread || thread.visibility === "hidden";
  };
  const botOf = (threadId: string) => bots.forThread(threadId)?.id ?? store.get(threadId)?.botId ?? null;

  const asks = async (): Promise<NeedsYouAsk[]> => {
    const flagged = bots.list().flatMap((bot) => store.listed(bot.id).filter((rec) => rec.kind === "conversation" && rec.archivedAt === null && rec.needsYou));
    const facts = await store.facts(flagged.map((rec) => rec.threadId)).catch(() => new Map());
    const flags = await Promise.all(flagged.map(async (rec): Promise<NeedsYouAsk> => ({
      kind: "flag", botId: rec.botId, threadId: rec.threadId, conversation: conversationTitle(rec, facts.get(rec.threadId)),
      reason: rec.needsYou!.reason, at: rec.needsYou!.at, push: await flagPushes(rec.threadId, rec.needsYou!.source),
    })));
    const areas = areaAsks().map((ask): NeedsYouAsk => ({ kind: "area", botId: botOf(ask.threadId), ...ask }));
    return [...flags, ...areas];
  };

  const publisher = new NeedsYouFeed({
    asks: () => asks().catch((error: unknown) => { bb.log.warn(`Needs you: reading what waits on the user failed: ${errorText(error)}`); return null; }),
    publish: async (spec, botId, quiet) => (await feed.publishFromStudio(NEEDS_YOU_PUBLISHER, spec, NEEDS_YOU_CALLBACK, botId ?? undefined, null, quiet)).status,
    open: () => feed.store.openOf({ type: "plugin", id: NEEDS_YOU_PUBLISHER }),
    resolve: (item, ok, note) => { feed.resolveFromPlugin(NEEDS_YOU_PUBLISHER, item.key, ok, note, item.botId); },
    clearFlag: (threadId, at) => { if (store.get(threadId)?.needsYou?.at === at) store.setNeedsYou(threadId, null); },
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
  const stop = onNeedsYouChanged(() => publisher.poke());
  // An area run ends idle; a check every few minutes catches the rest.
  bb.events.on("thread.idle", () => publisher.poke());
  triggers.every("needs-you", NEEDS_YOU_EVERY_MS, () => publisher.poke());
  publisher.poke();
  bb.onDispose(() => { stop(); unregister(); publisher.dispose(); });
  return { needsYou: publisher };
}
