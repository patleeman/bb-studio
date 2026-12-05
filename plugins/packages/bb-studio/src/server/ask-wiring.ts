// Ask (src/ask/): the RPC, the realtime channels, recording answers as
// Instant chats go idle, Settings › Profiles, and Hand off's moves. The
// AskStore itself is made at startup (server.ts) so every other wiring can
// leave Instant chats out from the first event.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { experimental_PluginRpcRefusal } from "@get-bb/plugin-sdk";
import { ASK_CHANGED_CHANNEL, PROFILES_CHANGED_CHANNEL, askRpcContract } from "../ask/contract";
import { ProfileStore } from "../ask/profiles";
import { AskError, AskService, ASK_METADATA_KEY, type AskMoveResult, type AskSdk } from "../ask/service";
import type { AskStore } from "../ask/store";
import type { registerBotThreads } from "../bot/threads-server";
import type { Bots } from "../bot/bot";
import type { MoveHandoffs } from "../provider-move/handoff";
import type { CoreMoveBody } from "../provider-move/core";
import type { ModelRouterService } from "../router/service";

export interface AskWiringDeps {
  bb: BbPluginApi;
  asks: AskStore;
  bots: Bots;
  getBotThreads: () => ReturnType<typeof registerBotThreads>;
  moveHandoffs: MoveHandoffs;
  router?: ModelRouterService;
}

/**
 * Whether a session is an Instant chat's (read-only). Not when the thread is what a chat became: the chat itself
 * once a hand-off in place unlocked it, or the new conversation a chat was handed off as. Every other chat's own
 * thread is, handed off or not (a chat handed off as a new conversation stays a read-only chat), except a chat an
 * earlier version kept in place (kept, with no thread recorded). Before its row exists: one spawned with the ask
 * flag. A fork never is (a chat is spawned, never forked): a fork of a chat (BB's Fork conversation) copies the
 * chat's metadata, and it must get a conversation's tools, not a chat's reads.
 */
export function isAskSession(asks: AskStore, threadId: string, pluginMetadata: Record<string, unknown> | null | undefined, thread?: { sourceThreadId?: string | null; originKind?: string | null }): boolean {
  if (thread?.sourceThreadId || thread?.originKind === "fork") return false;
  if (asks.ofThread(threadId)?.keptThreadId === threadId) return false;
  const row = asks.get(threadId);
  if (row) return !(row.keptAt != null && row.keptThreadId == null);
  return pluginMetadata?.[ASK_METADATA_KEY] === true;
}

type MoveHook = (threadId: string, body: CoreMoveBody) => Promise<{ ok: true; status: "moved" | "already-moved" | "would-move" } | { ok: false; code?: string; message?: string }>;

/** Core's provider move (BB Studio's provider-move seam), or undefined on a BB without it. */
export function moveHook(bb: BbPluginApi): ((threadId: string, body: CoreMoveBody) => Promise<AskMoveResult>) | undefined {
  const hooks = (bb as { experimental_hooks?: { experimental_features?: { providerMove?: boolean }; experimental_moveThreadProvider?: MoveHook } }).experimental_hooks;
  const move = hooks?.experimental_moveThreadProvider;
  if (hooks?.experimental_features?.providerMove !== true || typeof move !== "function") return undefined;
  return async (threadId, body) => {
    const result = await move.call(hooks, threadId, body);
    return result.ok ? { ok: true, status: result.status } : { ok: false, code: result.code ?? "error", message: result.message ?? "the move failed" };
  };
}

export function setupAsk({ bb, asks, bots, getBotThreads, moveHandoffs, router }: AskWiringDeps) {
  const changed = (id: string) => bb.realtime.publish(ASK_CHANGED_CHANNEL, { id });
  const profiles = new ProfileStore(bb.storage.kv);
  const move = moveHook(bb);
  const botList = () => bots.list().map((bot) => ({ id: bot.id, name: bot.name }));
  const service = new AskService({
    sdk: bb.sdk as unknown as AskSdk,
    store: asks,
    profiles: () => profiles.get(),
    bots: botList,
    botModel: (botId) => bots.defaultModel(botId),
    botProject: (botId) => getBotThreads().botProject(botId),
    startBotConversation: async (botId, request) => (await getBotThreads().startConversation({ botId, request: request as never })).threadId,
    adopt: async (threadId, botId) => {
      const threads = getBotThreads();
      await threads.adoptConversation({ threadId, botId });
      threads.threadChanged(threadId);
    },
    ...(move ? {
      move: (threadId: string, body: { providerId: string; model: string; permissionMode?: string; dryRun?: boolean; asRunLockOwner?: boolean }) => move(threadId, body as CoreMoveBody),
      prepareMove: (threadId: string, input: { from: { providerId: string; model: string | null }; to: { providerId: string; model: string } }) => moveHandoffs.prepare(threadId, input),
    } : {}),
    changed,
    ...(router ? { router } : {}),
    log: (message) => bb.log.warn(message),
  });

  const refuse = (error: unknown): never => {
    if (error instanceof AskError) throw new experimental_PluginRpcRefusal({ code: error.code === "not_found" ? "not_found" : error.code === "unavailable" ? "conflict" : "invalid", message: error.message });
    throw error;
  };
  type Caller = { experimental_caller?: { kind: string } } | undefined;
  const run = async <O,>(context: Caller, work: () => Promise<O> | O): Promise<O> => {
    // Chats and profiles are the user's: another plugin can't read or start them.
    if (context?.experimental_caller?.kind === "plugin") throw new experimental_PluginRpcRefusal({ code: "forbidden", message: "Ask is for the user's own clients." });
    try { return await work(); } catch (error) { return refuse(error); }
  };

  bb.rpc.register(askRpcContract, {
    "ask.start": (input, context) => run(context, () => service.start(input)),
    "ask.list": (input, context) => run(context, () => service.list(input)),
    "ask.get": (input, context) => run(context, () => service.get(input)),
    "ask.handOff": ({ id }, context) => run(context, () => service.handOff(id)),
    "ask.addToThread": ({ id, threadId }, context) => run(context, () => service.addToThread(id, threadId)),
    "ask.isAsk": ({ threadId }, context) => run(context, async () => {
      const row = asks.ofThread(threadId);
      return { ask: row != null, instant: !!row && row.keptAt == null, id: row?.threadId ?? null, handoff: row ? await service.handoffMark(threadId) : null };
    }),
    "profiles.get": (_input, context) => run(context, async () => ({ ...await profiles.get(), notice: profiles.notice() })),
    "profiles.set": (input, context) => run(context, async () => {
      const known = new Set(bots.list().map((bot) => bot.id));
      const missing = input.profiles.find((profile) => profile.bot !== "none" && profile.bot !== "primary" && !known.has(profile.bot));
      if (missing) throw new AskError(`${missing.name}'s Bot doesn't exist: pick another.`);
      try {
        const saved = await profiles.set(input);
        bb.realtime.publish(PROFILES_CHANGED_CHANNEL, {});
        return saved;
      } catch (error) {
        throw new AskError(error instanceof Error ? error.message : String(error));
      }
    }),
    "profiles.catalog": (_input, context) => run(context, async () => ({ models: await service.models(), bots: botList() })),
  });

  // Read once now: the first read takes Instant's models from Ask v1's settings before any settings save can drop them.
  void profiles.get().catch((error) => bb.log.warn(`Ask: reading the profiles failed: ${String((error as Error)?.message ?? error)}`));
  void service.seal().catch((error) => bb.log.warn(`Ask: updating open chats' settings failed: ${String((error as Error)?.message ?? error)}`));

  bb.events.on("thread.idle", ({ thread }) => {
    if (!asks.hidden(thread.id)) return;
    void service.idle(thread.id).catch((error) => bb.log.warn(`Ask: recording ${thread.id}'s answer failed: ${String((error as Error)?.message ?? error)}`));
  });
  bb.events.on("thread.active", ({ thread }) => { if (asks.hidden(thread.id)) service.active(thread.id); });
  bb.events.on("interaction.pending", ({ thread, interaction }) => { if (asks.hidden(thread.id)) service.pending(thread.id, interaction); });

  return { service, profiles };
}
