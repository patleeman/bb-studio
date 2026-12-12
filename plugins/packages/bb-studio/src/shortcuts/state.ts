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

/** Matches stock BB's SHORTCUT_HINT_HOLD_DELAY_MS so Studio's hold-⌘/⌃ badges appear in lockstep with BB's. */
export const MODIFIER_HOLD_DELAY_MS = 700;
const modifierHeld = createStore(false);
let modifierHoldTimer: ReturnType<typeof setTimeout> | null = null;
let modifierListenersActive = 0;

function clearModifierHold() {
  if (modifierHoldTimer !== null) {
    clearTimeout(modifierHoldTimer);
    modifierHoldTimer = null;
  }
  modifierHeld.set(false);
}

function onModifierKeyDown(event: KeyboardEvent) {
  if (event.key === "Meta" || event.key === "Control") {
    if (modifierHeld.get() || modifierHoldTimer !== null) return;
    modifierHoldTimer = setTimeout(() => {
      modifierHoldTimer = null;
      modifierHeld.set(true);
    }, MODIFIER_HOLD_DELAY_MS);
    return;
  }
  // Pressing a non-modifier key (executing a chord) cancels pending hold hints cleanly.
  if (event.key !== "Shift" && event.key !== "Alt") {
    clearModifierHold();
  }
}

function onModifierKeyUp(event: KeyboardEvent) {
  if (!event.metaKey && !event.ctrlKey) {
    clearModifierHold();
  }
}

function attachModifierListeners() {
  if (typeof window === "undefined") return;
  if (modifierListenersActive++ > 0) return;
  window.addEventListener("keydown", onModifierKeyDown, true);
  window.addEventListener("keyup", onModifierKeyUp, true);
  window.addEventListener("blur", clearModifierHold);
  document.addEventListener("visibilitychange", clearModifierHold);
}

function detachModifierListeners() {
  if (typeof window === "undefined") return;
  if (--modifierListenersActive > 0) return;
  modifierListenersActive = 0;
  window.removeEventListener("keydown", onModifierKeyDown, true);
  window.removeEventListener("keyup", onModifierKeyUp, true);
  window.removeEventListener("blur", clearModifierHold);
  document.removeEventListener("visibilitychange", clearModifierHold);
  clearModifierHold();
}

function subscribeModifierHeld(listener: Listener): () => void {
  attachModifierListeners();
  const unsub = modifierHeld.subscribe(listener);
  return () => {
    unsub();
    detachModifierListeners();
  };
}

/** True while ⌘ or ⌃ has been held for 700ms (mirrors stock BB's hold-modifier shortcut hints). */
export function useModifierHeld(): boolean {
  return useSyncExternalStore(subscribeModifierHeld, modifierHeld.get, () => false);
}

/** For tests. */
export function resetShortcutsState(): void {
  shortcutsOpen.set(false);
  threadPicker.set(null);
  sidebarActions = null;
  clearModifierHold();
}
