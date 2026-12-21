// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  call: vi.fn(async (_method: string, _input: unknown) => ({})),
  spaces: {
    bots: [
      { id: "bot_a", name: "Chief of Staff", avatar: "⚡", shape: null, color: null },
      { id: "bot_b", name: "Home", avatar: "🏠", shape: null, color: null },
    ],
  },
  unassigned: {
    threads: [
      { threadId: "thr_1", title: "Dash cam research", hostName: "red5" },
      { threadId: "thr_2", title: "Auto body shops", hostName: "red5" },
    ],
  },
}));

vi.mock("../settings/ui/use-settings", () => ({
  useStudioSettings: () => ({ values: { vimMode: false }, set: vi.fn() }),
}));
vi.mock("../ui/live", () => ({
  useCall: () => state.call,
  useLive: (method: string) => ({
    data: method === "bot_spaces" ? state.spaces : state.unassigned,
    error: null,
    loading: false,
    refresh: () => {},
  }),
}));
vi.mock("../kit/app/index", () => ({ Icon: ({ name }: { name: string }) => <i data-icon={name} /> }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { filterShortcuts, SHORTCUT_CATALOG, studioShortcutCommands } from "./catalog";
import { ShortcutsOverlay } from "./ShortcutsOverlay";
import { MODIFIER_HOLD_DELAY_MS, openShortcutsModal, openThreadPicker, resetShortcutsState, setSidebarShortcutActions, useModifierHeld } from "./state";
import { executeVimCommand, getVimState, installVimMode, recordVimThreadVisit, runVimSidebarSearch, runVimThreadSearch } from "./vim";
import { getVimCommandCompletions } from "./vim-commands";
import { applySedReplace, getVimRegister } from "./vim-editor";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetShortcutsState();
  state.call.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetShortcutsState();
  vi.unstubAllGlobals();
});

it("filters the shortcut catalog by title, category, and keys", () => {
  expect(filterShortcuts("")).toHaveLength(SHORTCUT_CATALOG.length);
  expect(filterShortcuts("move bot").some((e) => e.id === "studio:move-thread")).toBe(true);
  expect(filterShortcuts("focus sidebar").some((e) => e.id === "studio:focus-sidebar")).toBe(true);
  expect(filterShortcuts("nonexistent-xyz")).toEqual([]);
});

it("registers all Studio shortcut commands with unique ids", () => {
  const cmds = studioShortcutCommands();
  const ids = cmds.map((c) => c.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).toContain("keyboard-shortcuts");
  expect(ids).toContain("focus-sidebar");
  expect(ids).toContain("move-thread");
  expect(ids).toContain("nest-thread");
  expect(ids).toContain("archive-thread");
});

it("opens the Shortcuts modal, filters entries, and closes on Escape", async () => {
  await act(async () => { root.render(<ShortcutsOverlay />); });
  expect(host.querySelector('[data-testid="shortcuts-modal"]')).toBeNull();

  await act(async () => { openShortcutsModal(); });
  expect(host.querySelector('[data-testid="shortcuts-modal"]')).not.toBeNull();

  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(host.querySelector('[data-testid="shortcuts-modal"]')).toBeNull();
});

it("opens the Move thread Quick Pick and moves a thread with keyboard navigation", async () => {
  await act(async () => { root.render(<ShortcutsOverlay />); });
  await act(async () => { openThreadPicker({ mode: "move", threadId: "thr_1" }); });

  const input = host.querySelector<HTMLInputElement>('[data-testid="thread-quick-pick-input"]')!;
  expect(input).not.toBeNull();
  const options = host.querySelectorAll('[data-testid="thread-quick-pick-option"]');
  expect(options.length).toBe(3); // Threads, Chief of Staff, Home

  // Move down to Chief of Staff and press Enter.
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });

  expect(state.call).toHaveBeenCalledWith("thread_assign_bot", { threadId: "thr_1", botId: "bot_a" });
});

it("reveals modifier-held shortcut hints after holding Meta/Control for 700ms and clears on keyup", async () => {
  vi.useFakeTimers();
  try {
    function Probe() {
      const held = useModifierHeld();
      return <span data-testid="held">{held ? "yes" : "no"}</span>;
    }
    await act(async () => { root.render(<Probe />); });
    expect(host.querySelector('[data-testid="held"]')?.textContent).toBe("no");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta", metaKey: true }));
      vi.advanceTimersByTime(MODIFIER_HOLD_DELAY_MS - 50);
    });
    expect(host.querySelector('[data-testid="held"]')?.textContent).toBe("no");

    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    expect(host.querySelector('[data-testid="held"]')?.textContent).toBe("yes");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta", metaKey: false }));
    });
    expect(host.querySelector('[data-testid="held"]')?.textContent).toBe("no");
  } finally {
    vi.useRealTimers();
  }
});

it("toggles Vim Normal/Insert mode, hops panes with h/l, enters insert with i, and escapes back to normal", async () => {
  const sidebar = document.createElement("nav");
  sidebar.setAttribute("data-testid", "bot-sidebar");
  const chat = document.createElement("div");
  chat.setAttribute("data-thread-window", "");
  const composer = document.createElement("textarea");
  composer.setAttribute("data-testid", "composer-field");
  chat.appendChild(composer);
  const workbench = document.createElement("aside");
  workbench.setAttribute("data-slot", "secondary-panel");
  host.append(sidebar, chat, workbench);

  const focusSidebar = vi.fn();
  setSidebarShortcutActions({ focusSidebar, stepThread: () => {}, openPage: () => {}, activeThreadId: () => null, archiveThread: () => {} });

  const dispose = installVimMode();
  try {
    expect(getVimState()).toMatchObject({ enabled: true, mode: "normal", pane: "chat" });
    expect(chat.getAttribute("data-studio-vim-active")).toBe("true");

    // Bare h / l stay pinned in the current pane (LazyVim: must hold Ctrl+h / Ctrl+l!)
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "h", bubbles: true }));
    expect(getVimState().pane).toBe("chat");

    // Ctrl+h -> sidebar
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "h", ctrlKey: true, bubbles: true }));
    expect(getVimState()).toMatchObject({ enabled: true, mode: "normal", pane: "sidebar" });
    expect(focusSidebar).toHaveBeenCalledTimes(1);
    expect(sidebar.getAttribute("data-studio-vim-active")).toBe("true");

    // Ctrl+l -> chat -> Ctrl+l -> workbench
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "l", ctrlKey: true, bubbles: true }));
    expect(getVimState().pane).toBe("chat");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "l", ctrlKey: true, bubbles: true }));
    expect(getVimState().pane).toBe("workbench");
    expect(workbench.getAttribute("data-studio-vim-active")).toBe("true");

    // i -> insert mode in composer (its own pane!)
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "i", bubbles: true }));
    expect(getVimState()).toMatchObject({ enabled: true, mode: "insert", pane: "composer", inComposer: true });
    expect(document.activeElement).toBe(composer);

    // Type text, Esc -> Composer Normal mode (stays pinned in composer pane!)
    composer.value = "hello world";
    composer.setSelectionRange(0, 0);
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(getVimState()).toMatchObject({ enabled: true, mode: "normal", pane: "composer", inComposer: true });

    // V (visual-line) -> q (quote) wraps line in Markdown blockquote
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "V", bubbles: true }));
    expect(getVimState().mode).toBe("visual-line");
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "q", bubbles: true }));
    expect(composer.value).toBe("> hello world");
    expect(getVimState().mode).toBe("normal");

    // Ctrl+ArrowLeft hops straight to sidebar even from composer!
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", ctrlKey: true, bubbles: true }));
    expect(getVimState()).toMatchObject({ mode: "normal", pane: "sidebar" });
    expect(chat.getAttribute("data-studio-vim-dim")).toBe("true");
  } finally {
    dispose();
    setSidebarShortcutActions(null);
  }
  expect(getVimState().enabled).toBe(false);
  expect(chat.hasAttribute("data-studio-vim-active")).toBe(false);
});

it("supports Vim text objects (ciw, ci\"), f<char>, counts, :s/old/new/g sed, and / in-thread search", async () => {
  const chat = document.createElement("div");
  chat.setAttribute("data-thread-window", "");
  const row1 = document.createElement("div");
  row1.setAttribute("data-timeline-row-id", "msg_1");
  row1.textContent = "First message about alpha";
  Object.defineProperty(row1, "offsetParent", { value: chat });
  const row2 = document.createElement("div");
  row2.setAttribute("data-timeline-row-id", "msg_2");
  row2.textContent = "Second message about beta";
  Object.defineProperty(row2, "offsetParent", { value: chat });
  const composer = document.createElement("textarea");
  composer.setAttribute("data-testid", "composer-field");
  composer.value = 'say "hello world" and hello again';
  chat.append(row1, row2, composer);
  host.append(chat);

  const dispose = installVimMode();
  try {
    // Enter composer Normal mode
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "i", bubbles: true }));
    composer.setSelectionRange(6, 6); // inside "hello world"
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    // di" deletes inside quotes
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "d", bubbles: true }));
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "i", bubbles: true }));
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: '"', bubbles: true }));
    expect(composer.value).toBe('say "" and hello again');

    // :s/hello/hi/g via executeVimCommand
    executeVimCommand("%s/hello/hi/g");
    expect(composer.value).toBe('say "" and hi again');

    // Direct sed with custom delimiter
    const res = applySedReplace(composer, "s#hi#hey#g");
    expect(res).toEqual({ ok: true, count: 1 });
    expect(composer.value).toBe('say "" and hey again');

    // In-thread / search highlights matching row
    runVimThreadSearch("beta", 1);
    expect(row2.getAttribute("data-studio-vim-row")).toBe("true");
  } finally {
    dispose();
  }
});

it("supports :b thread switching, wildmenu completions, Workbench Esc/independence, u/d chat scroll, and command-bar blur dismiss", async () => {
  const nav = document.createElement("nav");
  nav.setAttribute("data-testid", "bot-sidebar");
  const thrBtn = document.createElement("button");
  thrBtn.setAttribute("data-sidebar-nav-item", "");
  thrBtn.setAttribute("data-thread-id", "thr_bufo");
  thrBtn.innerHTML = '<span data-testid="conversation-title">bufo.cards</span>';
  const clicked = vi.fn();
  thrBtn.addEventListener("click", clicked);
  nav.appendChild(thrBtn);

  // <main> wraps BOTH Chat ([data-thread-window]) and Workbench ([data-sidebar-split-tab-group])
  const main = document.createElement("main");
  const chat = document.createElement("div");
  chat.setAttribute("data-thread-window", "");
  const scroller = document.createElement("div");
  scroller.style.overflowY = "auto";
  Object.defineProperty(scroller, "scrollHeight", { value: 2000, configurable: true });
  Object.defineProperty(scroller, "clientHeight", { value: 600, configurable: true });
  const scrollBySpy = vi.fn();
  scroller.scrollBy = scrollBySpy;
  const row = document.createElement("div");
  row.setAttribute("data-timeline-row-id", "msg_1");
  row.textContent = "Hello chat";
  scroller.appendChild(row);
  chat.appendChild(scroller);

  const workbench = document.createElement("div");
  workbench.setAttribute("data-sidebar-split-container", "");
  workbench.setAttribute("data-sidebar-split-tab-group", "");
  const wbInput = document.createElement("input");
  workbench.appendChild(wbInput);

  main.append(chat, workbench);
  host.append(nav, main);

  // Wildmenu completions for :b, :set, and top-level
  expect(getVimCommandCompletions("b buf")[0]?.label).toContain("bufo.cards");
  expect(getVimCommandCompletions("set vim").some((c) => c.insertText.includes("vimMode"))).toBe(true);
  expect(getVimCommandCompletions("mem").some((c) => c.insertText === "memory")).toBe(true);

  const dispose = installVimMode();
  try {
    // :b bufo clicks the matching sidebar thread
    executeVimCommand("b bufo");
    expect(clicked).toHaveBeenCalledTimes(1);

    // u / d in Chat Normal mode scrolls the real timeline scroller
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "d", bubbles: true }));
    expect(scrollBySpy).toHaveBeenCalledWith(expect.objectContaining({ top: expect.any(Number) }));
    expect(scrollBySpy.mock.calls[0]?.[0]?.top).toBeGreaterThan(0);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "u", bubbles: true }));
    expect(scrollBySpy.mock.calls[1]?.[0]?.top).toBeLessThan(0);

    // Focus input inside Workbench -> Insert mode, Workbench active, Chat dimmed (NOT <main>!)
    wbInput.focus();
    expect(getVimState()).toMatchObject({ mode: "insert", pane: "workbench" });
    expect(workbench.getAttribute("data-studio-vim-active")).toBe("true");
    expect(chat.getAttribute("data-studio-vim-dim")).toBe("true");
    expect(main.hasAttribute("data-studio-vim-dim")).toBe(false);

    // Esc from Workbench input -> Workbench Normal mode (NOT trapped in Insert!)
    wbInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(getVimState()).toMatchObject({ mode: "normal", pane: "workbench" });
    expect(document.activeElement).not.toBe(wbInput);

    // Second Esc from Workbench Normal stays pinned in Workbench; Ctrl+h returns to Chat
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(getVimState()).toMatchObject({ mode: "normal", pane: "workbench" });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "h", ctrlKey: true, bubbles: true }));
    expect(getVimState()).toMatchObject({ mode: "normal", pane: "chat" });

    // Opening `:` command mode and focusing elsewhere dismisses command mode automatically
    window.dispatchEvent(new KeyboardEvent("keydown", { key: ":", bubbles: true }));
    expect(getVimState().mode).toBe("command");
    wbInput.focus();
    expect(getVimState().mode).toBe("insert");
    expect(getVimState().pane).toBe("workbench");
  } finally {
    dispose();
  }
});

it("supports Vim #2 (., r, ~, J, %, viw, showcmd), #3 (? search & sidebar /), #4 (Workbench editor Vim & Ctrl+w), and #5 (registers & macros)", async () => {
  const nav = document.createElement("nav");
  nav.setAttribute("data-testid", "bot-sidebar");
  const thr1 = document.createElement("button");
  thr1.setAttribute("data-sidebar-nav-item", "");
  thr1.setAttribute("data-thread-id", "thr_alpha");
  thr1.textContent = "Alpha Project";
  Object.defineProperty(thr1, "offsetParent", { value: nav });
  const thr2 = document.createElement("button");
  thr2.setAttribute("data-sidebar-nav-item", "");
  thr2.setAttribute("data-thread-id", "thr_beta");
  thr2.textContent = "Beta Launch";
  Object.defineProperty(thr2, "offsetParent", { value: nav });
  nav.append(thr1, thr2);

  const chat = document.createElement("div");
  chat.setAttribute("data-thread-window", "");
  const composer = document.createElement("textarea");
  composer.setAttribute("data-testid", "composer-field");
  composer.value = "hello (world)\nnext line";
  chat.appendChild(composer);

  const workbench = document.createElement("div");
  workbench.setAttribute("data-sidebar-split-container", "");
  workbench.setAttribute("data-sidebar-split-tab-group", "");
  const wbEditor = document.createElement("textarea");
  wbEditor.value = "abc def";
  workbench.appendChild(wbEditor);

  host.append(nav, chat, workbench);

  const dispose = installVimMode();
  try {
    // Enter composer Normal mode
    composer.focus();
    composer.setSelectionRange(0, 0);
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(getVimState()).toMatchObject({ mode: "normal", inComposer: true });

    // r<char> + . (dot repeat)
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }));
    expect(getVimState().pendingCmd).toBe("r"); // showcmd!
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "H", bubbles: true }));
    expect(composer.value.startsWith("Hello")).toBe(true);
    composer.setSelectionRange(1, 1);
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: ".", bubbles: true }));
    expect(composer.value.startsWith("HHllo")).toBe(true);

    // ~ toggles case
    composer.setSelectionRange(0, 0);
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "~", bubbles: true }));
    expect(composer.value.startsWith("hHllo")).toBe(true);

    // % jumps to matching paren
    composer.setSelectionRange(6, 6); // at '('
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "%", bubbles: true }));
    expect(composer.selectionStart).toBe(12); // at ')'

    // J joins lines
    composer.setSelectionRange(0, 0);
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "J", bubbles: true }));
    expect(composer.value).toBe("hHllo (world) next line");

    // Visual text object: viw selects word under cursor
    composer.setSelectionRange(1, 1);
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "v", bubbles: true }));
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "i", bubbles: true }));
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "w", bubbles: true }));
    expect(composer.value.slice(composer.selectionStart ?? 0, composer.selectionEnd ?? 0)).toBe("hHllo");
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    // Named register: "ayw yanks word into register "a
    composer.setSelectionRange(0, 0);
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: '"', bubbles: true }));
    expect(getVimState().pendingCmd).toBe('"');
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "y", bubbles: true }));
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "w", bubbles: true }));
    expect(getVimRegister("a")).toBe("hHllo ");

    // Real textarea undo (u) and redo (Ctrl+r)!
    const beforeDel = composer.value;
    composer.setSelectionRange(0, 0);
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "x", bubbles: true }));
    expect(composer.value).toBe(beforeDel.slice(1));
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "u", bubbles: true }));
    expect(composer.value).toBe(beforeDel);
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "r", ctrlKey: true, bubbles: true }));
    expect(composer.value).toBe(beforeDel.slice(1));

    // Sidebar / search focuses matching thread
    runVimSidebarSearch("beta", 1);
    expect(document.activeElement).toBe(thr2);

    // Workbench multi-line editor Vim: Esc -> Workbench Editor Normal -> x deletes char -> Esc -> Workbench Pane Normal
    wbEditor.focus();
    wbEditor.setSelectionRange(0, 0);
    wbEditor.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(getVimState()).toMatchObject({ mode: "normal", pane: "workbench", inComposer: true });
    wbEditor.dispatchEvent(new KeyboardEvent("keydown", { key: "x", bubbles: true }));
    expect(wbEditor.value).toBe("bc def");
    wbEditor.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(getVimState()).toMatchObject({ mode: "normal", pane: "workbench", inComposer: false });

    // xterm.js terminal inside Workbench is a hard passthrough (Esc & Ctrl+h are NEVER stolen!)
    const xtermWrap = document.createElement("div");
    xtermWrap.className = "xterm";
    const xtermInput = document.createElement("textarea");
    xtermWrap.appendChild(xtermInput);
    workbench.appendChild(xtermWrap);
    xtermInput.focus();
    const termEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    xtermInput.dispatchEvent(termEsc);
    expect(termEsc.defaultPrevented).toBe(false);
    const termCtrlH = new KeyboardEvent("keydown", { key: "h", ctrlKey: true, bubbles: true, cancelable: true });
    xtermInput.dispatchEvent(termCtrlH);
    expect(termCtrlH.defaultPrevented).toBe(false);

    // Ctrl+ArrowLeft hops cleanly out of xterm to Chat, then Ctrl+w > widens Workbench pane
    xtermInput.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", ctrlKey: true, bubbles: true }));
    expect(getVimState()).toMatchObject({ mode: "normal", pane: "chat" });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "w", ctrlKey: true, bubbles: true }));
    expect(getVimState().pendingCmd).toBe("^W");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: ">", bubbles: true }));
    expect(workbench.style.width).toMatch(/^\d+px$/);
  } finally {
    dispose();
  }
});

it("supports jump list (Ctrl+o/i, Ctrl+^), thread marks (m/'), block caret, , reverse find, d$/d0, and * word search", async () => {
  const nav = document.createElement("nav");
  nav.setAttribute("data-testid", "bot-sidebar");
  let activeId = "thr_one";
  const thr1 = document.createElement("button");
  thr1.setAttribute("data-sidebar-nav-item", "");
  thr1.setAttribute("data-thread-id", "thr_one");
  thr1.textContent = "Thread One";
  thr1.addEventListener("click", () => { activeId = "thr_one"; });
  const thr2 = document.createElement("button");
  thr2.setAttribute("data-sidebar-nav-item", "");
  thr2.setAttribute("data-thread-id", "thr_two");
  thr2.textContent = "Thread Two";
  thr2.addEventListener("click", () => { activeId = "thr_two"; });
  nav.append(thr1, thr2);

  const chat = document.createElement("div");
  chat.setAttribute("data-thread-window", "");
  const row = document.createElement("div");
  row.setAttribute("data-timeline-row-id", "msg_target");
  row.textContent = "Looking for needle here";
  Object.defineProperty(row, "offsetParent", { value: chat });
  const composer = document.createElement("textarea");
  composer.setAttribute("data-testid", "composer-field");
  composer.value = "a needle b needle c";
  chat.append(row, composer);
  host.append(nav, chat);

  setSidebarShortcutActions({
    focusSidebar: () => {},
    stepThread: () => {},
    openPage: () => {},
    activeThreadId: () => activeId,
    archiveThread: () => {},
  });

  const dispose = installVimMode();
  try {
    // Visit thr_one -> thr_two, then Ctrl+o jumps back to thr_one, Ctrl+i forward to thr_two
    recordVimThreadVisit("thr_one");
    activeId = "thr_two";
    recordVimThreadVisit("thr_two");

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "o", ctrlKey: true, bubbles: true }));
    expect(activeId).toBe("thr_one");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "i", ctrlKey: true, bubbles: true }));
    expect(activeId).toBe("thr_two");

    // Mark thr_two as 't, switch to thr_one, then 't jumps back to thr_two
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "m", bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "t", bubbles: true }));
    activeId = "thr_one";
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "'", bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "t", bubbles: true }));
    expect(activeId).toBe("thr_two");

    // Normal mode keeps selection collapsed (no fake 1-char selection breaking Cmd+C/Cmd+X/drag)
    composer.focus();
    composer.setSelectionRange(2, 2);
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(composer.selectionStart).toBe(2);
    expect(composer.selectionEnd).toBe(2);
    expect(composer.getAttribute("data-studio-vim-caret")).toBe("normal");

    // f e -> ; -> , reverses back
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "f", bubbles: true }));
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "e", bubbles: true }));
    const firstE = composer.selectionStart;
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: ";", bubbles: true }));
    expect(composer.selectionStart).toBeGreaterThan(firstE!);
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: ",", bubbles: true }));
    expect(composer.selectionStart).toBe(firstE);

    // * searches word under cursor in transcript
    composer.setSelectionRange(2, 2); // on "needle"
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "*", bubbles: true }));
    expect(row.getAttribute("data-studio-vim-row")).toBe("true");

    // d$ deletes to end of line
    composer.focus();
    composer.setSelectionRange(8, 8);
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "d", bubbles: true }));
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "$", bubbles: true }));
    expect(composer.value).toBe("a needle");

    // Unmapped printable key (e.g. 'z') & Backspace in Normal mode NEVER mutate buffer
    const zEv = new KeyboardEvent("keydown", { key: "z", bubbles: true, cancelable: true });
    composer.dispatchEvent(zEv);
    expect(zEv.defaultPrevented).toBe(true);
    expect(composer.value).toBe("a needle");

    composer.setSelectionRange(4, 4);
    const bsEv = new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true });
    composer.dispatchEvent(bsEv);
    expect(bsEv.defaultPrevented).toBe(true);
    expect(composer.selectionStart).toBe(3);

    // Clicking inside composer with mouse while in Normal mode enters Insert mode cleanly
    composer.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(getVimState()).toMatchObject({ mode: "insert", inComposer: true });

    // Enter on a focused button in Chat Normal mode is NEVER hijacked to focus composer
    const actionBtn = document.createElement("button");
    actionBtn.textContent = "Approve";
    chat.appendChild(actionBtn);
    actionBtn.focus();
    const enterBtnEv = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    actionBtn.dispatchEvent(enterBtnEv);
    expect(enterBtnEv.defaultPrevented).toBe(false);

    // Clicking non-focusable chat text while Sidebar is active switches pane back to Chat
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "h", ctrlKey: true, bubbles: true }));
    expect(getVimState().pane).toBe("sidebar");
    row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(getVimState().pane).toBe("chat");

    // :q in Workbench with real [data-tab-pill] closes the tab and NEVER archives the thread!
    const archiveSpy = vi.fn();
    setSidebarShortcutActions({
      focusSidebar: () => {},
      stepThread: () => {},
      openPage: () => {},
      activeThreadId: () => activeId,
      archiveThread: archiveSpy,
    });
    const wb = document.createElement("div");
    wb.setAttribute("data-sidebar-split-container", "");
    const pill = document.createElement("div");
    pill.setAttribute("data-tab-pill", "");
    const pillBtn = document.createElement("button");
    pillBtn.setAttribute("aria-pressed", "true");
    const closeBtn = document.createElement("button");
    closeBtn.setAttribute("data-tab-pill-close", "");
    const closeSpy = vi.fn();
    closeBtn.addEventListener("click", closeSpy);
    pill.append(pillBtn, closeBtn);
    wb.appendChild(pill);
    host.appendChild(wb);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "l", ctrlKey: true, bubbles: true }));
    expect(getVimState().pane).toBe("workbench");
    executeVimCommand("q");
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(archiveSpy).not.toHaveBeenCalled();

    // Even if tab has no close button (fixed tab), :q in Workbench NEVER archives the thread!
    closeBtn.remove();
    executeVimCommand("q");
    expect(archiveSpy).not.toHaveBeenCalled();

    // Hovering a Radix Tooltip inside [data-radix-popper-content-wrapper] NEVER freezes Vim!
    const tooltipPopper = document.createElement("div");
    tooltipPopper.setAttribute("data-radix-popper-content-wrapper", "");
    tooltipPopper.innerHTML = '<div role="tooltip">Helpful tooltip</div>';
    host.appendChild(tooltipPopper);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "h", ctrlKey: true, bubbles: true }));
    expect(getVimState().pane).toBe("chat");
    tooltipPopper.remove();

    // Single-pane Workbench with REAL desktop sibling layout:
    //   singlePaneWb > [headerWrap > [data-testid="thread-secondary-panel-top-chrome"], contentBody]
    wb.remove();
    const singlePaneWb = document.createElement("div");
    const headerWrap = document.createElement("div");
    const topChrome = document.createElement("div");
    topChrome.setAttribute("data-testid", "thread-secondary-panel-top-chrome");
    const spPill = document.createElement("div");
    spPill.setAttribute("data-tab-pill", "");
    const spBtn = document.createElement("button");
    spBtn.setAttribute("aria-pressed", "true");
    const spClose = document.createElement("button");
    spClose.setAttribute("data-tab-pill-close", "");
    const spCloseSpy = vi.fn();
    spClose.addEventListener("click", spCloseSpy);
    spPill.append(spBtn, spClose);
    topChrome.appendChild(spPill);
    headerWrap.appendChild(topChrome);
    const contentBody = document.createElement("div");
    const bodyBtn = document.createElement("button");
    bodyBtn.textContent = "Inside workbench body";
    contentBody.appendChild(bodyBtn);
    singlePaneWb.append(headerWrap, contentBody);
    host.appendChild(singlePaneWb);
    // Focus inside the SIBLING content area -> pane is still "workbench" and :q closes tab, NEVER archives!
    bodyBtn.focus();
    expect(getVimState().pane).toBe("workbench");
    executeVimCommand("q");
    expect(spCloseSpy).toHaveBeenCalledTimes(1);
    expect(archiveSpy).not.toHaveBeenCalled();

    // Typing fresh text in Insert mode clears stale redo history so Ctrl+r never overwrites it
    composer.value = "abc";
    composer.focus();
    composer.setSelectionRange(0, 0);
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "x", bubbles: true })); // "bc"
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "u", bubbles: true })); // "abc" (redo has "bc")
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "i", bubbles: true }));
    composer.value = "fresh text";
    composer.dispatchEvent(new Event("input", { bubbles: true }));
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "r", ctrlKey: true, bubbles: true }));
    expect(composer.value).toBe("fresh text");
  } finally {
    dispose();
    setSidebarShortcutActions(null);
  }
});

it("auto-opens Workbench on Ctrl+l, auto-closes when empty on leave, treats Composer as its own pane with Ctrl+Up/Down, and scrolls on u/d/U/D", async () => {
  const chat = document.createElement("div");
  chat.setAttribute("data-thread-window", "");
  const viewport = document.createElement("div");
  viewport.setAttribute("data-page-scroll-viewport", "");
  viewport.style.overflowY = "auto";
  Object.defineProperty(viewport, "scrollHeight", { value: 2400, configurable: true });
  Object.defineProperty(viewport, "clientHeight", { value: 600, configurable: true });
  const scrollBySpy = vi.fn();
  viewport.scrollBy = scrollBySpy;
  const wheelSpy = vi.fn();
  viewport.addEventListener("wheel", wheelSpy);

  const composer = document.createElement("div");
  composer.setAttribute("data-testid", "composer-field");
  composer.setAttribute("contenteditable", "true");
  composer.setAttribute("role", "textbox");
  composer.textContent = "";
  chat.append(viewport, composer);
  host.appendChild(chat);

  // Track panel.toggle (Cmd+J / Ctrl+J)
  let wbEl: HTMLDivElement | null = null;
  let toggleCount = 0;
  const onHostToggle = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "j") {
      toggleCount++;
      if (wbEl) {
        wbEl.remove();
        wbEl = null;
      } else {
        wbEl = document.createElement("div");
        const headerWrap = document.createElement("div");
        const topChrome = document.createElement("div");
        topChrome.setAttribute("data-testid", "thread-secondary-panel-top-chrome");
        // Only a pinned Info tab (no closable tabs) + blank NewTabPage -> empty!
        topChrome.innerHTML = '<div data-testid="thread-info-tab"><div data-tab-pill=""><button aria-pressed="false">Info</button></div></div>';
        headerWrap.appendChild(topChrome);
        const body = document.createElement("div");
        body.setAttribute("data-panel-new-tab-page", "");
        wbEl.append(headerWrap, body);
        host.appendChild(wbEl);
      }
    }
  };
  window.addEventListener("keydown", onHostToggle);

  const dispose = installVimMode();
  try {
    // Focus empty composer -> Insert mode -> Esc stays pinned in Composer Normal mode (never teleports out!)
    composer.focus();
    expect(getVimState()).toMatchObject({ mode: "insert", pane: "composer", inComposer: true });
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(getVimState()).toMatchObject({ mode: "normal", pane: "composer", inComposer: true });
    // Second Esc stays pinned in Composer
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(getVimState()).toMatchObject({ mode: "normal", pane: "composer", inComposer: true });

    // Ctrl+ArrowUp hops vertically from Composer -> Chat transcript; Ctrl+ArrowDown hops back to Composer
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", ctrlKey: true, bubbles: true }));
    expect(getVimState()).toMatchObject({ mode: "normal", pane: "chat", inComposer: false });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", ctrlKey: true, bubbles: true }));
    expect(getVimState()).toMatchObject({ mode: "normal", pane: "composer", inComposer: true });
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", ctrlKey: true, bubbles: true }));
    expect(getVimState()).toMatchObject({ mode: "normal", pane: "chat", inComposer: false });

    // u / d / U / D immediately scroll [data-page-scroll-viewport] and dispatch wheel events
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "U", bubbles: true }));
    expect(scrollBySpy).toHaveBeenCalledTimes(1);
    expect(scrollBySpy.mock.calls[0]?.[0]?.top).toBeLessThan(0);
    expect(wheelSpy).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "D", bubbles: true }));
    expect(scrollBySpy).toHaveBeenCalledTimes(2);
    expect(scrollBySpy.mock.calls[1]?.[0]?.top).toBeGreaterThan(0);

    // Ctrl+l from Chat when Workbench is closed opens it and focuses Workbench
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "l", ctrlKey: true, bubbles: true }));
    expect(toggleCount).toBe(1);
    await new Promise((r) => setTimeout(r, 40));
    expect(getVimState().pane).toBe("workbench");

    // Leaving an EMPTY Workbench via Ctrl+h auto-closes it!
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "h", ctrlKey: true, bubbles: true }));
    expect(getVimState().pane).toBe("chat");
    expect(toggleCount).toBe(2);
    expect(wbEl).toBeNull();

    // Re-open via Ctrl+l, add a real open tab, and leave -> Workbench stays OPEN!
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "l", ctrlKey: true, bubbles: true }));
    expect(toggleCount).toBe(3);
    await new Promise((r) => setTimeout(r, 40));
    expect(getVimState().pane).toBe("workbench");
    wbEl!.querySelector("[data-panel-new-tab-page]")?.remove();
    const realTab = document.createElement("div");
    realTab.setAttribute("data-tab-pill", "");
    realTab.innerHTML = '<button aria-pressed="true">README.md</button><button data-tab-pill-close="">x</button>';
    wbEl!.querySelector('[data-testid="thread-secondary-panel-top-chrome"]')!.appendChild(realTab);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "h", ctrlKey: true, bubbles: true }));
    expect(getVimState().pane).toBe("chat");
    expect(toggleCount).toBe(3);
    expect(wbEl).not.toBeNull();

    // Real BB ProseMirror composer inside [data-promptbox-shell] -> clicking transcript exits Insert & blurs composer so u/U scrolls!
    const shell = document.createElement("div");
    shell.setAttribute("data-promptbox-shell", "");
    const editorWrap = document.createElement("div");
    editorWrap.setAttribute("data-promptbox-editor-content", "");
    const pm = document.createElement("div");
    pm.className = "ProseMirror";
    pm.setAttribute("contenteditable", "true");
    editorWrap.appendChild(pm);
    shell.appendChild(editorWrap);
    const msg = document.createElement("p");
    msg.textContent = "Assistant reply";
    viewport.appendChild(msg);
    chat.appendChild(shell);

    pm.focus();
    expect(getVimState()).toMatchObject({ mode: "insert", pane: "composer" });
    msg.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(getVimState()).toMatchObject({ mode: "normal", pane: "chat", inComposer: false });
    expect(document.activeElement).not.toBe(pm);

    viewport.scrollTop = 1000;
    const beforeCalls = scrollBySpy.mock.calls.length;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "u", bubbles: true }));
    expect(scrollBySpy.mock.calls.length).toBe(beforeCalls + 1);
    expect(viewport.scrollTop).toBeLessThan(1000);

    // gg shows pending "g" then jumps straight to top (0); G jumps straight to bottom (scrollHeight)
    const scrollToSpy = vi.fn();
    viewport.scrollTo = scrollToSpy;
    viewport.scrollTop = 900;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "g", bubbles: true }));
    expect(getVimState().pendingCmd).toBe("g");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "g", bubbles: true }));
    expect(getVimState().pendingCmd).toBe("");
    expect(scrollToSpy).toHaveBeenLastCalledWith({ top: 0, behavior: "auto" });
    expect(viewport.scrollTop).toBe(0);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "G", shiftKey: true, bubbles: true }));
    expect(scrollToSpy).toHaveBeenLastCalledWith({ top: 2400, behavior: "auto" });
    expect(viewport.scrollTop).toBe(2400);
  } finally {
    dispose();
    window.removeEventListener("keydown", onHostToggle);
  }
});

it("treats a 0px-wide collapsed Workbench (with non-null offsetParent) as closed so Ctrl+l opens it", async () => {
  const origBodyRect = document.body.getBoundingClientRect.bind(document.body);
  document.body.getBoundingClientRect = () => new DOMRect(0, 0, 1280, 800);

  const chat = document.createElement("div");
  chat.setAttribute("data-thread-window", "");
  chat.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 800);

  const wb = document.createElement("div");
  const headerWrap = document.createElement("div");
  const topChrome = document.createElement("div");
  topChrome.setAttribute("data-testid", "thread-secondary-panel-top-chrome");
  headerWrap.appendChild(topChrome);
  wb.appendChild(headerWrap);
  // Simulate react-resizable-panels collapsedSize=0: still in DOM with non-null offsetParent, but 0px wide!
  Object.defineProperty(wb, "offsetParent", { value: document.body, configurable: true });
  let wbWidth = 0;
  wb.getBoundingClientRect = () => new DOMRect(1280 - wbWidth, 0, wbWidth, 800);
  host.append(chat, wb);

  let toggled = 0;
  const onHostToggle = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "j") {
      toggled++;
      wbWidth = wbWidth === 0 ? 480 : 0;
    }
  };
  window.addEventListener("keydown", onHostToggle);

  const dispose = installVimMode();
  try {
    expect(getVimState().pane).toBe("chat");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "l", ctrlKey: true, bubbles: true }));
    expect(toggled).toBe(1);
    expect(wbWidth).toBe(480);
    await new Promise((r) => setTimeout(r, 40));
    expect(getVimState().pane).toBe("workbench");

    // Empty workbench auto-closes back to 0px when leaving via Ctrl+h
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "h", ctrlKey: true, bubbles: true }));
    expect(getVimState().pane).toBe("chat");
    expect(toggled).toBe(2);
    expect(wbWidth).toBe(0);
  } finally {
    dispose();
    window.removeEventListener("keydown", onHostToggle);
    document.body.getBoundingClientRect = origBodyRect;
  }
});

it("Vim mode applies to full-screen Studio Pages (Insert, Normal, Visual, o/O, Esc twice to browse, and suggestion-menu Esc passthrough)", () => {
  const main = document.createElement("main");
  const pagesEditor = document.createElement("div");
  pagesEditor.className = "pages-editor";
  const pm = document.createElement("div");
  pm.className = "bn-editor ProseMirror";
  pm.setAttribute("contenteditable", "true");
  pm.textContent = "hello world";
  pagesEditor.append(pm);
  main.append(pagesEditor);
  document.body.append(main);

  // Stub Selection.modify & execCommand for happy-dom/jsdom
  const modifyCalls: Array<[string, string, string]> = [];
  const execCalls: Array<[string, string | undefined]> = [];
  const origGetSelection = window.getSelection;
  const origExecCommand = document.execCommand;
  const fakeSel = {
    rangeCount: 1,
    getRangeAt: () => ({
      startContainer: pm.firstChild,
      startOffset: 0,
      cloneRange: () => ({ startContainer: pm.firstChild, startOffset: 0 }),
    }),
    toString: () => "hello",
    collapseToStart: () => {},
    modify: (alter: string, dir: string, gran: string) => {
      modifyCalls.push([alter, dir, gran]);
    },
  };
  window.getSelection = (() => fakeSel) as unknown as typeof window.getSelection;
  document.execCommand = ((cmd: string, _ui?: boolean, val?: string) => {
    execCalls.push([cmd, val]);
    return true;
  }) as typeof document.execCommand;

  const dispose = installVimMode();
  try {
    // Focusing the Page editor enters Insert mode in main pane ("chat") with inComposer: true
    pm.focus();
    pm.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(getVimState().mode).toBe("insert");
    expect(getVimState().pane).toBe("chat");
    expect(getVimState().inComposer).toBe(true);

    // Esc while BlockNote's slash suggestion menu is open lets BlockNote handle it without leaving Insert mode
    const suggestion = document.createElement("div");
    suggestion.className = "bn-suggestion-menu";
    document.body.append(suggestion);
    const escMenu = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    pm.dispatchEvent(escMenu);
    expect(escMenu.defaultPrevented).toBe(false);
    expect(getVimState().mode).toBe("insert");
    suggestion.remove();

    // Esc exits Insert -> Page Editor Normal mode (keeping pane: "chat", inComposer: true)
    const escNormal = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    pm.dispatchEvent(escNormal);
    expect(escNormal.defaultPrevented).toBe(true);
    expect(getVimState().mode).toBe("normal");
    expect(getVimState().pane).toBe("chat");
    expect(getVimState().inComposer).toBe(true);

    // Motions (w, l) and k at top of Page do NOT blur out of the Page editor
    pm.dispatchEvent(new KeyboardEvent("keydown", { key: "w", bubbles: true, cancelable: true }));
    expect(modifyCalls).toContainEqual(["move", "forward", "word"]);
    pm.dispatchEvent(new KeyboardEvent("keydown", { key: "k", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(pm);
    expect(getVimState().inComposer).toBe(true);

    // Ctrl+d / Ctrl+u AND bare D / U in Page Normal mode move the cursor by multiple lines (not just scrolling)
    const beforeLines = modifyCalls.filter((c) => c[2] === "line").length;
    pm.dispatchEvent(new KeyboardEvent("keydown", { key: "d", ctrlKey: true, bubbles: true, cancelable: true }));
    const afterDown = modifyCalls.filter((c) => c[2] === "line" && c[1] === "forward").length;
    expect(afterDown).toBeGreaterThanOrEqual(5);
    pm.dispatchEvent(new KeyboardEvent("keydown", { key: "u", ctrlKey: true, bubbles: true, cancelable: true }));
    const afterUp = modifyCalls.filter((c) => c[2] === "line" && c[1] === "backward").length;
    expect(afterUp).toBeGreaterThan(beforeLines);

    const beforeShiftDown = modifyCalls.filter((c) => c[2] === "line" && c[1] === "forward").length;
    const beforeShiftUp = modifyCalls.filter((c) => c[2] === "line" && c[1] === "backward").length;
    pm.dispatchEvent(new KeyboardEvent("keydown", { key: "D", shiftKey: true, bubbles: true, cancelable: true }));
    expect(modifyCalls.filter((c) => c[2] === "line" && c[1] === "forward").length).toBeGreaterThanOrEqual(beforeShiftDown + 5);
    pm.dispatchEvent(new KeyboardEvent("keydown", { key: "U", shiftKey: true, bubbles: true, cancelable: true }));
    expect(modifyCalls.filter((c) => c[2] === "line" && c[1] === "backward").length).toBeGreaterThanOrEqual(beforeShiftUp + 5);

    // `o` dispatches a real Enter keydown to ProseMirror/BlockNote (so it splits the block) and enters Insert mode
    let enterReceivedByPm = false;
    const onPmKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        enterReceivedByPm = true;
        e.preventDefault();
      }
    };
    pm.addEventListener("keydown", onPmKeyDown);
    pm.dispatchEvent(new KeyboardEvent("keydown", { key: "o", bubbles: true, cancelable: true }));
    pm.removeEventListener("keydown", onPmKeyDown);
    expect(enterReceivedByPm).toBe(true);
    expect(getVimState().mode).toBe("insert");

    // Block cursor hides in Insert mode and shows in Normal mode
    const caretOverlay = document.getElementById("studio-vim-block-caret");
    expect(caretOverlay?.style.display ?? "none").toBe("none");

    // Esc -> Page Editor Normal (block cursor visible), then second Esc -> Page browse Normal (hidden)
    pm.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(getVimState().mode).toBe("normal");
    expect(getVimState().inComposer).toBe(true);
    expect(pm.getAttribute("data-studio-vim-caret")).toBe("normal");

    pm.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(getVimState().mode).toBe("normal");
    expect(getVimState().inComposer).toBe(false);
    expect(document.activeElement).not.toBe(pm);
    expect(document.getElementById("studio-vim-block-caret")?.style.display ?? "none").toBe("none");

    // `i` from Page browse Normal focuses the Page editor and enters Insert mode
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "i", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(pm);
    expect(getVimState().mode).toBe("insert");
    expect(getVimState().pane).toBe("chat");
    expect(getVimState().inComposer).toBe(true);
  } finally {
    dispose();
    window.getSelection = origGetSelection;
    document.execCommand = origExecCommand;
    main.remove();
  }
});

it("Vim mode hops across Project Overview panes with Ctrl+Arrow and steps rows with j/k", () => {
  const sidebar = document.createElement("aside");
  sidebar.setAttribute("data-sidebar", "sidebar");
  const root = document.createElement("div");
  root.setAttribute("data-testid", "project-overview");

  const threadsPane = document.createElement("div");
  threadsPane.setAttribute("data-vim-project-pane", "threads");
  threadsPane.tabIndex = -1;
  const row1 = document.createElement("div");
  row1.setAttribute("data-vim-row", "");
  row1.setAttribute("aria-selected", "true");
  row1.tabIndex = 0;
  const row2 = document.createElement("div");
  row2.setAttribute("data-vim-row", "");
  row2.tabIndex = 0;
  let clickedRow2 = false;
  row2.addEventListener("click", () => {
    clickedRow2 = true;
  });
  threadsPane.append(row1, row2);

  const chatPane = document.createElement("div");
  chatPane.setAttribute("data-vim-project-pane", "chat");
  chatPane.tabIndex = -1;

  const notesPane = document.createElement("div");
  notesPane.setAttribute("data-vim-project-pane", "notes");
  notesPane.tabIndex = -1;

  const autosPane = document.createElement("div");
  autosPane.setAttribute("data-vim-project-pane", "automations");
  autosPane.tabIndex = -1;

  root.append(threadsPane, chatPane, notesPane, autosPane);
  document.body.append(sidebar, root);

  const dispose = installVimMode();
  try {
    // Start in chat -> Ctrl+ArrowLeft -> project-threads -> Ctrl+ArrowLeft -> sidebar -> Ctrl+ArrowRight -> project-threads
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(getVimState().pane).toBe("project-threads");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(getVimState().pane).toBe("sidebar");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(getVimState().pane).toBe("project-threads");

    // j steps to row2 and clicks it
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(row2);
    expect(clickedRow2).toBe(true);

    // Ctrl+ArrowRight -> chat
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(getVimState().pane).toBe("chat");

    // Ctrl+ArrowDown -> project-notes (no composer mounted)
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(getVimState().pane).toBe("project-notes");

    // Ctrl+ArrowRight -> project-automations
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(getVimState().pane).toBe("project-automations");

    // Ctrl+ArrowUp -> chat
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(getVimState().pane).toBe("chat");

    // Ctrl+ArrowLeft -> project-threads -> Ctrl+ArrowLeft -> sidebar
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(getVimState().pane).toBe("project-threads");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(getVimState().pane).toBe("sidebar");
  } finally {
    dispose();
    sidebar.remove();
    root.remove();
  }
});
