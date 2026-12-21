import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Icon } from "../kit/app/index";
import { isSingleThreadBot } from "../bot/single-thread";
import { errorMessage } from "../kit/format";
import { useCall, useLive } from "../ui/live";
import { useTooltipDismiss } from "../ui/tooltip-dismiss";
import { toast } from "sonner";
import { useStudioSettings } from "../settings/ui/use-settings";
import { filterShortcuts, isMacPlatform, SHORTCUT_CATEGORIES, type ShortcutCategory } from "./catalog";
import { closeShortcutsModal, closeThreadPicker, installThreeZoneKeyboard, installWorkbenchTabCycleShortcut, useShortcutsModalOpen, useThreadPicker, type ThreadPickerState } from "./state";
import {
  cancelVimPrompt,
  closeVimEmojiPicker,
  executeVimCommand,
  getVimCommandHistory,
  installVimMode,
  pickVimQuickEmoji,
  runVimSidebarSearch,
  runVimThreadSearch,
  setVimDisableHandler,
  setVimSettingsBridge,
  useVimState,
  VIM_QUICK_EMOJIS,
} from "./vim";
import { getVimCommandCompletions } from "./vim-commands";

function Keycaps({ keys }: { keys: readonly string[] }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5">
      {keys.map((key, index) => (
        <kbd
          key={`${key}-${index}`}
          className="inline-flex min-w-[20px] items-center justify-center rounded border border-border bg-muted/60 px-1.5 py-0.5 font-sans text-[11px] font-medium leading-none text-foreground/90"
        >
          {key}
        </kbd>
      ))}
    </span>
  );
}

function ShortcutsModal() {
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const mac = isMacPlatform();

  useEffect(() => {
    inputRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeShortcutsModal();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const filtered = useMemo(() => filterShortcuts(query), [query]);
  const grouped = useMemo(() => {
    const map = new Map<ShortcutCategory, typeof filtered>();
    for (const category of SHORTCUT_CATEGORIES) {
      const items = filtered.filter((entry) => entry.category === category);
      if (items.length > 0) map.set(category, items);
    }
    return map;
  }, [filtered]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Keyboard shortcuts"
      data-testid="shortcuts-modal"
      className="studio-root fixed inset-0 z-50 flex items-start justify-center bg-black/45 px-4 pt-[10vh] backdrop-blur-[2px]"
      onMouseDown={(event) => { if (event.target === event.currentTarget) closeShortcutsModal(); }}
    >
      <div className="flex max-h-[76vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-2xl">
        <div className="flex items-center gap-2 border-b border-border px-3.5 py-2.5">
          <Icon name="Search" className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Filter keyboard shortcuts…"
            aria-label="Filter keyboard shortcuts"
            data-testid="shortcuts-search"
            className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
          <span className="shrink-0 text-[11px] text-muted-foreground">Esc to close</span>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {grouped.size === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">No shortcuts match "{query}".</p>
          ) : (
            <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
              {[...grouped.entries()].map(([category, items]) => (
                <section key={category} className="flex flex-col gap-1.5">
                  <h3 className="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">{category}</h3>
                  <ul className="flex flex-col gap-1">
                    {items.map((entry) => (
                      <li key={entry.id} className="flex items-center justify-between gap-2 rounded px-1.5 py-1 text-xs hover:bg-state-hover/60">
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-foreground">{entry.title}</span>
                          {entry.when ? <span className="block text-[10.5px] text-muted-foreground">{entry.when}</span> : null}
                        </span>
                        <Keycaps keys={mac ? entry.macKeys : entry.otherKeys} />
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )}
        </div>
        <div className="flex items-center justify-between border-t border-border px-4 py-2 text-[11px] text-muted-foreground">
          <span>All commands are also searchable in Command Palette ({mac ? "⌘⇧P" : "Ctrl+Shift+P"}).</span>
          <span>Customize in Settings ({mac ? "⌘," : "Ctrl+,"})</span>
        </div>
      </div>
    </div>
  );
}

interface QuickPickOption {
  id: string;
  label: string;
  detail?: string;
  prefix?: string;
  run(): Promise<void>;
}

function ThreadQuickPickModal({ picker }: { picker: ThreadPickerState }) {
  const call = useCall();
  const spaces = useLive("bot_spaces", {}, { pollMs: 0 });
  const unassigned = useLive("threads_unassigned", {}, { enabled: picker.mode === "nest", pollMs: 0 });
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const options = useMemo<QuickPickOption[]>(() => {
    if (picker.mode === "move") {
      const bots = (spaces.data?.bots ?? []).filter((each) => !isSingleThreadBot(each));
      return [
        {
          id: "threads",
          label: "Threads",
          detail: "Unencumbered standalone thread",
          run: async () => {
            await call("thread_assign_bot", { threadId: picker.threadId, botId: null });
            toast.success("Moved thread to Threads");
          },
        },
        ...bots.map((bot) => ({
          id: bot.id,
          label: bot.name,
          prefix: bot.avatar,
          detail: "Bot",
          run: async () => {
            await call("thread_assign_bot", { threadId: picker.threadId, botId: bot.id });
            toast.success(`Moved thread to ${bot.name}`);
          },
        })),
      ];
    }
    const threads = (unassigned.data?.threads ?? []).filter((each) => each.threadId !== picker.threadId);
    return [
      {
        id: "top-level",
        label: "Move to top level",
        detail: "Remove parent thread",
        run: async () => {
          await call("thread_reparent", { threadId: picker.threadId, parentThreadId: null });
          toast.success("Moved thread to top level");
        },
      },
      ...threads.map((thread) => ({
        id: thread.threadId,
        label: thread.title,
        detail: thread.hostName ?? undefined,
        run: async () => {
          await call("thread_reparent", { threadId: picker.threadId, parentThreadId: thread.threadId });
          toast.success(`Nested under ${thread.title}`);
        },
      })),
    ];
  }, [picker.mode, picker.threadId, spaces.data, unassigned.data, call]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((opt) => `${opt.label} ${opt.detail ?? ""}`.toLowerCase().includes(q));
  }, [options, query]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  const choose = async (option: QuickPickOption | undefined) => {
    if (!option || busy) return;
    setBusy(true);
    try {
      await option.run();
      closeThreadPicker();
    } catch (cause) {
      toast.error(errorMessage(cause) || "Action failed.");
      setBusy(false);
    }
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeThreadPicker();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      if (filtered.length > 0) setSelectedIndex((index) => (index + 1) % filtered.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (filtered.length > 0) setSelectedIndex((index) => (index - 1 + filtered.length) % filtered.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      void choose(filtered[selectedIndex]);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={picker.mode === "move" ? "Move thread" : "Nest thread"}
      data-testid="thread-quick-pick"
      className="studio-root fixed inset-0 z-50 flex items-start justify-center bg-black/45 px-4 pt-[14vh] backdrop-blur-[2px]"
      onMouseDown={(event) => { if (event.target === event.currentTarget) closeThreadPicker(); }}
    >
      <div className="flex max-h-[60vh] w-full max-w-md flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-2xl">
        <div className="flex items-center gap-2 border-b border-border px-3.5 py-2.5">
          <Icon name={picker.mode === "move" ? "ArrowRightLeft" : "CornerDownRight"} className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder={picker.mode === "move" ? "Move thread to Bot or Threads…" : "Nest thread under…"}
            aria-label={picker.mode === "move" ? "Move thread to Bot or Threads" : "Nest thread under"}
            data-testid="thread-quick-pick-input"
            className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
        </div>
        <ul className="min-h-0 flex-1 overflow-y-auto p-1.5" role="listbox">
          {filtered.length === 0 ? (
            <li className="px-3 py-4 text-center text-xs text-muted-foreground">No matching destinations.</li>
          ) : (
            filtered.map((option, index) => (
              <li key={option.id} role="option" aria-selected={index === selectedIndex}>
                <button
                  type="button"
                  disabled={busy}
                  data-testid="thread-quick-pick-option"
                  onMouseEnter={() => setSelectedIndex(index)}
                  onClick={() => void choose(option)}
                  className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] outline-none ${index === selectedIndex ? "bg-state-active text-foreground" : "text-foreground/85 hover:bg-state-hover"}`}
                >
                  {option.prefix ? <span className="shrink-0">{option.prefix}</span> : null}
                  <span className="min-w-0 flex-1 truncate font-medium">{option.label}</span>
                  {option.detail ? <span className="shrink-0 text-xs text-muted-foreground">{option.detail}</span> : null}
                </button>
              </li>
            ))
          )}
        </ul>
      </div>
    </div>
  );
}

function VimCommandBar({
  mode,
  initial,
  searchDirection = 1,
  searchScope = "chat",
}: {
  mode: "command" | "search";
  initial: string;
  searchDirection?: 1 | -1;
  searchScope?: "chat" | "sidebar";
}) {
  const [value, setValue] = useState(initial);
  // Keep the completion query frozen while cycling Tab/Shift+Tab so completions don't collapse to 1 item!
  const [completionQuery, setCompletionQuery] = useState(initial);
  const [historyIdx, setHistoryIdx] = useState<number | null>(null);
  const [selectedCompletion, setSelectedCompletion] = useState<number>(-1);
  const inputRef = useRef<HTMLInputElement>(null);

  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setValue(initial);
    setCompletionQuery(initial);
    setHistoryIdx(null);
    setSelectedCompletion(-1);
    inputRef.current?.focus();
  }, [mode, initial]);

  // Dismiss command/search bar if the user clicks anywhere outside it.
  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (barRef.current && event.target instanceof Node && !barRef.current.contains(event.target)) {
        cancelVimPrompt(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown, true);
    return () => window.removeEventListener("mousedown", onPointerDown, true);
  }, []);

  const completions = useMemo(
    () => (mode === "command" ? getVimCommandCompletions(completionQuery) : []),
    [mode, completionQuery],
  );

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancelVimPrompt();
      return;
    }
    // Tab / Shift+Tab wildmenu completion (always preventDefault so Tab never blurs & closes the bar!)
    if (mode === "command" && event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      if (completions.length > 0) {
        const delta = event.shiftKey ? -1 : 1;
        const nextIdx =
          selectedCompletion < 0
            ? (delta > 0 ? 0 : completions.length - 1)
            : (selectedCompletion + delta + completions.length) % completions.length;
        setSelectedCompletion(nextIdx);
        const item = completions[nextIdx];
        if (item) setValue(item.insertText);
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (mode === "command") {
        const picked = selectedCompletion >= 0 ? completions[selectedCompletion] : undefined;
        if (picked && !picked.run && picked.insertText.endsWith(" ")) {
          // Command expects an argument (e.g. `:b `, `:theme `, `:set `) — drill into its completions!
          setValue(picked.insertText);
          setCompletionQuery(picked.insertText);
          setSelectedCompletion(-1);
        } else {
          // Always route through executeVimCommand so history, status flash, and focus restoration work uniformly!
          executeVimCommand(picked ? picked.insertText : value);
        }
      } else if (searchScope === "sidebar") {
        runVimSidebarSearch(value, searchDirection);
      } else {
        runVimThreadSearch(value, searchDirection, true);
      }
      return;
    }
    if (mode === "command" && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      const history = getVimCommandHistory();
      if (!history.length) return;
      event.preventDefault();
      setSelectedCompletion(-1);
      if (event.key === "ArrowUp") {
        const next = historyIdx === null ? history.length - 1 : Math.max(0, historyIdx - 1);
        setHistoryIdx(next);
        const h = history[next] ?? "";
        setValue(h);
        setCompletionQuery(h);
      } else if (historyIdx !== null) {
        if (historyIdx + 1 >= history.length) {
          setHistoryIdx(null);
          setValue("");
          setCompletionQuery("");
        } else {
          const next = historyIdx + 1;
          setHistoryIdx(next);
          const h = history[next] ?? "";
          setValue(h);
          setCompletionQuery(h);
        }
      }
    }
  };

  return (
    <div
      ref={barRef}
      data-testid="vim-command-bar"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          cancelVimPrompt(false);
        }
      }}
      className="fixed inset-x-0 bottom-0 z-50 flex flex-col border-t border-border bg-popover/95 font-mono text-xs text-foreground shadow-lg backdrop-blur-md"
    >
      {mode === "command" && completions.length > 0 ? (
        <div
          data-testid="vim-wildmenu"
          className="flex flex-col border-b border-border/60 px-2 py-1"
        >
          {completions.map((item, idx) => (
            <button
              key={`${item.insertText}:${idx}`}
              type="button"
              onMouseDown={(e) => {
                e.preventDefault();
                if (item.run || !item.insertText.endsWith(" ")) {
                  executeVimCommand(item.insertText);
                } else {
                  setValue(item.insertText);
                  setCompletionQuery(item.insertText);
                  setSelectedCompletion(-1);
                  inputRef.current?.focus();
                }
              }}
              className={`flex items-center justify-between gap-3 rounded px-2 py-1 text-left text-[11px] ${
                idx === selectedCompletion ? "bg-state-active text-foreground" : "text-muted-foreground hover:bg-state-hover hover:text-foreground"
              }`}
            >
              <span className="truncate font-medium text-foreground/90">{item.label}</span>
              <span className="shrink-0 text-[10px] text-muted-foreground">{item.detail}</span>
            </button>
          ))}
        </div>
      ) : null}
      <div className="flex items-center gap-1.5 px-3 py-1.5">
        <span className="select-none font-semibold text-muted-foreground">
          {mode === "command" ? ":" : searchDirection < 0 ? "?" : "/"}
        </span>
        <input
          ref={inputRef}
          type="text"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setCompletionQuery(e.target.value);
            setSelectedCompletion(-1);
          }}
          onKeyDown={onKeyDown}
          placeholder={
            mode === "command"
              ? "b <thread>, bot <name>, theme <name>, set <opt>, s/old/new/g, only, res, reg… (Tab completes)"
              : searchScope === "sidebar"
                ? "Filter sidebar threads…"
                : searchDirection < 0
                  ? "Search backward in thread…"
                  : "Search in thread…"
          }
          aria-label={mode === "command" ? "Vim command line" : searchScope === "sidebar" ? "Filter sidebar threads" : "Search in thread"}
          className="w-full bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground/60"
        />
        {mode === "command" ? (
          <kbd className="shrink-0 rounded border border-border px-1 text-[10px] text-muted-foreground">Tab</kbd>
        ) : null}
      </div>
    </div>
  );
}

function VimStatusPill() {
  const vim = useVimState();
  if (!vim.enabled) return null;
  if (vim.mode === "command" || vim.mode === "search") {
    return (
      <VimCommandBar
        mode={vim.mode}
        initial={vim.promptPrefix}
        searchDirection={vim.searchDirection}
        searchScope={vim.searchScope}
      />
    );
  }
  const modeLabel =
    vim.mode === "insert" ? "INSERT"
      : vim.mode === "visual" ? "VISUAL"
        : vim.mode === "visual-line" ? "V-LINE"
          : "NORMAL";
  const modeBadgeClass =
    vim.mode === "insert"
      ? "bg-emerald-500 text-zinc-950"
      : vim.mode === "visual" || vim.mode === "visual-line"
        ? "bg-amber-400 text-zinc-950"
        : "bg-foreground text-background";
  const pillRingClass =
    vim.mode === "insert"
      ? "border-emerald-500/70 shadow-[0_2px_12px_rgba(16,185,129,0.25)]"
      : vim.mode === "visual" || vim.mode === "visual-line"
        ? "border-amber-400/70 shadow-[0_2px_12px_rgba(251,191,36,0.22)]"
        : "border-border shadow-md";
  return (
    <div className="fixed bottom-3 right-3.5 z-40 flex flex-col items-end gap-1.5">
      {vim.emojiPickerOpen ? (
        <div
          data-testid="vim-emoji-bar"
          className="flex items-center gap-1 rounded-lg border border-border bg-popover/95 px-2 py-1 shadow-lg backdrop-blur-md"
        >
          {VIM_QUICK_EMOJIS.map((emoji, index) => (
            <button
              key={emoji}
              type="button"
              onClick={() => pickVimQuickEmoji(emoji)}
              className="flex items-center gap-0.5 rounded px-1 py-0.5 text-xs hover:bg-state-hover"
            >
              <kbd className="font-mono text-[9px] text-muted-foreground">{index === 9 ? 0 : index + 1}</kbd>
              <span>{emoji}</span>
            </button>
          ))}
          <button
            type="button"
            onClick={closeVimEmojiPicker}
            className="ml-1 rounded px-1 text-[10px] text-muted-foreground hover:bg-state-hover"
          >
            Esc
          </button>
        </div>
      ) : null}
      <div
        data-testid="vim-status-pill"
        data-vim-mode={vim.mode}
        aria-live="polite"
        className={`pointer-events-none flex items-center overflow-hidden rounded-md border bg-popover/95 font-mono text-[11px] font-semibold tracking-wider backdrop-blur-md ${pillRingClass}`}
      >
        <span className={`px-2 py-0.5 font-bold ${modeBadgeClass}`}>{modeLabel}</span>
        <span className="px-2 py-0.5 uppercase text-foreground/85">
          {vim.inComposer
            ? vim.pane === "workbench"
              ? "WB EDITOR"
              : "COMPOSER"
            : vim.pane === "project-threads"
              ? "THREADS"
              : vim.pane === "project-notes"
                ? "NOTES"
                : vim.pane === "project-automations"
                  ? "AUTOMATIONS"
                  : vim.pane}
        </span>
        {vim.pendingCmd ? (
          <span
            data-testid="vim-showcmd"
            className="border-l border-border/70 px-2 py-0.5 normal-case text-amber-400"
          >
            {vim.pendingCmd}
          </span>
        ) : null}
        {vim.statusMessage ? (
          <span className="border-l border-border/70 px-2 py-0.5 normal-case font-normal text-foreground/90">
            {vim.statusMessage}
          </span>
        ) : null}
      </div>
    </div>
  );
}

export function ShortcutsOverlay() {
  useTooltipDismiss();
  const shortcutsOpen = useShortcutsModalOpen();
  const picker = useThreadPicker();
  const { values, set } = useStudioSettings();
  const vimEnabled = values?.vimMode === true;
  useEffect(() => installWorkbenchTabCycleShortcut(), []);
  useEffect(() => {
    if (vimEnabled) return;
    return installThreeZoneKeyboard();
  }, [vimEnabled]);
  useEffect(() => {
    setVimDisableHandler(() => { void set({ vimMode: false }); });
    setVimSettingsBridge({
      get: (key) => (values?.[key] as boolean | undefined),
      set: (key, val) => set({ [key]: val }),
    });
    return () => {
      setVimDisableHandler(null);
      setVimSettingsBridge(null);
    };
  }, [set, values]);
  useEffect(() => {
    if (!vimEnabled) return;
    return installVimMode();
  }, [vimEnabled]);
  return (
    <>
      {shortcutsOpen ? <ShortcutsModal /> : null}
      {picker ? <ThreadQuickPickModal picker={picker} /> : null}
      <VimStatusPill />
    </>
  );
}
