// Ask's window state, outside React: which Instant chat Home's item pane
// shows, and which chat view takes the focus when it mounts.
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

/** Home's item pane shows this ask (Home's Instant option). */
export function showHomeAsk(id: string): void { homeAsk.set(id); }
export function closeHomeAsk(): void { homeAsk.set(null); }
export function homeAskId(): string | null { return homeAsk.get(); }
export function useHomeAsk(): string | null { return useSyncExternalStore(homeAsk.subscribe, homeAsk.get, homeAsk.get); }

const justOpened = new Set<string>();

/** The user just opened ask `id` (/btw, Home's Ask): its view takes the focus once, when it mounts. */
export function markAskOpened(id: string): void { justOpened.add(id); }
/** Whether ask `id`'s view should take the focus now; true once per open. A view mounted again (a tab switched back to, a remount) doesn't. */
export function takeAskOpened(id: string): boolean { return justOpened.delete(id); }

/** For tests. */
export function resetAskState(): void { homeAsk.set(null); justOpened.clear(); }

