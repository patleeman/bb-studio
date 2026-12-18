// Dots-style persistent emoji reactions on thread messages.
// Shares one `reactions.list` RPC per thread across all mounted message bars,
// one shared `reaction_packs` cache for swappable packs (Bufos / Emojis),
// and updates live over the `message-reactions` realtime channel.
import { useRealtime, type ExperimentalMessageMetadataProps } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { errorMessage } from "../kit/format";
import { cn, Icon, Popover, PopoverContent, PopoverTrigger } from "../kit/ui/index";
import { SETTINGS_CHANNEL } from "../settings/schema";
import { useCall } from "../ui/live";
import {
  MESSAGE_REACTIONS_CHANNEL,
  parseBufoShortcode,
  type BufoPackEntry,
  type MessageReactionBadge,
  type MessageReactionsChangedEvent,
  type ReactionPackId,
  type ReactionPacksResponse,
} from "./contract";
import {
  EMOJI_CATEGORIES,
  buildQuickReactionEmojis,
  emojisForCategory,
  isLikelyRawEmoji,
  readRecentEmojis,
  recordRecentEmoji,
  searchEmojis,
  type EmojiCategoryId,
} from "./emoji-catalog";

export const QUICK_REACTION_EMOJIS = ["🩷", "👍", "👎", "‼️", "😂", "✅"] as const;
export const RECENT_BUFOS_STORAGE_KEY = "bb-studio:reaction-recent-bufos:v1";

const CORE_QUICK_BUFO_IDS = [
  "bufo-all-warm-and-fuzzy-inside",
  "bufo+1",
  "bufo-approve",
  "bufo-ack",
  "bufo-amaze",
  "bufo-alarma",
] as const;

const BUFO_TAG_FILTERS = [
  { id: "core", label: "Core" },
  { id: "happy", label: "Happy" },
  { id: "approve", label: "Approve" },
  { id: "laugh", label: "Laugh" },
  { id: "sad", label: "Sad" },
  { id: "panic", label: "Panic" },
  { id: "animated", label: "Animated" },
  { id: "all", label: "All" },
] as const;

type BufoTagFilterId = (typeof BUFO_TAG_FILTERS)[number]["id"];

const MAX_RECENT_BUFOS = 8;
const MAX_QUICK_ROW_BUFOS = 8;
const USER_ACTOR = "user";
const EMPTY_BADGES: readonly MessageReactionBadge[] = [];
const EMPTY_THREAD_REACTIONS: Record<string, MessageReactionBadge[]> = {};
const EMPTY_BUFO_ENTRIES: readonly BufoPackEntry[] = [];
const EMPTY_BUFO_MAP: ReadonlyMap<string, BufoPackEntry> = new Map();
const REALTIME_COALESCE_MS = 16;
const MAX_CACHED_THREADS = 64;

interface ThreadReactionsEntry {
  reactions: Record<string, MessageReactionBadge[]>;
  loaded: boolean;
  inflight: Promise<void> | null;
  refetchAgain: boolean;
  refetchTimer: ReturnType<typeof setTimeout> | null;
  listeners: Set<() => void>;
}

interface ReactionPacksSnapshot {
  defaultPack: ReactionPackId;
  bufoEntries: readonly BufoPackEntry[];
  bufoByShortcode: ReadonlyMap<string, BufoPackEntry>;
  bufoById: ReadonlyMap<string, BufoPackEntry>;
  loaded: boolean;
}

const INITIAL_PACKS_SNAPSHOT: ReactionPacksSnapshot = {
  defaultPack: "bufo",
  bufoEntries: EMPTY_BUFO_ENTRIES,
  bufoByShortcode: EMPTY_BUFO_MAP,
  bufoById: EMPTY_BUFO_MAP,
  loaded: false,
};

const threadCache = new Map<string, ThreadReactionsEntry>();
const toggleQueues = new Map<string, Promise<void>>();
const pendingToggleCounts = new Map<string, number>();

let packsSnapshot: ReactionPacksSnapshot = INITIAL_PACKS_SNAPSHOT;
let packsInflight: Promise<void> | null = null;
const packsListeners = new Set<() => void>();

function notifyPacks(): void {
  for (const listener of packsListeners) listener();
}

type LoadReactionPacksRpc = () => Promise<ReactionPacksResponse>;

function fetchReactionPacks(loadRpc: LoadReactionPacksRpc, force = false): void {
  if (packsInflight) return;
  if (packsSnapshot.loaded && !force) return;
  packsInflight = loadRpc()
    .then((result) => {
      if (!result || !Array.isArray(result.packs)) return;
      const bufoPack = result.packs.find((pack) => pack.id === "bufo");
      const bufoEntries = bufoPack?.entries ?? EMPTY_BUFO_ENTRIES;
      const bufoByShortcode = new Map<string, BufoPackEntry>();
      const bufoById = new Map<string, BufoPackEntry>();
      for (const entry of bufoEntries) {
        bufoByShortcode.set(entry.shortcode, entry);
        bufoById.set(entry.id, entry);
      }
      packsSnapshot = {
        defaultPack: result.defaultPack === "emoji" ? "emoji" : "bufo",
        bufoEntries,
        bufoByShortcode,
        bufoById,
        loaded: true,
      };
      notifyPacks();
    })
    .catch((cause) => {
      console.warn("Failed to load reaction packs", errorMessage(cause));
    })
    .finally(() => {
      packsInflight = null;
    });
}

function useReactionPacks(enabled: boolean): ReactionPacksSnapshot {
  const call = useCall();
  const callRef = useRef(call);
  callRef.current = call;

  const subscribe = useCallback(
    (listener: () => void) => {
      packsListeners.add(listener);
      if (enabled && !packsSnapshot.loaded && !packsInflight) {
        fetchReactionPacks(() => callRef.current("reaction_packs", {}), false);
      }
      return () => {
        packsListeners.delete(listener);
      };
    },
    [enabled],
  );

  const getSnapshot = useCallback(() => packsSnapshot, []);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function readRecentBufos(): string[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(RECENT_BUFOS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      result.push(trimmed);
      if (result.length >= MAX_RECENT_BUFOS) break;
    }
    return result;
  } catch {
    return [];
  }
}

function recordRecentBufo(rawShortcode: string): string[] {
  const shortcode = rawShortcode.trim();
  if (!shortcode) return readRecentBufos();
  const next = [shortcode, ...readRecentBufos().filter((item) => item !== shortcode)].slice(
    0,
    MAX_RECENT_BUFOS,
  );
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(RECENT_BUFOS_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // Storage may be unavailable in private/sandboxed contexts.
  }
  return next;
}

function buildQuickBufoEntries(
  entries: readonly BufoPackEntry[],
  byId: ReadonlyMap<string, BufoPackEntry>,
  byShortcode: ReadonlyMap<string, BufoPackEntry>,
  recentShortcodes: readonly string[],
): BufoPackEntry[] {
  const seen = new Set<string>();
  const row: BufoPackEntry[] = [];
  const push = (entry: BufoPackEntry | undefined) => {
    if (!entry || seen.has(entry.id)) return;
    seen.add(entry.id);
    row.push(entry);
  };

  for (const id of CORE_QUICK_BUFO_IDS) {
    push(byId.get(id));
  }
  if (row.length < 6) {
    for (const entry of entries) {
      if (row.length >= 6) break;
      if (entry.tags.some((tag) => tag.toLowerCase() === "core")) {
        push(entry);
      }
    }
  }
  if (row.length < 6) {
    for (const entry of entries) {
      if (row.length >= 6) break;
      push(entry);
    }
  }

  for (const shortcode of recentShortcodes) {
    if (row.length >= MAX_QUICK_ROW_BUFOS) break;
    push(byShortcode.get(shortcode));
  }
  return row;
}

function filterBufoEntries(
  entries: readonly BufoPackEntry[],
  query: string,
  tagFilter: BufoTagFilterId,
): BufoPackEntry[] {
  const trimmed = query.trim().toLowerCase();
  if (trimmed) {
    const tokens = trimmed.split(/\s+/).filter(Boolean);
    const scored: Array<{ entry: BufoPackEntry; rank: number }> = [];
    for (const entry of entries) {
      const idLower = entry.id.toLowerCase();
      const tagsLower = entry.tags.map((tag) => tag.toLowerCase());
      const matches = tokens.every(
        (token) => idLower.includes(token) || tagsLower.some((tag) => tag.includes(token)),
      );
      if (!matches) continue;
      let rank = 2;
      if (idLower === trimmed || idLower.startsWith(trimmed) || idLower.startsWith(`bufo-${trimmed}`)) {
        rank = 0;
      } else if (tagsLower.some((tag) => tag === trimmed)) {
        rank = 1;
      }
      scored.push({ entry, rank });
    }
    scored.sort((a, b) => a.rank - b.rank);
    return scored.map((item) => item.entry);
  }
  if (tagFilter === "all") return [...entries];
  return entries.filter((entry) => entry.tags.some((tag) => tag.toLowerCase() === tagFilter));
}

function pruneThreadCache(): void {
  if (threadCache.size <= MAX_CACHED_THREADS) return;
  for (const [id, entry] of threadCache) {
    if (threadCache.size <= MAX_CACHED_THREADS) break;
    if (entry.listeners.size === 0) {
      evictEntry(id, entry);
    }
  }
}

function getEntry(threadId: string): ThreadReactionsEntry {
  let entry = threadCache.get(threadId);
  if (!entry) {
    entry = {
      reactions: EMPTY_THREAD_REACTIONS,
      loaded: false,
      inflight: null,
      refetchAgain: false,
      refetchTimer: null,
      listeners: new Set(),
    };
    threadCache.set(threadId, entry);
    pruneThreadCache();
  } else {
    threadCache.delete(threadId);
    threadCache.set(threadId, entry);
  }
  return entry;
}

function clearEntryTimer(entry: ThreadReactionsEntry): void {
  if (entry.refetchTimer) {
    clearTimeout(entry.refetchTimer);
    entry.refetchTimer = null;
  }
  entry.refetchAgain = false;
}

function evictEntry(threadId: string, entry: ThreadReactionsEntry): void {
  clearEntryTimer(entry);
  if (threadCache.get(threadId) === entry) {
    threadCache.delete(threadId);
  }
}

function notify(entry: ThreadReactionsEntry): void {
  for (const listener of entry.listeners) listener();
}

/** Reset the module-level thread reactions and packs caches (used by tests). */
export function resetThreadReactionsCache(): void {
  for (const entry of threadCache.values()) {
    if (entry.refetchTimer) clearTimeout(entry.refetchTimer);
  }
  threadCache.clear();
  toggleQueues.clear();
  pendingToggleCounts.clear();
  packsSnapshot = INITIAL_PACKS_SNAPSHOT;
  packsInflight = null;
  packsListeners.clear();
}

function decrementPending(key: string): number {
  const next = (pendingToggleCounts.get(key) ?? 1) - 1;
  if (next <= 0) {
    pendingToggleCounts.delete(key);
    return 0;
  }
  pendingToggleCounts.set(key, next);
  return next;
}

/** Pure optimistic toggle of the user's reaction on a message's badge list. */
export function applyOptimisticToggle(
  current: readonly MessageReactionBadge[],
  rawEmoji: string,
): MessageReactionBadge[] {
  const emoji = rawEmoji.trim();
  if (!emoji) return [...current];
  const index = current.findIndex((badge) => badge.emoji === emoji);
  if (index === -1) {
    return [
      ...current,
      {
        emoji,
        count: 1,
        actors: [USER_ACTOR],
        userReacted: true,
      },
    ];
  }
  const existing = current[index]!;
  if (existing.userReacted) {
    const actors = existing.actors.filter((actor) => actor !== USER_ACTOR);
    if (actors.length === 0) {
      return current.filter((_, i) => i !== index);
    }
    return current.map((badge, i) =>
      i === index
        ? { ...badge, actors, count: actors.length, userReacted: false }
        : badge,
    );
  }
  const actors = existing.actors.includes(USER_ACTOR)
    ? existing.actors
    : [...existing.actors, USER_ACTOR];
  return current.map((badge, i) =>
    i === index
      ? { ...badge, actors, count: actors.length, userReacted: true }
      : badge,
  );
}

type ListReactionsRpc = (
  threadId: string,
) => Promise<{ reactions: Record<string, MessageReactionBadge[]> }>;

function fetchThreadReactions(
  threadId: string,
  listRpc: ListReactionsRpc,
  force = false,
): void {
  const entry = getEntry(threadId);
  if (entry.inflight) {
    if (force) entry.refetchAgain = true;
    return;
  }
  if (entry.loaded && !force) return;
  entry.inflight = listRpc(threadId)
    .then((result) => {
      if (threadCache.get(threadId) !== entry) return;
      entry.reactions = result.reactions ?? {};
      entry.loaded = true;
      notify(entry);
    })
    .catch((cause) => {
      console.warn("Failed to load message reactions", errorMessage(cause));
    })
    .finally(() => {
      entry.inflight = null;
      if (threadCache.get(threadId) !== entry) return;
      if (entry.refetchAgain) {
        entry.refetchAgain = false;
        fetchThreadReactions(threadId, listRpc, true);
      }
    });
}

function scheduleThreadRefresh(
  threadId: string,
  listRpc: ListReactionsRpc,
): void {
  const entry = threadCache.get(threadId);
  if (!entry || entry.listeners.size === 0 || entry.refetchTimer) return;
  entry.refetchTimer = setTimeout(() => {
    entry.refetchTimer = null;
    if (threadCache.get(threadId) !== entry || entry.listeners.size === 0) return;
    fetchThreadReactions(threadId, listRpc, true);
  }, REALTIME_COALESCE_MS);
}

function handleThreadUpdate(
  threadId: string,
  listRpc: ListReactionsRpc,
): void {
  const entry = threadCache.get(threadId);
  if (!entry) return;
  if (entry.listeners.size === 0) {
    evictEntry(threadId, entry);
    return;
  }
  scheduleThreadRefresh(threadId, listRpc);
}

/** Handle an incoming `message-reactions` realtime payload for any mounted or cached thread. */
export function onMessageReactionsEvent(
  payload: unknown,
  listRpc: ListReactionsRpc,
): void {
  const event = payload as MessageReactionsChangedEvent | null | undefined;
  if (event?.threadId) {
    handleThreadUpdate(event.threadId, listRpc);
    return;
  }
  for (const threadId of [...threadCache.keys()]) {
    handleThreadUpdate(threadId, listRpc);
  }
}

/** Single app-wide realtime bridge for message reaction updates (1 listener total). */
export function MessageReactionsRealtimeBridge() {
  const call = useCall();
  const listRpc = useCallback<ListReactionsRpc>(
    (id) => call("reactions.list", { threadId: id }),
    [call],
  );
  const packsRpc = useCallback<LoadReactionPacksRpc>(
    () => call("reaction_packs", {}),
    [call],
  );
  useRealtime(MESSAGE_REACTIONS_CHANNEL, (payload) => {
    onMessageReactionsEvent(payload, listRpc);
  });
  useRealtime(SETTINGS_CHANNEL, () => {
    if (packsSnapshot.loaded) {
      fetchReactionPacks(packsRpc, true);
    }
  });
  return null;
}

function setMessageBadges(
  entry: ThreadReactionsEntry,
  messageId: string,
  badges: readonly MessageReactionBadge[],
): void {
  const next = { ...entry.reactions };
  if (badges.length === 0) {
    delete next[messageId];
  } else {
    next[messageId] = [...badges];
  }
  entry.reactions = next;
  notify(entry);
}

function useHasCachedMessageReactions(threadId: string, messageId: string): boolean {
  const subscribe = useCallback(
    (listener: () => void) => {
      const entry = getEntry(threadId);
      entry.listeners.add(listener);
      return () => {
        entry.listeners.delete(listener);
        if (entry.listeners.size === 0) {
          clearEntryTimer(entry);
          if (!entry.loaded && !entry.inflight) {
            evictEntry(threadId, entry);
          } else {
            pruneThreadCache();
          }
        }
      };
    },
    [threadId],
  );
  const getSnapshot = useCallback(
    () => (threadCache.get(threadId)?.reactions[messageId]?.length ?? 0) > 0,
    [threadId, messageId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function useThreadMessageReactions(threadId: string, messageId: string) {
  const call = useCall();
  const callRef = useRef(call);
  callRef.current = call;

  const subscribe = useCallback(
    (listener: () => void) => {
      const entry = getEntry(threadId);
      entry.listeners.add(listener);
      if (!entry.loaded && !entry.inflight) {
        fetchThreadReactions(
          threadId,
          (id) => callRef.current("reactions.list", { threadId: id }),
          false,
        );
      }
      return () => {
        entry.listeners.delete(listener);
        if (entry.listeners.size === 0) {
          clearEntryTimer(entry);
          if (!entry.loaded && !entry.inflight) {
            evictEntry(threadId, entry);
          } else {
            pruneThreadCache();
          }
        }
      };
    },
    [threadId],
  );

  const getSnapshot = useCallback(
    () => threadCache.get(threadId)?.reactions[messageId] ?? EMPTY_BADGES,
    [threadId, messageId],
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function useToggleMessageReaction(threadId: string, messageId: string) {
  const call = useCall();

  return useCallback(
    (rawEmoji: string): Promise<void> => {
      const emoji = rawEmoji.trim();
      if (!emoji) return Promise.resolve();
      const entry = getEntry(threadId);
      const current = entry.reactions[messageId] ?? EMPTY_BADGES;
      const optimistic = applyOptimisticToggle(current, emoji);
      setMessageBadges(entry, messageId, optimistic);

      const key = `${threadId}\0${messageId}`;
      pendingToggleCounts.set(key, (pendingToggleCounts.get(key) ?? 0) + 1);

      const prevQueue = toggleQueues.get(key) ?? Promise.resolve();
      const nextQueue = prevQueue
        .catch(() => undefined)
        .then(async () => {
          try {
            const result = await call("reactions.toggle", {
              threadId,
              messageId,
              emoji,
            });
            const remaining = decrementPending(key);
            const liveEntry = threadCache.get(threadId);
            if (liveEntry && remaining === 0) {
              setMessageBadges(liveEntry, messageId, result.reactions);
            }
          } catch (cause) {
            decrementPending(key);
            console.warn("Failed to toggle message reaction", errorMessage(cause));
            toast.error("Couldn't update reaction.", { description: errorMessage(cause) });
            const liveEntry = threadCache.get(threadId);
            if (liveEntry && liveEntry.listeners.size > 0) {
              fetchThreadReactions(
                threadId,
                (id) => call("reactions.list", { threadId: id }),
                true,
              );
            } else if (liveEntry) {
              evictEntry(threadId, liveEntry);
            }
          }
        });
      toggleQueues.set(key, nextQueue);
      void nextQueue.finally(() => {
        if (toggleQueues.get(key) === nextQueue) toggleQueues.delete(key);
      });
      return nextQueue;
    },
    [call, messageId, threadId],
  );
}

interface ReactionPickerPopoverProps {
  open: boolean;
  onClose: (restoreFocus: boolean) => void;
  activeEmojis: ReadonlySet<string>;
  align: "start" | "end";
  onSelect: (emoji: string) => void;
  trigger: React.ReactElement;
}

function ReactionPickerPopover({
  open,
  onClose,
  activeEmojis,
  align,
  onSelect,
  trigger,
}: ReactionPickerPopoverProps) {
  const packs = useReactionPacks(open);
  const [userPickedPack, setUserPickedPack] = useState<ReactionPackId | null>(null);
  const activePack: ReactionPackId = userPickedPack ?? packs.defaultPack;

  const [query, setQuery] = useState("");
  const [activeCategory, setActiveCategory] = useState<EmojiCategoryId>("smileys");
  const [activeBufoTag, setActiveBufoTag] = useState<BufoTagFilterId>("core");
  const [recentEmojis, setRecentEmojis] = useState<string[]>(() => readRecentEmojis());
  const [recentBufos, setRecentBufos] = useState<string[]>(() => readRecentBufos());
  const searchInputRef = useRef<HTMLInputElement>(null);
  const outsideDismissRef = useRef(false);

  useEffect(() => {
    if (open) {
      setRecentEmojis(readRecentEmojis());
      setRecentBufos(readRecentBufos());
      searchInputRef.current?.focus();
    }
  }, [open]);

  const quickEmojis = useMemo(
    () => buildQuickReactionEmojis(QUICK_REACTION_EMOJIS, recentEmojis),
    [recentEmojis],
  );

  const quickBufos = useMemo(
    () => buildQuickBufoEntries(packs.bufoEntries, packs.bufoById, packs.bufoByShortcode, recentBufos),
    [packs.bufoById, packs.bufoByShortcode, packs.bufoEntries, recentBufos],
  );

  const trimmedQuery = query.trim();
  const isSearching = trimmedQuery.length > 0;

  const visibleEmojis = useMemo(
    () => (activePack === "emoji" ? (isSearching ? searchEmojis(trimmedQuery) : emojisForCategory(activeCategory)) : []),
    [activeCategory, activePack, isSearching, trimmedQuery],
  );

  const visibleBufos = useMemo(() => {
    if (activePack !== "bufo") return EMPTY_BUFO_ENTRIES;
    const filtered = filterBufoEntries(packs.bufoEntries, trimmedQuery, activeBufoTag);
    if (!isSearching && activeBufoTag === "core" && filtered.length === 0) {
      return packs.bufoEntries;
    }
    return filtered;
  }, [activeBufoTag, activePack, isSearching, packs.bufoEntries, trimmedQuery]);

  const canReactWithRaw =
    activePack === "emoji" && isSearching && visibleEmojis.length === 0 && isLikelyRawEmoji(trimmedQuery);

  const pickEmoji = (emoji: string) => {
    const trimmed = emoji.trim();
    if (!trimmed) return;
    setRecentEmojis(recordRecentEmoji(trimmed));
    outsideDismissRef.current = false;
    onClose(true);
    setQuery("");
    onSelect(trimmed);
  };

  const pickBufo = (shortcode: string) => {
    const trimmed = shortcode.trim();
    if (!trimmed) return;
    setRecentBufos(recordRecentBufo(trimmed));
    outsideDismissRef.current = false;
    onClose(true);
    setQuery("");
    onSelect(trimmed);
  };

  const switchPack = (nextPack: ReactionPackId) => {
    setUserPickedPack(nextPack);
    setQuery("");
    searchInputRef.current?.focus();
  };

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          const restoreFocus = !outsideDismissRef.current;
          outsideDismissRef.current = false;
          onClose(restoreFocus);
        }
      }}
    >
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        align={align}
        side="top"
        sideOffset={6}
        className="w-[264px] p-2"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          searchInputRef.current?.focus();
        }}
        onEscapeKeyDown={() => {
          outsideDismissRef.current = false;
        }}
        onPointerDownOutside={() => {
          outsideDismissRef.current = true;
        }}
        onFocusOutside={() => {
          outsideDismissRef.current = true;
        }}
      >
        <div
          className="mb-1.5 grid grid-cols-2 gap-0.5 rounded-md bg-muted/60 p-0.5"
          role="tablist"
          aria-label="Reaction packs"
        >
          {(
            [
              { id: "bufo", label: "Bufos" },
              { id: "emoji", label: "Emojis" },
            ] as const
          ).map((pack) => {
            const selected = activePack === pack.id;
            return (
              <button
                key={pack.id}
                type="button"
                role="tab"
                aria-selected={selected}
                data-studio-reaction-pack={pack.id}
                onClick={() => switchPack(pack.id)}
                className={cn(
                  "h-6 cursor-pointer rounded text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  selected
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {pack.label}
              </button>
            );
          })}
        </div>

        {activePack === "bufo" ? (
          <div
            className="grid grid-cols-8 gap-0.5 pb-1.5"
            role="group"
            aria-label="Quick reactions"
          >
            {quickBufos.map((entry) => {
              const active = activeEmojis.has(entry.shortcode);
              return (
                <button
                  key={entry.id}
                  type="button"
                  title={entry.id}
                  aria-label={`React with ${entry.id}`}
                  aria-pressed={active}
                  data-studio-quick-bufo={entry.shortcode}
                  onClick={() => pickBufo(entry.shortcode)}
                  className={cn(
                    "inline-flex size-7 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    active && "bg-primary/15 ring-1 ring-primary/40",
                  )}
                >
                  <img
                    src={entry.imageUrl}
                    alt={entry.id}
                    loading="lazy"
                    className="size-5 object-contain"
                  />
                </button>
              );
            })}
          </div>
        ) : (
          <div
            className="grid grid-cols-8 gap-0.5 pb-1.5"
            role="group"
            aria-label="Quick reactions"
          >
            {quickEmojis.map((emoji) => {
              const active = activeEmojis.has(emoji);
              return (
                <button
                  key={emoji}
                  type="button"
                  aria-label={`React with ${emoji}`}
                  aria-pressed={active}
                  onClick={() => pickEmoji(emoji)}
                  className={cn(
                    "inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    active && "bg-primary/15 ring-1 ring-primary/40",
                  )}
                >
                  <span aria-hidden="true">{emoji}</span>
                </button>
              );
            })}
          </div>
        )}

        <div className="border-t border-border/60 pt-1.5">
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              if (!isSearching) return;
              event.preventDefault();
              if (activePack === "bufo") {
                if (visibleBufos.length > 0) {
                  pickBufo(visibleBufos[0]!.shortcode);
                }
              } else if (visibleEmojis.length > 0) {
                pickEmoji(visibleEmojis[0]!.emoji);
              } else if (canReactWithRaw) {
                pickEmoji(trimmedQuery);
              }
            }}
            placeholder={activePack === "bufo" ? "Search bufos…" : "Search emoji…"}
            aria-label={activePack === "bufo" ? "Search bufos" : "Search emoji"}
            data-studio-emoji-search=""
            maxLength={128}
            className="h-7 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
        </div>

        {activePack === "bufo" ? (
          <>
            <div
              className="mt-1.5 flex flex-wrap items-center gap-1 border-b border-border/60 pb-1.5"
              role="tablist"
              aria-label="Bufo tags"
            >
              {BUFO_TAG_FILTERS.map((tag) => {
                const selected = !isSearching && activeBufoTag === tag.id;
                return (
                  <button
                    key={tag.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    data-studio-bufo-tag={tag.id}
                    onClick={() => {
                      setQuery("");
                      setActiveBufoTag(tag.id);
                    }}
                    className={cn(
                      "inline-flex h-5 cursor-pointer items-center rounded-full px-2 text-[11px] leading-none transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                      selected
                        ? "bg-muted font-medium text-foreground"
                        : "text-muted-foreground",
                    )}
                  >
                    {tag.label}
                  </button>
                );
              })}
            </div>

            <div
              className="mt-1.5 max-h-56 overflow-y-auto"
              role="tabpanel"
              aria-label="Bufo picker"
              data-studio-bufo-grid=""
            >
              {visibleBufos.length > 0 ? (
                <div className="grid grid-cols-6 gap-1">
                  {visibleBufos.map((entry) => {
                    const active = activeEmojis.has(entry.shortcode);
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        title={entry.id}
                        aria-label={entry.id}
                        aria-pressed={active}
                        data-studio-bufo-option={entry.shortcode}
                        onClick={() => pickBufo(entry.shortcode)}
                        className={cn(
                          "inline-flex size-9 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                          active && "bg-primary/15 ring-1 ring-primary/40",
                        )}
                      >
                        <img
                          src={entry.imageUrl}
                          alt={entry.id}
                          loading="lazy"
                          className="size-7 object-contain"
                        />
                      </button>
                    );
                  })}
                </div>
              ) : (
                <p className="py-4 text-center text-xs text-muted-foreground">
                  No matching bufos
                </p>
              )}
            </div>
          </>
        ) : (
          <>
            <div
              className="mt-1.5 flex items-center gap-0.5 border-b border-border/60 pb-1"
              role="tablist"
              aria-label="Emoji categories"
            >
              {EMOJI_CATEGORIES.map((category) => {
                const selected = !isSearching && activeCategory === category.id;
                return (
                  <button
                    key={category.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    aria-label={category.label}
                    title={category.label}
                    data-studio-emoji-tab={category.id}
                    onClick={() => {
                      setQuery("");
                      setActiveCategory(category.id);
                    }}
                    className={cn(
                      "inline-flex h-6 flex-1 cursor-pointer items-center justify-center rounded text-xs transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                      selected && "bg-muted text-foreground",
                    )}
                  >
                    <span aria-hidden="true">{category.icon}</span>
                  </button>
                );
              })}
            </div>

            <div
              className="mt-1.5 max-h-52 overflow-y-auto"
              role="tabpanel"
              aria-label="Emoji picker"
              data-studio-emoji-grid=""
            >
              {visibleEmojis.length > 0 ? (
                <div className="grid grid-cols-8 gap-0.5">
                  {visibleEmojis.map((entry) => {
                    const active = activeEmojis.has(entry.emoji);
                    return (
                      <button
                        key={`${entry.category}-${entry.emoji}`}
                        type="button"
                        title={entry.name}
                        aria-label={`React with ${entry.emoji}`}
                        aria-pressed={active}
                        data-studio-emoji-option={entry.emoji}
                        onClick={() => pickEmoji(entry.emoji)}
                        className={cn(
                          "inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                          active && "bg-primary/15 ring-1 ring-primary/40",
                        )}
                      >
                        <span aria-hidden="true">{entry.emoji}</span>
                      </button>
                    );
                  })}
                </div>
              ) : canReactWithRaw ? (
                <button
                  type="button"
                  data-studio-emoji-custom=""
                  onClick={() => pickEmoji(trimmedQuery)}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <span aria-hidden="true" className="text-sm">
                    {trimmedQuery}
                  </span>
                  <span>React with {trimmedQuery}</span>
                </button>
              ) : (
                <p className="py-4 text-center text-xs text-muted-foreground">
                  No matching emoji
                </p>
              )}
            </div>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

const ACTION_BUTTON_CLASS =
  "inline-flex size-5 cursor-pointer items-center justify-center text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

function MessageReactionBarPills({
  threadId,
  messageId,
  isUser,
  reactions,
}: {
  threadId: string;
  messageId: string;
  isUser: boolean;
  reactions: readonly MessageReactionBadge[];
}) {
  const toggle = useToggleMessageReaction(threadId, messageId);
  const hasShortcode = useMemo(
    () => reactions.some((badge) => parseBufoShortcode(badge.emoji) !== null),
    [reactions],
  );
  const packs = useReactionPacks(hasShortcode);
  const [failedImages, setFailedImages] = useState<ReadonlySet<string>>(() => new Set());
  const [pickerOpen, setPickerOpen] = useState(false);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);

  useEffect(() => {
    if (!pickerOpen && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      addButtonRef.current?.focus();
    }
  }, [pickerOpen]);

  const closePicker = useCallback((restoreFocus: boolean) => {
    restoreFocusRef.current = restoreFocus;
    setPickerOpen(false);
  }, []);

  const activeEmojis = useMemo(
    () => new Set(reactions.filter((badge) => badge.userReacted).map((badge) => badge.emoji)),
    [reactions],
  );

  const markImageFailed = useCallback((emoji: string) => {
    setFailedImages((prev) => {
      if (prev.has(emoji)) return prev;
      const next = new Set(prev);
      next.add(emoji);
      return next;
    });
  }, []);

  const addPillClass =
    "inline-flex h-7 cursor-pointer items-center justify-center rounded-full border border-border/60 bg-background/70 px-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

  return (
    <div
      data-studio-message-reactions=""
      data-studio-reaction-bar=""
      className={cn(
        "inline-flex flex-wrap items-center gap-1.5",
        isUser ? "justify-end" : "justify-start",
      )}
      role="group"
      aria-label="Message reactions"
    >
      {reactions.map((badge) => {
        const bufoId = parseBufoShortcode(badge.emoji);
        const bufoEntry = bufoId ? packs.bufoById.get(bufoId) : undefined;
        const showBufoImage = Boolean(bufoEntry && !failedImages.has(badge.emoji));
        return (
          <button
            key={badge.emoji}
            type="button"
            data-studio-reaction-pill={badge.emoji}
            aria-pressed={badge.userReacted}
            aria-label={
              badge.count > 1
                ? `${badge.emoji} reaction (${badge.count})`
                : `${badge.emoji} reaction`
            }
            onClick={() => void toggle(badge.emoji)}
            className={cn(
              "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border px-2 text-xs leading-none transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
              badge.userReacted
                ? "border-primary/40 bg-primary/10 text-foreground hover:bg-primary/15"
                : "border-border/70 bg-background/90 text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            {showBufoImage && bufoEntry ? (
              <img
                src={bufoEntry.imageUrl}
                alt={badge.emoji}
                title={bufoEntry.id}
                className="h-[22px] w-[22px] object-contain"
                onError={() => markImageFailed(badge.emoji)}
              />
            ) : (
              <span aria-hidden="true" className="text-base leading-none">
                {badge.emoji}
              </span>
            )}
            {badge.count > 1 ? (
              <span className="text-xs font-medium tabular-nums">{badge.count}</span>
            ) : null}
          </button>
        );
      })}
      {pickerOpen ? (
        <ReactionPickerPopover
          open
          onClose={closePicker}
          activeEmojis={activeEmojis}
          align={isUser ? "end" : "start"}
          onSelect={(emoji) => void toggle(emoji)}
          trigger={
            <button
              type="button"
              title="Add reaction"
              aria-label="Add reaction"
              data-studio-reaction-bar-add=""
              className={addPillClass}
            >
              <Icon name="SmilePlus" className="size-4" />
            </button>
          }
        />
      ) : (
        <button
          ref={addButtonRef}
          type="button"
          title="Add reaction"
          aria-label="Add reaction"
          aria-haspopup="dialog"
          aria-expanded={false}
          data-studio-reaction-bar-add=""
          onClick={() => setPickerOpen(true)}
          className={addPillClass}
        >
          <Icon name="SmilePlus" className="size-4" />
        </button>
      )}
    </div>
  );
}

/** Persistent reaction pill badges shown on any reacted message. */
export function MessageReactionBar({ message }: ExperimentalMessageMetadataProps) {
  const reactions = useThreadMessageReactions(message.threadId, message.id);
  if (reactions.length === 0) return null;

  return (
    <MessageReactionBarPills
      threadId={message.threadId}
      messageId={message.id}
      isUser={message.role === "user"}
      reactions={reactions}
    />
  );
}

function OpenMessageReactionActionPicker({
  threadId,
  messageId,
  align,
  onClose,
}: {
  threadId: string;
  messageId: string;
  align: "start" | "end";
  onClose: (restoreFocus: boolean) => void;
}) {
  const reactions = useThreadMessageReactions(threadId, messageId);
  const toggle = useToggleMessageReaction(threadId, messageId);
  const activeEmojis = useMemo(
    () => new Set(reactions.filter((badge) => badge.userReacted).map((badge) => badge.emoji)),
    [reactions],
  );

  return (
    <ReactionPickerPopover
      open
      onClose={onClose}
      activeEmojis={activeEmojis}
      align={align}
      onSelect={(emoji) => void toggle(emoji)}
      trigger={
        <button
          type="button"
          title="Add reaction"
          aria-label="Add reaction"
          data-studio-reaction-action=""
          className={ACTION_BUTTON_CLASS}
        >
          <Icon name="SmilePlus" className="size-3.5" />
        </button>
      }
    />
  );
}

/** Hover action-row trigger so the user can add the first reaction to any unreacted message in 1 click. */
export function MessageReactionAction({ message }: ExperimentalMessageMetadataProps) {
  const hasReactions = useHasCachedMessageReactions(message.threadId, message.id);
  const [pickerOpen, setPickerOpen] = useState(false);
  const actionButtonRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);

  useEffect(() => {
    if (!pickerOpen && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      actionButtonRef.current?.focus();
    }
  }, [pickerOpen]);

  const closePicker = useCallback((restoreFocus: boolean) => {
    restoreFocusRef.current = restoreFocus;
    setPickerOpen(false);
  }, []);

  if (!pickerOpen) {
    if (hasReactions) return null;
    return (
      <button
        ref={actionButtonRef}
        type="button"
        title="Add reaction"
        aria-label="Add reaction"
        aria-haspopup="dialog"
        aria-expanded={false}
        data-studio-reaction-action=""
        onClick={() => setPickerOpen(true)}
        className={ACTION_BUTTON_CLASS}
      >
        <Icon name="SmilePlus" className="size-3.5" />
      </button>
    );
  }

  return (
    <OpenMessageReactionActionPicker
      threadId={message.threadId}
      messageId={message.id}
      align={message.role === "user" ? "end" : "start"}
      onClose={closePicker}
    />
  );
}
