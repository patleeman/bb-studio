// Studio's buttons in a thread's header. SDK 0.6.104 removed the header slot
// that drew Studio's own components; a header button is now a thread action
// with `placement: "header"`, which BB draws as a labelled outline button
// (several share one split button, folded into the thread menu when narrow).
// Each registration's `useData` runs once for the app with the threads whose
// header is on screen; `item` decides per thread.
import type { ExperimentalPanelController, PluginAppBuilder, PluginThreadActionRegistration } from "@get-bb/plugin-sdk/app";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";
import { openAppPath } from "../kit/app/index";
import { visiblePoll } from "../kit/app/visible-poll";
import { openThreadTab } from "../kit/app/thread-panel";
import { openPathIn } from "./studio-open";
import { untitled } from "../kit/format";
import { pagePath } from "../pages/constants";
import type { PageMetaView, rpcContract as pagesContract } from "../pages/contract";
import { useCall, useLive } from "./live";
import { BOT_INFO_ACTION } from "./bot/workspace";
import { botPath } from "./bot/selection";
import { avatarIcon, registerBotAvatarIcons, setAvatarSlots } from "./bot/avatar-icons";
import { noteBotThread } from "./conversations/bot-thread-owners";
import { hasGlobalWorkbench, member } from "../kit/app/host-sdk";
import { toast } from "sonner";
import { errorMessage } from "../kit/format";
import { markHandledAction } from "../needs-you/ui/dismiss";

function getActionPanel(ctx: unknown): ExperimentalPanelController {
  return ((ctx as { panel?: ExperimentalPanelController }).panel ?? member(ctx as object, ["experimental", "panel"].join("_"))) as ExperimentalPanelController;
}

/** Header actions sort among themselves by group. */
const HEADER_GROUP = "studio";
const LOOKUP_POLL_MS = 120_000;
const LOOKUP_CACHE_TTL_MS = 60_000;
const LOOKUP_CACHE_MAX = 64;

/**
 * One value per thread whose header is on screen, loaded with `load` for ids
 * not loaded yet (or stale past the cache TTL) and refreshed every `pollMs`.
 * A failed load reads as null.
 */
/** Every mounted lookup's reload, for a change that moves a thread (Make a conversation): menus show the new state at once. */
const lookupReloads = new Set<() => void>();
export function reloadThreadLookups(): void {
  ownerCalls.clear();
  for (const reload of lookupReloads) reload();
}

export function useThreadLookup<T>(threadIds: readonly string[], load: (threadId: string) => Promise<T | null>, options: { enabled?: boolean; pollMs?: number } = {}): ReadonlyMap<string, T | null> {
  const { enabled = true, pollMs = LOOKUP_POLL_MS } = options;
  const [values, setValues] = useState<ReadonlyMap<string, T | null>>(() => new Map());
  const loaded = useRef(new Map<string, number>());
  const key = threadIds.join("\n");
  useEffect(() => {
    if (!enabled || !key) return;
    let stopped = false;
    const ids = key.split("\n");
    const active = new Set(ids);
    const prune = (now: number) => {
      const evicted: string[] = [];
      for (const [id, at] of loaded.current) {
        if (!active.has(id) && now - at >= LOOKUP_CACHE_TTL_MS) {
          loaded.current.delete(id);
          evicted.push(id);
        }
      }
      if (loaded.current.size > LOOKUP_CACHE_MAX) {
        for (const id of loaded.current.keys()) {
          if (loaded.current.size <= LOOKUP_CACHE_MAX) break;
          if (!active.has(id)) {
            loaded.current.delete(id);
            evicted.push(id);
          }
        }
      }
      if (evicted.length && !stopped) {
        setValues((previous) => {
          let next: Map<string, T | null> | null = null;
          for (const id of evicted) {
            if (!previous.has(id)) continue;
            next ??= new Map(previous);
            next.delete(id);
          }
          return next ?? previous;
        });
      }
    };
    const fetch = (all: boolean) => {
      const now = Date.now();
      prune(now);
      const pendingIds: string[] = [];
      for (const id of ids) {
        const at = loaded.current.get(id);
        if (!all && at !== undefined && now - at < LOOKUP_CACHE_TTL_MS) {
          loaded.current.delete(id);
          loaded.current.set(id, at);
          continue;
        }
        pendingIds.push(id);
      }
      if (!pendingIds.length) return;
      void Promise.allSettled(pendingIds.map((id) => load(id))).then((results) => {
        if (stopped) return;
        const settledAt = Date.now();
        for (const id of pendingIds) {
          loaded.current.delete(id);
          loaded.current.set(id, settledAt);
        }
        prune(settledAt);
        setValues((previous) => {
          let next: Map<string, T | null> | null = null;
          for (let i = 0; i < pendingIds.length; i++) {
            const id = pendingIds[i]!;
            const result = results[i]!;
            const value = result.status === "fulfilled" ? result.value : null;
            if (previous.get(id) === value) continue;
            next ??= new Map(previous);
            next.set(id, value);
          }
          return next ?? previous;
        });
      });
    };
    fetch(false);
    const stop = visiblePoll(() => fetch(true), pollMs);
    const reload = () => fetch(true);
    lookupReloads.add(reload);
    return () => { stopped = true; stop(); lookupReloads.delete(reload); };
  }, [key, enabled, load, pollMs]);
  return values;
}

/** Whether each shown thread belongs to a Bot (its chat or a thread it started). */
function useBotOwners(threadIds: readonly string[]) {
  const call = useCall();
  const load = useCallback(async (threadId: string) => {
    const botId = (await call("bot_thread_owner", { threadId })).botId ?? null;
    noteBotThread(threadId, botId !== null);
    return botId;
  }, [call]);
  return useThreadLookup(threadIds, load);
}

interface BotHeaderData {
  owners: ReadonlyMap<string, string | null>;
  bots: readonly { id: string; name: string; threadId: string | null }[];
}

/**
 * The Bot, the header's main control on a Bot's threads: its avatar and name,
 * opening its Info in a tab beside the chat. BB draws a plugin's header
 * actions as one split button, the first as the button and the rest in its
 * menu, so this goes first.
 */
export const botInfoHeaderAction: PluginThreadActionRegistration<BotHeaderData> = {
  id: "bot-info",
  title: "Bot info",
  icon: "Bot",
  group: HEADER_GROUP,
  order: 1,
  placement: "header",
  useData: ({ threadIds }) => {
    const owners = useBotOwners(threadIds);
    const bots = useLive("bot_list", {}, { enabled: threadIds.length > 0, pollMs: LOOKUP_POLL_MS }).data?.bots ?? [];
    useEffect(() => setAvatarSlots(bots), [bots]);
    return { owners, bots };
  },
  item: (ctx) => {
    const { thread, data } = ctx;
    const panel = getActionPanel(ctx);
    const botId = data.owners.get(thread.id);
    if (!botId) return null;
    const index = data.bots.findIndex((bot) => bot.id === botId);
    const bot = data.bots[index];
    return {
      label: bot?.name ?? "Bot info",
      detail: "Bot info",
      icon: avatarIcon(index),
      run: () => { if (!openThreadTab(panel, { actionId: BOT_INFO_ACTION })) openAppPath(botPath(botId)); },
    };
  },
};

/** In a thread started from "Work with this page", the page's name: back to the page. */
export const pageLinkHeaderAction: PluginThreadActionRegistration<ReadonlyMap<string, PageMetaView | null>> = {
  id: "page-link",
  title: "Page",
  icon: "FileText",
  group: HEADER_GROUP,
  order: 2,
  placement: "header",
  useData: ({ threadIds }) => {
    const rpc = useRpc<typeof pagesContract>();
    const load = useCallback(async (threadId: string) => (await rpc.call("pages.chatPage", { threadId })).page ?? null, [rpc]);
    return useThreadLookup(threadIds, load);
  },
  item: (ctx) => {
    const { thread, data } = ctx;
    const panel = getActionPanel(ctx);
    const page = data.get(thread.id);
    if (!page) return null;
    const title = untitled(page.title);
    return {
      label: title.length > 40 ? `${title.slice(0, 39).trimEnd()}…` : title,
      detail: "Open page",
      icon: "FileText",
      // The page beside this thread, in its workbench (src/ui/studio-open.tsx).
      run: () => openPathIn({ kind: "thread", threadId: thread.id }, pagePath(page.id), { title, panel }),
    };
  },
};

/** Shared module-level TTL cache for `bot_conversation_owner` across Make this the Main and Make a conversation. */
const ownerCalls = new Map<string, { at: number; answer: Promise<{ botId: string | null; workerOf?: string | null }> }>();
function conversationOwner(call: ReturnType<typeof useCall>, threadId: string) {
  const now = Date.now();
  for (const [id, each] of ownerCalls) {
    if (now - each.at >= LOOKUP_CACHE_TTL_MS) ownerCalls.delete(id);
  }
  const shared = ownerCalls.get(threadId);
  if (shared) {
    ownerCalls.delete(threadId);
    ownerCalls.set(threadId, shared);
    return shared.answer;
  }
  const answer = call("bot_conversation_owner", { threadId });
  ownerCalls.set(threadId, { at: now, answer });
  if (ownerCalls.size > LOOKUP_CACHE_MAX) {
    const oldest = ownerCalls.keys().next().value;
    if (oldest !== undefined) ownerCalls.delete(oldest);
  }
  answer.catch(() => {
    if (ownerCalls.get(threadId)?.answer === answer) ownerCalls.delete(threadId);
  });
  return answer;
}

/** Registers Studio's header buttons; Page only while Pages is on. */
interface MakeMainData {
  owners: ReadonlyMap<string, string | null>;
  bots: readonly { id: string; name: string; threadId: string | null }[];
  call: ReturnType<typeof useCall>;
}

/**
 * "Make this the Main" in every thread menu (the thread header's, the
 * sidebar row's): on a Bot's conversation that isn't its Main. The old Main
 * stays an ordinary conversation; check-ins and the rest move at once.
 */
export const makeMainAction: PluginThreadActionRegistration<MakeMainData> = {
  id: "make-main",
  title: "Make this the Main",
  icon: "Star",
  group: HEADER_GROUP,
  order: 1,
  useData: ({ threadIds }) => {
    const call = useCall();
    const load = useCallback(async (threadId: string) => (await conversationOwner(call, threadId)).botId ?? null, [call]);
    const owners = useThreadLookup(threadIds, load);
    const bots = useLive("bot_list", {}, { enabled: threadIds.length > 0, pollMs: LOOKUP_POLL_MS }).data?.bots ?? [];
    return { owners, bots, call };
  },
  item: ({ thread, data }) => {
    const botId = data.owners.get(thread.id);
    const bot = botId ? data.bots.find((each) => each.id === botId) : undefined;
    if (!bot || bot.threadId === thread.id) return null;
    return {
      label: "Make this the Main",
      detail: `${bot.name}'s Main`,
      icon: "Star",
      run: async () => {
        try {
          await data.call("bot_make_main", { botId: bot.id, threadId: thread.id });
          ownerCalls.delete(thread.id);
          toast.success(`This is ${bot.name}'s Main now.`);
        } catch (error) {
          toast.error(errorMessage(error) || "Couldn't make it the Main.");
        }
      },
    };
  },
};

/**
 * "Make a conversation" in every thread menu (the sidebar's worker row, the
 * thread header's): on a Bot's worker. It becomes a conversation of that
 * Bot, listed in the sidebar, with the workers it started under it.
 */
export const adoptConversationAction: PluginThreadActionRegistration<MakeMainData> = {
  id: "adopt-conversation",
  title: "Make a conversation",
  icon: "MessageSquare",
  group: HEADER_GROUP,
  order: 2,
  useData: ({ threadIds }) => {
    const call = useCall();
    const load = useCallback(async (threadId: string) => (await conversationOwner(call, threadId)).workerOf ?? null, [call]);
    const owners = useThreadLookup(threadIds, load);
    const bots = useLive("bot_list", {}, { enabled: threadIds.length > 0, pollMs: LOOKUP_POLL_MS }).data?.bots ?? [];
    return { owners, bots, call };
  },
  item: ({ thread, data }) => {
    const botId = data.owners.get(thread.id);
    const bot = botId ? data.bots.find((each) => each.id === botId) : undefined;
    if (!bot || bot.threadId === thread.id) return null;
    return {
      label: "Make a conversation",
      detail: `${bot.name}'s conversation`,
      icon: "MessageSquare",
      run: async () => {
        try {
          await data.call("bot_conversation_adopt", { threadId: thread.id, botId: bot.id });
          ownerCalls.delete(thread.id);
          reloadThreadLookups();
          toast.success(`This is ${bot.name}'s conversation now.`);
        } catch (error) {
          toast.error(errorMessage(error) || "Couldn't make it a conversation.");
        }
      },
    };
  },
};

export function registerThreadHeader(app: PluginAppBuilder, options: { pages: boolean }): void {
  registerBotAvatarIcons(app);
  app.slots.experimental_threadAction(makeMainAction);
  app.slots.experimental_threadAction(adoptConversationAction);
  // Mark handled on a conversation that needs the user (src/needs-you/ui/dismiss.tsx).
  app.slots.experimental_threadAction(markHandledAction);
  // Bot info is the top of BB's Info tab (src/ui/thread-context.tsx); on a BB with the Global workbench (the fork), its ⓘ tab is the way in, with no header button.
  if (!hasGlobalWorkbench) app.slots.experimental_threadAction(botInfoHeaderAction);
  if (options.pages) app.slots.experimental_threadAction(pageLinkHeaderAction);
}
