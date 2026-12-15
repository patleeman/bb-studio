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
  applyNormalBlockCaret,
  applySedReplace,
  collapseBlockCaret,
  getEditorVimPendingDisplay,
  getWordUnderCursor,
  handleEditorVimKey,
  insertEmojiAtComposerSelection,
  listVimRegisters,
  resetEditorVimPending,
} from "./vim-editor";

export type VimMode = "normal" | "insert" | "visual" | "visual-line" | "command" | "search";
export type VimPane = "sidebar" | "chat" | "workbench";

export interface VimState {
  enabled: boolean;
  mode: VimMode;
  pane: VimPane;
  /** True when the caret is inside an editor (Chat composer or Workbench multi-line editor) in Normal/Visual mode. */
  inComposer: boolean;
  /** Quick-emoji bar open from Visual mode `e`. */
  emojiPickerOpen: boolean;
  /** Initial text for `:` command bar (e.g. `'<,'>` when opened from Visual mode) or `/` search bar. */
  promptPrefix: string;
  /** Transient status message (e.g. "3 substitutions", "Yanked message", "2/5 matches"). */
  statusMessage: string | null;
  /** Live pending key sequence (`showcmd`), e.g. "d", "ci", "3", "^W", "\"a", "q", "@". */
  pendingCmd: string;
  /** Register currently recording a macro (e.g. "a"), or null. */
  recordingMacro: string | null;
  /** Direction for `/` (1) vs `?` (-1) search. */
  searchDirection: 1 | -1;
  /** Scope for `/` search ("chat" transcript or "sidebar" filter). */
  searchScope: "chat" | "sidebar";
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
  pendingCmd: "",
  recordingMacro: null,
  searchDirection: 1,
  searchScope: "chat",
};
let state: VimState = INITIAL_STATE;
const listeners = new Set<() => void>();
let statusTimer: ReturnType<typeof setTimeout> | null = null;
let commandHistory: string[] = [];
let lastSearchQuery = "";
let lastSearchDirection: 1 | -1 = 1;
let lastSidebarSearchQuery = "";
let focusedRowId: string | null = null;
let disableVimCallback: (() => void) | null = null;
let setSettingCallback: ((key: StudioSettingKey, value: boolean) => void | Promise<void>) | null = null;
let getSettingCallback: ((key: StudioSettingKey) => boolean | undefined) | null = null;

// --- Macro recording & replay state (#5) ---
interface RecordedKey {
  key: string;
  code: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}
const macroRegisters = new Map<string, RecordedKey[]>();
let activeMacroBuffer: RecordedKey[] | null = null;
let activeMacroName: string | null = null;
let lastMacroName: string | null = null;
let pendingMacroStart = false;
let pendingMacroPlay = false;
let isReplayingMacro = false;

// --- Window control prefix (Ctrl+w) (#4) ---
let pendingWindowCmd = false;
let pendingWindowAt = 0;

// --- Jump list (Ctrl+o / Ctrl+i / Ctrl+^ / :b#) & Thread marks (m<a-z> / '<a-z>) (#1) ---
const MARKS_STORAGE_KEY = "bb-studio:vim-thread-marks";
let jumpList: string[] = [];
let jumpIdx = -1;
let isJumpingHistory = false;
let pendingMarkSet = false;
let pendingMarkJump = false;
let threadMarks: Record<string, { threadId: string; title: string }> = {};

function loadThreadMarks(): void {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(MARKS_STORAGE_KEY) : null;
    if (raw) threadMarks = JSON.parse(raw) as Record<string, { threadId: string; title: string }>;
  } catch {
    threadMarks = {};
  }
}

function saveThreadMarks(): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(MARKS_STORAGE_KEY, JSON.stringify(threadMarks));
    }
  } catch {
    // ignore quota / private mode
  }
}

export function recordVimThreadVisit(threadId?: string | null): void {
  const id = threadId ?? getSidebarShortcutActions()?.activeThreadId() ?? null;
  if (!id || isJumpingHistory) return;
  if (jumpIdx >= 0 && jumpList[jumpIdx] === id) return;
  jumpList = [...jumpList.slice(0, jumpIdx + 1), id].slice(-40);
  jumpIdx = jumpList.length - 1;
}

function openSidebarThreadById(threadId: string): boolean {
  if (typeof document === "undefined") return false;
  const el = document.querySelector<HTMLElement>(
    `[data-testid="bot-sidebar"] [data-sidebar-nav-item][data-thread-id="${CSS.escape(threadId)}"]`,
  );
  if (!el) return false;
  isJumpingHistory = true;
  try {
    el.click();
  } finally {
    setTimeout(() => { isJumpingHistory = false; }, 0);
  }
  return true;
}

export function jumpVimThreadHistory(delta: -1 | 1): boolean {
  recordVimThreadVisit();
  const nextIdx = jumpIdx + delta;
  if (nextIdx < 0 || nextIdx >= jumpList.length) {
    flashVimStatus(delta < 0 ? "At oldest jump" : "At newest jump");
    return false;
  }
  const targetId = jumpList[nextIdx]!;
  if (!openSidebarThreadById(targetId)) {
    flashVimStatus("Thread not in sidebar");
    return false;
  }
  jumpIdx = nextIdx;
  flashVimStatus(`Jump ${nextIdx + 1}/${jumpList.length}`);
  return true;
}

export function jumpVimAlternateThread(): boolean {
  recordVimThreadVisit();
  const targetIdx = jumpIdx > 0 ? jumpIdx - 1 : jumpList.length > 1 ? jumpList.length - 2 : -1;
  if (targetIdx < 0) {
    flashVimStatus("No alternate thread");
    return false;
  }
  const targetId = jumpList[targetIdx]!;
  const curId = jumpList[jumpIdx];
  if (!openSidebarThreadById(targetId)) {
    flashVimStatus("Alternate thread not in sidebar");
    return false;
  }
  // Swap so Ctrl+^ ping-pongs cleanly between the two threads
  if (curId) {
    jumpList = [...jumpList.slice(0, jumpIdx + 1), targetId].slice(-40);
    jumpIdx = jumpList.length - 1;
  }
  return true;
}

export function setVimThreadMark(letter: string): boolean {
  const id = getSidebarShortcutActions()?.activeThreadId() ?? null;
  if (!id) {
    flashVimStatus("No active thread to mark");
    return false;
  }
  const el = document.querySelector<HTMLElement>(
    `[data-testid="bot-sidebar"] [data-sidebar-nav-item][data-thread-id="${CSS.escape(id)}"]`,
  );
  const titleEl = el?.querySelector<HTMLElement>('[data-testid="conversation-title"], [data-testid="worker-title"], [data-testid="unassigned-thread-title"]');
  const title = (titleEl?.textContent || el?.textContent || id).trim().replace(/\s+/g, " ");
  threadMarks[letter] = { threadId: id, title };
  saveThreadMarks();
  flashVimStatus(`Marked '${letter} → ${title}`);
  return true;
}

export function jumpVimThreadMark(letter: string): boolean {
  const mark = threadMarks[letter];
  if (!mark) {
    flashVimStatus(`Mark '${letter} not set`);
    return false;
  }
  recordVimThreadVisit();
  if (!openSidebarThreadById(mark.threadId)) {
    flashVimStatus(`Mark '${letter} (${mark.title}) not in sidebar`);
    return false;
  }
  recordVimThreadVisit(mark.threadId);
  flashVimStatus(`'${letter} → ${mark.title}`);
  return true;
}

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
    merged.statusMessage === state.statusMessage &&
    merged.pendingCmd === state.pendingCmd &&
    merged.recordingMacro === state.recordingMacro &&
    merged.searchDirection === state.searchDirection &&
    merged.searchScope === state.searchScope
  ) {
    return;
  }
  state = merged;
  syncPaneVisuals();
  for (const listener of listeners) listener();
}

function syncPendingDisplay(): void {
  const globalPending = pendingWindowCmd
    ? "^W"
    : pendingMarkSet
      ? "m"
      : pendingMarkJump
        ? "'"
        : pendingMacroStart
          ? "q"
          : pendingMacroPlay
            ? "@"
            : "";
  const editorPending = state.inComposer ? getEditorVimPendingDisplay() : "";
  const next = globalPending || editorPending;
  if (next !== state.pendingCmd) setState({ pendingCmd: next });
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

const SEARCH_HIGHLIGHT_STYLE_ID = "studio-vim-search-highlights";

function ensureSearchHighlightStyles(): void {
  if (typeof document === "undefined") return;
  if (document.getElementById(SEARCH_HIGHLIGHT_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = SEARCH_HIGHLIGHT_STYLE_ID;
  style.textContent = `
    ::highlight(studio-vim-search) { background-color: rgba(250, 204, 21, 0.32); color: inherit; }
    ::highlight(studio-vim-search-current) { background-color: rgba(245, 158, 11, 0.72); color: #111; }
    [data-studio-vim-caret="block"] { caret-color: transparent !important; }
    [data-studio-vim-caret="block"]::selection { background-color: rgba(245, 158, 11, 0.78); color: #111; }
  `;
  document.head.appendChild(style);
}

function clearSearchHighlights(): void {
  const css = typeof CSS !== "undefined" ? (CSS as unknown as { highlights?: Map<string, unknown> }) : null;
  css?.highlights?.delete("studio-vim-search");
  css?.highlights?.delete("studio-vim-search-current");
}

function applySearchHighlights(query: string, currentRow: HTMLElement | null): void {
  clearSearchHighlights();
  if (!query || typeof document === "undefined" || typeof CSS === "undefined") return;
  const g = globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown };
  const highlights = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
  if (!highlights || typeof g.Highlight !== "function") return;
  ensureSearchHighlightStyles();

  const qLower = query.toLowerCase();
  const allRanges: Range[] = [];
  const currentRanges: Range[] = [];
  const rows = timelineRows();
  for (const row of rows) {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const val = node.nodeValue;
      if (!val) continue;
      const lower = val.toLowerCase();
      let idx = 0;
      while ((idx = lower.indexOf(qLower, idx)) !== -1) {
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + query.length);
        if (currentRow && row === currentRow) currentRanges.push(range);
        else allRanges.push(range);
        idx += query.length;
        if (allRanges.length + currentRanges.length >= 250) break;
      }
    }
  }
  if (allRanges.length) highlights.set("studio-vim-search", new g.Highlight(...allRanges));
  if (currentRanges.length) highlights.set("studio-vim-search-current", new g.Highlight(...currentRanges));
}

function clearRowHighlight(): void {
  if (typeof document === "undefined") return;
  for (const el of document.querySelectorAll<HTMLElement>(`[${ROW_ATTR}]`)) {
    el.removeAttribute(ROW_ATTR);
  }
  clearSearchHighlights();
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
    ensureSearchHighlightStyles();
    const activeEd = document.activeElement instanceof HTMLElement && isMultiLineEditorTarget(document.activeElement)
      ? document.activeElement
      : findComposerElement();
    activeEd?.setAttribute(CARET_ATTR, "block");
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

export function runVimThreadSearch(query: string, direction: 1 | -1 = 1, setBaseDir = false): void {
  const q = query.trim().toLowerCase();
  if (!q) {
    clearSearchHighlights();
    setState({ mode: "normal", promptPrefix: "" });
    return;
  }
  lastSearchQuery = q;
  if (setBaseDir) lastSearchDirection = direction;
  const rows = timelineRows();
  const matches = rows.filter((row) => (row.textContent ?? "").toLowerCase().includes(q));
  if (document.activeElement instanceof HTMLElement && isEditableElement(document.activeElement)) {
    document.activeElement.blur();
  }
  setState({ mode: "normal", promptPrefix: "", pane: "chat", inComposer: false });
  if (!matches.length) {
    clearSearchHighlights();
    flashVimStatus(`Pattern not found: ${query}`);
    return;
  }
  const curIdx = focusedRowId ? matches.findIndex((r) => r.dataset.timelineRowId === focusedRowId) : -1;
  const nextIdx =
    curIdx < 0
      ? (direction > 0 ? 0 : matches.length - 1)
      : (curIdx + direction + matches.length) % matches.length;
  const picked = matches[nextIdx] ?? null;
  highlightRow(picked);
  applySearchHighlights(query.trim(), picked);
  const prefix = lastSearchDirection < 0 ? "?" : "/";
  flashVimStatus(`${prefix}${query} (${nextIdx + 1}/${matches.length})`);
}

export function runVimSidebarSearch(query: string, direction: 1 | -1 = 1): void {
  const q = query.trim().toLowerCase();
  setState({ mode: "normal", promptPrefix: "", pane: "sidebar", inComposer: false });
  if (!q) return;
  lastSidebarSearchQuery = q;
  const items = visibleSidebarItems();
  const matches = items.filter((el) => (el.textContent ?? "").toLowerCase().includes(q));
  if (!matches.length) {
    flashVimStatus(`No thread matching "${query}"`);
    return;
  }
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const curIdx = active ? matches.indexOf(active) : -1;
  const nextIdx =
    curIdx < 0
      ? (direction > 0 ? 0 : matches.length - 1)
      : (curIdx + direction + matches.length) % matches.length;
  const target = matches[nextIdx];
  if (target) {
    target.focus();
    target.scrollIntoView?.({ block: "nearest" });
    flashVimStatus(`/${query} (${nextIdx + 1}/${matches.length}) — Enter to open`);
  }
}

export function resizeWorkbenchPane(deltaPx: number | "reset"): boolean {
  const pane = findPaneElement("workbench");
  if (!pane) return false;
  if (deltaPx === "reset") {
    pane.style.removeProperty("width");
    pane.style.removeProperty("flex-basis");
    pane.style.removeProperty("max-width");
    flashVimStatus("Workbench size reset");
    return true;
  }
  const curWidth = pane.getBoundingClientRect().width || pane.offsetWidth || 480;
  const nextWidth = Math.max(260, Math.min(Math.round((window.innerWidth || 1400) * 0.75), Math.round(curWidth + deltaPx)));
  pane.style.width = `${nextWidth}px`;
  pane.style.flexBasis = `${nextWidth}px`;
  flashVimStatus(`Workbench ${nextWidth}px`);
  return true;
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
    const targetEd =
      previousPromptFocusEl && previousPromptFocusEl.isConnected && isMultiLineEditorTarget(previousPromptFocusEl)
        ? previousPromptFocusEl
        : findComposerElement();
    if (!targetEd) {
      flashVimStatus("No editor to substitute in");
      return;
    }
    const res = applySedReplace(targetEd, cmd);
    targetEd.focus({ preventScroll: true });
    applyNormalBlockCaret(targetEd);
    previousPromptFocusEl = null;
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

  if (cmd === "b#" || cmd === "b #" || v === "b#") {
    jumpVimAlternateThread();
    return;
  }
  if (v === "marks") {
    const entries = Object.entries(threadMarks);
    if (!entries.length) {
      flashVimStatus("No marks set (press m<a-z> in Normal mode)");
    } else {
      flashVimStatus(entries.slice(0, 6).map(([k, m]) => `'${k}:${m.title.slice(0, 14)}`).join("  "), 4000);
    }
    return;
  }
  if (v === "only" || v === "on") {
    if (findWorkbenchContainer()) {
      dispatchHostChord("j", "KeyJ");
      activatePane("chat");
      flashVimStatus("Maximized Chat");
    } else {
      flashVimStatus("Already maximized");
    }
    return;
  }
  if (v === "reg" || v === "registers") {
    const regs = listVimRegisters();
    if (!regs.length) {
      flashVimStatus("Registers empty");
    } else {
      const summary = regs
        .slice(0, 5)
        .map((r) => `"${r.name}="${r.value.replace(/\s+/g, " ").slice(0, 18)}"`)
        .join("  ");
      flashVimStatus(summary, 4000);
    }
    return;
  }
  if (v === "res" || v === "resize" || (v === "vertical" && /^res/i.test(cmd.split(/\s+/)[1] ?? ""))) {
    const arg = cmd.split(/\s+/).pop() ?? "";
    if (arg === "=" || arg === "reset") {
      resizeWorkbenchPane("reset");
    } else {
      const m = arg.match(/^([+-]?)(\d+)$/);
      if (m) {
        const sign = m[1] === "-" ? -1 : 1;
        const n = Number(m[2]) * (Number(m[2]) <= 30 ? 20 : 1);
        resizeWorkbenchPane(sign * n);
      } else {
        flashVimStatus("Usage: :res +60, :res -60, or :res =");
      }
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

let previousPromptFocusEl: HTMLElement | null = null;

function openVimPrompt(next: Partial<VimState>): void {
  previousPromptFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  setState(next);
}

export function cancelVimPrompt(restoreFocus = true): void {
  const prev = previousPromptFocusEl;
  previousPromptFocusEl = null;
  setState({ mode: "normal", promptPrefix: "" });
  if (restoreFocus) {
    if (prev && prev.isConnected && !prev.closest('[data-testid="vim-command-bar"]')) {
      prev.focus({ preventScroll: true });
      if (state.inComposer) applyNormalBlockCaret(prev);
    } else if (state.pane === "sidebar") {
      getSidebarShortcutActions()?.focusSidebar();
    } else if (state.pane === "workbench") {
      focusWorkbenchElement();
    } else {
      focusChatBrowseElement();
    }
  }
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

function findVisibleWorkbenchInput(): HTMLElement | null {
  const panel = findWorkbenchContainer();
  if (!panel) return null;
  const candidates = panel.querySelectorAll<HTMLElement>('[contenteditable="true"], textarea, input');
  for (const el of candidates) {
    if (el.hasAttribute("disabled")) continue;
    if (el instanceof HTMLInputElement && (el.type === "hidden" || el.type === "checkbox" || el.type === "radio")) continue;
    if (el.offsetParent !== null || el.getBoundingClientRect().width > 0) return el;
  }
  return null;
}

function isMultiLineEditorTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (isComposerTarget(target)) return true;
  // Multi-line editors inside Workbench (textarea or contenteditable, e.g. CodeMirror / Page editor)
  if (detectFocusZone(target) === "workbench") {
    return target.tagName === "TEXTAREA" || target.isContentEditable;
  }
  return false;
}

function replayMacro(reg: string, target: HTMLElement | null): void {
  const keys = macroRegisters.get(reg);
  if (!keys || !keys.length) {
    flashVimStatus(`Macro @${reg} is empty`);
    return;
  }
  if (isReplayingMacro) return;
  lastMacroName = reg;
  isReplayingMacro = true;
  try {
    const dest = target && target.isConnected ? target : (document.activeElement instanceof HTMLElement ? document.activeElement : window);
    for (const k of keys) {
      const ev = new KeyboardEvent("keydown", {
        key: k.key,
        code: k.code,
        shiftKey: k.shiftKey,
        ctrlKey: k.ctrlKey,
        altKey: k.altKey,
        metaKey: k.metaKey,
        bubbles: true,
        cancelable: true,
      });
      dest.dispatchEvent(ev);
    }
  } finally {
    isReplayingMacro = false;
  }
}

function activatePane(pane: VimPane): void {
  resetEditorVimPending();
  pendingWindowCmd = false;
  pendingMacroStart = false;
  pendingMacroPlay = false;
  if (pane === "sidebar") {
    setState({ mode: "normal", pane: "sidebar", inComposer: false, emojiPickerOpen: false, pendingCmd: "" });
    getSidebarShortcutActions()?.focusSidebar();
  } else if (pane === "workbench") {
    if (!findWorkbenchContainer()) return;
    setState({ mode: "normal", pane: "workbench", inComposer: false, emojiPickerOpen: false, pendingCmd: "" });
    focusWorkbenchElement();
  } else {
    setState({ mode: "normal", pane: "chat", inComposer: false, emojiPickerOpen: false, pendingCmd: "" });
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
  loadThreadMarks();
  recordVimThreadVisit();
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

  const clearAllPending = () => {
    resetEditorVimPending();
    pendingWindowCmd = false;
    pendingMacroStart = false;
    pendingMacroPlay = false;
    pendingMarkSet = false;
    pendingMarkJump = false;
  };

  const onFocusIn = (event: FocusEvent) => {
    recordVimThreadVisit();
    if (hasOpenModalOverlay()) return;
    const target = event.target;
    if (target instanceof HTMLElement && target.closest('[data-testid="vim-command-bar"]')) return;
    clearAllPending();
    // If focus moved outside the command/search bar, dismiss it automatically.
    const promptClear = {
      ...(state.mode === "command" || state.mode === "search" ? { promptPrefix: "" } : {}),
      emojiPickerOpen: false,
      pendingCmd: "",
    };
    const zone = detectFocusZone(target);
    const pane: VimPane = zone === "sidebar" ? "sidebar" : zone === "workbench" ? "workbench" : "chat";
    const inEd = isMultiLineEditorTarget(target);
    if (isEditableElement(target)) {
      if (inEd && (state.mode === "normal" || state.mode === "visual" || state.mode === "visual-line") && state.inComposer) {
        setState({ ...promptClear, pane, inComposer: true });
      } else {
        setState({ ...promptClear, mode: "insert", pane, inComposer: inEd });
      }
    } else {
      setState({ ...promptClear, mode: "normal", pane, inComposer: false });
    }
  };

  const onMouseDown = (event: MouseEvent) => {
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (pendingWindowCmd || pendingMarkSet || pendingMarkJump || pendingMacroStart || pendingMacroPlay || getEditorVimPendingDisplay()) {
      clearAllPending();
      setState({ pendingCmd: "" });
    }
    if (state.emojiPickerOpen && !target?.closest('[data-testid="vim-emoji-bar"]')) {
      setState({ emojiPickerOpen: false });
    }
    // Clicking inside an editor with the mouse while in Normal mode switches cleanly to Insert mode
    if (target && state.inComposer && state.mode === "normal" && isMultiLineEditorTarget(target)) {
      setState({ mode: "insert", inComposer: true, pendingCmd: "" });
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (hasOpenModalOverlay()) return;

    // While inside the `:` command bar or `/` search bar, let that input handle keys itself.
    if (state.mode === "command" || state.mode === "search") return;

    // Record keystrokes while a macro is active (excluding the stopping `q` handled below)
    if (activeMacroBuffer && !isReplayingMacro && !(state.mode === "normal" && event.key === "q" && !event.ctrlKey && !event.metaKey && !event.altKey)) {
      if (!["Shift", "Control", "Alt", "Meta"].includes(event.key)) {
        activeMacroBuffer.push({
          key: event.key,
          code: event.code,
          shiftKey: event.shiftKey,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          metaKey: event.metaKey,
        });
      }
    }

    // Pending Ctrl+w window command (#4): h/l/w/o/v/s/q/</>/=
    if (pendingWindowCmd) {
      if (Date.now() - pendingWindowAt > 1500) {
        pendingWindowCmd = false;
        syncPendingDisplay();
      } else {
        pendingWindowCmd = false;
        syncPendingDisplay();
        const wk = event.key;
        event.preventDefault();
        event.stopPropagation();
        if (wk === "h" || wk === "ArrowLeft") {
          if (state.pane === "workbench") activatePane("chat");
          else if (state.pane === "chat") activatePane("sidebar");
          return;
        }
        if (wk === "l" || wk === "ArrowRight") {
          if (state.pane === "sidebar") activatePane("chat");
          else if (state.pane === "chat" && findWorkbenchContainer()) activatePane("workbench");
          return;
        }
        if (wk === "w") {
          if (state.pane === "sidebar") activatePane("chat");
          else if (state.pane === "chat") activatePane(findWorkbenchContainer() ? "workbench" : "sidebar");
          else activatePane("sidebar");
          return;
        }
        if (wk === "o") {
          if (findWorkbenchContainer()) dispatchHostChord("j", "KeyJ");
          activatePane("chat");
          flashVimStatus("Maximized Chat");
          return;
        }
        if (wk === "v" || wk === "s") {
          dispatchHostChord("j", "KeyJ");
          return;
        }
        if (wk === "q" || wk === "c") {
          if (state.pane === "workbench") {
            if (!closeActiveWorkbenchTab()) dispatchHostChord("j", "KeyJ");
          } else if (findWorkbenchContainer()) {
            dispatchHostChord("j", "KeyJ");
          }
          return;
        }
        if (wk === "<" || wk === "-") {
          resizeWorkbenchPane(-80);
          return;
        }
        if (wk === ">" || wk === "+") {
          resizeWorkbenchPane(80);
          return;
        }
        if (wk === "=") {
          resizeWorkbenchPane("reset");
          return;
        }
        return;
      }
    }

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
    // Also Ctrl+o/i jump list, Ctrl+^ alternate thread, Ctrl+r redo, Ctrl+w window prefix, Ctrl+u/d scroll!
    if (event.ctrlKey && !event.metaKey && !event.altKey) {
      if ((event.key === "^" || event.key === "6") && state.mode !== "insert") {
        event.preventDefault();
        event.stopPropagation();
        jumpVimAlternateThread();
        return;
      }
      if (!event.shiftKey) {
        if (event.key === "o" && state.mode !== "insert") {
          event.preventDefault();
          event.stopPropagation();
          jumpVimThreadHistory(-1);
          return;
        }
        if (event.key === "i" && state.mode !== "insert") {
          event.preventDefault();
          event.stopPropagation();
          jumpVimThreadHistory(1);
          return;
        }
        if (event.key === "r" && state.mode === "normal" && state.inComposer) {
          event.preventDefault();
          event.stopPropagation();
          document.execCommand("redo");
          return;
        }
        if (event.key === "w" && state.mode !== "insert") {
          pendingWindowCmd = true;
          pendingWindowAt = Date.now();
          syncPendingDisplay();
          event.preventDefault();
          event.stopPropagation();
          return;
        }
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
    }

    const mod = event.metaKey || event.ctrlKey;
    const editable = isEditableElement(event.target);
    const inEd = isMultiLineEditorTarget(event.target);

    if (event.key === "Escape" && !mod && !event.altKey && !event.shiftKey) {
      resetEditorVimPending();
      pendingWindowCmd = false;
      pendingMacroStart = false;
      pendingMacroPlay = false;
      pendingMarkSet = false;
      pendingMarkJump = false;
      if (state.mode === "visual" || state.mode === "visual-line") {
        event.preventDefault();
        event.stopPropagation();
        if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) {
          applyNormalBlockCaret(event.target);
        } else {
          window.getSelection()?.collapseToStart();
        }
        setState({ mode: "normal", pendingCmd: "" });
        return;
      }
      if (state.mode === "insert" && inEd) {
        event.preventDefault();
        event.stopPropagation();
        if (event.target instanceof HTMLElement) applyNormalBlockCaret(event.target);
        const zone = detectFocusZone(event.target);
        setState({ mode: "normal", pane: zone === "workbench" ? "workbench" : "chat", inComposer: true, pendingCmd: "" });
        return;
      }
      if (state.mode === "insert" || (editable && !inEd)) {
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
        activatePane(state.pane === "workbench" ? "workbench" : "chat");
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

    if (state.mode === "insert" || mod || event.altKey) {
      // If user presses Cmd+V / Ctrl+V while in Normal mode inside an editor with a 1-char block caret,
      // collapse the block caret and switch to Insert so paste doesn't overwrite the char under cursor!
      if (mod && !event.altKey && event.key.toLowerCase() === "v" && state.mode === "normal" && state.inComposer && event.target instanceof HTMLElement) {
        collapseBlockCaret(event.target);
        setState({ mode: "insert", inComposer: true, pendingCmd: "" });
      }
      return;
    }

    // Pending thread marks (m<a-z> / '<a-z>) (#1)
    if (pendingMarkSet) {
      pendingMarkSet = false;
      syncPendingDisplay();
      event.preventDefault();
      event.stopPropagation();
      if (/^[a-z]$/.test(event.key)) setVimThreadMark(event.key);
      return;
    }
    if (pendingMarkJump) {
      pendingMarkJump = false;
      syncPendingDisplay();
      event.preventDefault();
      event.stopPropagation();
      if (/^[a-z]$/.test(event.key)) jumpVimThreadMark(event.key);
      return;
    }

    // Pending macro start (`q<a-z>`) or replay (`@<a-z>` / `@@`) (#5)
    if (pendingMacroStart) {
      pendingMacroStart = false;
      event.preventDefault();
      event.stopPropagation();
      if (/^[a-z]$/.test(event.key)) {
        activeMacroName = event.key;
        activeMacroBuffer = [];
        setState({ recordingMacro: event.key, pendingCmd: "" });
        flashVimStatus(`Recording @${event.key}`);
      } else {
        syncPendingDisplay();
      }
      return;
    }
    if (pendingMacroPlay) {
      pendingMacroPlay = false;
      syncPendingDisplay();
      event.preventDefault();
      event.stopPropagation();
      const reg = event.key === "@" ? lastMacroName : (/^[a-z]$/.test(event.key) ? event.key : null);
      if (reg) {
        replayMacro(reg, event.target instanceof HTMLElement ? event.target : null);
      }
      return;
    }
    if (state.mode === "normal" && activeMacroBuffer && event.key === "q" && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      const reg = activeMacroName;
      const buf = activeMacroBuffer;
      activeMacroName = null;
      activeMacroBuffer = null;
      if (reg) {
        macroRegisters.set(reg, buf);
        flashVimStatus(`Recorded @${reg} (${buf.length} keys)`);
      }
      setState({ recordingMacro: null, pendingCmd: "" });
      return;
    }
    if (state.mode === "normal" && event.key === "@") {
      pendingMacroPlay = true;
      syncPendingDisplay();
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    // `:` opens Command-Line mode from any Normal or Visual state (pre-fills `'<,'>` in Visual!)
    if (event.key === ":") {
      event.preventDefault();
      event.stopPropagation();
      const prefix = state.mode === "visual" || state.mode === "visual-line" ? "'<,'>" : "";
      openVimPrompt({ mode: "command", promptPrefix: prefix, pendingCmd: "" });
      return;
    }

    // Editor Normal / Visual mode (Chat composer OR Workbench multi-line editor)
    if (state.inComposer && inEd && event.target instanceof HTMLElement) {
      if (state.mode === "normal" && event.key === "*" && !getEditorVimPendingDisplay()) {
        const word = getWordUnderCursor(event.target);
        if (word) {
          event.preventDefault();
          event.stopPropagation();
          runVimThreadSearch(word, 1, true);
          return;
        }
      }
      if (state.mode === "normal" && event.key === "q" && !event.shiftKey && !getEditorVimPendingDisplay()) {
        pendingMacroStart = true;
        syncPendingDisplay();
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const submode = state.mode === "visual" ? "visual" : state.mode === "visual-line" ? "visual-line" : "normal";
      const res = handleEditorVimKey(event.target, event, submode);
      if (res.handled) {
        event.preventDefault();
        event.stopPropagation();
        if (res.exitedTop && state.pane === "chat") {
          activatePane("chat");
          stepTimelineRow(-1);
          return;
        }
        if (res.triggerEmoji) {
          setState({ emojiPickerOpen: true, pendingCmd: "" });
          return;
        }
        if (res.nextMode) {
          if (res.nextMode === "insert") collapseBlockCaret(event.target);
          else if (res.nextMode === "normal") applyNormalBlockCaret(event.target);
          setState({ mode: res.nextMode, inComposer: true, pendingCmd: getEditorVimPendingDisplay() });
        } else {
          syncPendingDisplay();
        }
        return;
      }
      // Never let unhandled printable keys, Backspace, Delete, or Enter mutate the buffer in Normal/Visual mode!
      if (event.key === "Backspace") {
        event.preventDefault();
        event.stopPropagation();
        if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) {
          const p = Math.max(0, (event.target.selectionStart ?? 0) - 1);
          event.target.setSelectionRange(p, p < event.target.value.length && event.target.value[p] !== "\n" ? p + 1 : p);
        }
        return;
      }
      if (event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) {
          const p = Math.min(event.target.value.length, (event.target.selectionStart ?? 0) + 1);
          event.target.setSelectionRange(p, p < event.target.value.length && event.target.value[p] !== "\n" ? p + 1 : p);
        }
        return;
      }
      if (event.key.length === 1 || event.key === "Delete" || event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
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
        const input = findVisibleWorkbenchInput();
        if (input) {
          input.focus();
          collapseBlockCaret(input);
          setState({ mode: "insert", pane: "workbench", inComposer: isMultiLineEditorTarget(input) });
          event.preventDefault();
          return;
        }
      }
      if (focusComposerElement()) {
        collapseBlockCaret(findComposerElement());
        setState({ mode: "insert", pane: "chat", inComposer: true });
        event.preventDefault();
      }
      return;
    }

    // Enter -> context open / insert (never hijack Enter on a focused button, link, or summary!)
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
      if (event.target instanceof HTMLElement && event.target.closest('button, a[href], [role="button"], summary')) {
        return;
      }
      if (state.pane === "chat") {
        if (focusComposerElement()) {
          collapseBlockCaret(findComposerElement());
          setState({ mode: "insert", pane: "chat", inComposer: true });
          event.preventDefault();
        }
        return;
      }
      if (state.pane === "workbench") {
        const input = findVisibleWorkbenchInput();
        if (input) {
          input.focus();
          collapseBlockCaret(input);
          setState({ mode: "insert", pane: "workbench", inComposer: isMultiLineEditorTarget(input) });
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

    // Half-page scroll u / d, bottom G, top gg (works in Sidebar too!)
    if ((key === "d" || key === "u") && state.pane !== "sidebar") {
      if (scrollPane(state.pane, key === "d" ? "half-down" : "half-up")) event.preventDefault();
      return;
    }
    if (key === "G") {
      if (state.pane === "sidebar") {
        const items = visibleSidebarItems();
        const last = items[items.length - 1];
        if (last) { last.focus(); last.scrollIntoView?.({ block: "nearest" }); event.preventDefault(); }
        return;
      }
      if (state.pane === "chat") {
        const rows = timelineRows();
        if (rows.length) highlightRow(rows[rows.length - 1] ?? null);
      }
      if (scrollPane(state.pane, "bottom")) event.preventDefault();
      return;
    }
    if (key === "g" && !event.shiftKey) {
      const now = Date.now();
      if (now - lastGAt < 500) {
        lastGAt = 0;
        if (state.pane === "sidebar") {
          const first = visibleSidebarItems()[0];
          if (first) { first.focus(); first.scrollIntoView?.({ block: "nearest" }); event.preventDefault(); }
          return;
        }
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

    // In-thread & Sidebar search: / forward, ? backward, n / N jumps next / prev match
    if (key === "/" && !event.shiftKey) {
      event.preventDefault();
      openVimPrompt({
        mode: "search",
        promptPrefix: "",
        searchDirection: 1,
        searchScope: state.pane === "sidebar" ? "sidebar" : "chat",
      });
      return;
    }
    if (key === "?") {
      event.preventDefault();
      if (Date.now() - lastGAt < 500) {
        lastGAt = 0;
        toggleShortcutsModal();
        return;
      }
      openVimPrompt({
        mode: "search",
        promptPrefix: "",
        searchDirection: -1,
        searchScope: state.pane === "sidebar" ? "sidebar" : "chat",
      });
      return;
    }
    if (key === "n" || key === "N") {
      if (state.pane === "sidebar" && lastSidebarSearchQuery) {
        event.preventDefault();
        runVimSidebarSearch(lastSidebarSearchQuery, key === "n" ? 1 : -1);
        return;
      }
      if (lastSearchQuery && state.pane === "chat") {
        event.preventDefault();
        const dir: 1 | -1 = key === "n" ? lastSearchDirection : (lastSearchDirection === 1 ? -1 : 1);
        runVimThreadSearch(lastSearchQuery, dir);
        return;
      }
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

    // Thread marks in Normal mode: m<a-z> set mark, '<a-z> / `<a-z> jump to mark (#1)
    if (key === "m" && !event.shiftKey) {
      pendingMarkSet = true;
      syncPendingDisplay();
      event.preventDefault();
      return;
    }
    if ((key === "'" || key === "`") && !event.shiftKey) {
      pendingMarkJump = true;
      syncPendingDisplay();
      event.preventDefault();
      return;
    }

    // w -> toggle Workbench (Cmd+J / Ctrl+J)
    if (key === "w" && !event.shiftKey) {
      event.preventDefault();
      dispatchHostChord("j", "KeyJ");
      return;
    }
  };

  const onWindowClick = () => {
    setTimeout(() => recordVimThreadVisit(), 0);
  };

  window.addEventListener("focusin", onFocusIn, true);
  window.addEventListener("mousedown", onMouseDown, true);
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("click", onWindowClick, true);
  return () => {
    window.removeEventListener("focusin", onFocusIn, true);
    window.removeEventListener("mousedown", onMouseDown, true);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("click", onWindowClick, true);
    resetEditorVimPending();
    pendingWindowCmd = false;
    pendingMacroStart = false;
    pendingMacroPlay = false;
    pendingMarkSet = false;
    pendingMarkJump = false;
    activeMacroBuffer = null;
    activeMacroName = null;
    previousPromptFocusEl = null;
    jumpList = [];
    jumpIdx = -1;
    clearSearchHighlights();
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = null;
    focusedRowId = null;
    setState(INITIAL_STATE);
    clearPaneVisuals();
  };
}
