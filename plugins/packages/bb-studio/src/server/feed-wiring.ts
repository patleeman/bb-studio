// Wires the feed (src/feed/) into Studio: its store on Studio's database,
// snooze wake-ups on the trigger engine, the RPCs, the agent tools and the
// feed-changed realtime signal.
import { experimental_PluginRpcRefusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { z } from "zod";
import type { Bots } from "../bot/bot";
import type { BotThreads } from "../bot/threads";
import { FEED_CHANGED_CHANNEL, feedRpcContract, type FeedChanged } from "../feed/contract";
import { FeedError, FeedService, type FeedTriggers } from "../feed/service";
import { FeedStore } from "../feed/store";
import { registerFeedTools } from "../feed/tools";
import { FeedValidationError } from "../feed/validate";

const SIGNAL_MS = 150;

export function setupFeed(deps: {
  bb: BbPluginApi;
  db: Database.Database;
  triggers: FeedTriggers;
  getBots: () => Bots;
  getThreadStore: () => BotThreads;
}) {
  const { bb } = deps;
  const store = new FeedStore(deps.db);

  // Coalesce bursts (a sweep, a publish and its trigger) into one signal per Bot.
  const pending = new Map<string, Set<string>>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const changed = (botId: string, itemIds: string[]) => {
    const ids = pending.get(botId) ?? new Set<string>();
    for (const id of itemIds) ids.add(id);
    pending.set(botId, ids);
    timer ??= setTimeout(() => {
      timer = null;
      for (const [bot, set] of pending) bb.realtime.publish(FEED_CHANGED_CHANNEL, { botId: bot, itemIds: [...set] } satisfies FeedChanged);
      pending.clear();
    }, SIGNAL_MS);
  };

  // Plugin names for the source line, read when a plugin first publishes.
  const pluginNames = new Map<string, string>();
  const pluginTitle = async (pluginId: string) => {
    if (!pluginNames.has(pluginId)) {
      const { plugins } = await Promise.resolve().then(() => bb.sdk.plugins.list()).catch(() => ({ plugins: [] }));
      for (const plugin of plugins) pluginNames.set(plugin.id, plugin.name ?? plugin.id);
    }
    return pluginNames.get(pluginId) ?? pluginId;
  };

  const service = new FeedService({
    store,
    triggers: deps.triggers,
    botForThread: (threadId) => deps.getBots().forThread(threadId)?.id ?? deps.getThreadStore().get(threadId)?.botId ?? null,
    defaultBot: () => deps.getBots().stored()?.id ?? null,
    botExists: (botId) => !!deps.getBots().stored(botId),
    threadTitle: async (threadId) => {
      const thread = await bb.sdk.threads.get({ threadId }).catch(() => null) as { title?: string | null; titleFallback?: string | null } | null;
      return thread?.title || thread?.titleFallback || deps.getThreadStore().get(threadId)?.title || "A thread";
    },
    pluginTitle,
    sendToThread: async (threadId, text) => {
      await bb.sdk.threads.send({ threadId, mode: "steer-if-active", input: [{ type: "text", text, mentions: [] }] } as never);
    },
    callPlugin: async (pluginId, method, input) => {
      await bb.sdk.plugins.callRpc({ pluginId, method, input: input as never, outputSchema: z.unknown(), signal: AbortSignal.timeout(30_000) });
    },
    changed,
    warn: (message) => bb.log.warn(message),
  });

  const refuse = (error: unknown): never => {
    if (error instanceof FeedValidationError) throw new experimental_PluginRpcRefusal({ code: "invalid", message: error.message });
    if (error instanceof FeedError) {
      throw new experimental_PluginRpcRefusal({ code: error.code === "not_found" ? "not_found" : error.code === "refused" ? "invalid" : "conflict", message: error.message });
    }
    throw error;
  };
  const guard = <T,>(work: () => T): T => { try { return work(); } catch (error) { return refuse(error); } };
  const pluginCaller = (context: { experimental_caller?: { kind: string; pluginId?: string } } | undefined) => {
    const caller = context?.experimental_caller;
    if (caller?.kind !== "plugin" || !caller.pluginId) throw new experimental_PluginRpcRefusal({ code: "forbidden", message: "feed.publish and feed.resolve are for plugins (bb.sdk.plugins.callRpc)." });
    return caller.pluginId;
  };

  bb.rpc.register(feedRpcContract, {
    "feed.overview": ({ botId }) => service.overview(botId),
    "feed.item.get": ({ id }) => ({ item: store.get(id) }),
    "feed.act": async ({ id, actionId, edits }) => { try { return { item: await service.act(id, actionId, edits ?? {}) }; } catch (error) { return refuse(error); } },
    "feed.edit": ({ id, edits }) => guard(() => ({ item: service.edit(id, edits) })),
    "feed.snooze": ({ id, until }) => guard(() => ({ item: service.snooze(id, until) })),
    "feed.done": ({ id }) => guard(() => ({ item: service.done(id) })),
    "feed.dismiss": ({ id }) => guard(() => ({ item: service.dismiss(id) })),
    "feed.reopen": ({ id }) => guard(() => ({ item: service.reopen(id) })),
    "feed.feedback": async ({ id, value, reason, note }) => { try { return await service.feedback(id, value, reason, note); } catch (error) { return refuse(error); } },
    "feed.publish": async ({ item, botId, callback }, context) => {
      try {
        const result = await service.publishFromPlugin(pluginCaller(context), item, callback, botId);
        if (result.status === "capped") throw new FeedError(`This plugin has ${result.open} open items in the feed; resolve one first.`, "capped");
        if (result.status === "closed") throw new FeedError(`The user closed ${result.item.id}; use a new key for a new occurrence.`, "closed");
        return { item: result.item, created: result.status === "created" };
      } catch (error) { return refuse(error); }
    },
    "feed.resolve": ({ key, botId, ok, note }, context) => guard(() => ({ item: service.resolveFromPlugin(pluginCaller(context), key, ok, note ?? null, botId) })),
  });

  registerFeedTools(bb, () => service);
  return { feed: service };
}
