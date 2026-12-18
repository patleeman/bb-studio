import type { PluginCommandRegistration } from "@get-bb/plugin-sdk/app";
import { togglePerfHud } from "../perf/metrics";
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

/** Complete catalog shown in the ⌘/ Keyboard Shortcuts overlay (simplified 3-zone model). */
export const SHORTCUT_CATALOG: readonly ShortcutEntry[] = [
  // Navigation
  { id: "core:search", title: "Command Bar (threads, bots, pages, actions)", category: "Navigation", macKeys: ["⌘", "K"], otherKeys: ["Ctrl", "K"], source: "core" },
  { id: "core:new-thread", title: "New thread or Council", category: "Navigation", macKeys: ["⌘", "N"], otherKeys: ["Ctrl", "N"], source: "core" },
  { id: "studio:jump-thread", title: "Jump to thread 1–9 in sidebar", category: "Navigation", macKeys: ["⌘", "1–9"], otherKeys: ["Ctrl", "1–9"], source: "studio" },
  { id: "core:back", title: "History back / forward", category: "Navigation", macKeys: ["⌘", "[ / ]"], otherKeys: ["Ctrl", "[ / ]"], source: "core" },
  { id: "core:settings", title: "Settings", category: "Navigation", macKeys: ["⌘", ","], otherKeys: ["Ctrl", ","], source: "core" },

  // Sidebar & Focus (3-Zone Model)
  { id: "studio:focus-sidebar", title: "Focus Sidebar (↑/↓ move, ←/→ fold, Enter open)", category: "Sidebar & Focus", macKeys: ["⌘", "0"], otherKeys: ["Ctrl", "0"], source: "studio" },
  { id: "studio:zone-hop", title: "Hop focus Sidebar ↔ Chat ↔ Workbench", category: "Sidebar & Focus", macKeys: ["⌥", "← / →"], otherKeys: ["Alt", "← / →"], when: "Not typing", source: "studio" },
  { id: "studio:esc-browse", title: "Step out (Composer → Chat browse, Workbench → Chat)", category: "Sidebar & Focus", macKeys: ["Esc"], otherKeys: ["Esc"], source: "studio" },
  { id: "studio:chat-next", title: "Trigger What next? card action 1–9", category: "Sidebar & Focus", macKeys: ["1–9"], otherKeys: ["1–9"], when: "Chat browse", source: "studio" },
  { id: "studio:chat-scroll", title: "Scroll chat timeline (i / Enter to type)", category: "Sidebar & Focus", macKeys: ["↑", "↓", "j", "k"], otherKeys: ["↑", "↓", "j", "k"], when: "Chat browse", source: "studio" },
  { id: "core:sidebar-toggle", title: "Toggle sidebar", category: "Sidebar & Focus", macKeys: ["⌘", "\\"], otherKeys: ["Ctrl", "\\"], source: "core" },

  // Panes & Tabs (Workbench)
  { id: "core:panel-toggle", title: "Toggle Workbench panel", category: "Panes & Tabs", macKeys: ["⌘", "J"], otherKeys: ["Ctrl", "J"], source: "core" },
  { id: "studio:workbench-tabs", title: "Previous / next Workbench tab", category: "Panes & Tabs", macKeys: ["⌘", "⇧", "[ / ]"], otherKeys: ["Ctrl", "Shift", "[ / ]"], source: "studio" },
  { id: "core:tab-new", title: "New Workbench tab", category: "Panes & Tabs", macKeys: ["⌘", "T"], otherKeys: ["Ctrl", "T"], source: "core" },
  { id: "core:tab-close", title: "Close Workbench tab", category: "Panes & Tabs", macKeys: ["⌘", "W"], otherKeys: ["Ctrl", "W"], source: "core" },

  // Threads & Fluid Moves (also in ⌘K)
  { id: "studio:move-thread", title: "Move current thread to Bot or Threads…", category: "Threads & Fluid Moves", macKeys: ["⌘", "K"], otherKeys: ["Ctrl", "K"], when: "Via Command Bar", source: "studio" },
  { id: "studio:archive-thread", title: "Archive focused or current thread", category: "Threads & Fluid Moves", macKeys: ["⌘", "⌫"], otherKeys: ["Ctrl", "Backspace"], when: "Outside text inputs", source: "studio" },

  // Studio & Appearance
  { id: "studio:shortcuts", title: "Show keyboard shortcuts", category: "Studio & Appearance", macKeys: ["⌘", "/"], otherKeys: ["Ctrl", "/"], source: "studio" },
  { id: "studio:vim-toggle", title: "Toggle Vim mode (Normal/Insert, h/j/k/l, i, w, [/], x)", category: "Studio & Appearance", macKeys: ["⌘", "K"], otherKeys: ["Ctrl", "K"], when: "Search 'Vim mode'", source: "studio" },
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
      defaultShortcut: { key: "0", mod: true },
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
    {
      id: "toggle-perf-hud",
      title: "Studio: Toggle Perf HUD",
      run: () => { togglePerfHud(); },
    },
  ];
}
