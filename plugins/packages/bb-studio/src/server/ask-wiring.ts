// Ask v1 (src/ask/): the RPC, the realtime channel, and recording answers as
// ask threads go idle. The AskStore itself is made at startup (server.ts) so
// every other wiring can leave asks out from the first event.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { experimental_PluginRpcRefusal } from "@get-bb/plugin-sdk";
import { ASK_CHANGED_CHANNEL, askRpcContract } from "../ask/contract";
import { AskError, AskService, ASK_METADATA_KEY, type AskSdk } from "../ask/service";
import type { AskStore } from "../ask/store";
import type { registerBotThreads } from "../bot/threads-server";

export interface AskWiringDeps {
  bb: BbPluginApi;
  asks: AskStore;
  getBotThreads: () => ReturnType<typeof registerBotThreads>;
  getSettingValues: () => Record<string, unknown>;
}

/**
 * Whether a session is an ask's: a stored ask not kept as a thread, or (before its row exists) one spawned with the ask
 * flag. A fork never is (an ask is spawned, never forked): Keep as thread's fork copies the ask's metadata and BB sets
 * its session up before Keep records it, and it must get a conversation's tools, not an ask's reads.
 */
export function isAskSession(asks: AskStore, threadId: string, pluginMetadata: Record<string, unknown> | null | undefined, thread?: { sourceThreadId?: string | null; originKind?: string | null }): boolean {
  if (thread?.sourceThreadId || thread?.originKind === "fork") return false;
  if (asks.ofThread(threadId)?.keptThreadId === threadId) return false;
  const row = asks.get(threadId);
  if (row) return row.keptAt == null;
  return pluginMetadata?.[ASK_METADATA_KEY] === true;
}

export function setupAsk({ bb, asks, getBotThreads, getSettingValues }: AskWiringDeps) {
  const changed = (id: string) => bb.realtime.publish(ASK_CHANGED_CHANNEL, { id });
  const service = new AskService({
    sdk: bb.sdk as unknown as AskSdk,
    store: asks,
    settings: () => {
      const values = getSettingValues() as Partial<Record<string, unknown>>;
      return { fast: String(values.askFastModel ?? ""), strong: String(values.askStrongModel ?? "") };
    },
    startConversation: async (text) => (await getBotThreads().rpc.bot_ask({ text, to: { kind: "new", botId: null } })).threadId,
    adopt: async (threadId, title) => {
      const botThreads = getBotThreads();
      const botId = botThreads.botOrCurrent(undefined);
      if (!botId) throw new AskError("There's no Bot to keep it with.", "unavailable");
      botThreads.store.adoptConversation(threadId, botId, { title });
      await bb.sdk.threads.updatePluginMetadata({ threadId, pluginId: bb.pluginId, remove: [ASK_METADATA_KEY] }).catch(() => undefined);
    },
    unadopt: (threadId) => getBotThreads().store.archived(threadId, true),
    changed,
    log: (message) => bb.log.warn(message),
  });

  const refuse = (error: unknown): never => {
    if (error instanceof AskError) throw new experimental_PluginRpcRefusal({ code: error.code === "not_found" ? "not_found" : error.code === "unavailable" ? "conflict" : "invalid", message: error.message });
    throw error;
  };
  type Caller = { experimental_caller?: { kind: string } } | undefined;
  const run = async <O,>(context: Caller, work: () => Promise<O> | O): Promise<O> => {
    // Asks are the user's: another plugin can't read or start them.
    if (context?.experimental_caller?.kind === "plugin") throw new experimental_PluginRpcRefusal({ code: "forbidden", message: "Ask is for the user's own clients." });
    try { return await work(); } catch (error) { return refuse(error); }
  };

  bb.rpc.register(askRpcContract, {
    "ask.start": (input, context) => run(context, () => service.start(input)),
    "ask.send": (input, context) => run(context, () => service.send(input)),
    "ask.list": (input, context) => run(context, () => service.list(input)),
    "ask.get": (input, context) => run(context, () => service.get(input)),
    "ask.keep": ({ id }, context) => run(context, () => service.keep(id)),
    "ask.addToThread": ({ id, threadId }, context) => run(context, () => service.addToThread(id, threadId)),
    "ask.isAsk": ({ threadId }, context) => run(context, () => ({ ask: asks.ofThread(threadId) != null })),
    "ask.stop": ({ id }, context) => run(context, () => service.stop(id)),
    "ask.models": (_input, context) => run(context, () => service.models()),
    "ask.shortcut": (_input, context) => run(context, () => service.shortcut()),
  });

  bb.events.on("thread.idle", ({ thread }) => {
    if (!asks.hidden(thread.id)) return;
    void service.idle(thread.id).catch((error) => bb.log.warn(`Ask: recording ${thread.id}'s answer failed: ${String((error as Error)?.message ?? error)}`));
  });
  bb.events.on("thread.active", ({ thread }) => { if (asks.hidden(thread.id)) service.active(thread.id); });
  bb.events.on("interaction.pending", ({ thread, interaction }) => { if (asks.hidden(thread.id)) service.pending(thread.id, interaction); });

  return { service };
}
