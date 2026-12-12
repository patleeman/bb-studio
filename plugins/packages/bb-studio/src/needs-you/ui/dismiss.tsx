// The desktop's way to clear a conversation's "Needs you" without replying:
// Mark handled, on the sidebar row (a check on its "Needs you" line on hover,
// and its right-click menu / header ··· menu via BB's thread menu:
// `markHandledAction`).
// Calls the user's RPC (`needsYou.handled`, src/needs-you/marks.ts). The row
// clears at once: the conversation is hidden here for a few seconds while the
// server clears its marks and the views (the sidebar, the Bot's dot, the badge)
// read it again.
import type { PluginThreadActionRegistration } from "@get-bb/plugin-sdk/app";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { errorMessage } from "../../kit/format";
import { useCall, useLive } from "../../ui/live";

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
}

/** Mark handled: hidden here at once, shown again if the server refuses. */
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
    };
  }, [call]);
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
