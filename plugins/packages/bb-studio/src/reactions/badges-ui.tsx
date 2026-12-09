// Dots-style persistent emoji reactions on thread messages.
// Shares one `reactions.list` RPC per thread across all mounted message bars
// and updates live over the `message-reactions` realtime channel.
import { useRealtime, type ExperimentalMessageMetadataProps } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { errorMessage } from "../kit/format";
import { cn, Icon, Popover, PopoverContent, PopoverTrigger } from "../kit/ui/index";
import { useCall } from "../ui/live";
import {
  MESSAGE_REACTIONS_CHANNEL,
  type MessageReactionBadge,
  type MessageReactionsChangedEvent,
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

const USER_ACTOR = "user";
const EMPTY_BADGES: readonly MessageReactionBadge[] = [];
const EMPTY_THREAD_REACTIONS: Record<string, MessageReactionBadge[]> = {};
const REALTIME_COALESCE_MS = 16;

interface ThreadReactionsEntry {
  reactions: Record<string, MessageReactionBadge[]>;
  loaded: boolean;
  inflight: Promise<void> | null;
  refetchAgain: boolean;
  refetchTimer: ReturnType<typeof setTimeout> | null;
  listeners: Set<() => void>;
}

const threadCache = new Map<string, ThreadReactionsEntry>();
const toggleQueues = new Map<string, Promise<void>>();
const pendingToggleCounts = new Map<string, number>();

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
  }
  return entry;
}

function evictEntry(threadId: string, entry: ThreadReactionsEntry): void {
  if (entry.refetchTimer) {
    clearTimeout(entry.refetchTimer);
    entry.refetchTimer = null;
  }
  entry.refetchAgain = false;
  if (threadCache.get(threadId) === entry) {
    threadCache.delete(threadId);
  }
}

function notify(entry: ThreadReactionsEntry): void {
  for (const listener of entry.listeners) listener();
}

/** Reset the module-level thread reactions cache (used by tests). */
export function resetThreadReactionsCache(): void {
  for (const entry of threadCache.values()) {
    if (entry.refetchTimer) clearTimeout(entry.refetchTimer);
  }
  threadCache.clear();
  toggleQueues.clear();
  pendingToggleCounts.clear();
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

/** Handle an incoming `message-reactions` realtime payload for any mounted thread. */
export function onMessageReactionsEvent(
  payload: unknown,
  listRpc: ListReactionsRpc,
): void {
  const event = payload as MessageReactionsChangedEvent | null | undefined;
  if (event?.threadId) {
    scheduleThreadRefresh(event.threadId, listRpc);
    return;
  }
  for (const threadId of threadCache.keys()) {
    scheduleThreadRefresh(threadId, listRpc);
  }
}

/** Single app-wide realtime bridge for message reaction updates (1 listener total). */
export function MessageReactionsRealtimeBridge() {
  const call = useCall();
  const listRpc = useCallback<ListReactionsRpc>(
    (id) => call("reactions.list", { threadId: id }),
    [call],
  );
  useRealtime(MESSAGE_REACTIONS_CHANNEL, (payload) => {
    onMessageReactionsEvent(payload, listRpc);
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
          evictEntry(threadId, entry);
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
  const [query, setQuery] = useState("");
  const [activeCategory, setActiveCategory] = useState<EmojiCategoryId>("smileys");
  const [recentEmojis, setRecentEmojis] = useState<string[]>(() => readRecentEmojis());
  const searchInputRef = useRef<HTMLInputElement>(null);
  const outsideDismissRef = useRef(false);

  useEffect(() => {
    if (open) {
      setRecentEmojis(readRecentEmojis());
      searchInputRef.current?.focus();
    }
  }, [open]);

  const quickEmojis = useMemo(
    () => buildQuickReactionEmojis(QUICK_REACTION_EMOJIS, recentEmojis),
    [recentEmojis],
  );

  const trimmedQuery = query.trim();
  const isSearching = trimmedQuery.length > 0;
  const visibleEmojis = useMemo(
    () => (isSearching ? searchEmojis(trimmedQuery) : emojisForCategory(activeCategory)),
    [activeCategory, isSearching, trimmedQuery],
  );
  const canReactWithRaw = isSearching && visibleEmojis.length === 0 && isLikelyRawEmoji(trimmedQuery);

  const pick = (emoji: string) => {
    const trimmed = emoji.trim();
    if (!trimmed) return;
    setRecentEmojis(recordRecentEmoji(trimmed));
    outsideDismissRef.current = false;
    onClose(true);
    setQuery("");
    onSelect(trimmed);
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
                onClick={() => pick(emoji)}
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
              if (visibleEmojis.length > 0) {
                pick(visibleEmojis[0]!.emoji);
              } else if (canReactWithRaw) {
                pick(trimmedQuery);
              }
            }}
            placeholder="Search emoji…"
            aria-label="Search emoji"
            data-studio-emoji-search=""
            maxLength={32}
            className="h-7 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
        </div>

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
                    onClick={() => pick(entry.emoji)}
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
              onClick={() => pick(trimmedQuery)}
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

  return (
    <div
      data-studio-message-reactions=""
      className={cn(
        "inline-flex flex-wrap items-center gap-1",
        isUser ? "justify-end" : "justify-start",
      )}
      role="group"
      aria-label="Message reactions"
    >
      {reactions.map((badge) => (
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
            "inline-flex h-5 cursor-pointer items-center gap-1 rounded-full border px-1.5 text-xs leading-none transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            badge.userReacted
              ? "border-primary/40 bg-primary/10 text-foreground hover:bg-primary/15"
              : "border-border/70 bg-background/90 text-muted-foreground hover:bg-muted hover:text-foreground",
          )}
        >
          <span aria-hidden="true" className="text-[12px] leading-none">
            {badge.emoji}
          </span>
          {badge.count > 1 ? (
            <span className="tabular-nums text-[11px] font-medium">{badge.count}</span>
          ) : null}
        </button>
      ))}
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

/** Hover action-row trigger so the user can add the first reaction to any message in 1 click. */
export function MessageReactionAction({ message }: ExperimentalMessageMetadataProps) {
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
