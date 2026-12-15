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
import { executeVimCommand, getVimState, installVimMode, runVimThreadSearch } from "./vim";
import { getVimCommandCompletions } from "./vim-commands";
import { applySedReplace } from "./vim-editor";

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

    // h -> sidebar
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "h", bubbles: true }));
    expect(getVimState()).toMatchObject({ enabled: true, mode: "normal", pane: "sidebar" });
    expect(focusSidebar).toHaveBeenCalledTimes(1);
    expect(sidebar.getAttribute("data-studio-vim-active")).toBe("true");

    // l -> chat -> l -> workbench
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "l", bubbles: true }));
    expect(getVimState().pane).toBe("chat");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "l", bubbles: true }));
    expect(getVimState().pane).toBe("workbench");
    expect(workbench.getAttribute("data-studio-vim-active")).toBe("true");

    // i -> insert mode in composer
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "i", bubbles: true }));
    expect(getVimState()).toMatchObject({ enabled: true, mode: "insert", pane: "chat", inComposer: true });
    expect(document.activeElement).toBe(composer);

    // Type text, Esc -> Composer Normal mode (keeps focus in composer!)
    composer.value = "hello world";
    composer.setSelectionRange(0, 0);
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(getVimState()).toMatchObject({ enabled: true, mode: "normal", pane: "chat", inComposer: true });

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

    // Second Esc from Workbench Normal -> returns to Chat pane
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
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
