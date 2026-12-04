// Ask v1's window state, outside React: which ask Home's item pane shows,
// and the sidebar field ⌘J focuses. A ⌘J while the sidebar is folded (or
// the field not yet mounted) waits here until the field mounts.
import { useSyncExternalStore } from "react";

type Listener = () => void;

function store<T>(initial: T) {
  let value = initial;
  const listeners = new Set<Listener>();
  return {
    get: () => value,
    set(next: T) { if (next === value) return; value = next; for (const listener of listeners) listener(); },
    subscribe(listener: Listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

const homeAsk = store<string | null>(null);

/** Home's item pane shows this ask (the field on Home, Home's Quick option). */
export function showHomeAsk(id: string): void { homeAsk.set(id); }
export function closeHomeAsk(): void { homeAsk.set(null); }
export function homeAskId(): string | null { return homeAsk.get(); }
export function useHomeAsk(): string | null { return useSyncExternalStore(homeAsk.subscribe, homeAsk.get, homeAsk.get); }

const justOpened = new Set<string>();

/** The user just opened ask `id` (the field, /btw, Home's Ask): its view takes the focus once, when it mounts. */
export function markAskOpened(id: string): void { justOpened.add(id); }
/** Whether ask `id`'s view should take the focus now; true once per open. A view mounted again (a tab switched back to, a remount) doesn't. */
export function takeAskOpened(id: string): boolean { return justOpened.delete(id); }

let field: { focus(): boolean } | null = null;
let focusWaiting = false;
let lapse: ReturnType<typeof setTimeout> | null = null;

function settleFocus(): void {
  focusWaiting = false;
  if (lapse) { clearTimeout(lapse); lapse = null; }
}

/** The sidebar field, while mounted. Takes a ⌘J that came before it. */
export function attachAskField(next: { focus(): boolean }): () => void {
  field = next;
  if (focusWaiting) { settleFocus(); queueMicrotask(() => next.focus()); }
  return () => { if (field === next) field = null; };
}

/** ⌘J: focuses the field; where it isn't on screen, unfolds the sidebar (`expand`) and focuses it once it mounts. */
export function focusAskField(expand: () => boolean): void {
  if (field?.focus()) { settleFocus(); return; }
  // A newer ⌘J restarts the wait: an older request's timer can't end it early.
  settleFocus();
  focusWaiting = true;
  expand();
  // Nothing mounts (no Bot sidebar in this window): the request lapses.
  lapse = setTimeout(() => { lapse = null; focusWaiting = false; }, 3_000);
  // The sidebar may already be open with the field re-rendering: try again once it settles.
  requestAnimationFrame(() => { if (focusWaiting && field?.focus()) settleFocus(); });
}

/** For tests. */
export function resetAskState(): void { homeAsk.set(null); field = null; justOpened.clear(); settleFocus(); }

/** For tests: whether a ⌘J waits for the field to mount. */
export function askFocusWaiting(): boolean { return focusWaiting; }
