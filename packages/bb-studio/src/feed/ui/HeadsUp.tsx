// The title-bar line outside Home (11f): "Next: Design sync in 12m · 2 need
// you" at the right end of a thread's header, hidden when nothing is due
// within the hour and nothing needs you. Clicking it, or G then N, opens a
// small popover: the head of Now & next (four rows at most) and the untimed
// items that need you. ↵ opens a row in Home; T opens it with the cursor in Ask.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useRealtime } from "@get-bb/plugin-sdk/app";
import { openAppPath, studioPath } from "../../kit/app/index";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "../../kit/ui/dropdown-menu";
import { Icon } from "../../kit/ui/icon";
import { useLive } from "../../ui/live";
import { isTypingTarget } from "../../ui/typing-target";
import { FEED_CHANGED_CHANNEL, type FeedHomeRow } from "../contract";
import { headsUp } from "../home";
import { clock, soon } from "./home-format";
import { isHomeKey, requestHomeFocus } from "./home-focus";
import { FEED_SUBPATH } from "./route";

const userZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const HEAD = 4;
const CHORD_MS = 1_500;
const TICK_MS = 30_000;

/** The popover's rows: the head of Now & next, then what needs you that has no time. */
export function headsUpRows(next: readonly FeedHomeRow[], inbox: readonly FeedHomeRow[]): { timed: FeedHomeRow[]; needing: FeedHomeRow[] } {
  return { timed: next.slice(0, HEAD), needing: inbox.filter((row) => row.needsYou) };
}

/** "Next: Design sync in 12m" and "2 need you", each null when it doesn't apply. */
export function headsUpText(next: FeedHomeRow | null, needsYou: number, now: number, timeZone?: string): { next: string | null; needs: string | null } {
  const when = next ? (next.overdue ? "overdue" : soon(next, now) ?? `at ${clock(next.at!, timeZone)}`) : null;
  return {
    next: next ? `Next: ${next.item.title} ${when}` : null,
    needs: needsYou ? `${needsYou} need${needsYou === 1 ? "s" : ""} you` : null,
  };
}

// G then N opens the popover of the header that mounted last (the focused
// pane's, in practice); a key inside an open Home is that Home's.
const openers: (() => void)[] = [];
let chord = 0;
function onKey(event: KeyboardEvent) {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event) || isHomeKey(event.target)) return;
  const key = event.key.toLowerCase();
  const waiting = Date.now() - chord < CHORD_MS;
  chord = key === "g" ? Date.now() : 0;
  if (key === "n" && waiting && openers.length) {
    event.preventDefault();
    openers.at(-1)!();
  }
}
function addOpener(opener: () => void): () => void {
  if (!openers.length) window.addEventListener("keydown", onKey);
  openers.push(opener);
  return () => {
    openers.splice(openers.indexOf(opener), 1);
    if (!openers.length) window.removeEventListener("keydown", onKey);
  };
}

/** The line for a thread header's right end; nothing when there's nothing to say. */
export function HeadsUp() {
  const [timeZone] = useState(userZone);
  const home = useLive("feed.home", { timeZone });
  const { refresh } = home;
  useRealtime(FEED_CHANGED_CHANNEL, useCallback(() => refresh(), [refresh]));
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), TICK_MS); return () => clearInterval(timer); }, []);
  const [open, setOpen] = useState(false);
  useEffect(() => addOpener(() => setOpen(true)), []);

  const data = home.data;
  const shown = useMemo(() => (data ? headsUp(data, now) : null), [data, now]);
  if (!data || !shown) return null;
  const zone = data.day.timeZone;
  const text = headsUpText(shown.next, shown.needsYou, now, zone);
  const { timed, needing } = headsUpRows(data.next, data.inbox);
  const go = (row: FeedHomeRow, ask: boolean) => {
    setOpen(false);
    requestHomeFocus(row.item.id, ask);
    openAppPath(studioPath(FEED_SUBPATH));
  };
  const item = (row: FeedHomeRow) => {
    const inMinutes = soon(row, now);
    return (
      <DropdownMenuItem key={row.item.id} data-testid="heads-up-row" data-row={row.item.id} onSelect={() => go(row, false)}
        onKeyDown={(event) => { if (event.key.toLowerCase() === "t") { event.preventDefault(); go(row, true); } }}
        className="grid grid-cols-[56px_1fr_auto] gap-x-3">
        <span className={`tabular-nums font-medium ${row.overdue ? "text-destructive" : "text-muted-foreground"}`}>{row.overdue ? "Overdue" : row.at != null ? clock(row.at, zone) : "Inbox"}</span>
        <span className="truncate">{row.item.title}{inMinutes ? <span className="text-muted-foreground"> · {inMinutes}</span> : null}</span>
        {row.needsYou ? <span className="text-xs font-medium text-primary">Needs you</span> : <span />}
      </DropdownMenuItem>
    );
  };
  return (
    <span className="studio-root">
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <button type="button" data-testid="heads-up" className="inline-flex h-7 max-w-[340px] items-center gap-1.5 rounded-md bg-muted/60 px-2.5 text-[12.5px] text-muted-foreground hover:text-foreground">
            {text.next ? <span className="truncate">{text.next}</span> : null}
            {text.next && text.needs ? <span aria-hidden>·</span> : null}
            {text.needs ? <span className="shrink-0 font-medium text-primary">{text.needs}</span> : null}
            <Icon name="ChevronDown" className="size-3 shrink-0" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-[380px]" data-testid="heads-up-popover">
          {timed.length ? <DropdownMenuLabel className="text-[11.5px] text-muted-foreground">Now &amp; next</DropdownMenuLabel> : null}
          {timed.map(item)}
          {needing.length ? <>{timed.length ? <DropdownMenuSeparator /> : null}<DropdownMenuLabel className="text-[11.5px] text-muted-foreground">Needs you</DropdownMenuLabel>{needing.map(item)}</> : null}
          <DropdownMenuSeparator />
          <div className="flex gap-4 px-2 py-1 text-xs text-muted-foreground"><span>↵ open in Home</span><span>T ask</span></div>
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}
