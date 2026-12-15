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
import { getVimState, installVimMode } from "./vim";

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
