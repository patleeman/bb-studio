// Wires the feed (src/feed/) into Studio: its store on Studio's database,
// snooze wake-ups on the trigger engine, the RPCs, the agent tools and the
// feed-changed realtime signal.
import { randomUUID } from "node:crypto";
import { threadHolds } from "../thread-holds";
import { experimental_PluginRpcRefusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { z } from "zod";
import type { Bots } from "../bot/bot";
import { isSingleThreadBot, isSingleThreadProvider, SINGLE_THREAD_BOT_ERROR } from "../bot/single-thread";
import type { BotThreads } from "../bot/threads";
import { FEED_CHANGED_CHANNEL, feedRpcContract, type FeedCallbackInput, type FeedChanged } from "../feed/contract";
import { askMessage, FeedError, FeedPublisherGone, FeedService, type FeedTriggers } from "../feed/service";
import { rpcErrorStatus } from "../kit/server/index";
import type { Runners } from "../runners";
import { FeedStore } from "../feed/store";
import { pagePath } from "../pages/constants";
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
  /** Makes a page (a brief's Save as page): its id. */
  createPage?: (input: { projectId: string | null; title: string; markdown: string }) => string;
}) {
  const { bb } = deps;
  // The old Needs you items (closed since it left the feed) read their Handled as a close.
  const store = new FeedStore(deps.db, undefined, { legacyCloses: { "plugin:studio-needs-you": { action: "handled", outcome: "handled" } } });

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

  const service = new FeedService({
    store,
    triggers: deps.triggers,
    // A thread's Bot: its Main, a conversation or worker, a runner, or a side thread. Any other thread has no feed.
    botForThread: (threadId) => deps.getBots().forThread(threadId)?.id ?? deps.getThreadStore().get(threadId)?.botId
      ?? deps.runnerBot(threadId) ?? deps.sideThreadBot(threadId) ?? store.routeThread(threadId)?.botId ?? null,
    defaultBot: () => deps.getBots().stored()?.id ?? null,
    botIds: () => deps.getBots().list().map((bot) => bot.id),
    mainThread: (botId) => deps.getBots().stored(botId)?.threadId ?? null,
    ownerThread: async (owner) => {
      if (!owner.startsWith("run_")) return owner;
      if (!deps.runners?.byId(owner)) return null;
      return deps.runners.liveThread(owner, false);
    },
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
    sendToThread: async (threadId, text, typed) => {
      const target = await threadHolds.redirect(threadId);
      const sent = await bb.sdk.threads.send({ threadId: target, mode: "steer-if-active", input: [{ type: "text", text, mentions: [] }] } as never) as { delivery?: string; messageSequence?: number | null } | undefined;
      // The user's own words: Studio records the request BB made of them, and only Studio writes that record.
      if (typed && sent?.delivery === "sent" && typeof sent.messageSequence === "number") store.recordReply(target, sent.messageSequence);
    },
    callPlugin: async (pluginId, method, input) => {
      const local = localPublishers.get(pluginId);
      if (local) { await local.callback(method, input); return; }
      await bb.sdk.plugins.callRpc({ pluginId, method, input: input as never, outputSchema: z.unknown(), signal: AbortSignal.timeout(30_000) });
    },
    changed,
    ...(deps.createPage ? { savePage: ({ title, markdown }: { title: string; markdown: string }) => {
      const id = deps.createPage!({ projectId: null, title, markdown });
      return { id, href: pagePath(id) };
    } } : {}),
    warn: (message) => bb.log.warn(message),
  });

  // Ask about this --------------------------------------------------------------

  const isBotSingleThread = (botId: string): boolean => {
    const bots = deps.getBots();
    const bot = bots.list().find((each) => each.id === botId);
    return isSingleThreadBot(bot) || isSingleThreadProvider(bots.defaultModel?.(botId)?.providerId);
  };

  /** Who Ask can reach for an item: its target, its owner, Main, and the Bot's 5 most recent conversations. */
  const askThreads = async (id: string) => {
    const target = await service.askTarget(id);
    const item = store.get(id)!;
    const singleThread = isBotSingleThread(item.botId);
    const main = deps.getBots().stored(item.botId)?.threadId ?? null;
    const titled = async (threadId: string) => (await bb.sdk.threads.get({ threadId }).catch(() => null) as { title?: string | null; titleFallback?: string | null } | null);
    const threads: { threadId: string; title: string; role: "owner" | "main" | "recent" }[] = [];
    const add = async (threadId: string | null, role: "owner" | "main" | "recent", known?: string | null) => {
      if (!threadId || threads.some((each) => each.threadId === threadId)) return;
      const thread = known ? null : await titled(threadId);
      threads.push({ threadId, title: known || thread?.title || thread?.titleFallback || "A thread", role });
    };
    if (target.via === "owner") await add(target.threadId, "owner", target.title);
    await add(main, "main", "Main");
    const recent = deps.getThreadStore().conversations(item.botId)
      .filter((each) => !each.isMain)
      .sort((a, b) => (b.activityAt ?? b.updatedAt) - (a.activityAt ?? a.updatedAt))
      .slice(0, 5);
    for (const each of recent) await add(each.threadId, "recent", each.title);
    return { target, threads, ...(singleThread ? { singleThread: true } : {}) };
  };

  /** Starts a conversation in the Bot (Main's project and environment) with the question as its first message. */
  const newConversation = async (botId: string, title: string, text: string): Promise<string> => {
    if (isBotSingleThread(botId)) throw new FeedError(SINGLE_THREAD_BOT_ERROR, "refused");
    const main = deps.getBots().stored(botId)?.threadId;
    const thread = main ? await bb.sdk.threads.get({ threadId: main }).catch(() => null) as { projectId?: string | null; environmentId?: string | null } | null : null;
    if (!thread?.projectId) throw new FeedError("This Bot's Main has no project to start a conversation in.");
    const made = await bb.sdk.threads.spawn({
      projectId: thread.projectId, title: title.slice(0, 120), visibility: "visible",
      environment: thread.environmentId ? { type: "reuse", environmentId: thread.environmentId } : { type: "project-default" },
      input: [{ type: "text", text, mentions: [] }],
      pluginMetadata: { botConversation: botId },
    } as never) as { id: string };
    deps.getThreadStore().recordConversation(made.id, botId);
    return made.id;
  };

  const ask = async (id: string, question: string, threadId: string | undefined) => {
    const item = store.get(id);
    if (!item) throw new FeedError(`No feed item ${id}.`, "not_found");
    const askId = `ask_${randomUUID()}`;
    if (threadId === "new") {
      // A new conversation doesn't own the item: it can't change it.
      const made = await newConversation(item.botId, `About: ${item.title}`, askMessage(item, question, false, askId));
      return { threadId: made, title: `About: ${item.title}`, askId };
    }
    const { target, threads } = await askThreads(id);
    const chosen = threadId ?? target.threadId;
    // Only a thread the picker offers: the target, the owner, Main or a recent conversation of the item's Bot.
    const known = chosen === target.threadId ? { threadId: chosen, title: target.title ?? "A thread" } : threads.find((each) => each.threadId === chosen);
    if (!chosen || !known) throw new FeedError("Pick a thread to ask.");
    const to = await threadHolds.redirect(chosen);
    // Only the publisher's own thread may change the item (feed_update): Main or another conversation is told it can't.
    const own = item.publisher.type !== "plugin" && await service.publisherOf(to).then((publisher) => publisher.type === item.publisher.type && publisher.id === item.publisher.id, () => false);
    await bb.sdk.threads.send({ threadId: to, mode: "steer-if-active", input: [{ type: "text", text: askMessage(item, question, own, askId), mentions: [] }] } as never);
    return { threadId: to, title: known.title ?? "A thread", askId };
  };

  type Row = { kind?: string; role?: string; text?: string; children?: Row[] };
  /**
   * The assistant's text after the question's own message, found by its ask
   * id. Until that message is in the thread (queued behind a turn, or
   * steered in later) there is no answer yet, so an older one is never read
   * as this one's; done once the thread is idle with an answer after it.
   */
  const askReply = async (threadId: string, askId: string) => {
    const [page, thread] = await Promise.all([
      bb.sdk.threads.timeline({ threadId, segmentLimit: "4" } as never) as Promise<{ rows?: Row[] }>,
      bb.sdk.threads.get({ threadId }) as Promise<{ status?: string | null }>,
    ]);
    const rows: Row[] = [];
    const walk = (list: Row[]) => { for (const row of list) { rows.push(row); if (Array.isArray(row.children)) walk(row.children); } };
    walk(page.rows ?? []);
    const mark = `"ask":${JSON.stringify(askId)}`;
    const start = rows.findIndex((row) => row.role === "user" && typeof row.text === "string" && row.text.includes(mark));
    if (start < 0) return { text: "", done: false };
    const after = rows.slice(start + 1);
    // The next question in the thread ends this one's answer.
    const end = after.findIndex((row) => row.role === "user");
    const text = (end < 0 ? after : after.slice(0, end)).filter((row) => row.role === "assistant" && row.text).map((row) => row.text!.trim()).join("\n\n");
    return { text, done: !!text && (end >= 0 || thread.status === "idle") };
  };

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
  let badge = () => 0;
  bb.rpc.register(feedRpcContract, {
    "feed.overview": ({ botId }, context) => { userClient(context); return service.overview(botId); },
    "feed.count": ({ botId }, context) => { userClient(context); return service.count(botId); },
    "feed.home": ({ botId, timeZone }, context) => { userClient(context); return service.home(botId, timeZone); },
    // Older phones read the badge here: how many conversations need the user (src/needs-you/marks.ts).
    "feed.badge": (_input, context) => { userClient(context); return { count: badge() }; },
    "feed.read": ({ id, unread }, context) => { userClient(context); return guard(() => ({ item: service.read(id, unread ?? false) })); },
    "feed.handled.undo": async ({ id }, context) => { userClient(context); try { return { row: await service.undoHandled(id) }; } catch (error) { return refuse(error); } },
    "feed.handled.clear": ({ botId, timeZone }, context) => { userClient(context); return guard(() => ({ ids: service.clearHandled(botId, timeZone) })); },
    "feed.handled.restore": ({ botId, ids }, context) => { userClient(context); return guard(() => ({ restored: service.restoreHandled(botId, ids) })); },
    "feed.ask.target": async ({ id }, context) => { userClient(context); try { return { target: await service.askTarget(id) }; } catch (error) { return refuse(error); } },
    "feed.ask.threads": async ({ id }, context) => { userClient(context); try { return await askThreads(id); } catch (error) { return refuse(error); } },
    "feed.ask": async ({ id, question, threadId }, context) => { userClient(context); try { return await ask(id, question, threadId); } catch (error) { return refuse(error); } },
    "feed.ask.reply": async ({ threadId, askId }, context) => { userClient(context); try { return await askReply(threadId, askId); } catch (error) { return refuse(error); } },
    "feed.ask.default": ({ botId, scope, threadId }, context) => { userClient(context); return guard(() => { service.setAskDefault(botId, scope, threadId); return { ok: true as const }; }); },
    "feed.item.get": ({ id }, context) => { userClient(context); return { item: store.get(id) }; },
    "feed.act": async ({ id, actionId, edits, input }, context) => { userClient(context); try { return { item: await service.act(id, actionId, edits ?? {}, input ?? null) }; } catch (error) { return refuse(error); } },
    "feed.recipients.search": async ({ id, actionId, query }, context) => { userClient(context); try { return await service.searchRecipients(id, actionId, query); } catch (error) { return refuse(error); } },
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
        return { item: result.item, created: result.status === "created", ...(result.warnings.length ? { warnings: result.warnings } : {}) };
      } catch (error) { return refuse(error); }
    },
    "feed.filters": ({ filters }, context) => guard(() => ({ filters: service.filtersFromPlugin(pluginCaller(context), filters) })),
    "feed.handled": async ({ entries, botId, callback }, context) => {
      try { return { rows: await service.handledFromPlugin(pluginCaller(context), entries, callback ?? null, botId) }; } catch (error) { return refuse(error); }
    },
    "feed.resolve": ({ key, botId, ok, note, keepOpen }, context) => guard(() => ({ item: service.resolveFromPlugin(pluginCaller(context), key, ok, note ?? null, botId, keepOpen ?? false) })),
  });

  registerFeedTools(bb, () => service);
  bb.onDispose(() => { if (timer) clearTimeout(timer); timer = null; pending.clear(); });
  return {
    feed: service,
    /** What feed.badge answers: the conversations that need the user (Needs you, set up after the feed). */
    countBadge: (count: () => number) => { badge = count; },
    /** Registers one of Studio's own publishers under a plugin id no installed plugin uses; feed.publish refuses it from plugins. */
    registerLocalPublisher: (pluginId: string, publisher: { title: string; callback(method: string, input: FeedCallbackInput): Promise<void> }) => {
      localPublishers.set(pluginId, publisher);
      return () => { if (localPublishers.get(pluginId) === publisher) localPublishers.delete(pluginId); };
    },
  };
}
