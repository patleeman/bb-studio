// Togglable LazyVim-style modal navigation for BB Studio (enabled via Studio Settings -> Vim mode or Cmd+K).
//
// - Universal pane switching from ANY mode (Normal, Insert, Visual): Ctrl+ArrowLeft/Right or Ctrl+h/l
//   hops cleanly across Sidebar | Chat | Workbench (and dims inactive panes cleanly like LazyVim).
// - Per-pane Normal / Insert / Visual / V-Line modes:
//   - Chat: full Vim Normal & Visual (v/V) editing in the composer (motions, operators, q/> quote, ` code,
//     * bold, e quick-emoji), plus seamless transcript scrolling (u/d/j/k/gg/G) & 1-9 ::next actions.
//   - Sidebar: j/k threads, Enter open, 1-9 jump, x archive.
//   - Workbench: H/L or [/] tabs, 1-9 tab jump, t new tab, x close tab, j/k/u/d/gg/G scroll, i/Enter interact.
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
import { handleEditorVimKey, insertEmojiAtComposerSelection, resetEditorVimPending } from "./vim-editor";

export type VimMode = "normal" | "insert" | "visual" | "visual-line";
export type VimPane = "sidebar" | "chat" | "workbench";

export interface VimState {
  enabled: boolean;
  mode: VimMode;
  pane: VimPane;
  /** True when the caret is inside the Chat composer in Normal/Visual mode. */
  inComposer: boolean;
  /** Quick-emoji bar open from Visual mode `e`. */
  emojiPickerOpen: boolean;
}

export const VIM_QUICK_EMOJIS = ["👍", "👎", "❤️", "🔥", "😂", "🎉", "🤔", "👀", "✅", "🚀"] as const;

const INITIAL_STATE: VimState = { enabled: false, mode: "normal", pane: "chat", inComposer: false, emojiPickerOpen: false };
let state: VimState = INITIAL_STATE;
const listeners = new Set<() => void>();

function setState(next: Partial<VimState>): void {
  const merged: VimState = { ...state, ...next };
  if (
    merged.enabled === state.enabled &&
    merged.mode === state.mode &&
    merged.pane === state.pane &&
    merged.inComposer === state.inComposer &&
    merged.emojiPickerOpen === state.emojiPickerOpen
  ) {
    return;
  }
  state = merged;
  syncPaneVisuals();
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

export function pickVimQuickEmoji(emoji: string): void {
  const composer = findComposerElement();
  if (composer) {
    composer.focus();
    insertEmojiAtComposerSelection(composer, emoji);
  }
  setState({ emojiPickerOpen: false, mode: "normal" });
}

export function closeVimEmojiPicker(): void {
  setState({ emojiPickerOpen: false });
}

const ACTIVE_ATTR = "data-studio-vim-active";
const DIM_ATTR = "data-studio-vim-dim";

function findComposerElement(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  return document.querySelector<HTMLElement>(
    '[data-testid="composer-field"], [data-slot="composer"] [contenteditable="true"], [data-slot="composer"] textarea, [contenteditable="true"][role="textbox"]',
  );
}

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

function clearPaneVisuals(): void {
  if (typeof document === "undefined") return;
  for (const el of document.querySelectorAll<HTMLElement>(`[${ACTIVE_ATTR}], [${DIM_ATTR}]`)) {
    el.removeAttribute(ACTIVE_ATTR);
    el.removeAttribute(DIM_ATTR);
  }
}

function syncPaneVisuals(): void {
  clearPaneVisuals();
  if (!state.enabled) return;
  const panes: VimPane[] = ["sidebar", "chat", "workbench"];
  for (const p of panes) {
    const el = findPaneElement(p);
    if (!el) continue;
    if (p === state.pane) {
      el.setAttribute(ACTIVE_ATTR, "true");
    } else {
      el.setAttribute(DIM_ATTR, "true");
    }
  }
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function isComposerTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const composer = findComposerElement();
  return !!composer && (target === composer || composer.contains(target));
}

/** Only block Vim for true modal overlays (NOT inline New Tab [role="listbox"]). */
function hasOpenModalOverlay(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(
    document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [data-testid="shortcuts-modal"], [data-testid="thread-picker-modal"]'),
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
  const tabs = Array.from(panel.querySelectorAll<HTMLElement>('[data-testid="secondary-panel-tab-strip"] [role="tab"], [role="tab"], [data-workbench-tab]')).filter((el) => el.offsetParent !== null);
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
  resetEditorVimPending();
  if (pane === "sidebar") {
    setState({ mode: "normal", pane: "sidebar", inComposer: false, emojiPickerOpen: false });
    getSidebarShortcutActions()?.focusSidebar();
  } else if (pane === "workbench") {
    if (!findWorkbenchContainer()) return;
    setState({ mode: "normal", pane: "workbench", inComposer: false, emojiPickerOpen: false });
    focusWorkbenchElement();
  } else {
    setState({ mode: "normal", pane: "chat", inComposer: false, emojiPickerOpen: false });
    focusChatBrowseElement();
  }
}

function dispatchHostChord(key: string, code: string): void {
  const isMac = typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent);
  window.dispatchEvent(new KeyboardEvent("keydown", { key, code, metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true }));
}

/** Installs global LazyVim-style Normal/Insert/Visual mode listeners. Call only while `vimMode` is true. */
export function installVimMode(): () => void {
  if (typeof window === "undefined") return () => {};
  const initialEditable = isEditableElement(document.activeElement);
  const initialZone = detectFocusZone(document.activeElement);
  setState({
    enabled: true,
    mode: initialEditable ? "insert" : "normal",
    pane: initialZone === "sidebar" ? "sidebar" : initialZone === "workbench" ? "workbench" : "chat",
    inComposer: isComposerTarget(document.activeElement),
    emojiPickerOpen: false,
  });

  let lastGAt = 0;

  const onFocusIn = (event: FocusEvent) => {
    if (hasOpenModalOverlay()) return;
    const target = event.target;
    const zone = detectFocusZone(target);
    const pane: VimPane = zone === "sidebar" ? "sidebar" : zone === "workbench" ? "workbench" : "chat";
    const inComp = isComposerTarget(target);
    if (isEditableElement(target)) {
      // If we intentionally stayed in composer Normal/Visual mode, preserve it.
      if (inComp && (state.mode === "normal" || state.mode === "visual" || state.mode === "visual-line") && state.inComposer) {
        setState({ pane: "chat", inComposer: true });
      } else {
        setState({ mode: "insert", pane, inComposer: inComp });
      }
    } else {
      setState({ mode: "normal", pane, inComposer: false });
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    if (hasOpenModalOverlay()) return;

    // Quick-emoji bar (opened by `e` in Visual mode)
    if (state.emojiPickerOpen) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setState({ emojiPickerOpen: false });
        return;
      }
      if (/^[0-9]$/.test(event.key)) {
        const idx = event.key === "0" ? 9 : Number(event.key) - 1;
        const emoji = VIM_QUICK_EMOJIS[idx];
        if (emoji) {
          event.preventDefault();
          event.stopPropagation();
          pickVimQuickEmoji(emoji);
        }
        return;
      }
      return;
    }

    // Universal LazyVim pane hopping from ANY mode (Normal, Insert, Visual):
    // Ctrl+ArrowLeft/Right or Ctrl+h/l
    if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      if (event.key === "ArrowLeft" || event.key === "h") {
        if (state.pane === "workbench") { activatePane("chat"); event.preventDefault(); event.stopPropagation(); return; }
        if (state.pane === "chat") { activatePane("sidebar"); event.preventDefault(); event.stopPropagation(); return; }
        return;
      }
      if (event.key === "ArrowRight" || event.key === "l") {
        if (state.pane === "sidebar") { activatePane("chat"); event.preventDefault(); event.stopPropagation(); return; }
        if (state.pane === "chat" && findWorkbenchContainer()) { activatePane("workbench"); event.preventDefault(); event.stopPropagation(); return; }
        return;
      }
    }

    const mod = event.metaKey || event.ctrlKey;
    const editable = isEditableElement(event.target);
    const inComp = isComposerTarget(event.target);

    // Esc handling:
    // 1. Visual/V-Line -> Composer Normal
    // 2. Insert in Composer -> Composer Normal (keeps cursor in place!)
    // 3. Insert in Workbench/other input (including New Tab!) -> Normal on that pane (blurs input!)
    // 4. Composer Normal -> Chat transcript Normal (blurs composer so 1-9 / u / d work)
    // 5. Sidebar/Workbench Normal -> Chat Normal
    if (event.key === "Escape" && !mod && !event.altKey && !event.shiftKey) {
      resetEditorVimPending();
      if (state.mode === "visual" || state.mode === "visual-line") {
        event.preventDefault();
        event.stopPropagation();
        if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) {
          const p = event.target.selectionStart ?? 0;
          event.target.setSelectionRange(p, p);
        } else {
          window.getSelection()?.collapseToStart();
        }
        setState({ mode: "normal" });
        return;
      }
      if (state.mode === "insert" && inComp) {
        event.preventDefault();
        event.stopPropagation();
        setState({ mode: "normal", pane: "chat", inComposer: true });
        return;
      }
      if (state.mode === "insert" || (editable && !inComp)) {
        event.preventDefault();
        event.stopPropagation();
        if (event.target instanceof HTMLElement) event.target.blur();
        const zone = detectFocusZone(event.target);
        activatePane(zone === "workbench" ? "workbench" : "chat");
        return;
      }
      if (state.inComposer) {
        event.preventDefault();
        event.stopPropagation();
        activatePane("chat");
        return;
      }
      if (state.pane !== "chat") {
        event.preventDefault();
        activatePane("chat");
      }
      return;
    }

    // Never intercept typing while in Insert mode, or with Cmd/Ctrl/Alt modifiers
    if (state.mode === "insert" || mod || event.altKey) return;

    // Composer Normal / Visual mode: delegate to Vim editor engine!
    if (state.inComposer && inComp && event.target instanceof HTMLElement) {
      const submode = state.mode === "visual" ? "visual" : state.mode === "visual-line" ? "visual-line" : "normal";
      const res = handleEditorVimKey(event.target, event, submode);
      if (res.handled) {
        event.preventDefault();
        event.stopPropagation();
        if (res.exitedTop) {
          activatePane("chat");
          return;
        }
        if (res.triggerEmoji) {
          setState({ emojiPickerOpen: true });
          return;
        }
        if (res.nextMode) {
          setState({ mode: res.nextMode, inComposer: true });
        }
        return;
      }
    }

    if (editable) return;

    const key = event.key;

    // Horizontal pane movement in Normal mode: h / l (in addition to Ctrl+arrows/hjkl)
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

    // Insert mode entry: i -> focus Chat composer in Insert mode
    if (key === "i" && !event.shiftKey) {
      if (state.pane === "workbench") {
        const panel = findWorkbenchContainer();
        const input = panel?.querySelector<HTMLElement>('[contenteditable="true"], textarea, input');
        if (input) {
          input.focus();
          setState({ mode: "insert", pane: "workbench", inComposer: false });
          event.preventDefault();
          return;
        }
      }
      if (focusComposerElement()) {
        setState({ mode: "insert", pane: "chat", inComposer: true });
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
          setState({ mode: "normal", pane: "chat", inComposer: false });
          event.preventDefault();
        }
        return;
      }
      if (state.pane === "chat") {
        if (focusComposerElement()) {
          setState({ mode: "insert", pane: "chat", inComposer: true });
          event.preventDefault();
        }
        return;
      }
      if (state.pane === "workbench") {
        const panel = findWorkbenchContainer();
        const input = panel?.querySelector<HTMLElement>('[contenteditable="true"], textarea, input');
        if (input) {
          input.focus();
          setState({ mode: "insert", pane: "workbench", inComposer: false });
          event.preventDefault();
        }
        return;
      }
    }

    // Vertical navigation: j / k (and u / d half-page, G bottom, gg top)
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

    // Workbench buffer controls: H / L or [ / ] cycle tabs, t new tab
    if (key === "[" || key === "]" || (state.pane === "workbench" && (key === "H" || key === "L"))) {
      const delta = key === "[" || key === "H" ? -1 : 1;
      if (cycleWorkbenchTab(delta)) event.preventDefault();
      return;
    }
    if (key === "t" && !event.shiftKey && state.pane === "workbench") {
      event.preventDefault();
      dispatchHostChord("t", "KeyT");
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

    // w -> toggle Workbench (Cmd+J / Ctrl+J)
    if (key === "w" && !event.shiftKey) {
      event.preventDefault();
      dispatchHostChord("j", "KeyJ");
      return;
    }

    // / -> Command Bar (Cmd+K / Ctrl+K)
    if (key === "/" && !event.shiftKey) {
      event.preventDefault();
      dispatchHostChord("k", "KeyK");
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
    resetEditorVimPending();
    setState(INITIAL_STATE);
    clearPaneVisuals();
  };
}
