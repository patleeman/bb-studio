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
  const [customEmoji, setCustomEmoji] = useState("");
  const outsideDismissRef = useRef(false);

  const pick = (emoji: string) => {
    const trimmed = emoji.trim();
    if (!trimmed) return;
    outsideDismissRef.current = false;
    onClose(true);
    setCustomEmoji("");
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
        className="w-auto p-1.5"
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
        <div className="flex items-center gap-1" role="group" aria-label="Quick reactions">
          {QUICK_REACTION_EMOJIS.map((emoji) => {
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
        <form
          className="mt-1.5 flex items-center gap-1 border-t border-border/60 pt-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            pick(customEmoji);
          }}
        >
          <input
            type="text"
            value={customEmoji}
            onChange={(event) => setCustomEmoji(event.target.value)}
            placeholder="Emoji"
            aria-label="Custom emoji"
            maxLength={32}
            className="h-6 w-24 rounded border border-border bg-background px-1.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
          <button
            type="submit"
            disabled={!customEmoji.trim()}
            className="inline-flex h-6 cursor-pointer items-center justify-center rounded border border-border bg-muted/60 px-2 text-xs text-foreground hover:bg-muted disabled:pointer-events-none disabled:opacity-40"
          >
            Add
          </button>
        </form>
      </PopoverContent>
    </Popover>
  );
}

const ADD_BUTTON_CLASS =
  "inline-flex size-6 cursor-pointer items-center justify-center rounded-full border border-transparent text-muted-foreground transition-colors hover:border-border/70 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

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
  const [pickerOpen, setPickerOpen] = useState(false);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);
  const activeEmojis = useMemo(
    () => new Set(reactions.filter((badge) => badge.userReacted).map((badge) => badge.emoji)),
    [reactions],
  );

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

  return (
    <div
      data-studio-message-reactions=""
      className={cn(
        "flex flex-wrap items-center gap-1 py-0.5",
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
            "inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border px-2 text-xs leading-none transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            badge.userReacted
              ? "border-primary/40 bg-primary/10 text-foreground hover:bg-primary/15"
              : "border-border/70 bg-background/90 text-muted-foreground hover:bg-muted hover:text-foreground",
          )}
        >
          <span aria-hidden="true" className="text-[13px] leading-none">
            {badge.emoji}
          </span>
          {badge.count > 1 ? (
            <span className="tabular-nums text-[11px] font-medium">{badge.count}</span>
          ) : null}
        </button>
      ))}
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
              aria-label="Add reaction"
              data-studio-reaction-add=""
              className={ADD_BUTTON_CLASS}
            >
              <Icon name="Plus" className="size-3" />
            </button>
          }
        />
      ) : (
        <button
          ref={addButtonRef}
          type="button"
          aria-label="Add reaction"
          aria-haspopup="dialog"
          aria-expanded={false}
          data-studio-reaction-add=""
          onClick={() => setPickerOpen(true)}
          className={ADD_BUTTON_CLASS}
        >
          <Icon name="Plus" className="size-3" />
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
