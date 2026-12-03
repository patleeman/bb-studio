// The desktop's way to clear a conversation's "Needs you" without replying:
// Mark handled and Snooze (1 hour, until tomorrow), on
// - the sidebar row: a check on its "Needs you" line on hover, and its
//   right-click menu (BB's thread menu: `markHandledAction`, `snoozeAction`);
// - the thread header: a "Needs you: <reason>" chip after the title whose
//   small menu has the same three (`NeedsYouChip`, in Studio's header
//   decoration, src/ui/conversations/ReadOnlyComposer.tsx).
// Both call the user's RPCs (needsYou.handled, needsYou.snooze;
// src/needs-you/marks.ts). The row and the chip go at once: the conversation
// is hidden here for a few seconds while the server clears its marks and the
// views (the sidebar, the Bot's dot, the badge) read it again.
import type { PluginThreadActionRegistration } from "@get-bb/plugin-sdk/app";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, Icon } from "../../kit/app/index";
import { errorMessage } from "../../kit/format";
import { useCall, useLive } from "../../ui/live";

export type SnoozeChoice = "hour" | "tomorrow";
export const SNOOZE_CHOICES: readonly { id: SnoozeChoice; label: string }[] = [
  { id: "hour", label: "1 hour" },
  { id: "tomorrow", label: "Until tomorrow" },
];
/** When a snooze ends: in an hour, or tomorrow at 9 AM local time. */
export function snoozeUntil(choice: SnoozeChoice, now: number): number {
  if (choice === "hour") return now + 60 * 60_000;
  const at = new Date(now);
  at.setDate(at.getDate() + 1);
  at.setHours(9, 0, 0, 0);
  return at.getTime();
}

// ---- Hidden at once ------------------------------------------------------------

/** How long a cleared conversation stays hidden here: the server's views have read it again well before. */
export const HIDE_MS = 15_000;
const hidden = new Map<string, number>();
const listeners = new Set<() => void>();
let version = 0;
const emit = () => { version += 1; for (const listener of listeners) listener(); };

export function hideNeedsYou(threadId: string, now = Date.now()): void {
  hidden.set(threadId, now + HIDE_MS);
  emit();
  setTimeout(() => { if ((hidden.get(threadId) ?? 0) <= Date.now()) { hidden.delete(threadId); emit(); } }, HIDE_MS + 50);
}
export function showNeedsYou(threadId: string): void {
  if (hidden.delete(threadId)) emit();
}
export function needsYouHidden(threadId: string, now = Date.now()): boolean {
  return (hidden.get(threadId) ?? 0) > now;
}
/** For tests. */
export function resetNeedsYouHidden(): void { hidden.clear(); emit(); }

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
/** Whether a conversation was just cleared here; re-renders when that changes. */
export function useNeedsYouHidden(): (threadId: string) => boolean {
  const at = useSyncExternalStore(subscribe, () => version, () => version);
  return useCallback((threadId: string) => needsYouHidden(threadId), [at]); // eslint-disable-line react-hooks/exhaustive-deps
}

// ---- The actions ---------------------------------------------------------------

export interface NeedsYouActions {
  handled(threadId: string): Promise<void>;
  snooze(threadId: string, choice: SnoozeChoice): Promise<void>;
}

/** Mark handled and Snooze: hidden here at once, shown again if the server refuses. */
export function useNeedsYouActions(): NeedsYouActions {
  const call = useCall();
  return useMemo(() => {
    const run = async (threadId: string, send: () => Promise<{ ok: boolean }>, failed: string) => {
      hideNeedsYou(threadId);
      try {
        // Not ok: nothing there needs the user any more; the views say what is.
        if (!(await send()).ok) showNeedsYou(threadId);
      } catch (error) {
        showNeedsYou(threadId);
        toast.error(errorMessage(error) || failed);
      }
    };
    return {
      handled: (threadId) => run(threadId, () => call("needsYou.handled", { threadId }), "Couldn't mark it handled."),
      snooze: (threadId, choice) => run(threadId, () => call("needsYou.snooze", { threadId, until: snoozeUntil(choice, Date.now()) }), "Couldn't snooze it."),
    };
  }, [call]);
}

// ---- The thread header's chip ---------------------------------------------------

/** "Needs you: <reason>" after a conversation's title, with Mark handled and Snooze in its menu. */
export function NeedsYouChip({ threadId, reason }: { threadId: string; reason: string }) {
  const actions = useNeedsYouActions();
  const isHidden = useNeedsYouHidden();
  if (isHidden(threadId)) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" data-testid="needs-you-chip" title={`Needs you: ${reason}`}
          className="inline-flex h-5 min-w-0 max-w-[min(24rem,40vw)] shrink items-center gap-1.5 rounded-full bg-warning/15 px-2 text-xs font-medium text-warning outline-none hover:bg-warning/25 focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-warning/25">
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
          <span className="min-w-0 truncate">Needs you: {reason}</span>
          <Icon name="ChevronDown" className="size-3 shrink-0" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-44">
        <DropdownMenuItem data-testid="needs-you-handled" onSelect={() => void actions.handled(threadId)}>
          <Icon name="Check" className="size-3.5" aria-hidden />Mark handled
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {SNOOZE_CHOICES.map((choice) => (
          <DropdownMenuItem key={choice.id} data-testid={`needs-you-snooze-${choice.id}`} onSelect={() => void actions.snooze(threadId, choice.id)}>
            <Icon name="Clock" className="size-3.5" aria-hidden />Snooze {choice.id === "hour" ? "1 hour" : "until tomorrow"}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ---- BB's thread menus (the sidebar row's right-click, the header's ···) -------

/** Studio's Needs you rows sit with BB's state actions (Mark read, Pin). */
const MENU_GROUP = "1_state";

export interface NeedsYouMenuData {
  needs: ReadonlyMap<string, string>;
  isHidden(threadId: string): boolean;
  actions: NeedsYouActions;
}

/** Which of the threads the menus show need the user, and why (needsYou.of), with the actions. */
function useNeedsYouMenuData({ threadIds }: { threadIds: readonly string[] }): NeedsYouMenuData {
  const ids = useMemo(() => [...threadIds].slice(0, 100), [threadIds]);
  const live = useLive("needsYou.of", { threadIds: ids }, { enabled: ids.length > 0, pollMs: 60_000 });
  const needs = useMemo(() => new Map((live.data?.threads ?? []).map((each) => [each.threadId, each.reason])), [live.data]);
  return { needs, isHidden: useNeedsYouHidden(), actions: useNeedsYouActions() };
}

export const markHandledAction: PluginThreadActionRegistration<NeedsYouMenuData> = {
  id: "needs-you-handled",
  title: "Mark handled",
  icon: "Check",
  group: MENU_GROUP,
  order: 0,
  useData: useNeedsYouMenuData,
  item: ({ thread, data }) => {
    const reason = data.needs.get(thread.id);
    if (!reason || data.isHidden(thread.id)) return null;
    return { label: "Mark handled", detail: `Needs you: ${reason}`, icon: "Check", run: () => data.actions.handled(thread.id) };
  },
};

export const snoozeAction: PluginThreadActionRegistration<NeedsYouMenuData> = {
  id: "needs-you-snooze",
  title: "Snooze",
  icon: "Clock",
  group: MENU_GROUP,
  order: 1,
  useData: useNeedsYouMenuData,
  item: ({ thread, data }) => {
    if (!data.needs.get(thread.id) || data.isHidden(thread.id)) return null;
    return {
      label: "Snooze",
      icon: "Clock",
      choices: { items: SNOOZE_CHOICES.map((choice) => ({ id: choice.id, label: choice.label })) },
      run: ({ value }) => (value === "hour" || value === "tomorrow" ? data.actions.snooze(thread.id, value) : undefined),
    };
  },
};
