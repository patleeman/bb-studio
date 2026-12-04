// Wires Needs you (src/needs-you/marks.ts): its asks (src/needs-you/asks.ts)
// from BB's pending interactions, the conversations' marks and the areas;
// its phone push (src/needs-you/push.ts); the RPCs for the badge, the lock
// screen and Studio Mobile; other plugins' background asks
// (src/needs-you/plugin-asks.ts); and when it checks. It publishes nothing
// to the feed: the move from the feed closes the old Needs you items once,
// quietly (FeedService.retirePublisher).
import { experimental_PluginRpcRefusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { z } from "zod";
import type { Bots } from "../bot/bot";
import type { registerBotThreads } from "../bot/threads-server";
import { needsYouOf, type ThreadFacts } from "../bot/threads";
import type { FeedService } from "../feed/service";
import { errorText } from "../hub";
import { PERSONAL_PROJECT_ID } from "../project-lead";
import { pushLevels } from "../push-levels";
import { readAsks, type AreaAsk } from "../needs-you/asks";
import { needsYouClientContract, needsYouMobileContract, needsYouPluginContract, APPROVAL_ASK_RENDERER } from "../needs-you/contract";
import { NEEDS_YOU_EVERY_MS, NEEDS_YOU_STATE_KEY, NeedsYouMarks, type MarksState, type NeedsYouDeps } from "../needs-you/marks";
import { PluginAsks } from "../needs-you/plugin-asks";
import { NeedsYouPushes } from "../needs-you/push";
import { threadHolds } from "../thread-holds";
import type { TriggerEngine } from "../triggers/engine";
import type { Interaction } from "../worker-approvals";

/** The feed publisher Needs you was before it left the feed: its open items close once, quietly. */
export const OLD_NEEDS_YOU_PUBLISHER = "studio-needs-you";
/** Set once the old feed items are closed and the first (quiet) check ran; until then the check pushes nothing. */
export const NEEDS_YOU_MOVED_KEY = "needs-you.moved-from-feed";

export interface NeedsYouWiringDeps {
  bb: BbPluginApi;
  db: Database.Database;
  bots: Bots;
  botThreads: ReturnType<typeof registerBotThreads>;
  feed: FeedService;
  onNeedsYouChanged(listener: () => void): () => void;
  areaAsks(): AreaAsk[] | null;
  /** Handled on one area item, where the areas are kept (src/server/tasks-areas.ts). */
  handleAreaItem: NeedsYouDeps["handleAreaItem"];
  /** Handled on the area items behind one task (src/server/tasks-areas.ts). */
  handleAreaTask: NeedsYouDeps["handleAreaTask"];
  pushRpc: (call: Parameters<BbPluginApi["sdk"]["plugins"]["callRpc"]>[0]) => ReturnType<BbPluginApi["sdk"]["plugins"]["callRpc"]>;
  triggers: TriggerEngine;
  /** Before a push that quiets the running turn's reply goes out about a conversation (src/main-push.ts). */
  pushing(conversationId: string): void;
  /** Registers a check to run when the areas are read at start (src/server/tasks-areas.ts). */
  onAreasRead(listener: () => void): void;
}

type Caller = { experimental_caller?: { kind: string; pluginId?: string } } | undefined;

export function setupNeedsYou({ bb, db, bots, botThreads, feed, onNeedsYouChanged, areaAsks, handleAreaItem, handleAreaTask, pushRpc, triggers, pushing, onAreasRead }: NeedsYouWiringDeps) {
  const store = botThreads.store;
  const live = (threadId: string) => {
    const rec = store.get(threadId);
    return rec?.kind === "conversation" && rec.archivedAt === null;
  };
  let count = () => 0;
  const pushes = new NeedsYouPushes({
    projectOf: async (threadId) => ((await bb.sdk.threads.get({ threadId }).catch(() => null)) as { projectId?: string | null } | null)?.projectId ?? null,
    notify: async (input) => { await bb.sdk.plugins.callRpc({ pluginId: "mobile", method: "notify", outputSchema: z.unknown(), input: input as never }); },
    pushing,
    needsYouCount: () => count(),
    botOf: (threadId) => store.get(threadId)?.botId ?? null,
    defaultProjectId: PERSONAL_PROJECT_ID,
  });

  const needsYou = new NeedsYouMarks({
    asks: () => readAsks({
      bots: () => bots.list().map((bot) => ({ id: bot.id, mainThreadId: bot.threadId ?? null })),
      // An ask (src/ask/) never raises needs-you: it is answered in its own view.
      threadsOf: (botId) => store.listed(botId).filter((rec) => !botThreads.isAsk(rec.threadId)),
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
    }).catch((error: unknown) => { bb.log.warn(`Needs you: reading what waits on the user failed: ${errorText(error)}`); return null; }),
    marks: () => store.needsYouFlags(),
    setMark: (conversationId, reason, source) => { store.setNeedsYou(conversationId, reason, source); },
    live,
    push: (ask, conversationId, quietsReply) => pushes.push(ask, conversationId, quietsReply),
    tell: async (threadId, text) => {
      await bb.sdk.threads.send({ threadId: await threadHolds.redirect(threadId), mode: "steer-if-active", input: [{ type: "text", text, mentions: [] }] } as never);
    },
    handleAreaItem,
    handleAreaTask,
    load: async () => ((await bb.storage.kv.get(NEEDS_YOU_STATE_KEY)) as MarksState | undefined) ?? null,
    save: async (state) => { await bb.storage.kv.set(NEEDS_YOU_STATE_KEY, state); },
    seeded: async () => !!(await bb.storage.kv.get(NEEDS_YOU_MOVED_KEY)),
    markSeeded: async () => { await bb.storage.kv.set(NEEDS_YOU_MOVED_KEY, { at: Date.now() }); },
    hold: (holds) => store.setNeedsYouHolds(holds),
    log: (message) => bb.log.warn(message),
  });
  count = () => needsYou.count();

  // Other plugins' background asks, and Studio's own (a decision a plugin still publishes, the probation question).
  const asks = new PluginAsks({
    db,
    conversationFor: (threadId, botId) => {
      const rec = threadId ? store.get(threadId) : null;
      if (rec?.kind === "conversation" && rec.archivedAt === null) return rec.threadId;
      const owner = rec?.kind === "worker" && rec.ownerConversationId ? rec.ownerConversationId : null;
      if (owner && live(owner)) return owner;
      const bot = (threadId ? bots.forThread(threadId) : null) ?? bots.stored(botId ?? rec?.botId ?? null);
      return bot?.threadId ?? null;
    },
    threadOpen: async (threadId) => {
      const rec = store.get(threadId);
      if (rec && rec.archivedAt !== null) return false;
      const thread = (await bb.sdk.threads.get({ threadId }).catch(() => null)) as { archivedAt?: unknown } | null;
      return !!thread && !thread.archivedAt;
    },
    requestInput: ({ threadId, title, payload, timeoutMs, describe }, signal) => bb.ui.requestInput({
      threadId, rendererId: APPROVAL_ASK_RENDERER, title, payload: payload as never, timeoutMs,
      presentation: { label: { pending: `Waiting for your answer: ${title}`, completed: title } },
      describeSubmission: (value) => describe(value),
    }, { signal }) as never,
    callback: async (pluginId, method, answer) => { await bb.sdk.plugins.callRpc({ pluginId, method, outputSchema: z.unknown(), input: answer as never }); },
    changed: () => needsYou.poke(),
    log: (message) => bb.log.warn(message),
  });
  feed.routeQuestions(asks);

  const pluginCaller = (context: Caller) => {
    const caller = context?.experimental_caller;
    if (caller?.kind !== "plugin" || !caller.pluginId) throw new experimental_PluginRpcRefusal({ code: "forbidden", message: "needsYou.ask is for plugins (bb.sdk.plugins.callRpc)." });
    return caller.pluginId;
  };
  // Refuses other plugins only: the SDK can't tell the app and the phone from the bb CLI (an agent with a shell).
  const userClient = (context: Caller) => {
    if (context?.experimental_caller?.kind === "plugin") throw new experimental_PluginRpcRefusal({ code: "forbidden", message: "Only the user's clients may clear or snooze what needs the user." });
  };
  bb.rpc.register(needsYouClientContract, {
    "needsYou.count": () => ({ count: needsYou.count() }),
    "needsYou.of": async ({ threadIds }) => {
      const recs = threadIds.map((threadId) => store.get(threadId)).filter((rec): rec is NonNullable<typeof rec> => rec?.kind === "conversation" && rec.archivedAt === null);
      if (!recs.length) return { threads: [] };
      const facts = await store.facts(recs.map((rec) => rec.threadId)).catch(() => new Map<string, ThreadFacts>());
      return { threads: recs.flatMap((rec) => { const why = needsYouOf(rec, facts.get(rec.threadId)); return why ? [{ threadId: rec.threadId, ...why }] : []; }) };
    },
    "needsYou.handled": async ({ threadId, askRef }, context) => { userClient(context); return { ok: await needsYou.handled(threadId, askRef) }; },
    "needsYou.itemHandled": async ({ taskId }, context) => { userClient(context); return await needsYou.itemHandled(taskId); },
    "needsYou.snooze": async ({ threadId, until }, context) => { userClient(context); return { ok: await needsYou.snooze(threadId, until) }; },
  });
  bb.rpc.register(needsYouPluginContract, {
    "needsYou.ask": (spec, context) => {
      const pluginId = pluginCaller(context);
      try { return asks.ask(pluginId, spec); } catch (error) { throw new experimental_PluginRpcRefusal({ code: "invalid", message: errorText(error) }); }
    },
    "needsYou.ask.status": ({ key }, context) => asks.status(pluginCaller(context), key),
    "needsYou.ask.cancel": async ({ key }, context) => ({ ok: await asks.cancel(pluginCaller(context), key) }),
  });
  bb.rpc.register(needsYouMobileContract, {
    "needsYou.feedReply": ({ threadId, sequence }) => ({ feedReply: feed.store.isReply(threadId, sequence) }),
    "needsYou.open": ({ threadIds }) => ({ open: threadIds.filter((threadId) => needsYou.needs(threadId)) }),
  });

  // The move from the feed: Needs you's open items close quietly (no Handled rows, nothing told); the first
  // check then marks their conversations without pushing again (it is quiet until NEEDS_YOU_MOVED_KEY is set).
  const moved = (async () => {
    if (await bb.storage.kv.get(NEEDS_YOU_MOVED_KEY)) return;
    const closed = feed.retirePublisher({ type: "plugin", id: OLD_NEEDS_YOU_PUBLISHER });
    if (closed) bb.log.warn(`Needs you: closed ${closed} old Needs you feed item(s); their conversations are marked instead.`);
  })().catch((error: unknown) => bb.log.warn(`Needs you: closing the old feed items failed: ${errorText(error)}`));

  const stop = onNeedsYouChanged(() => needsYou.poke());
  onAreasRead(() => needsYou.poke());
  // A question or approval starts waiting; a thread's turn ends (the wait may be over, an area run ended); and every few minutes.
  for (const event of ["interaction.pending", "thread.active", "thread.idle", "thread.failed"] as const) bb.events.on(event, () => needsYou.poke());
  // A plugin ask whose thread stopped under it is asked again once the thread is idle.
  bb.events.on("thread.idle", ({ thread }) => asks.threadIdle(thread.id));
  triggers.every("needs-you", NEEDS_YOU_EVERY_MS, () => needsYou.poke());
  void moved.then(() => { needsYou.poke(); return asks.resume(); }).catch((error: unknown) => bb.log.warn(`Needs you: asking the open plugin asks again failed: ${errorText(error)}`));
  bb.onDispose(() => { stop(); needsYou.dispose(); asks.dispose(); });
  return { needsYou, asks };
}
