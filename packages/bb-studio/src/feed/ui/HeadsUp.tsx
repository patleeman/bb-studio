// The title-bar line outside Home (11f): "Next: Design sync in 12m" at the
// right end of a thread's header, hidden when nothing is due within the
// hour. Clicking it, or G then N, opens a small popover: the head of Now &
// next (four rows at most). ↵ opens a row in Home; T opens it with the
// cursor in Ask. What needs the user is on its conversation in the sidebar,
// not here.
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

/** The popover's rows: the head of Now & next. */
export function headsUpRows(next: readonly FeedHomeRow[]): FeedHomeRow[] {
  return next.slice(0, HEAD);
}

/** "Next: Design sync in 12m". */
export function headsUpText(next: FeedHomeRow, now: number, timeZone?: string): string {
  const when = next.overdue ? "overdue" : soon(next, now) ?? `at ${clock(next.at!, timeZone)}`;
  return `Next: ${next.item.title} ${when}`;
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
  const text = headsUpText(shown.next, now, zone);
  const timed = headsUpRows(data.next);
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
        className="grid grid-cols-[56px_1fr] gap-x-3">
        <span className={`tabular-nums font-medium ${row.overdue ? "text-destructive" : "text-muted-foreground"}`}>{row.overdue ? "Overdue" : row.at != null ? clock(row.at, zone) : "Inbox"}</span>
        <span className="truncate">{row.item.title}{inMinutes ? <span className="text-muted-foreground"> · {inMinutes}</span> : null}</span>
      </DropdownMenuItem>
    );
  };
  return (
    <span className="studio-root">
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <button type="button" data-testid="heads-up" className="inline-flex h-7 max-w-[340px] items-center gap-1.5 rounded-md bg-muted/60 px-2.5 text-[12.5px] text-muted-foreground hover:text-foreground">
            <span className="truncate">{text}</span>
            <Icon name="ChevronDown" className="size-3 shrink-0" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-[380px]" data-testid="heads-up-popover">
          <DropdownMenuLabel className="text-[11.5px] text-muted-foreground">Now &amp; next</DropdownMenuLabel>
          {timed.map(item)}
          <DropdownMenuSeparator />
          <div className="flex gap-4 px-2 py-1 text-xs text-muted-foreground"><span>↵ open in Home</span><span>T ask</span></div>
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}
