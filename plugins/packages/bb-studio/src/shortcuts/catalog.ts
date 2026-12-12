import type { PluginCommandRegistration } from "@get-bb/plugin-sdk/app";
import { getSidebarShortcutActions, openThreadPicker, toggleShortcutsModal } from "./state";

export type ShortcutCategory =
  | "Navigation"
  | "Sidebar & Focus"
  | "Threads & Fluid Moves"
  | "Composer & Models"
  | "Panes & Tabs"
  | "Studio & Appearance";

export interface ShortcutEntry {
  id: string;
  title: string;
  category: ShortcutCategory;
  /** Mac keycap tokens (e.g. ["⌘", "⌥", "B"]). */
  macKeys: readonly string[];
  /** Non-Mac keycap tokens (e.g. ["Ctrl", "Alt", "B"]). */
  otherKeys: readonly string[];
  /** Extra context note (e.g. "When sidebar focused"). */
  when?: string;
  source: "studio" | "core";
}

export const isMacPlatform = (): boolean =>
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || "");

export function formatShortcutHint(mac: string, other: string): string {
  return isMacPlatform() ? mac : other;
}

export const SHORTCUT_CATEGORIES: readonly ShortcutCategory[] = [
  "Navigation",
  "Sidebar & Focus",
  "Threads & Fluid Moves",
  "Composer & Models",
  "Panes & Tabs",
  "Studio & Appearance",
];

/** Complete catalog shown in the ⌘/ Keyboard Shortcuts overlay (Studio + Core BB). */
export const SHORTCUT_CATALOG: readonly ShortcutEntry[] = [
  // Navigation
  { id: "core:palette", title: "Command Palette (all actions)", category: "Navigation", macKeys: ["⌘", "⇧", "P"], otherKeys: ["Ctrl", "Shift", "P"], source: "core" },
  { id: "core:search", title: "Quick Switcher / Search threads", category: "Navigation", macKeys: ["⌘", "K"], otherKeys: ["Ctrl", "K"], source: "core" },
  { id: "core:file-open", title: "Quick Open file", category: "Navigation", macKeys: ["⌘", "P"], otherKeys: ["Ctrl", "P"], source: "core" },
  { id: "studio:go-home", title: "Go to Home", category: "Navigation", macKeys: ["⌘", "⌥", "H"], otherKeys: ["Ctrl", "Alt", "H"], source: "studio" },
  { id: "studio:go-memory", title: "Go to Memory", category: "Navigation", macKeys: ["⌘", "⌥", "M"], otherKeys: ["Ctrl", "Alt", "M"], source: "studio" },
  { id: "studio:go-library", title: "Go to Library", category: "Navigation", macKeys: ["⌘", "⌥", "L"], otherKeys: ["Ctrl", "Alt", "L"], source: "studio" },
  { id: "studio:go-archive", title: "Go to Archive / Conversations", category: "Navigation", macKeys: ["⌘", "⌥", "A"], otherKeys: ["Ctrl", "Alt", "A"], source: "studio" },
  { id: "core:back", title: "History back", category: "Navigation", macKeys: ["⌘", "["], otherKeys: ["Ctrl", "["], source: "core" },
  { id: "core:forward", title: "History forward", category: "Navigation", macKeys: ["⌘", "]"], otherKeys: ["Ctrl", "]"], source: "core" },
  { id: "studio:show-bot-n", title: "Jump to Bot 1–9", category: "Navigation", macKeys: ["⌃", "⌥", "1–9"], otherKeys: ["Ctrl", "Alt", "1–9"], source: "studio" },
  { id: "studio:show-bot", title: "Jump to current Bot", category: "Navigation", macKeys: ["⌃", "0"], otherKeys: ["Ctrl", "0"], source: "studio" },
  { id: "core:settings", title: "Open Settings (customize shortcuts)", category: "Navigation", macKeys: ["⌘", ","], otherKeys: ["Ctrl", ","], source: "core" },

  // Sidebar & Focus
  { id: "studio:jump-thread", title: "Jump to thread 1–10 in sidebar", category: "Sidebar & Focus", macKeys: ["⌘", "1–9 / 0"], otherKeys: ["Ctrl", "1–9 / 0"], source: "studio" },
  { id: "studio:focus-sidebar", title: "Focus Bots & Threads sidebar", category: "Sidebar & Focus", macKeys: ["⌘", "⌥", "0"], otherKeys: ["Ctrl", "Alt", "0"], source: "studio" },
  { id: "core:sidebar-toggle", title: "Toggle sidebar", category: "Sidebar & Focus", macKeys: ["⌘", "\\"], otherKeys: ["Ctrl", "\\"], source: "core" },
  { id: "studio:prev-thread", title: "Previous thread in sidebar", category: "Sidebar & Focus", macKeys: ["⌘", "⌥", "↑"], otherKeys: ["Ctrl", "Alt", "↑"], source: "studio" },
  { id: "studio:next-thread", title: "Next thread in sidebar", category: "Sidebar & Focus", macKeys: ["⌘", "⌥", "↓"], otherKeys: ["Ctrl", "Alt", "↓"], source: "studio" },
  { id: "studio:sidebar-move", title: "Move up / down in sidebar", category: "Sidebar & Focus", macKeys: ["↑", "↓"], otherKeys: ["↑", "↓"], when: "Sidebar focused", source: "studio" },
  { id: "studio:sidebar-fold", title: "Collapse / expand Bot or worker nest", category: "Sidebar & Focus", macKeys: ["←", "→"], otherKeys: ["←", "→"], when: "Sidebar focused", source: "studio" },
  { id: "studio:sidebar-archive", title: "Archive focused thread", category: "Sidebar & Focus", macKeys: ["⌘", "⌫"], otherKeys: ["Ctrl", "Backspace"], when: "Sidebar focused", source: "studio" },
  { id: "studio:sidebar-move-bot", title: "Move focused thread to Bot / Threads", category: "Sidebar & Focus", macKeys: ["M"], otherKeys: ["M"], when: "Sidebar focused", source: "studio" },
  { id: "studio:sidebar-escape", title: "Return focus to composer", category: "Sidebar & Focus", macKeys: ["Esc"], otherKeys: ["Esc"], when: "Sidebar focused", source: "studio" },

  // Threads & Fluid Moves
  { id: "core:new-thread", title: "New thread (in Threads)", category: "Threads & Fluid Moves", macKeys: ["⌘", "N"], otherKeys: ["Ctrl", "N"], source: "core" },
  { id: "studio:move-thread", title: "Move current thread to Bot or Threads…", category: "Threads & Fluid Moves", macKeys: ["⌘", "⌥", "B"], otherKeys: ["Ctrl", "Alt", "B"], source: "studio" },
  { id: "studio:nest-thread", title: "Nest current thread under…", category: "Threads & Fluid Moves", macKeys: ["⌘", "⌥", "N"], otherKeys: ["Ctrl", "Alt", "N"], source: "studio" },
  { id: "studio:archive-thread", title: "Archive current thread", category: "Threads & Fluid Moves", macKeys: ["⌘", "⌥", "E"], otherKeys: ["Ctrl", "Alt", "E"], source: "studio" },

  // Composer & Models
  { id: "core:composer-focus", title: "Focus composer", category: "Composer & Models", macKeys: ["⌘", "⇧", "C"], otherKeys: ["Ctrl", "Shift", "C"], source: "core" },
  { id: "core:model-picker", title: "Toggle model picker", category: "Composer & Models", macKeys: ["⌘", "⇧", "M"], otherKeys: ["Ctrl", "Shift", "M"], source: "core" },
  { id: "core:cycle-model", title: "Cycle model forward / back", category: "Composer & Models", macKeys: ["⌥", "M"], otherKeys: ["Alt", "M"], source: "core" },
  { id: "core:cycle-provider", title: "Cycle provider forward / back", category: "Composer & Models", macKeys: ["⌥", "P"], otherKeys: ["Alt", "P"], source: "core" },
  { id: "core:cycle-reasoning", title: "Cycle reasoning level", category: "Composer & Models", macKeys: ["⌥", "T"], otherKeys: ["Alt", "T"], source: "core" },

  // Panes & Tabs
  { id: "core:panel-toggle", title: "Toggle right workbench panel", category: "Panes & Tabs", macKeys: ["⌘", "J"], otherKeys: ["Ctrl", "J"], source: "core" },
  { id: "core:tab-new", title: "New workbench tab", category: "Panes & Tabs", macKeys: ["⌘", "T"], otherKeys: ["Ctrl", "T"], source: "core" },
  { id: "core:tab-reopen", title: "Reopen closed tab", category: "Panes & Tabs", macKeys: ["⌘", "⇧", "T"], otherKeys: ["Ctrl", "Shift", "T"], source: "core" },
  { id: "core:tab-close", title: "Close tab", category: "Panes & Tabs", macKeys: ["⌘", "W"], otherKeys: ["Ctrl", "W"], source: "core" },
  { id: "core:tab-cycle", title: "Previous / next workbench tab", category: "Panes & Tabs", macKeys: ["⌃", "⌘", "←/→"], otherKeys: ["Ctrl", "Alt", "←/→"], source: "core" },
  { id: "core:pane-focus", title: "Focus split pane (left/right/up/down)", category: "Panes & Tabs", macKeys: ["⌃", "⇧", "⌘", "←→↑↓"], otherKeys: ["Ctrl", "Shift", "Alt", "←→↑↓"], source: "core" },
  { id: "core:pane-max", title: "Maximize / restore split pane", category: "Panes & Tabs", macKeys: ["⌘", "⇧", "E"], otherKeys: ["Ctrl", "Shift", "E"], source: "core" },
  { id: "core:pane-close", title: "Close split pane", category: "Panes & Tabs", macKeys: ["⌘", "⇧", "X"], otherKeys: ["Ctrl", "Shift", "X"], source: "core" },
  { id: "core:terminal", title: "Open terminal", category: "Panes & Tabs", macKeys: ["⌘", "⇧", "↵"], otherKeys: ["Ctrl", "Shift", "↵"], source: "core" },

  // Studio & Appearance
  { id: "studio:shortcuts", title: "Show keyboard shortcuts", category: "Studio & Appearance", macKeys: ["⌘", "/"], otherKeys: ["Ctrl", "/"], source: "studio" },
  { id: "studio:theme-next", title: "Next theme", category: "Studio & Appearance", macKeys: ["⌃", "⌥", "T"], otherKeys: ["Ctrl", "Alt", "T"], source: "studio" },
  { id: "studio:theme-prev", title: "Previous theme", category: "Studio & Appearance", macKeys: ["⌃", "⌥", "⇧", "T"], otherKeys: ["Ctrl", "Alt", "Shift", "T"], source: "studio" },
];

export function filterShortcuts(query: string, entries: readonly ShortcutEntry[] = SHORTCUT_CATALOG): ShortcutEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...entries];
  const words = q.split(/\s+/).filter(Boolean);
  return entries.filter((entry) => {
    const haystack = [
      entry.title,
      entry.category,
      entry.when ?? "",
      entry.macKeys.join(" "),
      entry.otherKeys.join(" "),
    ].join(" ").toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

/** Studio plugin commands registered into BB's global keybinding & Command Palette system. */
export function studioShortcutCommands(): PluginCommandRegistration[] {
  const activeThread = () => getSidebarShortcutActions()?.activeThreadId() ?? null;
  return [
    {
      id: "keyboard-shortcuts",
      title: "Studio: Keyboard shortcuts",
      defaultShortcut: { key: "/", mod: true },
      run: () => { toggleShortcutsModal(); },
    },
    {
      id: "focus-sidebar",
      title: "Studio: Focus sidebar",
      defaultShortcut: { key: "0", mod: true, alt: true },
      isAvailable: () => !!getSidebarShortcutActions(),
      run: () => { getSidebarShortcutActions()?.focusSidebar(); },
    },
    {
      id: "prev-thread",
      title: "Studio: Previous thread",
      defaultShortcut: { key: "ArrowUp", mod: true, alt: true },
      isAvailable: () => !!getSidebarShortcutActions(),
      run: () => { getSidebarShortcutActions()?.stepThread(-1); },
    },
    {
      id: "next-thread",
      title: "Studio: Next thread",
      defaultShortcut: { key: "ArrowDown", mod: true, alt: true },
      isAvailable: () => !!getSidebarShortcutActions(),
      run: () => { getSidebarShortcutActions()?.stepThread(1); },
    },
    {
      id: "go-home",
      title: "Studio: Go to Home",
      defaultShortcut: { key: "h", mod: true, alt: true },
      isAvailable: () => !!getSidebarShortcutActions(),
      run: () => { getSidebarShortcutActions()?.openPage("home"); },
    },
    {
      id: "go-memory",
      title: "Studio: Go to Memory",
      defaultShortcut: { key: "m", mod: true, alt: true },
      isAvailable: () => !!getSidebarShortcutActions(),
      run: () => { getSidebarShortcutActions()?.openPage("memory"); },
    },
    {
      id: "go-library",
      title: "Studio: Go to Library",
      defaultShortcut: { key: "l", mod: true, alt: true },
      isAvailable: () => !!getSidebarShortcutActions(),
      run: () => { getSidebarShortcutActions()?.openPage("library"); },
    },
    {
      id: "go-archive",
      title: "Studio: Go to Archive",
      defaultShortcut: { key: "a", mod: true, alt: true },
      isAvailable: () => !!getSidebarShortcutActions(),
      run: () => { getSidebarShortcutActions()?.openPage("conversations"); },
    },
    {
      id: "move-thread",
      title: "Studio: Move thread to Bot or Threads…",
      defaultShortcut: { key: "b", mod: true, alt: true },
      isAvailable: () => !!activeThread(),
      run: () => {
        const id = activeThread();
        if (id) openThreadPicker({ mode: "move", threadId: id });
      },
    },
    {
      id: "nest-thread",
      title: "Studio: Nest thread under…",
      defaultShortcut: { key: "n", mod: true, alt: true },
      isAvailable: () => !!activeThread(),
      run: () => {
        const id = activeThread();
        if (id) openThreadPicker({ mode: "nest", threadId: id });
      },
    },
    {
      id: "archive-thread",
      title: "Studio: Archive current thread",
      defaultShortcut: { key: "e", mod: true, alt: true },
      isAvailable: () => !!activeThread(),
      run: () => {
        const id = activeThread();
        if (id) getSidebarShortcutActions()?.archiveThread(id);
      },
    },
  ];
}
