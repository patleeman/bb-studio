// Home: the Bot's feed. The list on the left and one focused item on the
// right, with the next one peeking below it. J/K move, ⌘↵ acts, S snoozes,
// E is Done (the primary, when it is the item's finish), W is Won't do. Deep views (a link, an "Open thread") open as Workbench tabs.
// Publishers on probation are held at the bottom, folded under their name;
// snoozed items hide until their time behind a quiet "N snoozed".
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRealtime } from "@get-bb/plugin-sdk/app";
import { Icon } from "../../kit/ui/icon";
import { SIGNALS_PATH } from "../../signals/ui/route";
import { errorMessage } from "../../kit/format";
import { BotPageLayout } from "../../ui/bot-page";
import { useCall, useLive } from "../../ui/live";
import { useOpenLink } from "../../links/open";
import { SAFE_HREF } from "../validate";
import { FEED_CHANGED_CHANNEL, type FeedChanged, type FeedItem } from "../contract";
import { FeedCard, KIND_ICONS, type DownReason, type FeedCardControl } from "./FeedCard";
import { feedKey, focusAfterLeaving, moveFocus } from "./keys";
import type { Edits } from "./renderers";
import { backAt } from "./snooze";

interface Toast { text: string; undo: (() => void) | null }
const TOAST_MS = 6_000;

export function greeting(now: number): string {
  const hour = new Date(now).getHours();
  return hour < 5 ? "Good evening." : hour < 12 ? "Good morning." : hour < 18 ? "Good afternoon." : "Good evening.";
}

export const readyLine = (count: number) => (count === 1 ? "1 thing is ready." : `${count} things are ready.`);

export default function FeedPage({ botId }: { botId?: string }) {
  const overview = useLive("feed.overview", botId ? { botId } : {}, { pollMs: 60_000 });
  const call = useCall();
  // Deep views go through the link router, as a Bot page's rows do: beside the page in the workbench, URLs outside.
  const open = useOpenLink();
  const { refresh } = overview;
  const target = overview.data?.botId ?? botId ?? null;
  useRealtime(FEED_CHANGED_CHANNEL, useCallback((event: unknown) => {
    const changed = event as FeedChanged | null;
    if (!changed || !target || changed.botId === target) refresh();
  }, [refresh, target]));

  const items = useMemo(() => overview.data?.items ?? [], [overview.data]);
  const held = useMemo(() => overview.data?.held ?? [], [overview.data]);
  const snoozed = useMemo(() => overview.data?.snoozed ?? [], [overview.data]);
  const [showHeld, setShowHeld] = useState(true);
  const [showSnoozed, setShowSnoozed] = useState(false);
  const [closedHere, setClosedHere] = useState<FeedItem[]>([]);
  const all = useMemo(() => [...items, ...(showHeld ? held.flatMap((group) => group.items) : [])], [items, held, showHeld]);
  const ids = useMemo(() => all.map((item) => item.id), [all]);
  const [focus, setFocus] = useState<string | null>(null);
  const focused = all.find((item) => item.id === focus) ?? all[0] ?? null;
  const next = focused ? all[all.indexOf(focused) + 1] ?? null : null;
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const [toast, setToast] = useState<Toast | null>(null);
  const [error, setError] = useState<string | null>(null);
  const controlRef = useRef<FeedCardControl | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const now = Date.now();

  useEffect(() => { if (!toast) return; const timer = setTimeout(() => setToast(null), TOAST_MS); return () => clearTimeout(timer); }, [toast]);

  const run = useCallback(async (work: () => Promise<unknown>) => {
    setError(null);
    try { await work(); } catch (caught) { setError(errorMessage(caught)); }
    refresh();
  }, [refresh]);

  const leave = (item: FeedItem) => {
    setFocus(focusAfterLeaving(ids, item.id));
    setClosedHere((list) => [item, ...list.filter((entry) => entry.id !== item.id)].slice(0, 5));
  };
  const reopen = (item: FeedItem) => run(async () => {
    await call("feed.reopen", { id: item.id });
    setClosedHere((list) => list.filter((entry) => entry.id !== item.id));
    setFocus(item.id);
  });

  const act = (item: FeedItem, actionId: string, edits: Edits) => run(() => call("feed.act", { id: item.id, actionId, edits }));
  const edit = (item: FeedItem, edits: Edits) => void call("feed.edit", { id: item.id, edits }).catch(() => {});
  const snooze = (item: FeedItem, until: number) => {
    leave(item);
    setToast({ text: `Back at ${backAt(until, Date.now())}`, undo: () => void reopen(item) });
    return run(() => call("feed.snooze", { id: item.id, until }));
  };
  const done = (item: FeedItem) => {
    leave(item);
    setToast({ text: item.doneLabel ? `${item.doneLabel}d` : "Done", undo: () => void reopen(item) });
    return run(() => call("feed.done", { id: item.id }));
  };
  const wontDo = (item: FeedItem, reason?: string) => {
    leave(item);
    setToast({ text: "Won't do", undo: () => void reopen(item) });
    return run(() => call("feed.wontDo", { id: item.id, ...(reason ? { reason } : {}) }));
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


  // One listener for the page's life; it reads the latest render through a ref.
  const keys = useRef({ focused, ids, picking, snoozeOpen, done });
  keys.current = { focused, ids, picking, snoozeOpen, done };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const { focused: item, ids: list, picking: busy, snoozeOpen: menuOpen, done: finish } = keys.current;
      const key = feedKey(event);
      // R is an email card's Reply, which that card's own row handles.
      if (!key || key === "reply" || !item || busy) return;
      // The open Snooze menu owns the arrows and letters.
      if (menuOpen) return;
      event.preventDefault();
      if (key === "next" || key === "previous") {
        const to = moveFocus(list, item.id, key);
        setFocus(to);
        listRef.current?.querySelector<HTMLElement>(`[data-row="${to}"]`)?.scrollIntoView?.({ block: "nearest" });
      } else if (key === "primary") {
        // As the button does: its confirm, the card's edits, no trailing save; a link primary opens and is done.
        controlRef.current?.primary();
      } else if (key === "snooze") setSnoozeOpen(true);
      else if (key === "done") {
        // A primary that is the item's finish (Needs you's Handled) stands in Done's place.
        if (item.primary.finishes) controlRef.current?.primary();
        else void finish(item);
      } else if (key === "wontdo") controlRef.current?.wontDo();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const count = items.length;
  const loaded = overview.data != null;
  const row = (item: FeedItem, faint = false) => (
    <button key={item.id} type="button" data-row={item.id} data-testid="feed-row" aria-current={focused?.id === item.id ? "true" : undefined} onClick={() => setFocus(item.id)}
      className={`flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left text-[13px] text-muted-foreground hover:bg-state-hover aria-[current=true]:bg-primary/10 aria-[current=true]:text-foreground aria-[current=true]:ring-1 aria-[current=true]:ring-primary/30 ${faint ? "opacity-60" : ""}`}>
      <span aria-hidden className="grid size-5 shrink-0 place-items-center rounded-[5px] bg-muted"><Icon name={KIND_ICONS[item.kind]} className="size-3" /></span>
      <span className="min-w-0 flex-1">{item.title}</span>
      {item.working ? <span className="text-[11px]">Working…</span> : null}
    </button>
  );

  return (
    <BotPageLayout title="Home" testId="feed-page" wide actions={
      <button type="button" data-testid="feed-signals-link" onClick={() => void open(SIGNALS_PATH, { source: "botPage", title: "Signals" })}
        className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground">
        <Icon name="Zap" className="size-3.5" />Signals
      </button>
    }>
      {loaded && !all.length ? (
        <section data-testid="feed-empty" className="flex min-h-[60vh] flex-col items-center justify-center text-center">
          <h1 className="text-[26px] font-medium">Nothing needs you.</h1>
          {overview.data!.doneToday ? <p className="mt-2 text-sm text-muted-foreground">You cleared {overview.data!.doneToday} today.</p> : null}
          {snoozed.length ? <button type="button" className="mt-5 inline-flex items-center gap-1.5 text-[12.5px] text-muted-foreground hover:text-foreground" onClick={() => setShowSnoozed((shown) => !shown)}>
            <Icon name="studio/moon" className="size-3.5" />{snoozed.length} snoozed
          </button> : null}
          {showSnoozed ? <SnoozedList items={snoozed} now={now} onWake={(item) => void reopen(item)} /> : null}
        </section>
      ) : (
        <div className="flex gap-12 pt-6 @max-3xl/bot-page:flex-col">
          <section className="w-[340px] shrink-0 @max-3xl/bot-page:w-full" aria-label="Feed">
            <h1 className="text-[26px] font-medium leading-tight">{greeting(now)}<br /><span className="text-muted-foreground">{loaded ? readyLine(count) : " "}</span></h1>
            <div ref={listRef} className="mt-6 flex flex-col gap-0.5" data-testid="feed-list">
              {closedHere.map((item) => (
                <div key={item.id} className="flex items-start gap-2.5 px-2.5 py-2 text-[13px] text-muted-foreground/70 line-through" data-testid="feed-row-closed">
                  <span aria-hidden className="grid size-5 shrink-0 place-items-center"><Icon name="Check" className="size-3" /></span>{item.title}
                </div>
              ))}
              {items.map((item) => row(item))}
              {held.map((group) => (
                <div key={`${group.publisher.type}:${group.publisher.id}`} className="mt-1.5 border-t border-border pt-1.5" data-testid="feed-held">
                  <div className="flex items-center gap-2.5 px-2.5 py-2 text-[12.5px] text-muted-foreground">
                    <Icon name="Pause" className="size-3.5" />
                    <span><b className="font-medium text-foreground/80">{group.publisher.title}</b> · {group.items.length} held</span>
                    <span className="flex-1" />
                    <button type="button" onClick={() => setShowHeld((shown) => !shown)} className="hover:text-foreground">{showHeld ? "Hide" : "Show"}</button>
                  </div>
                  {showHeld ? group.items.map((item) => row(item, true)) : null}
                </div>
              ))}
            </div>
            {snoozed.length ? <button type="button" className="mt-3 inline-flex items-center gap-1.5 px-2.5 text-[12px] text-muted-foreground hover:text-foreground" onClick={() => setShowSnoozed((shown) => !shown)} data-testid="feed-snoozed-link">
              <Icon name="studio/moon" className="size-3.5" />{snoozed.length} snoozed
            </button> : null}
            {showSnoozed ? <SnoozedList items={snoozed} now={now} onWake={(item) => void reopen(item)} /> : null}
            <p className="mt-4 px-2.5 text-xs text-muted-foreground" aria-hidden><Kbd>J</Kbd> <Kbd>K</Kbd> move · <Kbd>⌘↵</Kbd> act · <Kbd>S</Kbd> snooze · <Kbd>E</Kbd> done · <Kbd>W</Kbd> won't do</p>
          </section>
          <section className="flex min-w-0 max-w-[620px] flex-1 flex-col gap-3.5" aria-label="Focused item">
            {error ? <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-[12.5px] text-destructive">{error}</p> : null}
            {focused ? <FeedCard key={focused.id} item={focused} now={now} controlRef={controlRef}
              snoozeOpen={snoozeOpen} onSnoozeOpenChange={setSnoozeOpen}
              onAct={(actionId, edits) => void act(focused, actionId, edits)}
              onEdit={(edits) => edit(focused, edits)}
              onSnooze={(until) => void snooze(focused, until)}
              onPickTime={() => setPicking(true)}
              onDone={() => void done(focused)}
              onWontDo={(reason) => void wontDo(focused, reason)}
              onFeedback={(value, reason, note) => void feedback(focused, value, reason, note)}
              onOpen={openLink} /> : null}
            {picking && focused ? <PickTime now={now} onCancel={() => setPicking(false)} onPick={(until) => { setPicking(false); void snooze(focused, until); }} /> : null}
            {next ? <article aria-hidden className="pointer-events-none h-[84px] overflow-hidden rounded-lg border border-border bg-card opacity-45 [mask-image:linear-gradient(#000,transparent)]" data-testid="feed-peek">
              <div className="flex items-center gap-2 px-[18px] pt-3.5 text-xs text-muted-foreground"><Icon name={KIND_ICONS[next.kind]} className="size-3" />{next.publisher.title}</div>
              <div className="px-[18px] py-2 text-[15px] font-semibold">{next.title}</div>
            </article> : null}
          </section>
        </div>
      )}
      {toast ? (
        <div role="status" data-testid="feed-toast" className="fixed right-5 bottom-5 z-50 flex h-11 items-center gap-3 rounded-lg bg-popover pr-2 pl-3.5 text-[13px] text-popover-foreground shadow-lg ring-1 ring-border">
          <Icon name="studio/moon" className="size-3.5 text-muted-foreground" />
          <b className="font-medium">{toast.text}</b>
          {toast.undo ? <button type="button" className="px-2 font-semibold text-primary" onClick={() => { toast.undo?.(); setToast(null); }}>Undo</button> : null}
          <button type="button" aria-label="Dismiss" className="grid size-6 place-items-center text-muted-foreground" onClick={() => setToast(null)}><Icon name="X" className="size-3" /></button>
        </div>
      ) : null}
    </BotPageLayout>
  );
}

function Kbd({ children }: { children: string }) {
  return <kbd className="rounded border border-border px-1 font-sans text-[11px] text-muted-foreground">{children}</kbd>;
}

function SnoozedList({ items, now, onWake }: { items: FeedItem[]; now: number; onWake(item: FeedItem): void }) {
  return (
    <ul className="mt-2 flex w-full flex-col gap-0.5 text-left" data-testid="feed-snoozed">
      {items.map((item) => (
        <li key={item.id} className="flex items-center gap-2.5 px-2.5 py-1.5 text-[12.5px] text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{item.title}</span>
          {item.snoozeUntil ? <span>{backAt(item.snoozeUntil, now)}</span> : null}
          <button type="button" className="text-primary hover:underline" onClick={() => onWake(item)}>Bring back</button>
        </li>
      ))}
    </ul>
  );
}

function PickTime({ now, onPick, onCancel }: { now: number; onPick(until: number): void; onCancel(): void }) {
  const local = (ms: number) => { const date = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000); return date.toISOString().slice(0, 16); };
  const [value, setValue] = useState(local(now + 24 * 3_600_000));
  const until = new Date(value).getTime();
  return (
    <form data-testid="feed-pick-time" className="flex items-center gap-2 rounded-lg border border-border bg-card px-3.5 py-3 text-[13px]"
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
