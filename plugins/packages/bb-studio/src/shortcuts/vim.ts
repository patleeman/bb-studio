// Togglable Vim Normal/Insert mode for BB Studio (enabled via Studio Settings -> Vim mode or Cmd+K).
//
// Two modes, one spatial rule:
// - Insert mode: normal typing in composer / inputs. Esc drops into Normal mode.
// - Normal mode: zero-modifier navigation across 3 panes (Sidebar | Chat | Workbench)
//   with a crisp active-pane ring ([data-studio-vim-active="true"]) and tiny status pill.
import { useSyncExternalStore } from "react";
import {
  cycleWorkbenchTab,
  detectFocusZone,
  findChatScrollContainer,
  findWorkbenchContainer,
  focusChatBrowseElement,
  focusComposerElement,
  focusWorkbenchElement,
  getSidebarShortcutActions,
  toggleShortcutsModal,
} from "./state";

export type VimMode = "normal" | "insert";
export type VimPane = "sidebar" | "chat" | "workbench";

export interface VimState {
  enabled: boolean;
  mode: VimMode;
  pane: VimPane;
}

const INITIAL_STATE: VimState = { enabled: false, mode: "normal", pane: "chat" };
let state: VimState = INITIAL_STATE;
const listeners = new Set<() => void>();

function setState(next: Partial<VimState>): void {
  const merged: VimState = { ...state, ...next };
  if (merged.enabled === state.enabled && merged.mode === state.mode && merged.pane === state.pane) return;
  state = merged;
  syncActivePaneAttribute();
  for (const listener of listeners) listener();
}

export function getVimState(): VimState {
  return state;
}

export function useVimState(): VimState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    () => state,
    () => INITIAL_STATE,
  );
}

const ACTIVE_ATTR = "data-studio-vim-active";

function findPaneElement(pane: VimPane): HTMLElement | null {
  if (typeof document === "undefined") return null;
  if (pane === "sidebar") {
    return document.querySelector<HTMLElement>('[data-sidebar="sidebar"], [data-slot="sidebar"], [data-testid="bot-sidebar"]');
  }
  if (pane === "workbench") {
    return findWorkbenchContainer();
  }
  return document.querySelector<HTMLElement>('[data-thread-window], main');
}

function clearActivePaneAttributes(): void {
  if (typeof document === "undefined") return;
  for (const el of document.querySelectorAll<HTMLElement>(`[${ACTIVE_ATTR}]`)) {
    el.removeAttribute(ACTIVE_ATTR);
  }
}

function syncActivePaneAttribute(): void {
  clearActivePaneAttributes();
  if (!state.enabled || state.mode !== "normal") return;
  const el = findPaneElement(state.pane);
  if (el) el.setAttribute(ACTIVE_ATTR, "true");
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function hasOpenOverlay(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(
    document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-testid="shortcuts-modal"], [data-testid="thread-picker-modal"]'),
  );
}

function visibleSidebarItems(): HTMLElement[] {
  const nav = document.querySelector<HTMLElement>('[data-testid="bot-sidebar"]');
  if (!nav) return [];
  return Array.from(nav.querySelectorAll<HTMLElement>("[data-sidebar-nav-item]")).filter(
    (el) => el.offsetParent !== null && !el.hasAttribute("disabled"),
  );
}

function moveSidebarItem(delta: -1 | 1): boolean {
  const items = visibleSidebarItems();
  if (!items.length) return false;
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  let idx = active ? items.indexOf(active) : -1;
  if (idx < 0) idx = items.findIndex((el) => el.getAttribute("aria-current") === "page");
  const nextIdx = idx < 0 ? 0 : Math.max(0, Math.min(items.length - 1, idx + delta));
  const target = items[nextIdx];
  if (!target) return false;
  target.focus();
  target.scrollIntoView?.({ block: "nearest" });
  return true;
}

function selectWorkbenchTabByNumber(digit: number): boolean {
  const panel = findWorkbenchContainer();
  if (!panel) return false;
  const tabs = Array.from(panel.querySelectorAll<HTMLElement>('[role="tab"], [data-workbench-tab]')).filter((el) => el.offsetParent !== null);
  const target = tabs[digit - 1];
  if (!target) return false;
  target.click();
  return true;
}

function closeActiveWorkbenchTab(): boolean {
  const panel = findWorkbenchContainer();
  if (!panel) return false;
  const activeTab = panel.querySelector<HTMLElement>(
    '[role="tab"][aria-selected="true"], [role="tab"][data-state="active"], [data-workbench-tab][data-active="true"]',
  );
  const closeBtn = activeTab?.querySelector<HTMLElement>('button[aria-label*="Close" i], [data-testid*="close"]');
  if (closeBtn) {
    closeBtn.click();
    return true;
  }
  return false;
}

function scrollPane(pane: VimPane, amount: number | "top" | "bottom"): boolean {
  const scroller = pane === "workbench"
    ? (findWorkbenchContainer()?.querySelector<HTMLElement>('[data-radix-scroll-area-viewport], [data-scroll-area], .overflow-y-auto') ?? findWorkbenchContainer())
    : findChatScrollContainer();
  if (!scroller) return false;
  if (amount === "top") {
    scroller.scrollTo({ top: 0, behavior: "smooth" });
  } else if (amount === "bottom") {
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
  } else {
    scroller.scrollBy({ top: amount, behavior: "smooth" });
  }
  return true;
}

function activatePane(pane: VimPane): void {
  if (pane === "sidebar") {
    setState({ mode: "normal", pane: "sidebar" });
    getSidebarShortcutActions()?.focusSidebar();
  } else if (pane === "workbench") {
    if (!findWorkbenchContainer()) return;
    setState({ mode: "normal", pane: "workbench" });
    focusWorkbenchElement();
  } else {
    setState({ mode: "normal", pane: "chat" });
    focusChatBrowseElement();
  }
}

/** Installs global Vim Normal/Insert mode listeners. Call only while `vimMode` setting is true. */
export function installVimMode(): () => void {
  if (typeof window === "undefined") return () => {};
  const initialEditable = isEditableElement(document.activeElement);
  const initialZone = detectFocusZone(document.activeElement);
  setState({
    enabled: true,
    mode: initialEditable ? "insert" : "normal",
    pane: initialZone === "sidebar" ? "sidebar" : initialZone === "workbench" ? "workbench" : "chat",
  });

  let lastGAt = 0;

  const onFocusIn = (event: FocusEvent) => {
    if (hasOpenOverlay()) return;
    const target = event.target;
    if (isEditableElement(target)) {
      const zone = detectFocusZone(target);
      setState({
        mode: "insert",
        pane: zone === "workbench" ? "workbench" : zone === "sidebar" ? "sidebar" : "chat",
      });
    } else {
      const zone = detectFocusZone(target);
      setState({
        mode: "normal",
        pane: zone === "sidebar" ? "sidebar" : zone === "workbench" ? "workbench" : "chat",
      });
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    if (hasOpenOverlay()) return;

    const mod = event.metaKey || event.ctrlKey;
    const editable = isEditableElement(event.target);

    // Esc from Insert mode (or any input) -> Normal mode
    if (event.key === "Escape" && !mod && !event.altKey && !event.shiftKey) {
      if (state.mode === "insert" || editable) {
        event.preventDefault();
        event.stopPropagation();
        const zone = detectFocusZone(event.target);
        if (zone === "workbench") {
          activatePane("workbench");
        } else {
          activatePane("chat");
        }
        return;
      }
      // In Normal mode on Sidebar/Workbench, Esc returns to Chat
      if (state.pane !== "chat") {
        event.preventDefault();
        activatePane("chat");
      }
      return;
    }

    // Never intercept typing while in Insert mode or with Cmd/Ctrl/Alt modifiers
    if (state.mode === "insert" || editable || mod || event.altKey) return;

    const key = event.key;

    // Horizontal pane movement: h / l
    if (key === "h" && !event.shiftKey) {
      if (state.pane === "workbench") { activatePane("chat"); event.preventDefault(); return; }
      if (state.pane === "chat") { activatePane("sidebar"); event.preventDefault(); return; }
      return;
    }
    if (key === "l" && !event.shiftKey) {
      if (state.pane === "sidebar") { activatePane("chat"); event.preventDefault(); return; }
      if (state.pane === "chat" && findWorkbenchContainer()) { activatePane("workbench"); event.preventDefault(); return; }
      return;
    }

    // Insert mode entry: i -> focus Chat composer
    if (key === "i" && !event.shiftKey) {
      if (focusComposerElement()) {
        setState({ mode: "insert", pane: "chat" });
        event.preventDefault();
      }
      return;
    }

    // Enter -> context-aware open / insert
    if (key === "Enter" && !event.shiftKey) {
      if (state.pane === "sidebar") {
        const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        if (active?.hasAttribute("data-sidebar-nav-item")) {
          active.click();
          setState({ mode: "normal", pane: "chat" });
          event.preventDefault();
        }
        return;
      }
      if (state.pane === "chat") {
        if (focusComposerElement()) {
          setState({ mode: "insert", pane: "chat" });
          event.preventDefault();
        }
        return;
      }
      if (state.pane === "workbench") {
        const panel = findWorkbenchContainer();
        const input = panel?.querySelector<HTMLElement>('[contenteditable="true"], textarea, input');
        if (input) {
          input.focus();
          setState({ mode: "insert", pane: "workbench" });
          event.preventDefault();
        }
        return;
      }
    }

    // Vertical navigation: j / k (and d / u half-page, G bottom, gg top)
    if (key === "j" || key === "k") {
      if (state.pane === "sidebar") {
        if (moveSidebarItem(key === "j" ? 1 : -1)) event.preventDefault();
        return;
      }
      if (scrollPane(state.pane, key === "j" ? 140 : -140)) event.preventDefault();
      return;
    }
    if ((key === "d" || key === "u") && state.pane !== "sidebar") {
      if (scrollPane(state.pane, key === "d" ? 420 : -420)) event.preventDefault();
      return;
    }
    if (key === "G" && state.pane !== "sidebar") {
      if (scrollPane(state.pane, "bottom")) event.preventDefault();
      return;
    }
    if (key === "g" && !event.shiftKey && state.pane !== "sidebar") {
      const now = Date.now();
      if (now - lastGAt < 500) {
        lastGAt = 0;
        if (scrollPane(state.pane, "top")) event.preventDefault();
      } else {
        lastGAt = now;
      }
      return;
    }

    // Workbench tab cycling: [ / ]
    if (key === "[" || key === "]") {
      if (cycleWorkbenchTab(key === "[" ? -1 : 1)) event.preventDefault();
      return;
    }

    // Context close/archive: x
    if (key === "x" && !event.shiftKey) {
      if (state.pane === "workbench") {
        if (closeActiveWorkbenchTab()) event.preventDefault();
        return;
      }
      if (state.pane === "sidebar") {
        const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const threadId = active?.dataset.threadId;
        if (threadId && active?.dataset.isMain === undefined) {
          getSidebarShortcutActions()?.archiveThread(threadId);
          event.preventDefault();
        }
        return;
      }
    }

    // Context 1-9: in Sidebar jump to thread 1-9, in Workbench select tab 1-9 (in Chat, NextDirective handles 1-9!)
    if (/^[1-9]$/.test(key) && !event.shiftKey) {
      const digit = Number(key);
      if (state.pane === "sidebar") {
        const items = visibleSidebarItems();
        const target = items[digit - 1];
        if (target) {
          target.click();
          event.preventDefault();
        }
        return;
      }
      if (state.pane === "workbench") {
        if (selectWorkbenchTabByNumber(digit)) event.preventDefault();
        return;
      }
    }

    // w -> toggle Workbench (dispatches Cmd+J / Ctrl+J)
    if (key === "w" && !event.shiftKey) {
      event.preventDefault();
      const isMac = typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", code: "KeyJ", metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true }));
      return;
    }

    // / -> Command Bar (Cmd+K)
    if (key === "/" && !event.shiftKey) {
      event.preventDefault();
      const isMac = typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true }));
      return;
    }

    // ? -> Shortcuts cheat sheet
    if (key === "?") {
      event.preventDefault();
      toggleShortcutsModal();
    }
  };

  window.addEventListener("focusin", onFocusIn, true);
  window.addEventListener("keydown", onKeyDown, true);
  return () => {
    window.removeEventListener("focusin", onFocusIn, true);
    window.removeEventListener("keydown", onKeyDown, true);
    setState({ enabled: false, mode: "normal", pane: "chat" });
    clearActivePaneAttributes();
  };
}
