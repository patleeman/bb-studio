import { useSyncExternalStore } from "react";
import { isTextField } from "../kit/ui/typing-target";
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

const PAGE_EDITOR_SELECTOR =
  '.pages-editor [contenteditable="true"], .bn-editor[contenteditable="true"]';

/** True when `target` is inside a Studio Page BlockNote/ProseMirror editor. */
export function isPageEditorTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && Boolean(target.closest(PAGE_EDITOR_SELECTOR));
}

/** Finds a visible Studio Page BlockNote editor in either the main pane or the Workbench pane. */
export function findPageEditorElement(scope: "main" | "workbench" = "main"): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const workbench = findWorkbenchContainer();
  if (scope === "workbench") {
    if (!workbench) return null;
    for (const el of workbench.querySelectorAll<HTMLElement>(PAGE_EDITOR_SELECTOR)) {
      if (isElementVisible(el)) return el;
    }
    return null;
  }
  for (const el of document.querySelectorAll<HTMLElement>(PAGE_EDITOR_SELECTOR)) {
    if (workbench && (el === workbench || workbench.contains(el))) continue;
    if (isElementVisible(el)) return el;
  }
  return null;
}

/** Finds BB's thread composer (or New page composer) if mounted in the DOM. */
export function findComposerElement(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const candidates = document.querySelectorAll<HTMLElement>(
    '[data-testid="composer-field"], [data-promptbox-editor-content] [contenteditable="true"], [data-promptbox-shell] [contenteditable="true"], .ProseMirror[contenteditable="true"], [data-slot="composer"] [contenteditable="true"], [data-slot="composer"] textarea, [contenteditable="true"][role="textbox"]',
  );
  for (const el of candidates) {
    if (isPageEditorTarget(el)) continue;
    if (isElementVisible(el)) return el;
  }
  return null;
}

/** Focuses BB's thread composer (or New page composer) if mounted in the DOM. */
export function focusComposerElement(): boolean {
  const target = findComposerElement();
  if (!target) return false;
  target.focus();
  return true;
}

function isElementVisible(el: HTMLElement): boolean {
  if (el.closest('[hidden], [aria-hidden="true"], [inert], [data-state="closed"]')) {
    return false;
  }
  const style = typeof window !== "undefined" ? window.getComputedStyle(el) : null;
  if (style && (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")) return false;
  // In a real laid-out browser, a collapsed panel (e.g. react-resizable-panels collapsedSize=0)
  // still has offsetParent !== null, so check actual rendered box dimensions!
  const hasLayout = typeof document !== "undefined" && document.body.getBoundingClientRect().width > 0;
  if (hasLayout) {
    const rect = el.getBoundingClientRect();
    return rect.width >= 2 && rect.height >= 2;
  }
  // In layoutless test environments (happy-dom/jsdom), all rects are 0x0 — fall back to DOM/CSS visibility.
  return true;
}

/** Finds all visible Workbench panel containers (works in BOTH single-pane and multi-split desktop layouts). */
function findVisibleWorkbenchContainers(): HTMLElement[] {
  if (typeof document === "undefined") return [];
  const out: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();
  // 1. Real desktop single-pane AND multi-split panels:
  //    In ThreadSecondaryPanel.tsx, `[data-testid="thread-secondary-panel-top-chrome"]` sits inside a chrome-stack
  //    wrapper whose SIBLING is the panel content body — so `chrome.parentElement.parentElement` is the true pane
  //    container holding BOTH header + content (as long as it doesn't also wrap `[data-thread-window]`).
  for (const chrome of document.querySelectorAll<HTMLElement>('[data-testid="thread-secondary-panel-top-chrome"]')) {
    const headerWrap = chrome.parentElement;
    const paneWrap = headerWrap?.parentElement;
    const panel =
      paneWrap && paneWrap !== document.body && !paneWrap.querySelector("[data-thread-window]")
        ? paneWrap
        : headerWrap;
    if (panel && !seen.has(panel) && isElementVisible(panel)) {
      seen.add(panel);
      out.push(panel);
    }
  }
  // 2. Fallback / drawer / test selectors
  const fallbacks = document.querySelectorAll<HTMLElement>(
    '[data-sidebar-split-container], [data-testid="secondary-panel-shelf"], [data-slot="secondary-panel"], [data-secondary-panel], [data-workbench-panel]',
  );
  for (const el of fallbacks) {
    if (!seen.has(el) && isElementVisible(el)) {
      seen.add(el);
      out.push(el);
    }
  }
  return out;
}

/** Finds the active, visible Workbench container (preferring the split pane containing `preferEl` / `document.activeElement`). */
export function findWorkbenchContainer(preferEl?: EventTarget | null): HTMLElement | null {
  const panels = findVisibleWorkbenchContainers();
  if (!panels.length) return null;
  const focusEl =
    preferEl instanceof HTMLElement
      ? preferEl
      : (typeof document !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null);
  if (focusEl) {
    const containing = panels.find((p) => p === focusEl || p.contains(focusEl));
    if (containing) return containing;
  }
  return panels[0] ?? null;
}

/** Returns visible Workbench tab pills (real desktop `[data-tab-pill]` or fallback `[role="tab"]`). */
export function getWorkbenchTabButtons(panel: HTMLElement | null = findWorkbenchContainer()): Array<{ root: HTMLElement; button: HTMLElement; isActive: boolean }> {
  if (!panel) return [];
  const pills = Array.from(panel.querySelectorAll<HTMLElement>("[data-tab-pill]")).filter((el) => isElementVisible(el));
  if (pills.length > 0) {
    return pills.map((pill) => {
      const btn = pill.querySelector<HTMLElement>('button[aria-pressed], button:not([data-tab-pill-close])') ?? pill;
      const isActive = btn.getAttribute("aria-pressed") === "true" || pill.getAttribute("data-active") === "true";
      return { root: pill, button: btn, isActive };
    });
  }
  const fallback = Array.from(
    panel.querySelectorAll<HTMLElement>('[data-testid="secondary-panel-tab-strip"] [role="tab"], [role="tab"], [data-workbench-tab]'),
  ).filter((el) => isElementVisible(el));
  return fallback.map((el) => ({
    root: el,
    button: el,
    isActive: el.getAttribute("aria-selected") === "true" || el.getAttribute("data-state") === "active" || el.getAttribute("data-active") === "true",
  }));
}

/**
 * True when the Workbench panel has nothing open (no closable tabs, or only a blank New Tab page).
 * Pinned utility tabs like Info (`[data-testid="thread-info-tab"]`) do not count as an open tab.
 */
export function isWorkbenchEmpty(panel: HTMLElement | null = findWorkbenchContainer()): boolean {
  if (!panel) return true;
  const hasNewTabPage = Array.from(panel.querySelectorAll<HTMLElement>("[data-panel-new-tab-page]")).some((el) =>
    isElementVisible(el),
  );
  const pills = Array.from(panel.querySelectorAll<HTMLElement>("[data-tab-pill]")).filter((el) => isElementVisible(el));
  if (pills.length > 0) {
    const closablePills = pills.filter(
      (pill) =>
        !pill.closest('[data-testid="thread-info-tab"]') &&
        Boolean(pill.querySelector('[data-tab-pill-close], button[aria-label*="Close" i], [data-testid*="close"]')),
    );
    if (closablePills.length === 0) return true;
    if (closablePills.length === 1 && hasNewTabPage) return true;
    return false;
  }
  const fallbackTabs = Array.from(
    panel.querySelectorAll<HTMLElement>('[data-testid="secondary-panel-tab-strip"] [role="tab"], [role="tab"], [data-workbench-tab]'),
  ).filter((el) => isElementVisible(el));
  if (fallbackTabs.length === 0) return true;
  if (fallbackTabs.length === 1 && hasNewTabPage) return true;
  return false;
}

/** Moves keyboard focus into the Workbench panel container (non-editable, so Normal mode / Esc never traps focus in an input). */
export function focusWorkbenchElement(): boolean {
  const panel = findWorkbenchContainer();
  if (!panel) return false;
  const target =
    panel.querySelector<HTMLElement>('[data-radix-scroll-area-viewport], [data-scroll-area]') ??
    panel;
  if (!target.hasAttribute("tabindex")) {
    target.setAttribute("tabindex", "-1");
  }
  target.focus({ preventScroll: true });
  return true;
}

function isScrollableY(el: HTMLElement): boolean {
  if (
    el.tagName === "TEXTAREA" ||
    el.tagName === "INPUT" ||
    el.closest('[data-slot="composer"], [data-promptbox], [data-promptbox-shell], [data-promptbox-editor-scroll]')
  ) {
    return false;
  }
  if (el.scrollHeight <= el.clientHeight + 2) return false;
  const style = window.getComputedStyle(el);
  const oy = style.overflowY;
  return oy === "auto" || oy === "scroll" || oy === "overlay";
}

function findVisibleThreadWindow(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const windows = Array.from(document.querySelectorAll<HTMLElement>("[data-thread-window]")).filter((el) =>
    isElementVisible(el),
  );
  if (!windows.length) return null;
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  if (active) {
    const containing = windows.find((w) => w === active || w.contains(active));
    if (containing) return containing;
  }
  return windows[0] ?? null;
}

/** Finds the active Chat timeline scroll container so keyboard browse / Vim u/d/gg/G can scroll it reliably. */
export function findChatScrollContainer(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const threadWin = findVisibleThreadWindow();
  const root = threadWin ?? document.querySelector<HTMLElement>("main");
  if (!root) return null;

  const workbench = findWorkbenchContainer();

  // 0. Exact BB BottomAnchoredScrollBody viewport (`[data-page-scroll-viewport]`), skipping Workbench.
  const viewports = Array.from(root.querySelectorAll<HTMLElement>("[data-page-scroll-viewport]")).filter(
    (el) => (!workbench || (el !== workbench && !workbench.contains(el))) && isElementVisible(el),
  );
  const scrollableViewport = viewports.find((el) => isScrollableY(el));
  if (scrollableViewport) return scrollableViewport;

  // 1. Walk up from the timeline row list (exact element ScrollPositionKeeper attaches to) or any timeline row.
  const row = root.querySelector<HTMLElement>("[data-timeline-row-list], [data-timeline-row-id]");
  if (row) {
    let cur: HTMLElement | null = row.parentElement;
    while (cur && cur !== document.body) {
      if (isScrollableY(cur)) return cur;
      if (cur === root) break;
      cur = cur.parentElement;
    }
  }

  // 1b. If a full-screen Studio Page editor is mounted in the main pane, walk up from it for its scroll container.
  const pageEditor = findPageEditorElement("main");
  if (pageEditor) {
    let cur: HTMLElement | null = pageEditor.parentElement;
    while (cur && cur !== document.body) {
      if (isScrollableY(cur)) return cur;
      if (cur === root) break;
      cur = cur.parentElement;
    }
  }

  // 2. Scan descendants of root (skipping workbench and composer) for the largest scrollable container.
  let best: HTMLElement | null = null;
  let bestArea = 0;
  const candidates = [root, ...Array.from(root.querySelectorAll<HTMLElement>("div, section, ul"))];
  for (const el of candidates) {
    if (workbench && (el === workbench || workbench.contains(el))) continue;
    if (!isScrollableY(el)) continue;
    const area = el.clientWidth * el.clientHeight;
    if (area > bestArea) {
      best = el;
      bestArea = area;
    }
  }
  if (best) return best;

  // 3. Structural fallback (also used in jsdom/happy-dom where layout heights are 0).
  return (
    viewports[0] ??
    root.querySelector<HTMLElement>('[data-radix-scroll-area-viewport], [data-scroll-area], .overflow-y-auto, .overflow-auto') ??
    root
  );
}

/** Finds the active scrollable container inside the visible Workbench pane. */
export function findWorkbenchScrollContainer(): HTMLElement | null {
  const panel = findWorkbenchContainer();
  if (!panel) return null;
  const preferred = Array.from(
    panel.querySelectorAll<HTMLElement>('[data-page-scroll-viewport], [data-radix-scroll-area-viewport], [data-scroll-area]'),
  ).filter((el) => isElementVisible(el));
  const scrollablePref = preferred.find((el) => isScrollableY(el));
  if (scrollablePref) return scrollablePref;

  let best: HTMLElement | null = null;
  let bestArea = 0;
  for (const el of panel.querySelectorAll<HTMLElement>("div, section, pre, main")) {
    if (!isElementVisible(el) || !isScrollableY(el)) continue;
    const area = el.clientWidth * el.clientHeight;
    if (area > bestArea) {
      best = el;
      bestArea = area;
    }
  }
  if (best) return best;
  return preferred[0] ?? panel.querySelector<HTMLElement>(".overflow-y-auto, .overflow-auto") ?? panel;
}

/** Blurs the composer and puts focus into Chat browse mode (1–9 triggers ::next, ↑/↓/j/k scrolls, i/Enter types). */
export function focusChatBrowseElement(): boolean {
  if (typeof document === "undefined") return false;
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
  const scroller = findChatScrollContainer();
  if (!scroller) return false;
  if (!scroller.hasAttribute("tabindex")) scroller.setAttribute("tabindex", "-1");
  scroller.focus({ preventScroll: true });
  return true;
}

/** Cycles active Workbench tabs with ⌘⇧[ / ⌘⇧] by activating the adjacent tab in the panel tab strip. */
export function cycleWorkbenchTab(delta: -1 | 1): boolean {
  const tabs = getWorkbenchTabButtons();
  if (tabs.length < 2) return false;
  const current = tabs.findIndex((t) => t.isActive);
  const nextIdx = current < 0 ? 0 : (current + delta + tabs.length) % tabs.length;
  tabs[nextIdx]?.button.click();
  return true;
}

export type FocusZone = "sidebar" | "composer" | "chat" | "workbench";

export function detectFocusZone(target: EventTarget | null): FocusZone {
  const el = target instanceof HTMLElement ? target : (typeof document !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null);
  if (!el) return "chat";
  if (el.closest('[data-testid="bot-sidebar"], [data-sidebar="sidebar"], [data-slot="sidebar"]')) return "sidebar";
  if (
    el.closest('[data-sidebar-split-container], [data-testid="secondary-panel-shelf"], [data-slot="secondary-panel"], [data-secondary-panel], [data-workbench-panel], [data-testid="thread-secondary-panel-top-chrome"]') ||
    findVisibleWorkbenchContainers().some((panel) => panel === el || panel.contains(el))
  ) {
    return "workbench";
  }
  if (isPageEditorTarget(el)) return "chat";
  if (el.isContentEditable || el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.closest('[data-slot="composer"], [data-promptbox], [data-promptbox-shell]')) return "composer";
  return "chat";
}

/** Single shared overlay check for both 3-zone keyboard and Vim mode (ignores hidden/closed dialogs and hover tooltips). */
export function hasOpenOverlay(): boolean {
  if (typeof document === "undefined") return false;
  const nodes = document.querySelectorAll<HTMLElement>(
    '[role="dialog"], [role="alertdialog"], [role="menu"], [data-radix-popper-content-wrapper], [cmdk-root], [data-testid="shortcuts-modal"], [data-testid="thread-quick-pick"]',
  );
  for (const el of nodes) {
    // Never let a hover Tooltip inside a Radix popper freeze keyboard navigation!
    if (el.matches("[data-radix-popper-content-wrapper]") && el.querySelector('[role="tooltip"]')) {
      continue;
    }
    if (isElementVisible(el)) return true;
  }
  return false;
}

/** Always-on ⌘⇧[ / ⌘⇧] Workbench tab cycling (works whether Vim mode is on or off). */
export function installWorkbenchTabCycleShortcut(): () => void {
  if (typeof window === "undefined") return () => {};
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.shiftKey && !event.altKey && (event.key === "[" || event.key === "]" || event.code === "BracketLeft" || event.code === "BracketRight")) {
      const delta = (event.key === "[" || event.code === "BracketLeft") ? -1 : 1;
      if (cycleWorkbenchTab(delta)) {
        event.preventDefault();
      }
    }
  };
  window.addEventListener("keydown", onKeyDown);
  return () => window.removeEventListener("keydown", onKeyDown);
}

/**
 * Installs the 3-zone keyboard controller (Sidebar ↔ Chat ↔ Workbench + Esc-to-browse).
 * Mounted only when Vim mode is OFF so there is never a competing keyboard controller.
 */
export function installThreeZoneKeyboard(): () => void {
  if (typeof window === "undefined") return () => {};
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    const mod = event.metaKey || event.ctrlKey;

    if (hasOpenOverlay()) return;

    const target = event.target instanceof HTMLElement ? event.target : null;
    const isEditable = isTextField(target);
    const zone = detectFocusZone(target);

    // Esc steps out one level: Composer → Chat browse, Workbench → Chat browse, Sidebar → Composer
    if (event.key === "Escape" && !mod && !event.altKey && !event.shiftKey) {
      if (zone === "composer") {
        if (focusChatBrowseElement()) {
          event.preventDefault();
          return;
        }
      } else if (zone === "workbench") {
        if (focusChatBrowseElement()) {
          event.preventDefault();
          return;
        }
      }
      return;
    }

    // ⌥← / ⌥→ hops focus Sidebar ↔ Chat ↔ Workbench (only when not editing text so word-jump stays intact)
    if (event.altKey && !mod && !event.shiftKey && !isEditable && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      if (event.key === "ArrowLeft") {
        if (zone === "workbench") { focusChatBrowseElement(); event.preventDefault(); return; }
        if (zone === "chat") { getSidebarShortcutActions()?.focusSidebar(); event.preventDefault(); return; }
      } else {
        if (zone === "sidebar") { focusChatBrowseElement(); event.preventDefault(); return; }
        if (zone === "chat") { if (focusWorkbenchElement()) { event.preventDefault(); return; } }
      }
    }

    // Chat browse mode (unfocused composer): i / Enter jumps back to typing; j/k or ↑/↓ scrolls timeline
    if (zone === "chat" && !isEditable && !mod && !event.altKey) {
      if ((event.key === "i" && !event.shiftKey) || (event.key === "Enter" && !event.shiftKey && !target?.closest('button, a[href], [role="button"], summary'))) {
        if (focusComposerElement()) {
          event.preventDefault();
          return;
        }
      }
      if (event.key === "j" || event.key === "k" || event.key === "ArrowDown" || event.key === "ArrowUp") {
        const scroller = findChatScrollContainer();
        if (scroller) {
          const step = event.key === "j" || event.key === "ArrowDown" ? 120 : -120;
          scroller.scrollBy({ top: step, behavior: "smooth" });
          event.preventDefault();
        }
      }
    }
  };

  window.addEventListener("keydown", onKeyDown);
  return () => window.removeEventListener("keydown", onKeyDown);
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
