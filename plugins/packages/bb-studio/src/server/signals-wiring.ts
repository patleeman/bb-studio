// Wires Signals (src/signals/) into Studio: its folder in Studio's data dir,
// the feed (Signals publishes as an in-process plugin publisher), wakes
// through Runners.liveThread or a thread, Jev for "ask", and the page's RPCs.
import { experimental_PluginRpcRefusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { z } from "zod";
import type { FeedService } from "../feed/service";
import type { FeedCallbackInput } from "../feed/contract";
import { rpcErrorStatus } from "../kit/server/index";
import type { Runners } from "../runners";
import { signalsDir } from "../signals/config";
import { threadHolds } from "../thread-holds";
import { SIGNALS_CHANGED_CHANNEL, signalsRpcContract } from "../signals/contract";
import { SIGNALS_PUBLISHER_ID } from "../signals/script-actions";
import { SIGNALS_CALLBACK, SignalsService, type SignalsDeps } from "../signals/service";

/** The feed publisher id Signals uses: Studio's own, not an installed plugin's. */
export const SIGNALS_PLUGIN_ID = SIGNALS_PUBLISHER_ID;
const SIGNAL_MS = 250;

/**
 * Sends a wake to its owner: a runner's live thread (rescued when it was
 * archived, as an action would), or a thread that isn't archived or deleted.
 */
export function ownerWaker(deps: {
  runners: Pick<Runners, "byId" | "liveThread">;
  threadGone(threadId: string): Promise<boolean>;
  send(threadId: string, text: string): Promise<void>;
}): SignalsDeps["wake"] {
  return async (owner, text) => {
    let threadId: string | null;
    if (owner.startsWith("run_")) {
      if (!deps.runners.byId(owner)) throw new Error(`No runner ${owner}.`);
      threadId = await deps.runners.liveThread(owner, true);
      if (!threadId) throw new Error(`Runner ${owner} has no live thread.`);
    } else {
      if (await deps.threadGone(owner)) throw new Error(`Thread ${owner} is archived or deleted.`);
      threadId = owner;
    }
    // A thread that is moving (src/thread-holds.ts): the wake goes where it moved.
    await deps.send(await threadHolds.redirect(threadId), text);
  };
}

export function setupSignals(deps: {
  bb: BbPluginApi;
  db: Database.Database;
  feed: FeedService;
  registerLocalPublisher(pluginId: string, publisher: { title: string; callback(method: string, input: FeedCallbackInput): Promise<void> }): () => void;
  runners: Pick<Runners, "byId" | "liveThread" | "forThread">;
  systemOne?: NonNullable<SignalsDeps["ask"]>;
  defaultBot(): string | null;
  isDisposed(): boolean;
}) {
  const { bb } = deps;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const changed = () => {
    timer ??= setTimeout(() => { timer = null; bb.realtime.publish(SIGNALS_CHANGED_CHANNEL, {}); }, SIGNAL_MS);
  };
  const threadGone = async (threadId: string) => {
    try {
      const thread = await bb.sdk.threads.get({ threadId }) as { archivedAt?: number | null; deletedAt?: number | null } | null;
      return !thread || thread.archivedAt != null || thread.deletedAt != null;
    } catch (error) { return rpcErrorStatus(error) === 404; }
  };
  const service = new SignalsService({
    db: deps.db,
    root: signalsDir(bb.server.experimental_dataDir, bb.pluginId),
    feed: {
      publish: async (spec, botId, capGroup, owner, cap) => {
        // Ask about a card goes to its source's owner: a thread, or a runner (its live thread, read when asked).
        const result = await deps.feed.publishFromStudio(SIGNALS_PLUGIN_ID, spec, SIGNALS_CALLBACK, botId ?? undefined, capGroup, { owner: owner ?? null, cap: cap ?? null });
        return result.status === "capped" ? { status: result.status } : { status: result.status, item: result.item };
      },
      handled: async (entries, botId) => { await deps.feed.handledFromPlugin(SIGNALS_PLUGIN_ID, entries, null, botId); },
      filters: (parts) => deps.feed.filtersFromStudio(SIGNALS_PLUGIN_ID, parts),
      item: (key, botId) => { const owner = botId ?? deps.defaultBot(); return owner ? deps.feed.store.byKey(owner, { type: "plugin", id: SIGNALS_PLUGIN_ID }, key) : null; },
      resolve: (key, ok, note, botId, keepOpen, outcome) => { deps.feed.resolveFromPlugin(SIGNALS_PLUGIN_ID, key, ok, note, botId ?? undefined, keepOpen ?? false, outcome); },
      senderHistory: (botId, key, outcomes, since, limit) => {
        const owner = botId ?? deps.defaultBot();
        return owner ? deps.feed.store.emailSenderHistory(owner, { type: "plugin", id: SIGNALS_PLUGIN_ID }, key, outcomes, since, limit) : { address: [], domain: [] };
      },
      openCount: (prefix, botId) => {
        const owner = botId ?? deps.defaultBot();
        return owner ? deps.feed.store.openCount(owner, { type: "plugin", id: SIGNALS_PLUGIN_ID }, prefix) : 0;
      },
      openItems: (prefix, botId, limit) => {
        const owner = botId ?? deps.defaultBot();
        return deps.feed.store.openOf({ type: "plugin", id: SIGNALS_PLUGIN_ID }).filter((item) => item.botId === owner && item.key.startsWith(prefix)).slice(0, limit);
      },
      snooze: (key, botId, until) => {
        const owner = botId ?? deps.defaultBot();
        const item = owner ? deps.feed.store.byKey(owner, { type: "plugin", id: SIGNALS_PLUGIN_ID }, key) : null;
        if (item) deps.feed.snooze(item.id, until);
      },
      read: (key, botId) => {
        const owner = botId ?? deps.defaultBot();
        const item = owner ? deps.feed.store.byKey(owner, { type: "plugin", id: SIGNALS_PLUGIN_ID }, key) : null;
        if (item) deps.feed.read(item.id, false);
      },
    },
    wake: ownerWaker({
      runners: deps.runners, threadGone,
      send: async (threadId, text) => { await bb.sdk.threads.send({ threadId, mode: "steer-if-active", input: [{ type: "text", text, mentions: [] }] } as never); },
    }),
    ...(deps.systemOne ? { ask: deps.systemOne } : {}),
    defaultBot: deps.defaultBot,
    changed,
    warn: (message) => bb.log.warn(message),
  });
  const unregister = deps.registerLocalPublisher(SIGNALS_PLUGIN_ID, {
    title: "Signals",
    callback: async (method, input) => {
      if (method !== SIGNALS_CALLBACK) return;
      const item = deps.feed.store.get(input.itemId);
      // The action script runs after the feed shows Working…; Signals resolves the item when it ends.
      void service.callback(input, item?.botId ?? null).catch((error) => {
        bb.log.warn(`signals: action failed: ${(error as Error)?.message ?? error}`);
        try { deps.feed.resolveFromPlugin(SIGNALS_PLUGIN_ID, input.key, false, "The action failed.", item?.botId); } catch { /* gone */ }
      });
    },
  });

  // A script action on a Signals card runs the publishing source's actions/<script> (src/signals/script-actions.ts).
  deps.feed.setScriptRunner(SIGNALS_PLUGIN_ID, (call) => service.runScriptAction(call));
  // Forward's recipients as the user types: the same script, read-only, in lookup mode.
  deps.feed.setLookupRunner(SIGNALS_PLUGIN_ID, (call) => service.runLookup(call));

  // Draft reply on a Signals card wakes the source's owner (SignalsService.askForDraft); it hands the draft back here.
  bb.agents.registerTool({
    name: "signals_card_draft",
    description: "Put your reply draft on a Signals feed card after it asked you for one (Draft reply): the card shows the draft for the user to edit and send. Only the owner of the card's source may. Never sends anything.",
    parameters: z.object({
      key: z.string().min(1).max(200).describe("The card's key from the request (signals:…)"),
      body: z.string().trim().min(1).max(20_000).describe("The reply, as plain text"),
      subject: z.string().trim().min(1).max(500).optional().describe("Only to change the subject"),
    }),
    execute: async ({ key, body, subject }, ctx) => {
      const isOwner = async (owner: string) => owner.startsWith("run_") ? deps.runners.forThread(ctx.threadId)?.id === owner : owner === ctx.threadId;
      try { return (await service.attachDraft(key, { body, ...(subject ? { subject } : {}) }, isOwner)).message; } catch (error) { return `The draft wasn't added: ${(error as Error)?.message ?? error}`; }
    },
  });

  // The page's verbs are for the user's own clients, not other plugins.
  const userClient = (context: { experimental_caller?: { kind: string } } | undefined) => {
    if (context?.experimental_caller?.kind === "plugin") throw new experimental_PluginRpcRefusal({ code: "forbidden", message: "Only the user's clients may read or change Signals." });
  };
  bb.rpc.register(signalsRpcContract, {
    "signals.overview": ({ source, limit }, context) => { userClient(context); return service.overview(limit ?? 100, source); },
    "signals.setEnabled": async ({ id, enabled }, context) => { userClient(context); await service.setEnabled(id, enabled); return { ok: true as const }; },
    "signals.restart": async ({ id }, context) => { userClient(context); await service.restart(id); return { ok: true as const }; },
    "signals.reload": async (_input, context) => { userClient(context); await service.reload(); return { ok: true as const }; },
  });

  void service.start().catch((error) => { if (!deps.isDisposed()) bb.log.warn(`signals: couldn't start: ${(error as Error)?.message ?? error}`); });
  bb.onDispose(async () => {
    if (timer) clearTimeout(timer);
    unregister();
    deps.feed.setScriptRunner(SIGNALS_PLUGIN_ID, null);
    deps.feed.setLookupRunner(SIGNALS_PLUGIN_ID, null);
    await service.dispose();
  });
  return { signals: service };
}
