// Home: centered compact inline triage card stream, splitting smoothly to a
// right-hand detail pane when a card is expanded (click/tap or ↵) or Ask is
// open. Esc closes the detail pane back to the stream. Keys: J/K move across
// cards, ↵ expands, Esc closes detail, ⌘↵ acts, E finishes, S snoozes, W is
// Won't do, N goes to Now & next, T asks, "." opens More, / searches, ⇧E
// hides Handled for you (open and focused, with an Undo), G then N or I jumps
// to a group, ? shows them all; ⌘K has the filters and Home's commands.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRealtime } from "@get-bb/plugin-sdk/app";
import { Icon } from "../../kit/ui/icon";
import { SIGNALS_PATH } from "../../signals/ui/route";
import { errorMessage } from "../../kit/format";
import { BotPageLayout } from "../../ui/bot-page";
import { ALL_BOTS_SCOPE, BotScopePills, type BotScopeValue } from "../../ui/BotScopePills";
import { useCall, useLive } from "../../ui/live";
import { useOpenLink } from "../../links/open";
import { keyInScope } from "../../ui/typing-target";
import { SAFE_HREF } from "../validate";
import { outcomeWords } from "../actions";
import { ALL_BOTS_ID, FEED_CHANGED_CHANNEL, type FeedActionInput, type FeedChanged, type FeedHandledRow, type FeedHomeRow, type FeedItem, type FeedItemAction } from "../contract";
import { AreasDashboard } from "../../areas/ui/AreasDashboard";
import { ActivityLog } from "../../areas/ui/ActivityLog";
import { AskChat } from "./AskChat";
import { AskView } from "../../ask/ui/AskView";
import { closeHomeAsk, useHomeAsk } from "../../ask/ui/state";
import { FeedCard, type DownReason, type FeedCardControl } from "./FeedCard";
import { hasMoreMenu, hasSnoozeAction } from "./actions";
import { HomeList, Kbd } from "./HomeList";
import { MeetingBody, type StripMeeting } from "./MeetingBody";
import { setHomeCommands } from "./home-commands";
import { attachHome, takeHomeFocus } from "./home-focus";
import { homeSections, navOrder } from "./home-format";
import { focusAfterLeaving, homeKey, moveFocus, neighbourStaying } from "./keys";
import type { Edits } from "./renderers";
import { backAt } from "./snooze";

interface Toast { text: string; undo: (() => void) | null }
const TOAST_MS = 6_000;
/** An item counts as read once its detail pane stays open this long (J/K through the list doesn't read everything). */
const READ_AFTER_MS = 800;
/** G waits this long for its second key. */
const CHORD_MS = 1_500;
/** How long a row asked for before it's listed (Undo's reopen, the title-bar line's ↵) waits for the list to bring it. */
const ARRIVE_MS = 3_000;

const userZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The clock Home draws with, a tick a minute (the now-line, "in 12m"). */
function useNow(stepMs = 30_000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), stepMs); return () => clearInterval(timer); }, [stepMs]);
  return now;
}

export type HomeTab = "areas" | "feed" | "log";

export function readHomeTab(search: string = typeof window === "undefined" ? "" : window.location.search, fallback: HomeTab = "areas"): HomeTab {
  const raw = new URLSearchParams(search).get("tab")?.toLowerCase();
  if (raw === "areas" || raw === "feed" || raw === "log") return raw;
  return fallback;
}

function writeHomeTab(tab: HomeTab): void {
  if (typeof window === "undefined") return;
  try {
    const url = new URL(window.location.href);
    url.searchParams.set("tab", tab);
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // Ignore history errors in restricted test environments.
  }
}

export default function FeedPage({ botId }: { botId?: string }) {
  const [tab, setTabState] = useState<HomeTab>(() => readHomeTab());
  const setTab = useCallback((next: HomeTab) => {
    setTabState(next);
    writeHomeTab(next);
  }, []);
  useEffect(() => {
    const onPop = () => setTabState(readHomeTab());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const [timeZone] = useState(userZone);
  const spaces = useLive("bot_spaces", {}, { pollMs: 120_000 });
  const bots = useMemo(() => (Array.isArray(spaces.data?.bots) ? spaces.data.bots : []), [spaces.data]);
  const [scope, setScope] = useState<BotScopeValue | null>(botId ?? null);
  useEffect(() => { setScope(botId ?? null); }, [botId]);
  const multiBot = bots.length >= 2;
  const effectiveScope: BotScopeValue = scope ?? (multiBot ? ALL_BOTS_SCOPE : (botId ?? bots[0]?.id ?? ALL_BOTS_SCOPE));
  const queryBotId = multiBot
    ? (effectiveScope === ALL_BOTS_SCOPE ? ALL_BOTS_ID : effectiveScope)
    : botId;
  const home = useLive("feed.home", { ...(queryBotId ? { botId: queryBotId } : {}), timeZone }, { pollMs: 60_000 });
  const call = useCall();
  // Deep views go through the link router, as a Bot page's rows do: beside the page in the workbench, URLs outside.
  const open = useOpenLink();
  const { refresh } = home;
  const target = queryBotId ?? home.data?.botId ?? null;
  useRealtime(FEED_CHANGED_CHANNEL, useCallback((event: unknown) => {
    const changed = event as FeedChanged | null;
    if (!changed || !target || target === ALL_BOTS_ID || changed.botId === target) refresh();
  }, [refresh, target]));
  const now = useNow();

  const [filter, setFilter] = useState<string | null>(null);
  const [query, setQuery] = useState<string | null>(null);
  const [nextOpen, setNextOpen] = useState(false);
  const [tomorrowOpen, setTomorrowOpen] = useState(false);
  const [handledOpen, setHandledOpen] = useState(false);
  const [heldOpen, setHeldOpen] = useState(true);
  const [focus, setFocus] = useState<string | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [pickingItem, setPickingItem] = useState<FeedItem | null>(null);
  const [help, setHelp] = useState(false);
  const [toast, setToast] = useState<Toast | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editBefore, setEditBefore] = useState<string | null>(null);
  const controlRef = useRef<FeedCardControl | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const scopeRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const askRef = useRef<HTMLInputElement>(null);

  const data = home.data;
  useEffect(() => {
    if (!filter || !data) return;
    if (!data.filters.some((chip) => chip.id === filter)) setFilter(null);
  }, [filter, data]);
  const botNames = useMemo(() => (multiBot && effectiveScope === ALL_BOTS_SCOPE ? new Map(bots.map((each) => [each.id, each.name])) : undefined), [multiBot, effectiveScope, bots]);
  const view = useMemo(() => homeSections(data ?? { next: [], later: [], inbox: [], day: { tomorrowEnd: 0 } }, { filter, query: query ?? "", nextOpen, tomorrowOpen }), [data, filter, query, nextOpen, tomorrowOpen]);
  const held = useMemo(() => data?.held ?? [], [data]);
  const handled = useMemo(() => data?.handled ?? [], [data]);
  const heldRows = useMemo<FeedHomeRow[]>(() => (heldOpen ? held.flatMap((group) => group.items) : []).map((item) => ({ item, at: null, end: null, overdue: false, snoozed: false, toAnswer: false, filters: [] })), [held, heldOpen]);
  const rows = useMemo(() => [...view.next, ...view.tomorrow, ...view.inbox, ...heldRows], [view, heldRows]);
  const ids = useMemo(() => [...navOrder(view), ...heldRows.map((row) => row.item.id), ...(handledOpen ? handled.map((row) => row.id) : [])], [view, heldRows, handled, handledOpen]);
  // When the focused row leaves (closed here, elsewhere, or by a refresh), its neighbour takes focus, not the top.
  // A row asked for before the list has it (Undo's reopen, the title-bar line) is waited for a moment;
  // meanwhile the row that was focused stays focused.
  const shownIds = useRef<readonly string[]>([]);
  const lastCurrent = useRef<string | null>(null);
  const left = focus != null && !ids.includes(focus) && shownIds.current.includes(focus);
  const waiting = focus != null && !ids.includes(focus) && !left;
  const stillOpen = lastCurrent.current && ids.includes(lastCurrent.current) ? lastCurrent.current : null;
  const current = focus && ids.includes(focus) ? focus : (left ? neighbourStaying(shownIds.current, focus, ids) : waiting ? stillOpen : null) ?? ids[0] ?? null;
  useEffect(() => {
    if (ids.length) shownIds.current = ids;
    lastCurrent.current = current;
  });
  useEffect(() => {
    if (left && current) { setFocus(current); return; }
    if (!waiting) return;
    const timer = setTimeout(() => setFocus((now) => (now === focus ? lastCurrent.current : now)), ARRIVE_MS);
    return () => clearTimeout(timer);
  }, [left, waiting, focus, current]);
  useEffect(() => {
    if (data != null && !waiting && !ids.length && detailOpen) setDetailOpen(false);
  }, [data, waiting, ids.length, detailOpen]);
  const focusedRow = rows.find((row) => row.item.id === current) ?? null;
  const focused = focusedRow?.item ?? null;
  const focusedHandled = focused ? null : handled.find((row) => row.id === current) ?? null;

  useEffect(() => { if (!toast) return; const timer = setTimeout(() => setToast(null), TOAST_MS); return () => clearTimeout(timer); }, [toast]);
  useEffect(() => { setSnoozeOpen(false); setMoreOpen(false); setPickingItem(null); setEditBefore(null); }, [focused?.id]);

  const markRead = useCallback((item: FeedItem) => { if (item.unread) void call("feed.read", { id: item.id }).then(() => refresh(), () => {}); }, [call, refresh]);
  // Detail open long enough to be read: it isn't unread any more.
  useEffect(() => {
    if (!detailOpen || !focused?.unread) return;
    const timer = setTimeout(() => markRead(focused), READ_AFTER_MS);
    return () => clearTimeout(timer);
  }, [detailOpen, focused, markRead]);

  const run = useCallback(async (work: () => Promise<unknown>) => {
    setError(null);
    try { await work(); } catch (caught) { setError(errorMessage(caught)); }
    refresh();
  }, [refresh]);

  // An Instant chat started from an item's "Ask … about this" (AskChat) shows in the pane until a row is picked or it is closed.
  const homeAsk = useHomeAsk();
  useEffect(() => () => closeHomeAsk(), []);
  const select = useCallback((id: string | null) => { closeHomeAsk(); setFocus(id); }, []);
  const expand = useCallback((id: string) => {
    closeHomeAsk();
    setFocus(id);
    setDetailOpen(true);
    const row = rows.find((each) => each.item.id === id);
    if (row?.item.unread) markRead(row.item);
  }, [rows, markRead]);
  const closeDetail = useCallback(() => {
    setDetailOpen(false);
    setPickingItem(null);
  }, []);

  const prevDetailOpen = useRef(detailOpen);
  useEffect(() => {
    const wasOpen = prevDetailOpen.current;
    prevDetailOpen.current = detailOpen;
    if (wasOpen && !detailOpen && current) {
      listRef.current?.querySelector<HTMLElement>(`[data-row="${current}"]`)?.focus({ preventScroll: true });
    }
  }, [detailOpen, current]);
  // The focused row stays in view, also when it arrives before its list has loaded, and
  // takes the keyboard focus unless the user is somewhere else (Ask, search, the draft).
  useEffect(() => {
    const row = current ? listRef.current?.querySelector<HTMLElement>(`[data-row="${current}"]`) : null;
    if (!row) return;
    row.scrollIntoView?.({ block: "nearest" });
    const active = document.activeElement;
    if (!active || active === document.body || listRef.current?.contains(active)) row.focus({ preventScroll: true });
  }, [current]);

  // A row the title-bar line opened (HeadsUp.tsx): shown unfiltered, expanded in detail, and with T the cursor in its Ask.
  const [askFor, setAskFor] = useState<string | null>(null);
  useEffect(() => {
    const take = () => {
      const wanted = takeHomeFocus();
      if (!wanted) return;
      setTab("feed");
      setFilter(null);
      setQuery(null);
      setFocus(wanted.id);
      setDetailOpen(true);
      setAskFor(wanted.ask ? wanted.id : null);
    };
    take();
    return attachHome(take, () => scopeRef.current);
  }, []);
  useEffect(() => {
    if (!askFor || !detailOpen || focused?.id !== askFor) return;
    setAskFor(null);
    askRef.current?.focus();
  }, [askFor, detailOpen, focused?.id]);
  const leave = (item: FeedItem) => select(focusAfterLeaving(ids, item.id));
  const reopen = (item: FeedItem) => run(async () => { await call("feed.reopen", { id: item.id }); setFocus(item.id); });

  /** An action; one that closes the item at once (a close action, a link with an outcome) leaves the list with an Undo. */
  const act = (item: FeedItem, action: FeedItemAction, edits: Edits, input: FeedActionInput | null) => {
    if ((action.type === "close" || action.type === "link") && action.outcome) {
      leave(item);
      setToast({ text: outcomeWords(action.outcome), undo: () => void reopen(item) });
    }
    return run(() => call("feed.act", { id: item.id, actionId: action.id, edits, ...(input ? { input } : {}) }));
  };
  const edit = (item: FeedItem, edits: Edits) => void call("feed.edit", { id: item.id, edits }).catch(() => {});
  const snooze = (item: FeedItem, until: number) => {
    leave(item);
    setToast({ text: `Back at ${backAt(until, Date.now())}`, undo: () => void reopen(item) });
    return run(() => call("feed.snooze", { id: item.id, until }));
  };
  const feedback = (item: FeedItem, value: "up" | "down" | null, reason?: DownReason, note?: string) => run(async () => {
    const result = await call("feed.feedback", { id: item.id, value, ...(reason ? { reason } : {}), ...(note ? { note } : {}) });
    if (value === "down" && result.probation) setToast({ text: `${item.publisher.title} is held at the bottom`, undo: null });
  });
  const openLink = (href: string, title: string) => {
    // Publish validation checks hrefs too; this keeps an old or hand-made item from opening anything else.
    if (!SAFE_HREF.test(href)) { setError(`Couldn't open ${title}: it isn't an http(s) link or an app path.`); return; }
    void open(href, { source: "botPage", title }).then((outcome) => {
      if (outcome.via === "none") setError(`Couldn't open ${title}. ${outcome.reason}`);
    });
  };
  const undoHandled = (row: FeedHandledRow) => run(async () => {
    await call("feed.handled.undo", { id: row.id });
    setToast({ text: `Undoing: ${row.text}`, undo: null });
  });
  // ⇧E: only from the open Handled list, where the rows it hides are in view; Undo brings them back.
  const canClear = handledOpen && focusedHandled != null;
  const clearHandled = () => run(async () => {
    const bot = target ? { botId: target } : {};
    const { ids: hidden } = await call("feed.handled.clear", { ...bot, timeZone });
    setHandledOpen(false);
    if (!hidden.length) return;
    const restore = () => void run(async () => { await call("feed.handled.restore", { ...bot, ids: hidden }); setHandledOpen(true); });
    setToast({ text: hidden.length === 1 ? "Cleared 1 handled" : `Cleared ${hidden.length} handled`, undo: restore });
  });
  const submitSearch = () => { const first = navOrder(view)[0]; if (first) expand(first); searchRef.current?.blur(); };
  const openSearch = () => { setQuery((current) => current ?? ""); setTimeout(() => searchRef.current?.focus(), 0); };

  // One listener for the page's life; it reads the latest render through a ref.
  const latest = useRef({ tab, focused, focusedHandled, ids, current, detailOpen, pickingItem, snoozeOpen, moreOpen, help, query, rows, canClear, homeAsk });
  latest.current = { tab, focused, focusedHandled, ids, current, detailOpen, pickingItem, snoozeOpen, moreOpen, help, query, rows, canClear, homeAsk };
  const actions = useRef({ select, expand, openSearch, clearHandled, markRead, openLink });
  actions.current = { select, expand, openSearch, clearHandled, markRead, openLink };
  useEffect(() => {
    let chord = 0;
    const onKey = (event: KeyboardEvent) => {
      const state = latest.current;
      if (state.tab !== "feed") return;
      const doing = actions.current;
      const key = homeKey(event);
      if (!key || !keyInScope(event.target, scopeRef.current)) return;
      // An open ask has the pane's keys (⌘↵, C, Esc: src/ask/ui/AskView.tsx). With focus inside it they're its only keys:
      // none of the list's (J/K, arrows, /, ?, N). Focus elsewhere, the list's keys still work, and its arrows close the ask.
      const askOpen = !!state.homeAsk;
      if (key === "escape" && askOpen) return;
      if (askOpen && event.target instanceof Element && event.target.closest("[data-ask-id]")) return;
      if (key === "escape") {
        if (state.help) { event.preventDefault(); setHelp(false); }
        else if (askRef.current && document.activeElement === askRef.current) askRef.current.blur();
        else if (state.pickingItem) { event.preventDefault(); setPickingItem(null); }
        else if (state.snoozeOpen || state.moreOpen) { event.preventDefault(); setSnoozeOpen(false); setMoreOpen(false); }
        else if (state.detailOpen) { event.preventDefault(); setDetailOpen(false); }
        return;
      }
      if (state.pickingItem || state.help) return;
      // The open Snooze or More menu owns the arrows and letters.
      if (state.snoozeOpen || state.moreOpen) return;
      const gWaiting = Date.now() - chord < CHORD_MS;
      chord = 0;
      if (typeof key === "object" && key.letter === "g") { event.preventDefault(); chord = Date.now(); return; }
      // N, or G then N: the first row of Now & next; G then I: the Inbox's.
      if (key === "nowNext" || (gWaiting && typeof key === "object" && key.letter === "i")) {
        event.preventDefault();
        const first = key === "nowNext" ? state.rows.find((row) => row.at != null) : state.rows.find((row) => row.at == null);
        if (first) doing.select(first.item.id);
        return;
      }
      if (key === "next" || key === "previous") { event.preventDefault(); doing.select(askOpen ? state.current : moveFocus(state.ids, state.current, key)); return; }
      if (key === "search") { event.preventDefault(); doing.openSearch(); return; }
      if (key === "help") { event.preventDefault(); setHelp(true); return; }
      if (key === "clearHandled") { if (state.canClear) { event.preventDefault(); void doing.clearHandled(); } return; }
      if (askOpen) return;
      // ↵ expands the card that has the focus; on anything else (a button, a link) it does what that does.
      const onRow = event.target instanceof Element && event.target.getAttribute("data-row") === state.current;
      if (key === "open" && !onRow) return;
      if (state.focusedHandled) {
        const row = state.focusedHandled;
        if (key === "open") {
          event.preventDefault();
          if (row.link) doing.openLink(row.link.href, row.link.label);
          else setDetailOpen(true);
        }
        return;
      }
      const item = state.focused;
      if (!item) return;
      if (key === "open") { event.preventDefault(); doing.expand(item.id); return; }
      if (key === "ask") {
        event.preventDefault();
        if (state.detailOpen) askRef.current?.focus();
        else { setDetailOpen(true); setAskFor(item.id); }
        return;
      }
      if (key === "more") {
        if (hasMoreMenu(item, !state.detailOpen)) { event.preventDefault(); setMoreOpen(true); }
        return;
      }
      if (key === "snooze") {
        if (hasSnoozeAction(item)) { event.preventDefault(); setSnoozeOpen(true); }
        return;
      }
      if (key === "primary") { event.preventDefault(); controlRef.current?.primary(); return; }
      // E, W and the letters actions claimed; a letter no action has does nothing.
      if (typeof key === "object" && controlRef.current?.key(key.letter)) event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // ⌘K: the filters and Home's commands, while Home is open.
  const chips = data?.filters;
  useEffect(() => setHomeCommands([
    { key: "studio:home:filter:all", title: "Filter: All", icon: "Filter", keywords: ["home", "filter"], run: () => setFilter(null) },
    ...(chips ?? []).map((chip) => ({ key: `studio:home:filter:${chip.id}`, title: `Filter: ${chip.name}`, icon: "Filter", keywords: ["home", "filter"], run: () => setFilter(chip.id) })),
    { key: "studio:home:search", title: "Home: Search", icon: "Search", keywords: ["home", "find"], shortcut: "/", run: () => actions.current.openSearch() },
    ...(canClear ? [{ key: "studio:home:clear-handled", title: "Home: Clear Handled for you", icon: "CircleCheck", keywords: ["home", "handled"], shortcut: "⇧E", run: () => void actions.current.clearHandled() }] : []),
    { key: "studio:home:keys", title: "Home: Keyboard shortcuts", icon: "CircleQuestion", keywords: ["home", "keys", "help"], shortcut: "?", run: () => setHelp(true) },
  ]), [chips, canClear]);

  const loaded = data != null;
  const day = data?.day ?? { start: now, end: now, tomorrowEnd: now, timeZone };
  const total = data ? data.next.length + data.inbox.length : 0;
  const meetings = useMemo<StripMeeting[]>(() => [...(data?.next ?? []), ...(data?.later ?? [])]
    .filter((row) => row.item.kind === "event" || row.item.kind === "invite")
    .map((row) => { const payload = row.item.payload as { start: number; end: number }; return { id: row.item.id, title: row.item.title, start: payload.start, end: payload.end }; }), [data]);
  const meeting = focused && (focused.kind === "event" || focused.kind === "invite");
  const paneOpen = detailOpen || !!homeAsk;

  const homeTabs: { id: HomeTab; label: string; count?: number }[] = [
    { id: "areas", label: "Areas" },
    { id: "feed", label: "Feed", ...(total > 0 ? { count: total } : {}) },
    { id: "log", label: "Activity Log" },
  ];

  const toolbar = (
    <div className="mb-2 flex flex-wrap items-center gap-2 border-b border-border pb-2">
      <div role="tablist" aria-label="Home views" data-testid="home-tabs" className="inline-flex items-center gap-1 rounded-md bg-muted/60 p-0.5">
        {homeTabs.map((entry) => {
          const active = tab === entry.id;
          return (
            <button
              key={entry.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`home-tab-${entry.id}`}
              onClick={() => setTab(entry.id)}
              className={`inline-flex h-6 items-center gap-1.5 rounded px-2.5 text-xs font-medium transition-colors ${
                active
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <span>{entry.label}</span>
              {entry.count ? <span className="text-[11px] text-muted-foreground tabular-nums">{entry.count}</span> : null}
            </button>
          );
        })}
      </div>
      {multiBot ? (
        <div className="ml-auto flex items-center">
          <BotScopePills bots={bots} value={effectiveScope} onChange={(next) => { setScope(next); closeDetail(); }} showNeedsYou />
        </div>
      ) : null}
    </div>
  );

  return (
    <BotPageLayout title="Home" testId="feed-page" fill
      toolbar={toolbar}
      actions={
        <>
          {tab === "feed" ? (
            <span className="hidden items-center gap-1 text-xs text-muted-foreground @3xl/bot-page:flex">Search <Kbd>/</Kbd> · Filter <Kbd>⌘K</Kbd> · Keys <Kbd>?</Kbd></span>
          ) : null}
          <button type="button" data-testid="feed-signals-link" onClick={() => void open(SIGNALS_PATH, { source: "botPage", title: "Signals" })}
            className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground">
            <Icon name="Zap" className="size-3.5" />Signals
          </button>
        </>
      }>
      {tab === "areas" ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <AreasDashboard botId={queryBotId === ALL_BOTS_ID ? undefined : queryBotId} />
        </div>
      ) : tab === "log" ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <ActivityLog />
        </div>
      ) : (
      <div ref={scopeRef} className="contents">
        {!paneOpen && error ? (
          <p role="alert" className="mx-auto mb-2 w-full max-w-[720px] rounded-md bg-destructive/10 px-3 py-2 text-[12.5px] text-destructive">{error}</p>
        ) : null}
        <div className="flex min-h-0 flex-1 gap-3 @max-3xl/bot-page:flex-col">
          <HomeList view={view} day={day} now={now} tomorrow={view.tomorrowCount} total={total} filters={data?.filters ?? []}
            filter={filter} onFilter={setFilter} query={query} onQuery={setQuery} searchRef={searchRef} onSearchSubmit={submitSearch}
            selected={current} onSelect={select} onExpand={expand} detailOpen={paneOpen}
            nextOpen={nextOpen} onNextOpen={setNextOpen} tomorrowOpen={tomorrowOpen} onTomorrowOpen={setTomorrowOpen}
            handled={handled} handledOpen={handledOpen} onHandledOpen={setHandledOpen}
            onUndo={(row) => void undoHandled(row)} onOpenHandled={(row) => row.link && openLink(row.link.href, row.link.label)}
            held={held} heldOpen={heldOpen} onHeldOpen={setHeldOpen} botNames={botNames} listRef={listRef}
            onAct={(item, action, edits, input) => void act(item, action, edits, input)}
            onSnooze={(item, until) => void snooze(item, until)}
            onPickTime={(item) => setPickingItem(item)}
            onOpen={openLink}
            controlRef={controlRef}
            snoozeOpen={snoozeOpen} onSnoozeOpenChange={setSnoozeOpen}
            moreOpen={moreOpen} onMoreOpenChange={setMoreOpen} />
          {paneOpen ? (
            <section aria-label="Reading pane" data-testid="home-pane" className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card">
              {error ? <p role="alert" className="mx-5 mt-3 rounded-md bg-destructive/10 px-3 py-2 text-[12.5px] text-destructive">{error}</p> : null}
              {homeAsk ? (
                <AskView key={homeAsk} id={homeAsk} layout="pane" onClose={closeHomeAsk}
                  onOpenThread={(threadId, title) => openLink(`/threads/${encodeURIComponent(threadId)}`, title)} />
              ) : focused ? (
                <FeedCard key={focused.id} item={focused} now={now} controlRef={controlRef} variant="pane"
                  onClose={closeDetail}
                  body={meeting ? <MeetingBody item={focused} others={meetings} timeZone={day.timeZone} /> : undefined}
                  highlight={editBefore != null ? { "draft.body": editBefore } : undefined}
                  snoozeOpen={snoozeOpen} onSnoozeOpenChange={setSnoozeOpen} moreOpen={moreOpen} onMoreOpenChange={setMoreOpen}
                  onAct={(action, edits, input) => void act(focused, action, edits, input)}
                  onEdit={(edits) => edit(focused, edits)}
                  onSnooze={(until) => void snooze(focused, until)}
                  onPickTime={() => setPickingItem(focused)}
                  onFeedback={(value, reason, note) => void feedback(focused, value, reason, note)}
                  onOpen={openLink}
                  below={<>
                    {pickingItem?.id === focused.id ? <PickTime now={now} onCancel={() => setPickingItem(null)} onPick={(until) => { setPickingItem(null); void snooze(focused, until); }} /> : null}
                    <AskChat item={focused} inputRef={askRef} onEditShown={setEditBefore} onOpenThread={(threadId, title) => openLink(`/threads/${encodeURIComponent(threadId)}`, title)} />
                  </>} />
              ) : focusedHandled ? (
                <HandledPane row={focusedHandled} timeZone={day.timeZone} onClose={closeDetail} onUndo={() => void undoHandled(focusedHandled)} onOpen={() => focusedHandled.link && openLink(focusedHandled.link.href, focusedHandled.link.label)} />
              ) : loaded ? (
                <div className="grid flex-1 place-items-center text-[13px] text-muted-foreground" data-testid="home-pane-empty">{ids.length ? "Pick something on the left." : "Nothing needs you."}</div>
              ) : null}
            </section>
          ) : null}
        </div>
        {pickingItem && (!paneOpen || !!homeAsk || pickingItem.id !== focused?.id) ? (
          <div className="fixed inset-0 z-50 grid place-items-center bg-black/40" onClick={() => setPickingItem(null)}>
            <div className="w-[380px] max-w-[92vw]" onClick={(event) => event.stopPropagation()}>
              <PickTime now={now} onCancel={() => setPickingItem(null)} onPick={(until) => { const item = pickingItem; setPickingItem(null); void snooze(item, until); }} />
            </div>
          </div>
        ) : null}
        {help ? <KeySheet onClose={() => setHelp(false)} /> : null}
        {toast ? (
          <div role="status" data-testid="feed-toast" className="fixed right-5 bottom-5 z-50 flex h-11 items-center gap-3 rounded-lg bg-popover pr-2 pl-3.5 text-[13px] text-popover-foreground shadow-lg ring-1 ring-border">
            <Icon name="studio/moon" className="size-3.5 text-muted-foreground" />
            <b className="font-medium">{toast.text}</b>
            {toast.undo ? <button type="button" className="px-2 font-semibold text-primary" onClick={() => { toast.undo?.(); setToast(null); }}>Undo</button> : null}
            <button type="button" aria-label="Dismiss" className="grid size-6 place-items-center text-muted-foreground" onClick={() => setToast(null)}><Icon name="X" className="size-3" /></button>
          </div>
        ) : null}
      </div>
      )}
    </BotPageLayout>
  );
}

function HandledPane({ row, timeZone, onClose, onUndo, onOpen }: { row: FeedHandledRow; timeZone: string; onClose(): void; onUndo(): void; onOpen(): void }) {
  return (
    <div className="px-5 pt-3.5" data-testid="home-handled-pane">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="min-w-0 truncate">{row.who} · Handled for you · {new Date(row.at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone })}</span>
        <button type="button" aria-label="Close detail" data-testid="home-pane-close" onClick={onClose}
          className="ml-auto inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground">
          <Icon name="X" className="size-3.5" />
        </button>
      </div>
      <h1 className="mt-2 text-lg font-semibold">{row.text}</h1>
      <div className="mt-3 flex gap-2">
        {row.undone ? <span className="text-[13px] text-muted-foreground">Undone</span> : row.undo ? <button type="button" className="h-7 rounded-md bg-muted px-3 text-[12.5px] font-medium" onClick={onUndo}>Undo</button> : null}
        {row.link ? <button type="button" className="h-7 rounded-md bg-muted px-3 text-[12.5px] font-medium" onClick={onOpen}>{row.link.label}</button> : null}
      </div>
    </div>
  );
}

export const HOME_KEYS: [string, string][] = [
  ["J / K", "Next or previous card"], ["↵", "Expand card"], ["Esc", "Close detail"], ["⌘↵", "The item's main action"], ["E", "Finish (Done, Archive)"],
  ["S", "Snooze"], ["W", "Won't do"], ["N", "Now & next"], ["T", "Ask about it"], [".", "More actions"], ["/", "Search"],
  ["⌘K", "Commands and filters"], ["⇧E", "Clear Handled for you (open it first)"], ["G then N / I", "Go to Now & next or the Inbox"], ["?", "These keys"],
];

function KeySheet({ onClose }: { onClose(): void }) {
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/40" onClick={onClose} data-testid="home-keys">
      <div role="dialog" aria-label="Home keys" className="w-[360px] rounded-lg border border-border bg-popover p-4 text-popover-foreground shadow-xl" onClick={(event) => event.stopPropagation()}>
        <h2 className="mb-2 text-sm font-semibold">Keys on Home</h2>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-[13px]">
          {HOME_KEYS.map(([key, does]) => <div key={key} className="contents"><dt><Kbd>{key}</Kbd></dt><dd className="text-muted-foreground">{does}</dd></div>)}
        </dl>
      </div>
    </div>
  );
}

function PickTime({ now, onPick, onCancel }: { now: number; onPick(until: number): void; onCancel(): void }) {
  const local = (ms: number) => { const date = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000); return date.toISOString().slice(0, 16); };
  const [value, setValue] = useState(local(now + 24 * 3_600_000));
  const until = new Date(value).getTime();
  return (
    <form data-testid="feed-pick-time" className="mx-5 mb-3 flex items-center gap-2 rounded-lg border border-border bg-card px-3.5 py-3 text-[13px]"
      onSubmit={(event) => { event.preventDefault(); if (until > Date.now()) onPick(until); }}
      onKeyDown={(event) => { if (event.key === "Escape") onCancel(); }}>
      <label className="flex flex-1 items-center gap-2">Snooze until
        <input type="datetime-local" autoFocus value={value} min={local(now)} onChange={(event) => setValue(event.target.value)} className="rounded-md border border-border bg-transparent px-2 py-1" />
      </label>
      <button type="button" className="px-2 text-muted-foreground hover:text-foreground" onClick={onCancel}>Cancel</button>
      <button type="submit" disabled={!(until > now)} className="rounded-md bg-primary px-3 py-1 font-semibold text-primary-foreground disabled:opacity-50">Snooze</button>
    </form>
  );
}
