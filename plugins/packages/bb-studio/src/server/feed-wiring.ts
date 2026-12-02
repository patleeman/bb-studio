// Wires the feed (src/feed/) into Studio: its store on Studio's database,
// snooze wake-ups on the trigger engine, the RPCs, the agent tools and the
// feed-changed realtime signal.
import { threadHolds } from "../thread-holds";
import { experimental_PluginRpcRefusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { z } from "zod";
import type { Bots } from "../bot/bot";
import type { BotThreads } from "../bot/threads";
import { FEED_CHANGED_CHANNEL, feedRpcContract, type FeedCallbackInput, type FeedChanged } from "../feed/contract";
import { FeedError, FeedPublisherGone, FeedService, type FeedTriggers } from "../feed/service";
import { rpcErrorStatus } from "../kit/server/index";
import type { Runners } from "../runners";
import { FeedPushes } from "../feed/push";
import { FeedStore } from "../feed/store";
import { PERSONAL_PROJECT_ID } from "../project-lead";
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
  /** Runners, so a runner's run threads publish as the runner and its actions reach its live thread. */
  runners?: Pick<Runners, "forThread" | "byId" | "liveThread">;
  /** Files a thread Studio started for a Bot under it (BotOwnedThreads.claim). */
  claimThread?: (threadId: string, botId: string) => Promise<unknown>;
  /** After a feed push to the phone (src/feed/push.ts). */
  pushed?: (botId: string) => void;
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

  // Studio's own in-process publishers (Signals): their titles, and their callbacks run here, not over RPC.
  const localPublishers = new Map<string, { title: string; callback(method: string, input: FeedCallbackInput): Promise<void> }>();

  // Plugin names for the source line, read when a plugin first publishes.
  const pluginNames = new Map<string, string>();
  const pluginTitle = async (pluginId: string) => {
    const local = localPublishers.get(pluginId);
    if (local) return local.title;
    if (!pluginNames.has(pluginId)) {
      const { plugins } = await Promise.resolve().then(() => bb.sdk.plugins.list()).catch(() => ({ plugins: [] }));
      for (const plugin of plugins) pluginNames.set(plugin.id, plugin.name ?? plugin.id);
    }
    return pluginNames.get(pluginId) ?? pluginId;
  };

  type ThreadFacts = { projectId?: string | null; title?: string | null; titleFallback?: string | null; originPluginId?: string | null; archivedAt?: number | null; deletedAt?: number | null };
  const readThread = async (threadId: string): Promise<ThreadFacts | null> => {
    try { return await bb.sdk.threads.get({ threadId }) as ThreadFacts | null; } catch (error) { if (rpcErrorStatus(error) === 404) return null; throw error; }
  };
  const gone = (thread: ThreadFacts | null) => !thread || thread.archivedAt != null || thread.deletedAt != null;
  const automations = <T,>(method: string, input: unknown) =>
    bb.sdk.plugins.callRpc({ pluginId: "automations", method, input: input as never, outputSchema: z.unknown(), signal: AbortSignal.timeout(30_000) }) as Promise<T>;
  const notFound = (error: unknown) => /not found/i.test(String((error as Error)?.message ?? error));
  /** The run marker bb's automations put at the start of a run's first message (so its fallback title). */
  const RUN_MARKER = /^\[bb automation due:([^\]\s]+)\]/;

  /**
   * Whether bb's run record has `threadId` as a run of the automation. The
   * thread's origin and marker only name a candidate: a thread can carry
   * both without being a run, so this is the proof.
   */
  const isRun = async (projectId: string, automationId: string, threadId: string): Promise<boolean> => {
    let cursor: string | undefined;
    for (let page = 0; page < 4; page++) {
      const answer = await automations<{ runs?: { threadId?: string | null }[]; nextCursor?: string | null }>("automations_runs", { projectId, automationId, limit: 50, ...(cursor ? { cursor } : {}) }).catch(() => null);
      if (!answer) return false;
      if (answer.runs?.some((run) => run.threadId === threadId)) return true;
      if (!answer.nextCursor) return false;
      cursor = answer.nextCursor;
    }
    return false;
  };

  /** Open threads of an automation, newest first: its runs (bb's record) and the ones Studio started for it. */
  const openAutomationThread = async (automationId: string, projectId: string): Promise<string | null> => {
    const runs = await automations<{ runs?: { threadId?: string | null; startedAt?: number }[] }>("automations_runs", { projectId, automationId, limit: 10 })
      .catch((error) => { if (notFound(error)) throw new FeedPublisherGone(); throw error; });
    const candidates = [
      ...(runs.runs ?? []).flatMap((run) => run.threadId ? [{ threadId: run.threadId, at: run.startedAt ?? 0 }] : []),
      ...store.spawnedThreads({ type: "automation", id: automationId }),
    ].sort((a, b) => b.at - a.at);
    for (const candidate of candidates) if (!gone(await readThread(candidate.threadId))) return candidate.threadId;
    return null;
  };

  // One thread started per automation at a time: concurrent actions share it.
  const starting = new Map<string, Promise<string>>();

  /**
   * Starts a thread for an automation with no open run (the user's action
   * only), with the feed's message as its first message: one turn, nothing
   * steered into a turn already running. Its execution settings, hidden and
   * filed under the item's Bot, recorded as the automation's, so its answers
   * count as the automation's and later actions reuse it while it is open.
   */
  const startAutomationThread = async (automationId: string, projectId: string, botId: string, text: string): Promise<string> => {
    const automation = await automations<{ name?: string; execution?: Record<string, unknown> & { mode?: string; targetThreadId?: string | null } }>("automations_get", { projectId, automationId })
      .catch((error) => { if (notFound(error)) throw new FeedPublisherGone(); throw error; });
    const execution = automation.execution;
    if (!execution || execution.mode !== "agent") throw new FeedPublisherGone();
    // A target-thread automation names its one thread: that one, unless it is gone too.
    if (execution.targetThreadId) { if (gone(await readThread(execution.targetThreadId))) throw new FeedPublisherGone(); return execution.targetThreadId; }
    const thread = await bb.sdk.threads.spawn({
      projectId, title: automation.name ?? "Automation", visibility: "hidden", input: [{ type: "text", text, mentions: [] }],
      ...(execution.environment ? { environment: execution.environment } : { environment: { type: "project-default" } }),
      ...(execution.providerId ? { providerId: execution.providerId } : {}), ...(execution.model ? { model: execution.model } : {}),
      ...(execution.reasoningLevel ? { reasoningLevel: execution.reasoningLevel } : {}), ...(execution.permissionMode ? { permissionMode: execution.permissionMode } : {}),
      pluginMetadata: { feedPublisher: { type: "automation", id: automationId } },
    } as never) as { id: string };
    store.addRouteThread(thread.id, { type: "automation", id: automationId }, { botId, spawned: true });
    await deps.claimThread?.(thread.id, botId).catch((error) => bb.log.warn(`feed: couldn't file ${thread.id} under its Bot: ${(error as Error)?.message ?? error}`));
    return thread.id;
  };

  const automationThread = async (automationId: string, botId: string, create: boolean, firstMessage?: (started: boolean) => string): Promise<{ threadId: string; delivered: boolean } | null> => {
    const projectId = store.automationProject(automationId);
    if (!projectId) throw new FeedPublisherGone();
    const inFlight = starting.get(automationId);
    if (inFlight) return { threadId: await inFlight, delivered: false };
    const asked = Date.now();
    const open = await openAutomationThread(automationId, projectId);
    if (open) return { threadId: open, delivered: false };
    // Checked again, with no await in between: another action may have started one (or finished starting it) meanwhile.
    const raced = starting.get(automationId);
    if (raced) return { threadId: await raced, delivered: false };
    const fresh = store.spawnedThreads({ type: "automation", id: automationId }).find((thread) => thread.at >= asked);
    if (fresh) return { threadId: fresh.threadId, delivered: false };
    if (!create || !firstMessage) return null;
    const start = startAutomationThread(automationId, projectId, botId, firstMessage(true)).finally(() => { if (starting.get(automationId) === start) starting.delete(automationId); });
    starting.set(automationId, start);
    return { threadId: await start, delivered: true };
  };

  // A new high-priority item pushes once (src/feed/push.ts), through Studio Mobile.
  const pushes = new FeedPushes({
    conversationOf: (threadId, botId) => {
      const threads = deps.getThreadStore();
      const rec = threads.get(threadId);
      if (!rec || rec.botId !== botId) return deps.getBots().stored(botId)?.threadId === threadId ? threadId : null;
      const conversation = rec.kind === "conversation" ? rec : rec.ownerConversationId ? threads.get(rec.ownerConversationId) : null;
      return conversation?.kind === "conversation" && conversation.archivedAt === null ? conversation.threadId : null;
    },
    mainOf: (botId) => deps.getBots().stored(botId)?.threadId ?? null,
    projectOf: async (threadId) => (await readThread(threadId))?.projectId ?? null,
    notify: async (input) => { await bb.sdk.plugins.callRpc({ pluginId: "mobile", method: "notify", outputSchema: z.unknown(), input: input as never }); },
    ...(deps.pushed ? { pushed: deps.pushed } : {}),
    defaultProjectId: PERSONAL_PROJECT_ID,
    log: (message) => bb.log.warn(message),
  });

  const service = new FeedService({
    store,
    triggers: deps.triggers,
    // A thread's Bot: its Main, a conversation or worker, a runner, or a side thread. Any other thread has no feed.
    botForThread: (threadId) => deps.getBots().forThread(threadId)?.id ?? deps.getThreadStore().get(threadId)?.botId
      ?? deps.runnerBot(threadId) ?? deps.sideThreadBot(threadId) ?? store.routeThread(threadId)?.botId ?? null,
    defaultBot: () => deps.getBots().stored()?.id ?? null,
    botExists: (botId) => !!deps.getBots().stored(botId),
    threadTitle: async (threadId) => {
      const thread = await bb.sdk.threads.get({ threadId }).catch(() => null) as { title?: string | null; titleFallback?: string | null } | null;
      return thread?.title || thread?.titleFallback || deps.getThreadStore().get(threadId)?.title || "A thread";
    },
    pluginTitle,
    scheduledPublisher: async (threadId) => {
      const runner = deps.runners?.forThread(threadId);
      if (runner) return { type: "runner", id: runner.id, title: runner.name };
      // An automation's run: started by bb's automations plugin, with the run marker, and in bb's run record.
      const thread = await readThread(threadId).catch(() => null);
      if (!thread || thread.originPluginId !== "automations" || !thread.projectId) return null;
      const automationId = thread.titleFallback ? RUN_MARKER.exec(thread.titleFallback)?.[1] : undefined;
      if (!automationId || !await isRun(thread.projectId, automationId, threadId)) return null;
      store.setAutomationProject(automationId, thread.projectId);
      store.addRouteThread(threadId, { type: "automation", id: automationId });
      return { type: "automation", id: automationId, title: thread.title || "Automation" };
    },
    liveThread: async (publisher, { botId, create, firstMessage }) => {
      if (publisher.type === "runner") {
        if (!deps.runners?.byId(publisher.id)) throw new FeedPublisherGone();
        const threadId = await deps.runners.liveThread(publisher.id, create);
        if (!threadId) { if (create) throw new FeedPublisherGone(); return null; }
        return { threadId, delivered: false };
      }
      return automationThread(publisher.id, botId, create, firstMessage);
    },
    threadGone: async (threadId) => gone(await readThread(threadId)),
    sendToThread: async (threadId, text) => {
      await bb.sdk.threads.send({ threadId: await threadHolds.redirect(threadId), mode: "steer-if-active", input: [{ type: "text", text, mentions: [] }] } as never);
    },
    callPlugin: async (pluginId, method, input) => {
      const local = localPublishers.get(pluginId);
      if (local) { await local.callback(method, input); return; }
      await bb.sdk.plugins.callRpc({ pluginId, method, input: input as never, outputSchema: z.unknown(), signal: AbortSignal.timeout(30_000) });
    },
    changed,
    pushNew: (item, threadId) => void pushes.push(item, threadId).catch((error: unknown) => bb.log.warn(`Feed push for ${item.id} failed: ${(error as Error)?.message ?? error}`)),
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
    if (localPublishers.has(caller.pluginId)) throw new experimental_PluginRpcRefusal({ code: "forbidden", message: `${caller.pluginId} is one of Studio's own publishers.` });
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
  return {
    feed: service,
    /** Registers one of Studio's own publishers under a plugin id no installed plugin uses; feed.publish refuses it from plugins. */
    registerLocalPublisher: (pluginId: string, publisher: { title: string; callback(method: string, input: FeedCallbackInput): Promise<void> }) => {
      localPublishers.set(pluginId, publisher);
      return () => { if (localPublishers.get(pluginId) === publisher) localPublishers.delete(pluginId); };
    },
  };
}
