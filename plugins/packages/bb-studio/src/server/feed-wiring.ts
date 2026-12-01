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
  /** A runner's Bot, by its thread (src/runners.ts). */
  runnerBot: (threadId: string) => string | null;
  /** A side thread's Bot (src/bot/side-threads.ts). */
  sideThreadBot: (threadId: string) => string | null;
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
    // A thread's Bot: its Main, a conversation or worker, a runner, or a side thread. Any other thread has no feed.
    botForThread: (threadId) => deps.getBots().forThread(threadId)?.id ?? deps.getThreadStore().get(threadId)?.botId
      ?? deps.runnerBot(threadId) ?? deps.sideThreadBot(threadId) ?? null,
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

  // The user's verbs and reads are for the user's own clients (the app, the phone, the CLI): another
  // plugin could otherwise act on, read, close or rate any publisher's items.
  const userClient = (context: { experimental_caller?: { kind: string } } | undefined) => {
    if (context?.experimental_caller?.kind === "plugin") throw new experimental_PluginRpcRefusal({ code: "forbidden", message: "Only the user's clients may read the feed or act on it." });
  };
  bb.rpc.register(feedRpcContract, {
    "feed.overview": ({ botId }, context) => { userClient(context); return service.overview(botId); },
    "feed.count": ({ botId }, context) => { userClient(context); return service.count(botId); },
    "feed.item.get": ({ id }, context) => { userClient(context); return { item: store.get(id) }; },
    "feed.act": async ({ id, actionId, edits }, context) => { userClient(context); try { return { item: await service.act(id, actionId, edits ?? {}) }; } catch (error) { return refuse(error); } },
    "feed.edit": ({ id, edits }, context) => { userClient(context); return guard(() => ({ item: service.edit(id, edits) })); },
    "feed.snooze": ({ id, until }, context) => { userClient(context); return guard(() => ({ item: service.snooze(id, until) })); },
    "feed.done": ({ id }, context) => { userClient(context); return guard(() => ({ item: service.done(id) })); },
    "feed.dismiss": ({ id }, context) => { userClient(context); return guard(() => ({ item: service.dismiss(id) })); },
    "feed.reopen": ({ id }, context) => { userClient(context); return guard(() => ({ item: service.reopen(id) })); },
    "feed.feedback": async ({ id, value, reason, note }, context) => { userClient(context); try { return await service.feedback(id, value, reason, note); } catch (error) { return refuse(error); } },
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
  bb.onDispose(() => { if (timer) clearTimeout(timer); timer = null; pending.clear(); });
  return { feed: service };
}
