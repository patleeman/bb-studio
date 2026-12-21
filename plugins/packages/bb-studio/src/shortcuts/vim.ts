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
import { isTextField } from "../kit/ui/typing-target";
import type { StudioSettingKey } from "../settings/schema";
import {
  cycleWorkbenchTab,
  detectFocusZone,
  findChatScrollContainer,
  findComposerElement,
  findPageEditorElement,
  findWorkbenchContainer,
  findWorkbenchScrollContainer,
  focusChatBrowseElement,
  focusComposerElement,
  focusWorkbenchElement,
  getSidebarShortcutActions,
  getWorkbenchTabButtons,
  hasOpenOverlay,
  isPageEditorTarget,
  isWorkbenchEmpty,
  toggleShortcutsModal,
} from "./state";
import { runExtendedVimCommand } from "./vim-commands";
import {
  appendTextToComposer,
  applySedReplace,
  clearEditorRedo,
  collapseBlockCaret,
  getEditorVimPendingDisplay,
  getWordUnderCursor,
  handleEditorVimKey,
  insertEmojiAtComposerSelection,
  isSyntheticVimKey,
  listVimRegisters,
  pushUndoSnapshot,
  redoEditorVim,
  resetEditorVimPending,
} from "./vim-editor";
import { hideBlockCaret, scheduleBlockCaretUpdate, updateBlockCaret } from "./vim-caret";

export type VimMode = "normal" | "insert" | "visual" | "visual-line" | "command" | "search";
export type VimPane =
  | "sidebar"
  | "chat"
  | "composer"
  | "workbench"
  | "project-threads"
  | "project-notes"
  | "project-automations";

export interface VimState {
  enabled: boolean;
  mode: VimMode;
  pane: VimPane;
  /** True when the caret is inside an editor (Chat composer or Workbench plain textarea) in Normal/Visual mode. */
  inComposer: boolean;
  /** Quick-emoji bar open from Visual mode `e`. */
  emojiPickerOpen: boolean;
  /** Initial text for `:` command bar (e.g. `'<,'>` when opened from Visual mode) or `/` search bar. */
  promptPrefix: string;
  /** Transient status message (e.g. "3 substitutions", "Yanked message", "2/5 matches"). */
  statusMessage: string | null;
  /** Live pending key sequence (`showcmd`), e.g. "d", "ci", "3", "^W", "\"a", "m", "'". */
  pendingCmd: string;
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

// --- Window control prefix (Ctrl+w) (#4) ---
let pendingWindowCmd = false;
let pendingWindowAt = 0;
let pendingG = false;
let pendingGTimer: ReturnType<typeof setTimeout> | null = null;

function setPendingG(active: boolean): void {
  pendingG = active;
  if (pendingGTimer) {
    clearTimeout(pendingGTimer);
    pendingGTimer = null;
  }
  if (active) {
    pendingGTimer = setTimeout(() => {
      pendingG = false;
      pendingGTimer = null;
      syncPendingDisplay();
    }, 1000);
  }
  syncPendingDisplay();
}

// --- Jump list (Ctrl+o / Ctrl+i / Ctrl+^ / :b#) & Thread marks (m<a-z> / '<a-z>) (#1) ---
const MARKS_STORAGE_KEY = "bb-studio:vim-thread-marks";
let jumpList: string[] = [];
let jumpIdx = -1;
let pendingJumpTargetId: string | null = null;
let pendingJumpTimer: ReturnType<typeof setTimeout> | null = null;
let pendingMarkSet = false;
let pendingMarkJump = false;
let threadMarks: Record<string, { threadId: string; title: string }> = {};

function setPendingJumpTarget(threadId: string | null): void {
  pendingJumpTargetId = threadId;
  if (pendingJumpTimer) clearTimeout(pendingJumpTimer);
  pendingJumpTimer = threadId
    ? setTimeout(() => { pendingJumpTargetId = null; pendingJumpTimer = null; }, 500)
    : null;
}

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
  if (!id) return;
  if (pendingJumpTargetId) {
    if (id === pendingJumpTargetId) {
      setPendingJumpTarget(null);
    }
    return;
  }
  if (jumpIdx >= 0 && jumpList[jumpIdx] === id) return;
  clearSearchHighlights();
  jumpList = [...jumpList.slice(0, jumpIdx + 1), id].slice(-40);
  jumpIdx = jumpList.length - 1;
}

function openSidebarThreadById(threadId: string, suppressRecord = true): boolean {
  if (typeof document === "undefined") return false;
  const el = document.querySelector<HTMLElement>(
    `[data-testid="bot-sidebar"] [data-sidebar-nav-item][data-thread-id="${CSS.escape(threadId)}"]`,
  );
  if (!el) return false;
  if (suppressRecord) setPendingJumpTarget(threadId);
  el.click();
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
  if (!openSidebarThreadById(mark.threadId, false)) {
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
        : pendingG
          ? "g"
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

type ProjectSubPane = "threads" | "chat" | "notes" | "automations";

function isProjectOverviewActive(): boolean {
  return typeof document !== "undefined" && Boolean(document.querySelector('[data-testid="project-overview"]'));
}

function findProjectPaneElement(sub: ProjectSubPane): HTMLElement | null {
  if (typeof document === "undefined") return null;
  return document.querySelector<HTMLElement>(`[data-vim-project-pane="${sub}"]`);
}

function detectProjectPane(target: EventTarget | null): VimPane | null {
  if (!(target instanceof HTMLElement)) return null;
  const host = target.closest<HTMLElement>("[data-vim-project-pane]");
  const kind = host?.getAttribute("data-vim-project-pane");
  if (kind === "threads") return "project-threads";
  if (kind === "notes") return "project-notes";
  if (kind === "automations") return "project-automations";
  if (kind === "chat") return isComposerTarget(target) ? "composer" : "chat";
  return null;
}

function isProjectListPane(pane: VimPane): pane is "project-threads" | "project-notes" | "project-automations" {
  return pane === "project-threads" || pane === "project-notes" || pane === "project-automations";
}

function projectSubForPane(pane: "project-threads" | "project-notes" | "project-automations"): ProjectSubPane {
  return pane === "project-threads" ? "threads" : pane === "project-notes" ? "notes" : "automations";
}

function moveProjectPaneRow(pane: "project-threads" | "project-notes" | "project-automations", delta: 1 | -1): boolean {
  const container = findProjectPaneElement(projectSubForPane(pane));
  if (!container) return false;
  const rows = Array.from(container.querySelectorAll<HTMLElement>("[data-vim-row]"));
  if (rows.length === 0) return false;
  const active = document.activeElement instanceof HTMLElement ? document.activeElement.closest<HTMLElement>("[data-vim-row]") : null;
  let idx = active ? rows.indexOf(active) : -1;
  if (idx === -1 && pane === "project-threads") {
    idx = rows.findIndex((r) => r.getAttribute("aria-selected") === "true");
  }
  const nextIdx = idx === -1 ? (delta > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, idx + delta));
  const target = rows[nextIdx];
  if (!target) return false;
  target.focus();
  target.scrollIntoView?.({ block: "nearest" });
  if (pane === "project-threads") target.click();
  return true;
}

function dispatchProjectVimAction(action: "new-thread" | "focus-note-input" | "focus-chat-composer"): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("studio:project-vim-action", { detail: { action } }));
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
  if (isProjectListPane(pane)) {
    return findProjectPaneElement(projectSubForPane(pane));
  }
  const projectChat = isProjectOverviewActive() ? findProjectPaneElement("chat") : null;
  const threadWin = (projectChat ?? document).querySelector<HTMLElement>("[data-thread-window]");
  const scrollFooter = threadWin?.querySelector<HTMLElement>("[data-scroll-footer]") ?? null;
  if (pane === "composer") {
    const comp = findComposerElement();
    const shell =
      comp?.closest<HTMLElement>('[data-promptbox-shell], [data-slot="composer"]') ??
      threadWin?.querySelector<HTMLElement>('[data-promptbox-shell], [data-slot="composer"]');
    if (shell) return shell;
    if (scrollFooter) return scrollFooter;
    return comp;
  }
  if (projectChat) return projectChat;
  // Transcript pane ("chat"): if BB's BottomAnchoredScrollBody has a sibling [data-scroll-footer],
  // target the transcript sibling so dimming Chat never dims the Composer (and vice versa)!
  if (scrollFooter?.previousElementSibling instanceof HTMLElement) {
    return scrollFooter.previousElementSibling;
  }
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
    [data-studio-vim-caret="normal"] { caret-color: transparent !important; caret-shape: block; }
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
        const endOffset = Math.min(val.length, idx + qLower.length);
        if (idx < val.length && endOffset > idx) {
          try {
            const range = document.createRange();
            range.setStart(node, idx);
            range.setEnd(node, endOffset);
            if (currentRow && row === currentRow) currentRanges.push(range);
            else allRanges.push(range);
          } catch {
            // Skip exotic UTF-16 length-changing case folds safely
          }
        }
        idx += Math.max(1, qLower.length);
        if (allRanges.length + currentRanges.length >= 250) break;
      }
    }
  }
  if (allRanges.length) highlights.set("studio-vim-search", new g.Highlight(...allRanges));
  if (currentRanges.length) highlights.set("studio-vim-search-current", new g.Highlight(...currentRanges));
}

const markedPaneEls = new Set<HTMLElement>();
let markedCaretEl: HTMLElement | null = null;
let markedRowEl: HTMLElement | null = null;

function clearRowHighlight(): void {
  if (markedRowEl) {
    markedRowEl.removeAttribute(ROW_ATTR);
    markedRowEl = null;
  }
  clearSearchHighlights();
}

function clearMarkedPaneAndCaret(): void {
  for (const el of markedPaneEls) {
    el.removeAttribute(ACTIVE_ATTR);
    el.removeAttribute(DIM_ATTR);
  }
  markedPaneEls.clear();
  if (markedCaretEl) {
    markedCaretEl.removeAttribute(CARET_ATTR);
    markedCaretEl = null;
  }
  hideBlockCaret();
}

function clearPaneVisuals(): void {
  clearMarkedPaneAndCaret();
  clearRowHighlight();
}

function syncPaneVisuals(): void {
  if (typeof document === "undefined") return;
  if (!state.enabled) {
    if (markedPaneEls.size === 0 && !markedCaretEl && !markedRowEl) return;
    clearPaneVisuals();
    return;
  }
  clearMarkedPaneAndCaret();
  const panes: VimPane[] = isProjectOverviewActive()
    ? ["sidebar", "project-threads", "chat", "composer", "project-notes", "project-automations", "workbench"]
    : ["sidebar", "chat", "composer", "workbench"];
  const activeEl = findPaneElement(state.pane);
  if (activeEl) {
    activeEl.setAttribute(ACTIVE_ATTR, "true");
    markedPaneEls.add(activeEl);
  }
  for (const p of panes) {
    if (p === state.pane) continue;
    // Never dim Chat when Composer is active — you read the transcript while typing in its input area.
    if (state.pane === "composer" && p === "chat") continue;
    const el = findPaneElement(p);
    if (!el || el === activeEl) continue;
    // Never dim an ancestor of the active pane (e.g. simple DOMs where composer sits inside [data-thread-window]).
    if (activeEl && el.contains(activeEl)) continue;
    el.setAttribute(DIM_ATTR, "true");
    markedPaneEls.add(el);
  }
  if (state.inComposer && state.mode === "normal") {
    ensureSearchHighlightStyles();
    const activeEd = document.activeElement instanceof HTMLElement && isMultiLineEditorTarget(document.activeElement)
      ? document.activeElement
      : (findComposerElement() ?? findPageEditorElement("main"));
    if (activeEd) {
      activeEd.setAttribute(CARET_ATTR, "normal");
      markedCaretEl = activeEd;
      updateBlockCaret(activeEd);
    }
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
  markedRowEl = row;
  const scroller = findChatScrollContainer();
  if (scroller && typeof WheelEvent === "function") {
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
  }
  row.scrollIntoView?.({ block: "nearest", behavior: "auto" });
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
  if (document.activeElement instanceof HTMLElement && isTextField(document.activeElement)) {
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
  setState({ mode: "insert", pane: "composer", inComposer: true });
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
  const prevFocus = previousPromptFocusEl;
  previousPromptFocusEl = null;
  setState({ mode: "normal", promptPrefix: "" });
  const restorePromptFocusIfLost = () => {
    if (typeof document === "undefined") return;
    const active = document.activeElement;
    const dropped =
      !active ||
      active === document.body ||
      active === document.documentElement ||
      Boolean((active as HTMLElement).closest?.('[data-testid="vim-command-bar"]'));
    if (!dropped) return;
    if (prevFocus && prevFocus.isConnected && !prevFocus.closest('[data-testid="vim-command-bar"]')) {
      prevFocus.focus({ preventScroll: true });
      if (state.inComposer) collapseBlockCaret(prevFocus);
    } else if (state.pane === "sidebar") {
      getSidebarShortcutActions()?.focusSidebar();
    } else if (state.pane === "composer") {
      findComposerElement()?.focus({ preventScroll: true });
    } else if (state.pane === "workbench") {
      focusWorkbenchElement();
    } else if (isProjectListPane(state.pane)) {
      findProjectPaneElement(projectSubForPane(state.pane))?.focus({ preventScroll: true });
    } else {
      focusChatBrowseElement();
    }
  };
  if (!cmd) {
    restorePromptFocusIfLost();
    return;
  }
  if (commandHistory[commandHistory.length - 1] !== cmd) {
    commandHistory = [...commandHistory.slice(-29), cmd];
  }

  // sed substitution: :s/old/new/g, :%s/old/new/g, :'<,'>s/old/new/g
  if (/^(?:%|'<,'>)?s[^\w\s]/.test(cmd)) {
    const targetEd =
      prevFocus && prevFocus.isConnected && isMultiLineEditorTarget(prevFocus)
        ? prevFocus
        : findComposerElement();
    if (!targetEd) {
      flashVimStatus("No editor to substitute in");
      restorePromptFocusIfLost();
      return;
    }
    const res = applySedReplace(targetEd, cmd);
    targetEd.focus({ preventScroll: true });
    collapseBlockCaret(targetEd);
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

  if (v === "w" || v === "wq" || v === "send") {
    const sendBtn = document.querySelector<HTMLElement>(
      '[data-slot="composer"] button[type="submit"], button[aria-label*="Send" i], [data-testid*="send"]',
    );
    if (sendBtn && !sendBtn.hasAttribute("disabled")) {
      sendBtn.click();
      flashVimStatus("Sent");
    } else {
      flashVimStatus("Nothing to send");
    }
    restorePromptFocusIfLost();
    return;
  }
  if (v === "q" || v === "close") {
    if (state.pane === "workbench") {
      if (closeActiveWorkbenchTab(prevFocus)) {
        flashVimStatus("Closed tab");
      } else {
        flashVimStatus("Tab cannot be closed");
      }
      restorePromptFocusIfLost();
      return;
    }
    const activeId = getSidebarShortcutActions()?.activeThreadId();
    if (activeId) {
      getSidebarShortcutActions()?.archiveThread(activeId);
      flashVimStatus("Archived thread");
    }
    restorePromptFocusIfLost();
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
    restorePromptFocusIfLost();
    return;
  }
  if (v === "only" || v === "on") {
    if (findWorkbenchContainer()) {
      dispatchHostChord("j", "KeyJ");
      activatePane("chat");
      flashVimStatus("Maximized Chat");
    } else {
      flashVimStatus("Already maximized");
      restorePromptFocusIfLost();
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
    restorePromptFocusIfLost();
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
    restorePromptFocusIfLost();
    return;
  }

  const handled = runExtendedVimCommand(cmd, {
    closeActiveTab: () => closeActiveWorkbenchTab(prevFocus),
    dispatchChord: dispatchHostChord,
    flash: flashVimStatus,
    setSetting: setSettingCallback ?? undefined,
    getSetting: getSettingCallback ?? undefined,
    disableVim: disableVimCallback ?? undefined,
    inWorkbench: state.pane === "workbench",
  });
  if (handled) {
    if (v === "theme" || v === "set" || v === "tabclose" || v === "tabc" || v === "tabnext" || v === "tabn" || v === "bn" || v === "tabprev" || v === "tabp" || v === "bp") {
      restorePromptFocusIfLost();
    }
    return;
  }

  flashVimStatus(`Unknown command: :${cmd}`);
  restorePromptFocusIfLost();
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
      if (state.inComposer) collapseBlockCaret(prev);
    } else if (state.pane === "sidebar") {
      getSidebarShortcutActions()?.focusSidebar();
    } else if (state.pane === "composer") {
      findComposerElement()?.focus({ preventScroll: true });
    } else if (state.pane === "workbench") {
      focusWorkbenchElement();
    } else if (isProjectListPane(state.pane)) {
      findProjectPaneElement(projectSubForPane(state.pane))?.focus({ preventScroll: true });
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

function isComposerTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const composer = findComposerElement();
  return !!composer && (target === composer || composer.contains(target));
}

function hasOpenModalOverlay(): boolean {
  return hasOpenOverlay();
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
  const tabs = getWorkbenchTabButtons();
  const target = tabs[digit - 1];
  if (!target) return false;
  target.button.click();
  return true;
}

function closeActiveWorkbenchTab(preferEl?: EventTarget | null): boolean {
  const panel = findWorkbenchContainer(preferEl);
  const tabs = getWorkbenchTabButtons(panel);
  const active = tabs.find((t) => t.isActive);
  if (!active) return false;
  const closeBtn = active.root.querySelector<HTMLElement>(
    '[data-tab-pill-close], button[aria-label*="Close" i], [data-testid*="close"]',
  );
  if (closeBtn) {
    closeBtn.click();
    return true;
  }
  return false;
}

function scrollPane(pane: VimPane, amount: number | "top" | "bottom" | "half-up" | "half-down"): boolean {
  const scroller = pane === "workbench" ? findWorkbenchScrollContainer() : findChatScrollContainer();
  if (!scroller) return false;
  const scrollingUp = amount === "top" || amount === "half-up" || (typeof amount === "number" && amount < 0);
  if (typeof WheelEvent === "function") {
    // Disengage BB's ScrollPositionKeeper sticky-bottom while an agent is streaming and register an active input session.
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: scrollingUp ? -120 : 120, bubbles: true }));
  }
  const beforeTop = scroller.scrollTop;
  if (amount === "top") {
    scroller.scrollTo({ top: 0, behavior: "auto" });
    if (scroller.scrollTop === beforeTop && beforeTop > 0) scroller.scrollTop = 0;
  } else if (amount === "bottom") {
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: "auto" });
    if (scroller.scrollTop === beforeTop && scroller.scrollHeight > scroller.clientHeight) {
      scroller.scrollTop = scroller.scrollHeight;
    }
    if (pane === "chat" && typeof document !== "undefined") {
      const toBottomBtn = document.querySelector<HTMLElement>('[data-scroll-overlay] button[aria-label*="bottom" i]');
      if (toBottomBtn && toBottomBtn.offsetParent !== null) {
        toBottomBtn.click();
      }
    }
  } else {
    const delta =
      amount === "half-up" || amount === "half-down"
        ? (amount === "half-down" ? 1 : -1) * Math.max(240, Math.round((scroller.clientHeight || 840) * 0.55))
        : amount;
    scroller.scrollBy({ top: delta, behavior: "auto" });
    if (scroller.scrollTop === beforeTop && scroller.scrollHeight > scroller.clientHeight) {
      scroller.scrollTop = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, beforeTop + delta));
    }
  }
  return true;
}

function pageScrollEditor(target: HTMLElement, down: boolean): boolean {
  if (target.isContentEditable) {
    const sel = window.getSelection() as (Selection & { modify?: (a: string, d: string, g: string) => void }) | null;
    if (sel && typeof sel.modify === "function") {
      const scroller = state.pane === "workbench" ? findWorkbenchScrollContainer() : findChatScrollContainer();
      const viewH = scroller?.clientHeight || (typeof window !== "undefined" ? window.innerHeight : 720);
      const lh = parseFloat(window.getComputedStyle(target).lineHeight || "24") || 24;
      const lines = Math.max(5, Math.min(30, Math.round((viewH * 0.5) / lh)));
      const alter = state.mode === "visual" || state.mode === "visual-line" ? "extend" : "move";
      const dir = down ? "forward" : "backward";
      for (let i = 0; i < lines; i++) sel.modify(alter, dir, "line");
    }
    const scrolled = scrollPane(state.pane, down ? "half-down" : "half-up");
    scheduleBlockCaretUpdate(target);
    return scrolled || Boolean(sel);
  }
  return scrollPane(state.pane, down ? "half-down" : "half-up");
}

function findVisibleWorkbenchInput(): HTMLElement | null {
  const pageEd = findPageEditorElement("workbench");
  if (pageEd) return pageEd;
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

/** True when BlockNote's slash/mention suggestion popup is open (so Escape closes the popup instead of leaving Insert mode). */
function hasOpenPageSuggestionMenu(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector(".bn-suggestion-menu, .bn-grid-suggestion-menu"));
}

/** True for embedded terminals & full editors (xterm, CodeMirror, Monaco) that own Esc/Ctrl+h/Ctrl+l themselves. */
function isPassthroughEditor(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest('.xterm, .cm-editor, .monaco-editor, [data-vim-passthrough]'));
}

function isMultiLineEditorTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (isPassthroughEditor(target)) return false;
  if (isComposerTarget(target)) return true;
  if (isPageEditorTarget(target)) return true;
  // Plain multi-line editors inside Workbench (excluding xterm/CodeMirror/Monaco)
  if (detectFocusZone(target) === "workbench") {
    return target.tagName === "TEXTAREA" || target.isContentEditable;
  }
  return false;
}

let pendingWorkbenchOpenTimers: Array<ReturnType<typeof setTimeout>> = [];

function cancelPendingWorkbenchOpen(): void {
  for (const t of pendingWorkbenchOpenTimers) clearTimeout(t);
  pendingWorkbenchOpenTimers = [];
}

function openAndFocusWorkbench(): void {
  if (findWorkbenchContainer()) {
    activatePane("workbench");
    return;
  }
  cancelPendingWorkbenchOpen();
  dispatchHostChord("j", "KeyJ");
  for (const delay of [25, 75, 160, 300]) {
    const t = setTimeout(() => {
      if (!state.enabled) return;
      if (findWorkbenchContainer()) {
        cancelPendingWorkbenchOpen();
        activatePane("workbench");
      }
    }, delay);
    pendingWorkbenchOpenTimers.push(t);
  }
}

function activatePane(pane: VimPane): void {
  cancelPendingWorkbenchOpen();
  resetEditorVimPending();
  pendingWindowCmd = false;
  pendingMarkSet = false;
  pendingMarkJump = false;
  // Auto-close an empty Workbench (nothing open) when leaving it for another pane.
  const shouldCloseEmptyWorkbench =
    state.pane === "workbench" && pane !== "workbench" && (() => {
      const wb = findWorkbenchContainer();
      return Boolean(wb && isWorkbenchEmpty(wb));
    })();
  if (pane === "sidebar") {
    setState({ mode: "normal", pane: "sidebar", inComposer: false, emojiPickerOpen: false, pendingCmd: "" });
    getSidebarShortcutActions()?.focusSidebar();
  } else if (isProjectListPane(pane)) {
    const el = findProjectPaneElement(projectSubForPane(pane));
    if (!el) return;
    setState({ mode: "normal", pane, inComposer: false, emojiPickerOpen: false, pendingCmd: "" });
    const rows = Array.from(el.querySelectorAll<HTMLElement>("[data-vim-row]"));
    const preferred =
      (pane === "project-threads" ? rows.find((r) => r.getAttribute("aria-selected") === "true") : null) ??
      rows[0] ??
      el;
    preferred.focus();
    preferred.scrollIntoView?.({ block: "nearest" });
  } else if (pane === "composer") {
    const comp = findComposerElement();
    if (!comp) return;
    comp.focus();
    collapseBlockCaret(comp);
    setState({ mode: "normal", pane: "composer", inComposer: true, emojiPickerOpen: false, pendingCmd: "" });
  } else if (pane === "workbench") {
    if (!findWorkbenchContainer()) return;
    setState({ mode: "normal", pane: "workbench", inComposer: false, emojiPickerOpen: false, pendingCmd: "" });
    focusWorkbenchElement();
  } else {
    setState({ mode: "normal", pane: "chat", inComposer: false, emojiPickerOpen: false, pendingCmd: "" });
    if (isProjectOverviewActive()) {
      const chatPane = findProjectPaneElement("chat");
      if (chatPane) {
        chatPane.focus();
      } else {
        focusChatBrowseElement();
      }
    } else {
      focusChatBrowseElement();
    }
  }
  if (shouldCloseEmptyWorkbench) {
    dispatchHostChord("j", "KeyJ");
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
  const initialEditable = isTextField(document.activeElement);
  const initialZone = detectFocusZone(document.activeElement);
  const initialInComposer = isComposerTarget(document.activeElement);
  const initialProjectPane = detectProjectPane(document.activeElement);
  setState({
    enabled: true,
    mode: initialEditable ? "insert" : "normal",
    pane:
      initialProjectPane ??
      (initialZone === "sidebar"
        ? "sidebar"
        : initialZone === "workbench"
          ? "workbench"
          : initialZone === "composer" || initialInComposer
            ? "composer"
            : "chat"),
    inComposer: initialInComposer,
    emojiPickerOpen: false,
    promptPrefix: "",
    statusMessage: null,
  });

  const clearAllPending = () => {
    resetEditorVimPending();
    pendingWindowCmd = false;
    pendingMarkSet = false;
    pendingMarkJump = false;
    setPendingG(false);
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
    const inEd = isMultiLineEditorTarget(target);
    const projectPane = detectProjectPane(target);
    const pane: VimPane =
      projectPane ??
      (zone === "sidebar"
        ? "sidebar"
        : zone === "workbench"
          ? "workbench"
          : zone === "composer" || isComposerTarget(target)
            ? "composer"
            : "chat");
    if (isTextField(target)) {
      if (inEd && (state.mode === "normal" || state.mode === "visual" || state.mode === "visual-line") && state.inComposer) {
        setState({ ...promptClear, pane, inComposer: true });
      } else {
        setState({ ...promptClear, mode: "insert", pane, inComposer: inEd || pane === "composer" });
      }
    } else {
      setState({ ...promptClear, mode: "normal", pane, inComposer: false });
    }
  };

  const onMouseDown = (event: MouseEvent) => {
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (pendingWindowCmd || pendingMarkSet || pendingMarkJump || getEditorVimPendingDisplay()) {
      clearAllPending();
      setState({ pendingCmd: "" });
    }
    if (state.emojiPickerOpen && !target?.closest('[data-testid="vim-emoji-bar"]')) {
      setState({ emojiPickerOpen: false });
    }
    if (!target || target.closest('[data-testid="vim-command-bar"]')) return;
    // Never change active pane when clicking inside an open modal/popover/menu portal!
    if (hasOpenModalOverlay() || target.closest('[data-radix-popper-content-wrapper], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')) {
      return;
    }
    // Clicking inside an editor with the mouse while in Normal mode switches cleanly to Insert mode
    if (state.inComposer && state.mode === "normal" && isMultiLineEditorTarget(target)) {
      pushUndoSnapshot(target);
      setState({ mode: "insert", inComposer: true, pendingCmd: "" });
      return;
    }
    // Clicking non-focusable areas (e.g. Chat transcript text while Sidebar or Composer is active) updates active pane!
    if (!isTextField(target) && !target.closest('[data-slot="composer"], [data-promptbox], [data-promptbox-shell]')) {
      const zone = detectFocusZone(target);
      const projectPane = detectProjectPane(target);
      const pane: VimPane = projectPane ?? (zone === "sidebar" ? "sidebar" : zone === "workbench" ? "workbench" : "chat");
      if (document.activeElement instanceof HTMLElement && isTextField(document.activeElement)) {
        document.activeElement.blur();
      }
      if (pane !== state.pane || state.inComposer || state.mode !== "normal") {
        setState({ mode: "normal", pane, inComposer: false, pendingCmd: "" });
      }
    }
  };

  const onInput = (event: Event) => {
    // Clear stale redo history whenever the user edits or pastes fresh text directly
    if ((event.isTrusted || state.mode === "insert") && event.target instanceof HTMLElement) {
      clearEditorRedo(event.target);
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (isSyntheticVimKey()) return;
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (hasOpenModalOverlay()) return;

    // While inside the `:` command bar or `/` search bar, let that input handle keys itself.
    if (state.mode === "command" || state.mode === "search") return;

    // Hard passthrough for embedded terminals (xterm.js) & full editors (CodeMirror/Monaco):
    // never steal Esc, Ctrl+h, Ctrl+l, Ctrl+w, Ctrl+r, etc.
    // Ctrl+\ (Neovim <C-\><C-n>, macOS-safe) or Ctrl+ArrowLeft hops cleanly out to Chat.
    if (isPassthroughEditor(event.target)) {
      if (
        event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey &&
        (event.key === "\\" || event.code === "Backslash" || event.key === "ArrowLeft") &&
        state.pane === "workbench"
      ) {
        activatePane("chat");
        event.preventDefault();
        event.stopPropagation();
      }
      return;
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
        const projectActive = isProjectOverviewActive();
        if (wk === "h" || wk === "ArrowLeft") {
          if (state.pane === "workbench") activatePane("chat");
          else if (projectActive && (state.pane === "chat" || state.pane === "composer")) activatePane("project-threads");
          else if (projectActive && state.pane === "project-automations") activatePane("project-notes");
          else if (state.pane === "project-threads" || state.pane === "project-notes" || state.pane === "chat" || state.pane === "composer") activatePane("sidebar");
          return;
        }
        if (wk === "l" || wk === "ArrowRight") {
          if (state.pane === "sidebar") activatePane(projectActive ? "project-threads" : "chat");
          else if (projectActive && state.pane === "project-threads") activatePane("chat");
          else if (projectActive && state.pane === "project-notes") activatePane("project-automations");
          else if (state.pane === "chat" || state.pane === "composer" || state.pane === "project-automations") openAndFocusWorkbench();
          return;
        }
        if (wk === "k" || wk === "ArrowUp") {
          if (state.pane === "composer") activatePane("chat");
          else if (projectActive && state.pane === "project-notes") activatePane("project-threads");
          else if (projectActive && state.pane === "project-automations") activatePane("chat");
          return;
        }
        if (wk === "j" || wk === "ArrowDown") {
          if (projectActive && state.pane === "project-threads") activatePane("project-notes");
          else if (state.pane === "chat") activatePane(findComposerElement() ? "composer" : projectActive ? "project-notes" : "chat");
          else if (projectActive && state.pane === "composer") activatePane("project-notes");
          return;
        }
        if (wk === "w") {
          if (projectActive) {
            const order: VimPane[] = [
              "sidebar",
              "project-threads",
              "chat",
              ...(findComposerElement() ? (["composer"] as const) : []),
              "project-notes",
              "project-automations",
              ...(findWorkbenchContainer() ? (["workbench"] as const) : []),
            ];
            const idx = order.indexOf(state.pane);
            activatePane(order[(idx + 1) % order.length]!);
            return;
          }
          if (state.pane === "sidebar") activatePane("chat");
          else if (state.pane === "chat") activatePane(findComposerElement() ? "composer" : findWorkbenchContainer() ? "workbench" : "sidebar");
          else if (state.pane === "composer") activatePane(findWorkbenchContainer() ? "workbench" : "sidebar");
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
            if (!closeActiveWorkbenchTab()) {
              setState({ mode: "normal", pane: "chat", inComposer: false, pendingCmd: "" });
              focusChatBrowseElement();
              dispatchHostChord("j", "KeyJ");
            }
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
      if ((event.key === "u" || event.key === "d" || event.key === "U" || event.key === "D") && state.pane !== "sidebar" && state.mode !== "insert") {
        const down = event.key.toLowerCase() === "d";
        if (state.inComposer && event.target instanceof HTMLElement) {
          if (pageScrollEditor(event.target, down)) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
        }
        if (scrollPane(state.pane, down ? "half-down" : "half-up")) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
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
          redoEditorVim(event.target instanceof HTMLElement ? event.target : null);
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
        // Universal LazyVim 2D pane hopping from ANY mode (Normal, Insert, Visual):
        //   Ctrl+h / Ctrl+l (and Ctrl+← / Ctrl+→): horizontal (Sidebar ↔ Project Threads ↔ Chat/Composer ↔ Workbench; Notes ↔ Automations)
        //   Ctrl+k / Ctrl+j (macOS) and Ctrl+↑ / Ctrl+↓ (all): vertical (Threads/Chat/Composer ↕ Notes/Automations)
        const isMac = typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent);
        const projectActive = isProjectOverviewActive();
        if (event.key === "ArrowLeft" || event.key === "h") {
          if (state.pane === "workbench") { activatePane("chat"); event.preventDefault(); event.stopPropagation(); return; }
          if (projectActive && (state.pane === "chat" || state.pane === "composer")) { activatePane("project-threads"); event.preventDefault(); event.stopPropagation(); return; }
          if (projectActive && state.pane === "project-automations") { activatePane("project-notes"); event.preventDefault(); event.stopPropagation(); return; }
          if (state.pane === "project-threads" || state.pane === "project-notes" || state.pane === "chat" || state.pane === "composer") {
            activatePane("sidebar");
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (event.key === "ArrowRight" || event.key === "l") {
          if (state.pane === "sidebar") { activatePane(projectActive ? "project-threads" : "chat"); event.preventDefault(); event.stopPropagation(); return; }
          if (projectActive && state.pane === "project-threads") { activatePane("chat"); event.preventDefault(); event.stopPropagation(); return; }
          if (projectActive && state.pane === "project-notes") { activatePane("project-automations"); event.preventDefault(); event.stopPropagation(); return; }
          if (state.pane === "chat" || state.pane === "composer" || state.pane === "project-automations") {
            event.preventDefault();
            event.stopPropagation();
            openAndFocusWorkbench();
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (event.key === "ArrowUp" || (isMac && event.key === "k")) {
          if (state.pane === "composer") {
            activatePane("chat");
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          if (projectActive && state.pane === "project-notes") {
            activatePane("project-threads");
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          if (projectActive && state.pane === "project-automations") {
            activatePane("chat");
            event.preventDefault();
            event.stopPropagation();
            return;
          }
        }
        if (event.key === "ArrowDown" || (isMac && event.key === "j")) {
          if (projectActive && state.pane === "project-threads") {
            activatePane("project-notes");
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          if (state.pane === "chat") {
            if (findComposerElement()) {
              activatePane("composer");
              event.preventDefault();
              event.stopPropagation();
              return;
            }
            if (projectActive) {
              activatePane("project-notes");
              event.preventDefault();
              event.stopPropagation();
              return;
            }
          }
          if (projectActive && state.pane === "composer") {
            activatePane("project-notes");
            event.preventDefault();
            event.stopPropagation();
            return;
          }
        }
      }
    }

    const mod = event.metaKey || event.ctrlKey;
    const editable = isTextField(event.target);
    const inEd = isMultiLineEditorTarget(event.target);

    if (event.key === "Escape" && !mod && !event.altKey && !event.shiftKey) {
      clearAllPending();
      if (state.mode === "visual" || state.mode === "visual-line") {
        event.preventDefault();
        event.stopPropagation();
        if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) {
          collapseBlockCaret(event.target);
        } else {
          window.getSelection()?.collapseToStart();
        }
        setState({ mode: "normal", pendingCmd: "" });
        return;
      }
      if (state.mode === "insert" && inEd) {
        if (isPageEditorTarget(event.target) && hasOpenPageSuggestionMenu()) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        const zone = detectFocusZone(event.target);
        const onPage = isPageEditorTarget(event.target);
        if (event.target instanceof HTMLElement) collapseBlockCaret(event.target);
        setState({
          mode: "normal",
          pane: zone === "workbench" ? "workbench" : onPage ? "chat" : "composer",
          inComposer: true,
          pendingCmd: "",
        });
        return;
      }
      if (state.mode === "insert" || (editable && !inEd)) {
        event.preventDefault();
        event.stopPropagation();
        const projectPane = detectProjectPane(event.target);
        if (event.target instanceof HTMLElement) event.target.blur();
        const zone = detectFocusZone(event.target);
        activatePane(projectPane ?? (zone === "workbench" ? "workbench" : "chat"));
        return;
      }
      if (state.inComposer && (state.pane === "workbench" || isPageEditorTarget(event.target))) {
        event.preventDefault();
        event.stopPropagation();
        if (event.target instanceof HTMLElement) event.target.blur();
        activatePane(state.pane === "workbench" ? "workbench" : "chat");
        return;
      }
      if (focusedRowId) {
        event.preventDefault();
        event.stopPropagation();
        highlightRow(null);
        return;
      }
      // Stay pinned in the current pane on Esc (use Ctrl+h/j/k/l or Ctrl+arrows to switch panes)
      return;
    }

    if (state.mode === "insert" || mod || event.altKey) return;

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

    // `:` opens Command-Line mode from any Normal or Visual state (pre-fills `'<,'>` in Visual!)
    if (event.key === ":") {
      event.preventDefault();
      event.stopPropagation();
      const prefix = state.mode === "visual" || state.mode === "visual-line" ? "'<,'>" : "";
      openVimPrompt({ mode: "command", promptPrefix: prefix, pendingCmd: "" });
      return;
    }

    // Editor Normal / Visual mode (Chat composer, Workbench editor, OR Studio Page editor)
    if (state.inComposer && inEd && event.target instanceof HTMLElement) {
      if ((event.key === "U" || event.key === "D") && !getEditorVimPendingDisplay() && isPageEditorTarget(event.target)) {
        if (pageScrollEditor(event.target, event.key === "D")) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }
      if (state.mode === "normal" && event.key === "*" && !getEditorVimPendingDisplay()) {
        const word = getWordUnderCursor(event.target);
        if (word) {
          event.preventDefault();
          event.stopPropagation();
          runVimThreadSearch(word, 1, true);
          return;
        }
      }
      const submode = state.mode === "visual" ? "visual" : state.mode === "visual-line" ? "visual-line" : "normal";
      const res = handleEditorVimKey(event.target, event, submode, {
        allowExitTop: !isPageEditorTarget(event.target),
      });
      if (res.handled) {
        event.preventDefault();
        event.stopPropagation();
        if (res.triggerEmoji) {
          setState({ emojiPickerOpen: true, pendingCmd: "" });
          return;
        }
        if (res.nextMode) {
          if (res.nextMode === "insert" || res.nextMode === "normal") collapseBlockCaret(event.target);
          setState({ mode: res.nextMode, inComposer: true, pendingCmd: getEditorVimPendingDisplay() });
        } else {
          syncPendingDisplay();
          if (state.mode === "normal") scheduleBlockCaretUpdate(event.target);
        }
        return;
      }
      // Never let unhandled printable keys, Backspace, Delete, or Enter mutate the buffer in Normal/Visual mode!
      if (event.key === "Backspace") {
        event.preventDefault();
        event.stopPropagation();
        if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) {
          const p = Math.max(0, (event.target.selectionStart ?? 0) - 1);
          event.target.setSelectionRange(p, p);
        }
        return;
      }
      if (event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) {
          const p = Math.min(event.target.value.length, (event.target.selectionStart ?? 0) + 1);
          event.target.setSelectionRange(p, p);
        }
        return;
      }
      if (event.key.length === 1 || event.key === "Delete" || event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
    }

    if (editable) {
      // If Vim is already in Chat Normal browse mode (!inComposer) but focus stayed on the composer
      // (e.g. after clicking non-focusable transcript text), blur it so u/d/j/k still work!
      if (!state.inComposer && state.mode === "normal" && isComposerTarget(event.target) && event.target instanceof HTMLElement) {
        event.target.blur();
      } else {
        return;
      }
    }

    const key = event.key;

    // Clear pending `g` sequence on any key other than `g` or `?` so e.g. `g` then `j` never leaves stale `g`.
    if (pendingG && key !== "g" && key !== "?") {
      setPendingG(false);
    }

    // Bare h / l stay pinned in the current pane (pane hopping requires Ctrl+h / Ctrl+l like LazyVim).
    // In Sidebar, h / l collapse / expand the focused Bot group (like neo-tree).
    if ((key === "h" || key === "l") && !event.shiftKey) {
      if (state.pane === "sidebar") {
        const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        if (active?.dataset.testid === "bot-group-open") {
          active.dispatchEvent(new KeyboardEvent("keydown", { key: key === "h" ? "ArrowLeft" : "ArrowRight", bubbles: true, cancelable: true }));
          event.preventDefault();
        }
      }
      return;
    }

    // Insert mode entry: i (or n for quick-create inside Project panes)
    if (key === "n" && !event.shiftKey && isProjectListPane(state.pane)) {
      if (state.pane === "project-threads") {
        dispatchProjectVimAction("new-thread");
        event.preventDefault();
        return;
      }
      if (state.pane === "project-notes") {
        dispatchProjectVimAction("focus-note-input");
        event.preventDefault();
        return;
      }
    }

    if (key === "i" && !event.shiftKey) {
      if (state.pane === "project-notes") {
        dispatchProjectVimAction("focus-note-input");
        event.preventDefault();
        return;
      }
      if (state.pane === "workbench") {
        const input = findVisibleWorkbenchInput();
        if (input) {
          input.focus();
          collapseBlockCaret(input);
          pushUndoSnapshot(input);
          setState({ mode: "insert", pane: "workbench", inComposer: isMultiLineEditorTarget(input) });
          event.preventDefault();
          return;
        }
      }
      if (focusComposerElement()) {
        const comp = findComposerElement();
        collapseBlockCaret(comp);
        pushUndoSnapshot(comp);
        setState({ mode: "insert", pane: "composer", inComposer: true });
        event.preventDefault();
        return;
      }
      const pageEd = findPageEditorElement("main");
      if (pageEd) {
        pageEd.focus();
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
          focusChatBrowseElement();
          event.preventDefault();
        }
        return;
      }
      if (event.target instanceof HTMLElement && event.target.closest('button, a[href], [role="button"], summary')) {
        return;
      }
      if (state.pane === "chat") {
        if (focusComposerElement()) {
          const comp = findComposerElement();
          collapseBlockCaret(comp);
          pushUndoSnapshot(comp);
          setState({ mode: "insert", pane: "composer", inComposer: true });
          event.preventDefault();
          return;
        }
        const pageEd = findPageEditorElement("main");
        if (pageEd) {
          pageEd.focus();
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
          pushUndoSnapshot(input);
          setState({ mode: "insert", pane: "workbench", inComposer: isMultiLineEditorTarget(input) });
          event.preventDefault();
        }
        return;
      }
    }

    // Vertical navigation: j / k (in Sidebar & Project list panes steps items; in Chat & Workbench scrolls smoothly)
    if (key === "j" || key === "k") {
      if (state.pane === "sidebar") {
        if (moveSidebarItem(key === "j" ? 1 : -1)) event.preventDefault();
        return;
      }
      if (isProjectListPane(state.pane)) {
        if (moveProjectPaneRow(state.pane, key === "j" ? 1 : -1)) event.preventDefault();
        return;
      }
      if (scrollPane(state.pane, key === "j" ? 120 : -120)) {
        event.preventDefault();
      }
      return;
    }

    // Half-page scroll u / d (and U / D), bottom G, top gg (works in Sidebar & Project panes too!)
    if ((key === "d" || key === "u" || key === "D" || key === "U") && state.pane !== "sidebar") {
      if (isProjectListPane(state.pane)) {
        const container = findProjectPaneElement(projectSubForPane(state.pane));
        const scroller = container?.querySelector<HTMLElement>(".overflow-y-auto") ?? container;
        if (scroller) {
          const delta = Math.max(120, Math.round((scroller.clientHeight || 300) * 0.5));
          scroller.scrollTop += key.toLowerCase() === "d" ? delta : -delta;
          event.preventDefault();
        }
        return;
      }
      if (scrollPane(state.pane, key.toLowerCase() === "d" ? "half-down" : "half-up")) event.preventDefault();
      return;
    }
    if (key === "G") {
      setPendingG(false);
      if (state.pane === "sidebar") {
        const items = visibleSidebarItems();
        const last = items[items.length - 1];
        if (last) { last.focus(); last.scrollIntoView?.({ block: "nearest" }); event.preventDefault(); }
        return;
      }
      if (isProjectListPane(state.pane)) {
        const container = findProjectPaneElement(projectSubForPane(state.pane));
        const rows = container ? Array.from(container.querySelectorAll<HTMLElement>("[data-vim-row]")) : [];
        const last = rows[rows.length - 1];
        if (last) {
          last.focus();
          last.scrollIntoView?.({ block: "nearest" });
          if (state.pane === "project-threads") last.click();
          event.preventDefault();
        }
        return;
      }
      if (state.pane === "chat") highlightRow(null);
      if (scrollPane(state.pane, "bottom")) event.preventDefault();
      return;
    }
    if (key === "g" && !event.shiftKey) {
      event.preventDefault();
      if (pendingG) {
        setPendingG(false);
        if (state.pane === "sidebar") {
          const first = visibleSidebarItems()[0];
          if (first) { first.focus(); first.scrollIntoView?.({ block: "nearest" }); }
          return;
        }
        if (isProjectListPane(state.pane)) {
          const container = findProjectPaneElement(projectSubForPane(state.pane));
          const first = container?.querySelector<HTMLElement>("[data-vim-row]");
          if (first) {
            first.focus();
            first.scrollIntoView?.({ block: "nearest" });
            if (state.pane === "project-threads") first.click();
          }
          return;
        }
        if (state.pane === "chat") highlightRow(null);
        scrollPane(state.pane, "top");
      } else {
        setPendingG(true);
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
      if (pendingG) {
        setPendingG(false);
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
    // Always consume 1-9 in Sidebar/Workbench so out-of-range digits NEVER leak to ::next in Chat!
    if (/^[1-9]$/.test(key) && !event.shiftKey) {
      const digit = Number(key);
      if (state.pane === "sidebar") {
        event.preventDefault();
        event.stopPropagation();
        visibleSidebarItems()[digit - 1]?.click();
        return;
      }
      if (state.pane === "workbench") {
        event.preventDefault();
        event.stopPropagation();
        selectWorkbenchTabByNumber(digit);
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

    // w -> toggle Workbench (Cmd+J / Ctrl+J); if closing while focused in Workbench, return cleanly to Chat
    if (key === "w" && !event.shiftKey) {
      event.preventDefault();
      if (state.pane === "workbench") {
        setState({ mode: "normal", pane: "chat", inComposer: false, pendingCmd: "" });
        focusChatBrowseElement();
      }
      dispatchHostChord("j", "KeyJ");
      return;
    }
  };

  const onWindowClick = (event: MouseEvent) => {
    if (!event.isTrusted) return;
    setTimeout(() => recordVimThreadVisit(), 0);
  };

  const onCaretSync = () => {
    if (state.enabled && state.inComposer && state.mode === "normal" && markedCaretEl) {
      scheduleBlockCaretUpdate(markedCaretEl);
    }
  };

  window.addEventListener("focusin", onFocusIn, true);
  window.addEventListener("mousedown", onMouseDown, true);
  window.addEventListener("input", onInput, true);
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("click", onWindowClick, true);
  document.addEventListener("selectionchange", onCaretSync);
  window.addEventListener("scroll", onCaretSync, { capture: true, passive: true });
  window.addEventListener("resize", onCaretSync, { passive: true });
  return () => {
    window.removeEventListener("focusin", onFocusIn, true);
    window.removeEventListener("mousedown", onMouseDown, true);
    window.removeEventListener("input", onInput, true);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("click", onWindowClick, true);
    document.removeEventListener("selectionchange", onCaretSync);
    window.removeEventListener("scroll", onCaretSync, true);
    window.removeEventListener("resize", onCaretSync);
    hideBlockCaret();
    cancelPendingWorkbenchOpen();
    clearAllPending();
    setPendingJumpTarget(null);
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
