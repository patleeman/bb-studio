import { SETTINGS_GROUPS, STUDIO_SETTINGS, type SettingGroup, type StudioSettingKey, type StudioSettingValues } from "../settings/schema";
import type { LauncherEntry } from "./rank";

export interface RunnableEntry extends LauncherEntry {
  run(): void | Promise<void>;
}

export interface AppCommand {
  id: string;
  title: string;
  group: string;
  shortcut?: string;
  run(): void;
}

export const HIDDEN_APP_COMMANDS: ReadonlySet<string> = new Set(["app:thread.search", "app:palette.open"]);

const fold = (title: string) => title.trim().toLocaleLowerCase();

export function appCommandEntries(commands: readonly AppCommand[], taken: readonly { title: string }[], run: (command: AppCommand) => void | Promise<void> = (command) => command.run()): RunnableEntry[] {
  const titles = new Set(taken.map((each) => fold(each.title)));
  const seen = new Set<string>();
  return commands.flatMap((command) => {
    if (HIDDEN_APP_COMMANDS.has(command.id) || titles.has(fold(command.title)) || seen.has(command.id)) return [];
    seen.add(command.id);
    const settings = command.id.startsWith("settings:");
    return [{
      key: `bb:${command.id}`, title: command.title, icon: settings ? "SlidersHorizontal" : "CornerDownRight", section: settings ? "settings" as const : "commands" as const,
      keywords: [command.group], detail: command.group, ...(command.shortcut ? { shortcut: command.shortcut } : {}),
      run: () => run(command),
    }];
  });
}

export interface StudioCommandBot { id: string; name: string }

export interface StudioCommandTheme { id: string | null; name: string }

export interface StudioCommandInput {
  themes?: readonly StudioCommandTheme[];
  themeShortcuts?: { next?: string; previous?: string };
  bots: readonly StudioCommandBot[];
  archivedBots?: readonly StudioCommandBot[];
  currentBotId: string | null;
  activeThreadId?: string | null;
  settings: StudioSettingValues | null;
  windows: boolean;
}

export interface StudioCommandRunners {
  switchBot(botId: string): void | Promise<void>;
  openSettings(group: SettingGroup): void | Promise<void>;
  setSetting(key: StudioSettingKey, value: boolean): Promise<void>;
  applyTheme?(themeId: string | null): void | Promise<void>;
  cycleTheme?(step: 1 | -1): void | Promise<void>;
  openPage?(page: "memory" | "library" | "conversations" | "new" | "new-bot"): void | Promise<void>;
  restoreBot?(botId: string, name: string): void | Promise<void>;
  threadAction?(action: "archive" | "move" | "nest"): void | Promise<void>;
  openShortcuts?(): void;
  focusZone?(zone: "sidebar" | "workbench"): void;
}

const THEME_KEYWORDS = ["theme", "scene", "appearance"];

export function themeCommandEntries(input: Pick<StudioCommandInput, "themes" | "themeShortcuts">, runners: Pick<StudioCommandRunners, "applyTheme" | "cycleTheme">): RunnableEntry[] {
  const { applyTheme, cycleTheme } = runners;
  if (!input.themes?.length || !applyTheme || !cycleTheme) return [];
  const cycle = (key: string, title: string, step: 1 | -1, order: number, shortcut: string | undefined): RunnableEntry => ({
    key, title, icon: "Palette", section: "actions", keywords: THEME_KEYWORDS, order, ...(shortcut ? { shortcut } : {}), run: () => cycleTheme(step),
  });
  return [
    cycle("studio:theme-next", "Next theme", 1, 60, input.themeShortcuts?.next),
    cycle("studio:theme-previous", "Previous theme", -1, 61, input.themeShortcuts?.previous),
    ...input.themes.map((theme, index): RunnableEntry => ({
      key: `studio:theme:${theme.id ?? "none"}`, title: `Theme: ${theme.name}`, icon: "Palette", section: "actions", keywords: THEME_KEYWORDS, order: 62 + index,
      run: () => applyTheme(theme.id),
    })),
  ];
}

const BOOLEAN_KEYS = (Object.keys(STUDIO_SETTINGS) as StudioSettingKey[]).filter((key) => STUDIO_SETTINGS[key].type === "boolean");

export function studioCommandEntries(input: StudioCommandInput, runners: StudioCommandRunners): RunnableEntry[] {
  const groups = SETTINGS_GROUPS.filter((group) => group.id !== "windows" || input.windows);
  const titleOf = (group: SettingGroup) => SETTINGS_GROUPS.find((each) => each.id === group)?.title ?? "";
  const switches = input.bots.filter((bot) => bot.id !== input.currentBotId).map((bot, index): RunnableEntry => ({
    key: `studio:bot:${bot.id}`, title: `Switch to ${bot.name}`, icon: "Bot", section: "actions", keywords: ["bot", "space"], order: 30 + index,
    run: () => runners.switchBot(bot.id),
  }));
  const sections = groups.map((group): RunnableEntry => ({
    key: `studio:settings:${group.id}`, title: `Studio settings: ${group.title}`, icon: "SlidersHorizontal", section: "settings", keywords: ["settings", "preferences"],
    run: () => runners.openSettings(group.id),
  }));
  const toggles = input.settings ? BOOLEAN_KEYS.filter((key) => groups.some((group) => group.id === STUDIO_SETTINGS[key].group)).map((key): RunnableEntry => {
    const on = input.settings![key] === true;
    return {
      key: `studio:setting:${key}`, title: STUDIO_SETTINGS[key].label, icon: "SlidersHorizontal", section: "settings", keywords: ["setting", "toggle", titleOf(STUDIO_SETTINGS[key].group)],
      detail: on ? "On" : "Off", run: () => runners.setSetting(key, !on),
    };
  }) : [];
  const nav: RunnableEntry[] = runners.openPage ? [
    { key: "studio:nav:new", title: "New thread or Council", icon: "MessageSquarePlus", section: "actions", keywords: ["new", "thread", "council", "chat", "conversation"], order: 5, run: () => runners.openPage!("new") },
    { key: "studio:nav:memory", title: "Memory", icon: "Sparkles", section: "actions", keywords: ["memory", "skills", "rules", "profile", "bot"], order: 6, run: () => runners.openPage!("memory") },
    { key: "studio:nav:library", title: "Library", icon: "FolderOpen", section: "actions", keywords: ["library", "pages", "files", "docs", "artifacts"], order: 7, run: () => runners.openPage!("library") },
    { key: "studio:nav:archive", title: "Archive & Conversations", icon: "Archive", section: "actions", keywords: ["archive", "conversations", "history", "older"], order: 8, run: () => runners.openPage!("conversations") },
    { key: "studio:nav:new-bot", title: "New bot", icon: "Plus", section: "actions", keywords: ["new", "bot", "create", "agent"], order: 9, run: () => runners.openPage!("new-bot") },
  ] : [];
  const threadActions: RunnableEntry[] = input.activeThreadId && runners.threadAction ? [
    { key: "studio:thread:archive", title: "Archive current thread", icon: "Archive", section: "actions", keywords: ["archive", "thread", "close", "done"], order: 12, run: () => runners.threadAction!("archive") },
    { key: "studio:thread:move", title: "Move current thread to Bot or Threads…", icon: "ArrowRightLeft", section: "actions", keywords: ["move", "bot", "thread", "reassign"], order: 13, run: () => runners.threadAction!("move") },
    { key: "studio:thread:nest", title: "Nest current thread under…", icon: "CornerDownRight", section: "actions", keywords: ["nest", "subthread", "worker", "parent"], order: 14, run: () => runners.threadAction!("nest") },
  ] : [];
  const zoneActions: RunnableEntry[] = [
    ...(runners.focusZone ? [
      { key: "studio:focus:sidebar", title: "Focus Sidebar", icon: "PanelLeft", section: "actions" as const, keywords: ["focus", "sidebar", "threads", "bots", "zone"], order: 16, run: () => runners.focusZone!("sidebar") },
      { key: "studio:focus:workbench", title: "Focus Workbench", icon: "PanelRight", section: "actions" as const, keywords: ["focus", "workbench", "panel", "tabs", "zone"], order: 17, run: () => runners.focusZone!("workbench") },
    ] : []),
    ...(runners.openShortcuts ? [
      { key: "studio:shortcuts", title: "Keyboard shortcuts", icon: "Keyboard", section: "actions" as const, keywords: ["shortcuts", "keys", "keybindings", "help"], order: 18, run: () => runners.openShortcuts!() },
    ] : []),
  ];
  const restores: RunnableEntry[] = runners.restoreBot ? (input.archivedBots ?? []).map((bot, index): RunnableEntry => ({
    key: `studio:restore-bot:${bot.id}`, title: `Restore archived bot: ${bot.name}`, icon: "RotateCcw", section: "actions", keywords: ["restore", "archived", "bot", "unarchive"], order: 45 + index,
    run: () => runners.restoreBot!(bot.id, bot.name),
  })) : [];
  return [...nav, ...threadActions, ...zoneActions, ...switches, ...restores, ...themeCommandEntries(input, runners), ...sections, ...toggles];
}
