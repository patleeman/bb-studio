import { useSyncExternalStore } from "react";
import type { SpacePage } from "../ui/conversations/SpaceHeader";

type Listener = () => void;

function createStore<T>(initial: T) {
  let value = initial;
  const listeners = new Set<Listener>();
  return {
    get: () => value,
    set(next: T) {
      if (Object.is(value, next)) return;
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

const shortcutsOpen = createStore(false);
export const openShortcutsModal = () => shortcutsOpen.set(true);
export const closeShortcutsModal = () => shortcutsOpen.set(false);
export const toggleShortcutsModal = () => shortcutsOpen.set(!shortcutsOpen.get());
export const useShortcutsModalOpen = () => useSyncExternalStore(shortcutsOpen.subscribe, shortcutsOpen.get, shortcutsOpen.get);

export interface ThreadPickerState {
  mode: "move" | "nest";
  threadId: string;
}

const threadPicker = createStore<ThreadPickerState | null>(null);
export const openThreadPicker = (state: ThreadPickerState) => threadPicker.set(state);
export const closeThreadPicker = () => threadPicker.set(null);
export const useThreadPicker = () => useSyncExternalStore(threadPicker.subscribe, threadPicker.get, threadPicker.get);

export interface SidebarShortcutActions {
  focusSidebar(): void;
  stepThread(delta: -1 | 1): void;
  openPage(page: SpacePage): void;
  activeThreadId(): string | null;
  archiveThread(threadId: string): void;
}

let sidebarActions: SidebarShortcutActions | null = null;
export function setSidebarShortcutActions(actions: SidebarShortcutActions | null): void {
  sidebarActions = actions;
}
export function getSidebarShortcutActions(): SidebarShortcutActions | null {
  return sidebarActions;
}

/** Focuses BB's thread composer (or New page composer) if mounted in the DOM. */
export function focusComposerElement(): boolean {
  if (typeof document === "undefined") return false;
  const target = document.querySelector<HTMLElement>(
    '[data-testid="composer-field"], [data-slot="composer"] [contenteditable="true"], [data-slot="composer"] textarea, [contenteditable="true"][role="textbox"]',
  );
  if (!target) return false;
  target.focus();
  return true;
}

/** For tests. */
export function resetShortcutsState(): void {
  shortcutsOpen.set(false);
  threadPicker.set(null);
  sidebarActions = null;
}
