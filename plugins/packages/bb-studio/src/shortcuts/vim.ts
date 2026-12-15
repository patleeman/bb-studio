// Togglable LazyVim-style modal navigation for BB Studio (enabled via Studio Settings -> Vim mode or Cmd+K).
//
// - Universal pane switching from ANY mode (Normal, Insert, Visual): Ctrl+ArrowLeft/Right or Ctrl+h/l
//   hops cleanly across Sidebar | Chat | Workbench (and dims inactive panes cleanly like LazyVim).
// - : Command-Line mode (:s/old/new/g sed replace, :w send, :q close/archive, :new, :archive, :move, :nest, :memory, :library, :vim off)
// - / In-Thread Search with n / N match stepping
// - Chat Transcript Message Cursor (j/k step messages -> q quote, e react, y yank, o expand/open; u/d scroll)
// - Full Composer Vim Normal + Visual (v/V) editing (text objects ciw/ci"/ci(, f/t, counts, quote/code/bold/emoji)
// - Workbench as a LazyVim buffer pane (H/L or [/] tabs, 1-9 tab jump, t new tab, x close tab, j/k/u/d/gg/G scroll)
import { useSyncExternalStore } from "react";
import type { StudioSettingKey } from "../settings/schema";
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
import { runExtendedVimCommand } from "./vim-commands";
import {
  appendTextToComposer,
  applySedReplace,
  handleEditorVimKey,
  insertEmojiAtComposerSelection,
  resetEditorVimPending,
} from "./vim-editor";

export type VimMode = "normal" | "insert" | "visual" | "visual-line" | "command" | "search";
export type VimPane = "sidebar" | "chat" | "workbench";

export interface VimState {
  enabled: boolean;
  mode: VimMode;
  pane: VimPane;
  /** True when the caret is inside the Chat composer in Normal/Visual mode. */
  inComposer: boolean;
  /** Quick-emoji bar open from Visual mode `e`. */
  emojiPickerOpen: boolean;
  /** Initial text for `:` command bar (e.g. `'<,'>` when opened from Visual mode) or `/` search bar. */
  promptPrefix: string;
  /** Transient status message (e.g. "3 substitutions", "Yanked message", "2/5 matches"). */
  statusMessage: string | null;
}

export const VIM_QUICK_EMOJIS = ["👍", "👎", "❤️", "🔥", "😂", "🎉", "🤔", "👀", "✅", "🚀"] as const;

const INITIAL_STATE: VimState = {
  enabled: false,
  mode: "normal",
  pane: "chat",
  inComposer: false,
  emojiPickerOpen: false,
  promptPrefix: "",
  statusMessage: null,
};
let state: VimState = INITIAL_STATE;
const listeners = new Set<() => void>();
let statusTimer: ReturnType<typeof setTimeout> | null = null;
let commandHistory: string[] = [];
let lastSearchQuery = "";
let focusedRowId: string | null = null;
let disableVimCallback: (() => void) | null = null;
let setSettingCallback: ((key: StudioSettingKey, value: boolean) => void | Promise<void>) | null = null;
let getSettingCallback: ((key: StudioSettingKey) => boolean | undefined) | null = null;

export function setVimDisableHandler(fn: (() => void) | null): void {
  disableVimCallback = fn;
}

export function setVimSettingsBridge(
  bridge: {
    get: (key: StudioSettingKey) => boolean | undefined;
    set: (key: StudioSettingKey, value: boolean) => void | Promise<void>;
  } | null,
): void {
  getSettingCallback = bridge?.get ?? null;
  setSettingCallback = bridge?.set ?? null;
}

export function getVimCommandHistory(): readonly string[] {
  return commandHistory;
}

function setState(next: Partial<VimState>): void {
  const merged: VimState = { ...state, ...next };
  if (
    merged.enabled === state.enabled &&
    merged.mode === state.mode &&
    merged.pane === state.pane &&
    merged.inComposer === state.inComposer &&
    merged.emojiPickerOpen === state.emojiPickerOpen &&
    merged.promptPrefix === state.promptPrefix &&
    merged.statusMessage === state.statusMessage
  ) {
    return;
  }
  state = merged;
  syncPaneVisuals();
  for (const listener of listeners) listener();
}

export function flashVimStatus(message: string, ms = 2400): void {
  if (statusTimer) clearTimeout(statusTimer);
  setState({ statusMessage: message });
  statusTimer = setTimeout(() => {
    statusTimer = null;
    setState({ statusMessage: null });
  }, ms);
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
const DIM_ATTR = "data-studio-vim-dim";
const ROW_ATTR = "data-studio-vim-row";
const CARET_ATTR = "data-studio-vim-caret";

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
    const wb = findWorkbenchContainer();
    if (!wb) return null;
    // Prefer the outer split pane wrapper if present so the entire workbench pane highlights/dims cleanly as its own pane.
    return wb.closest<HTMLElement>('[data-sidebar-split-tab-group], [data-testid="secondary-panel-shelf"]') ?? wb;
  }
  // Never match <main> if it wraps the Workbench too — otherwise dimming Chat would dim Workbench!
  const threadWin = document.querySelector<HTMLElement>("[data-thread-window]");
  if (threadWin) return threadWin;
  const main = document.querySelector<HTMLElement>("main");
  const wb = findWorkbenchContainer();
  if (main && wb && main.contains(wb)) return null;
  return main;
}

function clearRowHighlight(): void {
  if (typeof document === "undefined") return;
  for (const el of document.querySelectorAll<HTMLElement>(`[${ROW_ATTR}]`)) {
    el.removeAttribute(ROW_ATTR);
  }
}

function clearPaneVisuals(): void {
  if (typeof document === "undefined") return;
  for (const el of document.querySelectorAll<HTMLElement>(`[${ACTIVE_ATTR}], [${DIM_ATTR}], [${CARET_ATTR}]`)) {
    el.removeAttribute(ACTIVE_ATTR);
    el.removeAttribute(DIM_ATTR);
    el.removeAttribute(CARET_ATTR);
  }
  clearRowHighlight();
}

function syncPaneVisuals(): void {
  if (typeof document === "undefined") return;
  for (const el of document.querySelectorAll<HTMLElement>(`[${ACTIVE_ATTR}], [${DIM_ATTR}], [${CARET_ATTR}]`)) {
    el.removeAttribute(ACTIVE_ATTR);
    el.removeAttribute(DIM_ATTR);
    el.removeAttribute(CARET_ATTR);
  }
  if (!state.enabled) {
    clearRowHighlight();
    return;
  }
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
  if (state.inComposer && state.mode === "normal") {
    findComposerElement()?.setAttribute(CARET_ATTR, "block");
  }
  if (state.pane !== "chat" || state.inComposer || state.mode === "insert") {
    clearRowHighlight();
    focusedRowId = null;
  }
}

// ---------------------------------------------------------------------------
// Transcript message cursor & in-thread search
// ---------------------------------------------------------------------------

function timelineRows(): HTMLElement[] {
  if (typeof document === "undefined") return [];
  return Array.from(document.querySelectorAll<HTMLElement>("[data-timeline-row-id]")).filter(
    (el) => el.offsetParent !== null,
  );
}

function highlightRow(row: HTMLElement | null): void {
  clearRowHighlight();
  if (!row) {
    focusedRowId = null;
    return;
  }
  focusedRowId = row.dataset.timelineRowId ?? null;
  row.setAttribute(ROW_ATTR, "true");
  row.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
}

function currentFocusedRow(): HTMLElement | null {
  const rows = timelineRows();
  if (!rows.length) return null;
  if (focusedRowId) {
    const found = rows.find((r) => r.dataset.timelineRowId === focusedRowId);
    if (found) return found;
  }
  return rows[rows.length - 1] ?? null;
}

function stepTimelineRow(delta: -1 | 1): boolean {
  const rows = timelineRows();
  if (!rows.length) return false;
  const curIdx = focusedRowId ? rows.findIndex((r) => r.dataset.timelineRowId === focusedRowId) : -1;
  const nextIdx =
    curIdx < 0
      ? (delta < 0 ? rows.length - 1 : 0)
      : Math.max(0, Math.min(rows.length - 1, curIdx + delta));
  highlightRow(rows[nextIdx] ?? null);
  return true;
}

export function runVimThreadSearch(query: string, direction: 1 | -1 = 1): void {
  const q = query.trim().toLowerCase();
  if (!q) {
    setState({ mode: "normal", promptPrefix: "" });
    return;
  }
  lastSearchQuery = q;
  const rows = timelineRows();
  const matches = rows.filter((row) => (row.textContent ?? "").toLowerCase().includes(q));
  setState({ mode: "normal", promptPrefix: "", pane: "chat", inComposer: false });
  if (!matches.length) {
    flashVimStatus(`Pattern not found: ${query}`);
    return;
  }
  const curIdx = focusedRowId ? matches.findIndex((r) => r.dataset.timelineRowId === focusedRowId) : -1;
  const nextIdx =
    curIdx < 0
      ? (direction > 0 ? 0 : matches.length - 1)
      : (curIdx + direction + matches.length) % matches.length;
  highlightRow(matches[nextIdx] ?? null);
  flashVimStatus(`/${query} (${nextIdx + 1}/${matches.length})`);
}

function quoteRowIntoComposer(row: HTMLElement): boolean {
  const text = (row.innerText || row.textContent || "").trim();
  if (!text) return false;
  const snippet = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 8)
    .map((line) => `> ${line}`)
    .join("\n");
  const composer = findComposerElement();
  if (!composer) return false;
  composer.focus();
  appendTextToComposer(composer, snippet);
  setState({ mode: "insert", pane: "chat", inComposer: true });
  return true;
}

function reactOnRow(row: HTMLElement): boolean {
  const btn = row.querySelector<HTMLElement>(
    'button[aria-label*="React" i], button[aria-label*="Emoji" i], button[data-testid*="react" i]',
  );
  if (btn) {
    btn.click();
    return true;
  }
  return false;
}

function openOrExpandRow(row: HTMLElement): boolean {
  const target = row.querySelector<HTMLElement>(
    'details > summary, button[aria-expanded], [data-testid*="page-card"] button, a[href]',
  );
  if (target) {
    target.click();
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// : Command-Line execution (sed, :w, :q, :new, :archive, :move, :nest, :memory, :library, :vim off)
// ---------------------------------------------------------------------------

export function executeVimCommand(raw: string): void {
  const cmd = raw.trim();
  setState({ mode: "normal", promptPrefix: "" });
  if (!cmd) return;
  if (commandHistory[commandHistory.length - 1] !== cmd) {
    commandHistory = [...commandHistory.slice(-29), cmd];
  }

  // sed substitution: :s/old/new/g, :%s/old/new/g, :'<,'>s/old/new/g
  if (/^(?:%|'<,'>)?s[^\w\s]/.test(cmd)) {
    const composer = findComposerElement();
    if (!composer) {
      flashVimStatus("No composer to substitute in");
      return;
    }
    const res = applySedReplace(composer, cmd);
    if (!res.ok) {
      flashVimStatus(res.error);
    } else if (res.count === 0) {
      flashVimStatus("Pattern not found");
    } else {
      flashVimStatus(`${res.count} substitution${res.count === 1 ? "" : "s"}`);
    }
    return;
  }

  const [verb = ""] = cmd.split(/\s+/);
  const v = verb.toLowerCase();

  if (v === "w" || v === "send") {
    const sendBtn = document.querySelector<HTMLElement>(
      '[data-slot="composer"] button[type="submit"], button[aria-label*="Send" i], [data-testid*="send"]',
    );
    if (sendBtn && !sendBtn.hasAttribute("disabled")) {
      sendBtn.click();
      flashVimStatus("Sent");
    } else {
      flashVimStatus("Nothing to send");
    }
    return;
  }
  if (v === "q" || v === "close") {
    if (state.pane === "workbench" && closeActiveWorkbenchTab()) {
      flashVimStatus("Closed tab");
      return;
    }
    const activeId = getSidebarShortcutActions()?.activeThreadId();
    if (activeId) {
      getSidebarShortcutActions()?.archiveThread(activeId);
      flashVimStatus("Archived thread");
    }
    return;
  }

  const handled = runExtendedVimCommand(cmd, {
    closeActiveTab: closeActiveWorkbenchTab,
    dispatchChord: dispatchHostChord,
    flash: flashVimStatus,
    setSetting: setSettingCallback ?? undefined,
    getSetting: getSettingCallback ?? undefined,
    disableVim: disableVimCallback ?? undefined,
    inWorkbench: state.pane === "workbench",
  });
  if (handled) return;

  flashVimStatus(`Unknown command: :${cmd}`);
}

export function cancelVimPrompt(): void {
  setState({ mode: "normal", promptPrefix: "" });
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

function scrollPane(pane: VimPane, amount: number | "top" | "bottom" | "half-up" | "half-down"): boolean {
  const scroller = pane === "workbench"
    ? (findWorkbenchContainer()?.querySelector<HTMLElement>('[data-radix-scroll-area-viewport], [data-scroll-area], .overflow-y-auto, .overflow-auto') ?? findWorkbenchContainer())
    : findChatScrollContainer();
  if (!scroller) return false;
  if (amount === "top") {
    scroller.scrollTo({ top: 0, behavior: "smooth" });
  } else if (amount === "bottom") {
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
  } else if (amount === "half-up" || amount === "half-down") {
    const half = Math.max(240, Math.round((scroller.clientHeight || 840) * 0.55));
    scroller.scrollBy({ top: amount === "half-down" ? half : -half, behavior: "smooth" });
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

/** Installs global LazyVim-style Normal/Insert/Visual/Command/Search listeners. Call only while `vimMode` is true. */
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
    promptPrefix: "",
    statusMessage: null,
  });

  let lastGAt = 0;

  const onFocusIn = (event: FocusEvent) => {
    if (hasOpenModalOverlay()) return;
    const target = event.target;
    if (target instanceof HTMLElement && target.closest('[data-testid="vim-command-bar"]')) return;
    // If focus moved outside the command/search bar, dismiss it automatically.
    const promptClear = state.mode === "command" || state.mode === "search" ? { promptPrefix: "" } : {};
    const zone = detectFocusZone(target);
    const pane: VimPane = zone === "sidebar" ? "sidebar" : zone === "workbench" ? "workbench" : "chat";
    const inComp = isComposerTarget(target);
    if (isEditableElement(target)) {
      if (inComp && (state.mode === "normal" || state.mode === "visual" || state.mode === "visual-line") && state.inComposer) {
        setState({ ...promptClear, pane: "chat", inComposer: true });
      } else {
        setState({ ...promptClear, mode: "insert", pane, inComposer: inComp });
      }
    } else {
      setState({ ...promptClear, mode: "normal", pane, inComposer: false });
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    if (hasOpenModalOverlay()) return;

    // While inside the `:` command bar or `/` search bar, let that input handle keys itself.
    if (state.mode === "command" || state.mode === "search") return;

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

    // Universal LazyVim pane hopping from ANY mode: Ctrl+ArrowLeft/Right or Ctrl+h/l
    // Also Ctrl+u / Ctrl+d half-page scroll in Chat or Workbench!
    if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      if ((event.key === "u" || event.key === "d") && state.pane !== "sidebar" && state.mode !== "insert") {
        if (scrollPane(state.pane, event.key === "d" ? "half-down" : "half-up")) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }
      if (event.key === "ArrowLeft" || event.key === "h") {
        if (state.pane === "workbench") { activatePane("chat"); event.preventDefault(); event.stopPropagation(); return; }
        if (state.pane === "chat") { activatePane("sidebar"); event.preventDefault(); event.stopPropagation(); return; }
        return;
      }
      if (event.key === "ArrowRight" || event.key === "l") {
        if (state.pane === "sidebar") { activatePane("chat"); event.preventDefault(); event.stopPropagation(); return; }
        if (state.pane === "chat") {
          event.preventDefault();
          event.stopPropagation();
          if (findWorkbenchContainer()) {
            activatePane("workbench");
          } else {
            // Open Workbench if closed, then focus it cleanly as its own pane
            dispatchHostChord("j", "KeyJ");
            setTimeout(() => { if (findWorkbenchContainer()) activatePane("workbench"); }, 60);
          }
          return;
        }
        return;
      }
    }

    const mod = event.metaKey || event.ctrlKey;
    const editable = isEditableElement(event.target);
    const inComp = isComposerTarget(event.target);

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
      if (focusedRowId) {
        event.preventDefault();
        highlightRow(null);
        return;
      }
      if (state.pane !== "chat") {
        event.preventDefault();
        activatePane("chat");
      }
      return;
    }

    if (state.mode === "insert" || mod || event.altKey) return;

    // `:` opens Command-Line mode from any Normal or Visual state (pre-fills `'<,'>` in Visual!)
    if (event.key === ":") {
      event.preventDefault();
      event.stopPropagation();
      const prefix = state.mode === "visual" || state.mode === "visual-line" ? "'<,'>" : "";
      setState({ mode: "command", promptPrefix: prefix });
      return;
    }

    // Composer Normal / Visual mode: delegate to Vim editor engine
    if (state.inComposer && inComp && event.target instanceof HTMLElement) {
      const submode = state.mode === "visual" ? "visual" : state.mode === "visual-line" ? "visual-line" : "normal";
      const res = handleEditorVimKey(event.target, event, submode);
      if (res.handled) {
        event.preventDefault();
        event.stopPropagation();
        if (res.exitedTop) {
          activatePane("chat");
          stepTimelineRow(-1);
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

    // Horizontal pane movement in Normal mode: h / l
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

    // Insert mode entry: i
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

    // Enter -> context open / insert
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

    // Vertical navigation: j / k
    if (key === "j" || key === "k") {
      if (state.pane === "sidebar") {
        if (moveSidebarItem(key === "j" ? 1 : -1)) event.preventDefault();
        return;
      }
      if (state.pane === "chat") {
        // Step through transcript messages if timeline rows exist, else scroll smoothly
        if (stepTimelineRow(key === "j" ? 1 : -1)) {
          event.preventDefault();
          return;
        }
      }
      if (scrollPane(state.pane, key === "j" ? 140 : -140)) event.preventDefault();
      return;
    }

    // Half-page scroll u / d, bottom G, top gg
    if ((key === "d" || key === "u") && state.pane !== "sidebar") {
      if (scrollPane(state.pane, key === "d" ? "half-down" : "half-up")) event.preventDefault();
      return;
    }
    if (key === "G" && state.pane !== "sidebar") {
      if (state.pane === "chat") {
        const rows = timelineRows();
        if (rows.length) highlightRow(rows[rows.length - 1] ?? null);
      }
      if (scrollPane(state.pane, "bottom")) event.preventDefault();
      return;
    }
    if (key === "g" && !event.shiftKey && state.pane !== "sidebar") {
      const now = Date.now();
      if (now - lastGAt < 500) {
        lastGAt = 0;
        if (state.pane === "chat") {
          const rows = timelineRows();
          if (rows.length) highlightRow(rows[0] ?? null);
        }
        if (scrollPane(state.pane, "top")) event.preventDefault();
      } else {
        lastGAt = now;
      }
      return;
    }

    // Transcript message actions (Chat Normal mode): q quote, e react, y yank, o expand/open
    if (state.pane === "chat" && !event.shiftKey) {
      if (key === "q") {
        const row = currentFocusedRow();
        if (row && quoteRowIntoComposer(row)) {
          event.preventDefault();
          return;
        }
      }
      if (key === "e") {
        const row = currentFocusedRow();
        if (row && reactOnRow(row)) {
          event.preventDefault();
          return;
        }
      }
      if (key === "y") {
        const row = currentFocusedRow();
        const txt = (row?.innerText || row?.textContent || "").trim();
        if (txt) {
          void navigator.clipboard?.writeText(txt).catch(() => {});
          flashVimStatus("Yanked message");
          event.preventDefault();
          return;
        }
      }
      if (key === "o") {
        const row = currentFocusedRow();
        if (row && openOrExpandRow(row)) {
          event.preventDefault();
          return;
        }
      }
    }

    // In-thread search: / opens search bar, n / N jumps next / prev match
    if (key === "/" && !event.shiftKey) {
      event.preventDefault();
      setState({ mode: "search", promptPrefix: "" });
      return;
    }
    if ((key === "n" || key === "N") && lastSearchQuery && state.pane === "chat") {
      event.preventDefault();
      runVimThreadSearch(lastSearchQuery, key === "n" ? 1 : -1);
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

    // Context 1-9: in Sidebar jump to thread 1-9, in Workbench select tab 1-9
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
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = null;
    focusedRowId = null;
    setState(INITIAL_STATE);
    clearPaneVisuals();
  };
}
