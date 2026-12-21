// Vim ex-command registry, thread/bot/theme/setting fuzzy matcher, and wildmenu Tab completion
// for the `:` command bar in BB Studio.
import { openAppPath } from "../kit/app/nav";
import { resetPerfMetrics, setPerfHudEnabled, togglePerfHud } from "../perf/metrics";
import { STUDIO_SETTINGS, type StudioSettingKey } from "../settings/schema";
import { STUDIO_SETTINGS_PATH } from "../settings/ui/voice-anchor";
import { applyThemeToShownBot, cycleTheme, shownBotThemeChoices } from "../theme/ui/quick";
import { currentBot, showBotNumber } from "../ui/conversations/state";
import { cycleWorkbenchTab, getSidebarShortcutActions, openThreadPicker, toggleShortcutsModal } from "./state";

export interface VimCompletionItem {
  /** What Tab fills into the `:` bar. */
  insertText: string;
  /** Primary label shown in the wildmenu row. */
  label: string;
  /** Quiet right-side hint (e.g. "Thread", "Bot", "Theme", "Setting"). */
  detail: string;
  /** Optional direct action when Enter is pressed on this selected completion. */
  run?: () => void;
}

export interface SidebarThreadEntry {
  threadId: string;
  title: string;
  element: HTMLElement;
}

export interface SidebarBotEntry {
  index: number;
  id: string;
  name: string;
}

/** Reads visible sidebar threads directly from the mounted sidebar DOM (0ms, zero network). */
export function readSidebarThreads(): SidebarThreadEntry[] {
  if (typeof document === "undefined") return [];
  const nav = document.querySelector<HTMLElement>('[data-testid="bot-sidebar"]');
  if (!nav) return [];
  const rows = Array.from(nav.querySelectorAll<HTMLElement>("[data-sidebar-nav-item][data-thread-id]"));
  const seen = new Set<string>();
  const out: SidebarThreadEntry[] = [];
  for (const el of rows) {
    const threadId = el.dataset.threadId;
    if (!threadId || seen.has(threadId)) continue;
    seen.add(threadId);
    const titleEl = el.querySelector<HTMLElement>('[data-testid="conversation-title"], [data-testid="worker-title"], [data-testid="unassigned-thread-title"]');
    const title = (titleEl?.textContent || el.textContent || threadId).trim().replace(/\s+/g, " ");
    out.push({ threadId, title, element: el });
  }
  return out;
}

/** Reads visible Bots directly from the mounted sidebar DOM (0ms, zero network). */
export function readSidebarBots(): SidebarBotEntry[] {
  if (typeof document === "undefined") return [];
  const groups = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="bot-group"][data-bot-id]'));
  return groups.map((group, idx) => {
    const id = group.dataset.botId ?? "";
    const nameEl = group.querySelector<HTMLElement>('[data-testid="bot-group-name"], button span');
    const name = (nameEl?.textContent || id).trim();
    return { index: idx + 1, id, name };
  }).filter((b) => b.id.length > 0);
}

const STATIC_COMMANDS: readonly { cmd: string; detail: string; keywords?: string }[] = [
  { cmd: "b ", detail: "Switch thread (:b <name>)", keywords: "buffer thread switch open jump" },
  { cmd: "b#", detail: "Alternate (previous) thread (Ctrl+^)", keywords: "buffer alternate previous back" },
  { cmd: "marks", detail: "Show thread marks (m<a-z> / '<a-z>)", keywords: "bookmarks harpoon marks" },
  { cmd: "t ", detail: "Switch thread (:t <name>)", keywords: "thread buffer switch" },
  { cmd: "bot ", detail: "Switch Bot (:bot <name>)", keywords: "bot space switch" },
  { cmd: "theme ", detail: "Switch theme (:theme <name|next|prev|none>)", keywords: "appearance scene color" },
  { cmd: "set ", detail: "Toggle Studio setting (:set <name> [on|off])", keywords: "setting preference option" },
  { cmd: "s/", detail: "Search & replace in composer (:s/old/new/g)", keywords: "sed substitute replace regex" },
  { cmd: "%s/", detail: "Replace all in composer (:%s/old/new/g)", keywords: "sed substitute replace all" },
  { cmd: "w", detail: "Send composer message", keywords: "write send submit" },
  { cmd: "wq", detail: "Send composer message", keywords: "write quit send submit" },
  { cmd: "q", detail: "Close active Workbench tab (or archive thread)", keywords: "quit close tab" },
  { cmd: "new", detail: "New thread or Group", keywords: "create conversation group council" },
  { cmd: "new-bot", detail: "Create a new Bot", keywords: "bot create agent" },
  { cmd: "memory", detail: "Open Memory", keywords: "skills rules profile" },
  { cmd: "library", detail: "Open Library", keywords: "pages files docs artifacts" },
  { cmd: "history", detail: "Open Archive & Conversations", keywords: "archive conversations older" },
  { cmd: "settings", detail: "Open Studio Settings", keywords: "preferences config" },
  { cmd: "archive", detail: "Archive current thread", keywords: "done close thread" },
  { cmd: "move", detail: "Move current thread to Bot or Threads…", keywords: "reassign bot" },
  { cmd: "nest", detail: "Nest current thread under…", keywords: "worker subthread parent" },
  { cmd: "vsp", detail: "Toggle Workbench panel", keywords: "workbench split panel" },
  { cmd: "only", detail: "Maximize Chat (close Workbench)", keywords: "zoom maximize focus" },
  { cmd: "res ", detail: "Resize Workbench (:res +80 | -80 | =)", keywords: "resize width split" },
  { cmd: "reg", detail: "Show Vim registers", keywords: "registers clipboard yank" },
  { cmd: "tabnew", detail: "New Workbench tab", keywords: "tab open" },
  { cmd: "tabclose", detail: "Close active Workbench tab", keywords: "tab close" },
  { cmd: "tabnext", detail: "Next Workbench tab", keywords: "tab cycle" },
  { cmd: "tabprev", detail: "Previous Workbench tab", keywords: "tab cycle" },
  { cmd: "help", detail: "Show keyboard shortcuts", keywords: "shortcuts keys" },
  { cmd: "perf", detail: "Toggle Perf HUD (:perf [on|off|reset])", keywords: "fps performance metrics hud timing" },
  { cmd: "vim off", detail: "Disable Vim mode", keywords: "exit modal" },
];

const BOOLEAN_SETTINGS = (Object.keys(STUDIO_SETTINGS) as StudioSettingKey[]).filter(
  (key) => STUDIO_SETTINGS[key].type === "boolean",
);

function fuzzyMatch(haystack: string, query: string): boolean {
  const h = haystack.toLowerCase();
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return q.split(/\s+/).every((word) => h.includes(word));
}

/** Computes instant wildmenu completions for the current `:` command bar input. */
export function getVimCommandCompletions(raw: string): VimCompletionItem[] {
  const trimmed = raw.trimStart();
  const lower = trimmed.toLowerCase();

  // 1. Thread switching: `:b <q>`, `:t <q>`, `:open <q>`
  const threadMatch = trimmed.match(/^(?:b|buf|buffer|t|thread|open)\s+(.*)$/i);
  if (threadMatch) {
    const q = threadMatch[1] ?? "";
    return readSidebarThreads()
      .filter((t) => fuzzyMatch(t.title, q))
      .slice(0, 8)
      .map((t) => ({
        insertText: `b ${t.title}`,
        label: t.title,
        detail: "Thread",
        run: () => { t.element.click(); },
      }));
  }

  // 2. Bot switching: `:bot <q>`
  const botMatch = trimmed.match(/^bot\s+(.*)$/i);
  if (botMatch) {
    const q = botMatch[1] ?? "";
    return readSidebarBots()
      .filter((b) => fuzzyMatch(b.name, q))
      .slice(0, 8)
      .map((b) => ({
        insertText: `bot ${b.name}`,
        label: b.name,
        detail: "Bot",
        run: () => { showBotNumber(b.index); },
      }));
  }

  // 3. Theme switching: `:theme <q>`
  const themeMatch = trimmed.match(/^theme\s+(.*)$/i);
  if (themeMatch) {
    const q = themeMatch[1] ?? "";
    const choices = shownBotThemeChoices();
    const specials: VimCompletionItem[] = [
      { insertText: "theme next", label: "Next theme", detail: "Theme", run: () => { void cycleTheme(1); } },
      { insertText: "theme prev", label: "Previous theme", detail: "Theme", run: () => { void cycleTheme(-1); } },
    ];
    const items: VimCompletionItem[] = [
      ...specials,
      ...choices.map((c) => ({
        insertText: `theme ${c.name}`,
        label: c.name,
        detail: c.id === null ? "Theme" : "Theme",
        run: () => { void applyThemeToShownBot(c.id); },
      })),
    ];
    return items.filter((item) => fuzzyMatch(`${item.insertText} ${item.label}`, q)).slice(0, 8);
  }

  // 4. Setting toggle: `:set <q>`
  const setMatch = trimmed.match(/^set\s+(.*)$/i);
  if (setMatch) {
    const q = setMatch[1] ?? "";
    return BOOLEAN_SETTINGS
      .filter((key) => fuzzyMatch(`${key} ${STUDIO_SETTINGS[key].label}`, q))
      .slice(0, 8)
      .map((key) => ({
        insertText: `set ${key}`,
        label: `${key} — ${STUDIO_SETTINGS[key].label}`,
        detail: "Setting",
      }));
  }

  // 5. Top-level command completion + fallback matching threads!
  const cmdMatches: VimCompletionItem[] = STATIC_COMMANDS
    .filter((c) => fuzzyMatch(`${c.cmd} ${c.detail} ${c.keywords ?? ""}`, lower))
    .map((c) => ({
      insertText: c.cmd,
      label: `:${c.cmd.trim()}`,
      detail: c.detail,
    }));

  // Also include matching threads directly when typing a query (so `:bufo` jumps straight to bufo.cards!)
  const threadMatches: VimCompletionItem[] = lower.length > 0
    ? readSidebarThreads()
        .filter((t) => fuzzyMatch(t.title, lower))
        .slice(0, 4)
        .map((t) => ({
          insertText: `b ${t.title}`,
          label: t.title,
          detail: "Thread",
          run: () => { t.element.click(); },
        }))
    : [];

  return [...cmdMatches.slice(0, 6), ...threadMatches].slice(0, 8);
}

export interface ExtendedCommandContext {
  closeActiveTab(): boolean;
  dispatchChord(key: string, code: string): void;
  flash(msg: string): void;
  setSetting?: (key: StudioSettingKey, value: boolean) => void | Promise<void>;
  getSetting?: (key: StudioSettingKey) => boolean | undefined;
  disableVim?: () => void;
  inWorkbench: boolean;
}

/** Runs extended `:` ex-commands (threads, bots, themes, settings, pages, workbench tabs). Returns true if handled. */
export function runExtendedVimCommand(cmd: string, ctx: ExtendedCommandContext): boolean {
  const [rawVerb = "", ...rest] = cmd.trim().split(/\s+/);
  const v = rawVerb.toLowerCase();
  const arg = rest.join(" ").trim();
  const argLower = arg.toLowerCase();

  // Thread switch: :b <query> / :t <query> / :open <query>
  if ((v === "b" || v === "buf" || v === "buffer" || v === "t" || v === "thread" || v === "open") && arg) {
    const match = readSidebarThreads().find((t) => fuzzyMatch(t.title, arg));
    if (match) {
      match.element.click();
      ctx.flash(`Switched to ${match.title}`);
    } else {
      ctx.flash(`No thread matching "${arg}"`);
    }
    return true;
  }

  // Bot switch: :bot <query>
  if (v === "bot" && arg) {
    const match = readSidebarBots().find((b) => fuzzyMatch(b.name, arg));
    if (match) {
      showBotNumber(match.index);
      ctx.flash(`Switched to ${match.name}`);
    } else {
      ctx.flash(`No Bot matching "${arg}"`);
    }
    return true;
  }

  // Theme switch: :theme <name|next|prev|none>
  if (v === "theme") {
    if (argLower === "next" || !argLower) {
      void cycleTheme(1);
      ctx.flash("Next theme");
      return true;
    }
    if (argLower === "prev" || argLower === "previous") {
      void cycleTheme(-1);
      ctx.flash("Previous theme");
      return true;
    }
    const choices = shownBotThemeChoices();
    const match = choices.find((c) => c.name.toLowerCase() === argLower || (c.id ?? "none").toLowerCase() === argLower)
      ?? choices.find((c) => fuzzyMatch(`${c.name} ${c.id ?? "none"}`, argLower));
    if (match) {
      void applyThemeToShownBot(match.id);
      ctx.flash(`Theme: ${match.name}`);
    } else {
      ctx.flash(`No theme matching "${arg}"`);
    }
    return true;
  }

  // Settings toggle: :set <key> [on|off]
  if (v === "set" && arg) {
    const [keyQuery = "", valWord = ""] = arg.split(/\s+/);
    const key = BOOLEAN_SETTINGS.find((k) => k.toLowerCase() === keyQuery.toLowerCase())
      ?? BOOLEAN_SETTINGS.find((k) => fuzzyMatch(`${k} ${STUDIO_SETTINGS[k].label}`, keyQuery));
    if (!key) {
      ctx.flash(`Unknown setting "${keyQuery}"`);
      return true;
    }
    if (key === "vimMode" && (valWord.toLowerCase() === "off" || valWord === "0" || valWord.toLowerCase() === "false")) {
      ctx.disableVim?.();
      return true;
    }
    const current = ctx.getSetting?.(key) ?? (STUDIO_SETTINGS[key].default as boolean);
    const next = valWord.toLowerCase() === "on" || valWord === "1" || valWord.toLowerCase() === "true"
      ? true
      : valWord.toLowerCase() === "off" || valWord === "0" || valWord.toLowerCase() === "false"
        ? false
        : !current;
    void ctx.setSetting?.(key, next);
    ctx.flash(`${STUDIO_SETTINGS[key].label}: ${next ? "On" : "Off"}`);
    return true;
  }

  // Pages & navigation
  if (v === "new" || v === "n" || v === "group" || v === "council") {
    getSidebarShortcutActions()?.openPage("new");
    return true;
  }
  if (v === "new-bot" || v === "newbot") {
    openAppPath("/plugins/studio/studio/bot/new");
    return true;
  }
  if (v === "memory" || v === "mem") {
    const actions = getSidebarShortcutActions();
    if (actions) actions.openPage("memory");
    else openAppPath(currentBot() ? `/plugins/studio/studio/memory/${encodeURIComponent(currentBot()!)}` : "/plugins/studio/studio/memory");
    return true;
  }
  if (v === "library" || v === "lib") {
    const actions = getSidebarShortcutActions();
    if (actions) actions.openPage("library");
    else openAppPath("/plugins/studio/studio");
    return true;
  }
  if (v === "history" || v === "conversations") {
    getSidebarShortcutActions()?.openPage("conversations");
    return true;
  }
  if (v === "settings" || v === "prefs") {
    openAppPath(STUDIO_SETTINGS_PATH);
    return true;
  }

  // Thread actions
  if (v === "archive" || v === "a") {
    const activeId = getSidebarShortcutActions()?.activeThreadId();
    if (activeId) {
      getSidebarShortcutActions()?.archiveThread(activeId);
      ctx.flash("Archived thread");
    }
    return true;
  }
  if (v === "move" || v === "mv") {
    const activeId = getSidebarShortcutActions()?.activeThreadId();
    if (activeId) openThreadPicker({ mode: "move", threadId: activeId });
    return true;
  }
  if (v === "nest") {
    const activeId = getSidebarShortcutActions()?.activeThreadId();
    if (activeId) openThreadPicker({ mode: "nest", threadId: activeId });
    return true;
  }

  // Workbench commands
  if (v === "vsp" || v === "sp" || v === "workbench") {
    ctx.dispatchChord("j", "KeyJ");
    return true;
  }
  if (v === "tabnew" || v === "tabe") {
    ctx.dispatchChord("t", "KeyT");
    return true;
  }
  if (v === "tabclose" || v === "tabc") {
    if (ctx.closeActiveTab()) ctx.flash("Closed tab");
    return true;
  }
  if (v === "tabnext" || v === "tabn" || v === "bn") {
    cycleWorkbenchTab(1);
    return true;
  }
  if (v === "tabprev" || v === "tabp" || v === "bp") {
    cycleWorkbenchTab(-1);
    return true;
  }
  if (v === "help" || v === "shortcuts" || v === "h") {
    toggleShortcutsModal();
    return true;
  }
  if (v === "perf") {
    if (argLower === "reset" || argLower === "clear") {
      resetPerfMetrics();
      ctx.flash("Perf HUD reset");
    } else if (argLower === "on" || argLower === "1" || argLower === "true") {
      setPerfHudEnabled(true);
      ctx.flash("Perf HUD: On");
    } else if (argLower === "off" || argLower === "0" || argLower === "false") {
      setPerfHudEnabled(false);
      ctx.flash("Perf HUD: Off");
    } else {
      const next = togglePerfHud();
      ctx.flash(`Perf HUD: ${next ? "On" : "Off"}`);
    }
    return true;
  }
  if (v === "vim" && (argLower === "off" || argLower === "0" || argLower === "false")) {
    ctx.disableVim?.();
    return true;
  }

  return false;
}
