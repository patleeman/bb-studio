// Home's left panel (V1): the day and the filter chips, NOW & NEXT on a
// faint tint with the now-line, the INBOX, and Handled for you folded at
// the bottom. One row shape for both groups: the left column holds the
// time (timed rows) or the sender's avatar (the Inbox).
import { type ReactNode, type RefObject } from "react";
import { Icon } from "../../kit/ui/icon";
import type { FeedHandledRow, FeedHomeRow, FeedItem } from "../contract";
import {
  ago, avatarHue, clock, dayTitle, detail, initials, itemLine, marker, nowLineIndex, sender, soon, timeOfDay, type HomeListView,
} from "./home-format";

export interface HomeListProps {
  view: HomeListView;
  day: { start: number; end: number; timeZone: string };
  now: number;
  /** Tomorrow's count, for "Tomorrow N ›". */
  tomorrow: number;
  total: number;
  filters: { id: string; name: string; count: number }[];
  filter: string | null;
  onFilter(id: string | null): void;
  /** The / search: null while closed. */
  query: string | null;
  onQuery(query: string | null): void;
  searchRef: RefObject<HTMLInputElement | null>;
  /** ↵ or ⌘↵ in the search field: open the first match. */
  onSearchSubmit(): void;
  selected: string | null;
  onSelect(id: string): void;
  nextOpen: boolean;
  onNextOpen(open: boolean): void;
  tomorrowOpen: boolean;
  onTomorrowOpen(open: boolean): void;
  handled: FeedHandledRow[];
  handledOpen: boolean;
  onHandledOpen(open: boolean): void;
  onUndo(row: FeedHandledRow): void;
  onOpenHandled(row: FeedHandledRow): void;
  held: { publisher: FeedItem["publisher"]; items: FeedItem[] }[];
  heldOpen: boolean;
  onHeldOpen(open: boolean): void;
  botNames?: ReadonlyMap<string, string>;
  listRef: RefObject<HTMLDivElement | null>;
}

const LABEL = "flex h-7 items-center px-3.5 pt-1.5 text-[11px] font-semibold uppercase text-muted-foreground";
const CHIP = "inline-flex h-[22px] items-center gap-1 whitespace-nowrap rounded-full border border-border px-2 text-[11.5px] font-medium text-muted-foreground hover:text-foreground aria-pressed:border-transparent aria-pressed:bg-state-active aria-pressed:text-foreground";
const MORE_CHIPS = 4;

export function HomeList(props: HomeListProps) {
  const { view, day, now, filters, filter, selected, handled } = props;
  const shownChips = filters.slice(0, MORE_CHIPS);
  const extraChips = filters.slice(MORE_CHIPS);
  const nowAt = nowLineIndex(view.next, now);
  const empty = !view.next.length && !view.tomorrow.length && !view.inbox.length;
  const live = handled.filter((row) => !row.undone).length;
  return (
    <section aria-label="Home list" data-testid="home-list" className="flex w-[428px] shrink-0 flex-col overflow-hidden rounded-lg border border-border bg-card @max-3xl/bot-page:w-full">
      <header className="shrink-0 border-b border-border px-3.5 pt-3 pb-2.5">
        <div className="flex items-baseline gap-2">
          <h2 className="text-[15px] font-semibold" data-testid="home-day">{dayTitle(now, day.timeZone)}</h2>
          <span className="ml-auto text-xs text-muted-foreground">{timeOfDay(now, day.timeZone)}</span>
        </div>
        <div className="mt-2.5 flex flex-wrap gap-1.5" role="group" aria-label="Filters">
          <button type="button" className={CHIP} aria-pressed={filter === null} onClick={() => props.onFilter(null)} data-testid="home-chip-all">
            All <span className="text-[11px] text-muted-foreground">{props.total}</span>
          </button>
          {[...shownChips, ...(filter && extraChips.some((chip) => chip.id === filter) ? extraChips.filter((chip) => chip.id === filter) : [])].map((chip) => (
            <button key={chip.id} type="button" className={CHIP} aria-pressed={filter === chip.id} onClick={() => props.onFilter(filter === chip.id ? null : chip.id)} data-testid={`home-chip-${chip.id}`}>
              {chip.name} <span className="text-[11px] text-muted-foreground">{chip.count}</span>
            </button>
          ))}
          {extraChips.length ? <MoreChips chips={extraChips} onFilter={props.onFilter} /> : null}
        </div>
        {props.query !== null ? (
          <input ref={props.searchRef} value={props.query} placeholder="Search Home" aria-label="Search Home" data-testid="home-search"
            onChange={(event) => props.onQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") { event.preventDefault(); props.onQuery(null); }
              else if (event.key === "Enter") { event.preventDefault(); props.onSearchSubmit(); }
            }}
            className="mt-2 h-7 w-full rounded-md border border-border bg-transparent px-2.5 text-[12.5px] outline-none focus-visible:ring-2 focus-visible:ring-ring" />
        ) : null}
      </header>

      <div ref={props.listRef} className="min-h-0 flex-1 overflow-y-auto" data-testid="feed-list">
        {view.next.length || view.moreToday || props.tomorrow ? (
          <div className="border-b border-border bg-foreground/[0.03]" data-testid="home-next">
            <div className={LABEL}>
              Now &amp; next
              <span className="ml-auto flex gap-1 text-[11.5px] font-medium normal-case">
                {view.moreToday > 0 ? <button type="button" className="hover:text-foreground" onClick={() => props.onNextOpen(true)} data-testid="home-more-today">{view.moreToday} more today</button> : null}
                {view.moreToday > 0 && props.tomorrow ? <span aria-hidden>·</span> : null}
                {props.tomorrow ? <button type="button" className="hover:text-foreground" aria-expanded={props.tomorrowOpen} onClick={() => props.onTomorrowOpen(!props.tomorrowOpen)} data-testid="home-tomorrow">Tomorrow {props.tomorrow} ›</button> : null}
              </span>
            </div>
            {view.next.map((row, index) => (
              <div key={row.item.id}>
                {index === nowAt ? <NowLine now={now} timeZone={day.timeZone} /> : null}
                <Row row={row} day={day} now={now} selected={selected === row.item.id} onSelect={props.onSelect} />
              </div>
            ))}
            {nowAt === view.next.length && view.next.length ? <NowLine now={now} timeZone={day.timeZone} /> : null}
            {view.tomorrow.length ? <div className={`${LABEL} normal-case`}>Tomorrow</div> : null}
            {view.tomorrow.map((row) => <Row key={row.item.id} row={row} day={day} now={now} selected={selected === row.item.id} onSelect={props.onSelect} />)}
          </div>
        ) : null}

        <div className={LABEL}>Inbox<span className="ml-auto text-[11.5px] font-medium normal-case">{view.inbox.length}</span></div>
        {view.inbox.map((row) => <Row key={row.item.id} row={row} day={day} now={now} selected={selected === row.item.id} onSelect={props.onSelect} />)}
        {empty ? <p className="px-3.5 py-8 text-center text-[13px] text-muted-foreground" data-testid="feed-empty">{props.query || filter ? "Nothing matches." : "Inbox clear."}</p> : null}

        {props.held.map((group) => {
          const groupBotId = group.items[0]?.botId ?? "";
          const botName = groupBotId ? props.botNames?.get(groupBotId) : undefined;
          return (
          <div key={`${groupBotId}:${group.publisher.type}:${group.publisher.id}`} className="border-t border-border" data-testid="feed-held">
            <div className="flex items-center gap-2.5 px-3.5 py-2 text-[12.5px] text-muted-foreground">
              <Icon name="Pause" className="size-3.5" />
              <span><b className="font-medium text-foreground/80">{group.publisher.title}</b>{botName ? <span data-testid="feed-held-bot" className="ml-1.5 rounded bg-foreground/[0.06] px-1.5 py-0.5 text-[10.5px] font-normal text-muted-foreground">{botName}</span> : null} · {group.items.length} held</span>
              <button type="button" className="ml-auto hover:text-foreground" onClick={() => props.onHeldOpen(!props.heldOpen)}>{props.heldOpen ? "Hide" : "Show"}</button>
            </div>
            {props.heldOpen ? group.items.map((item) => (
              <div key={item.id} className="opacity-60">
                <Row row={{ item, at: null, end: null, overdue: false, snoozed: false, toAnswer: false, filters: [] }} day={day} now={now} selected={selected === item.id} onSelect={props.onSelect} />
              </div>
            )) : null}
          </div>
          );
        })}

        {props.handledOpen ? (
          <ul className="border-t border-border py-1" data-testid="home-handled-rows">
            {handled.map((row) => (
              <li key={row.id} data-row={row.id} tabIndex={-1} aria-current={selected === row.id ? "true" : undefined} onClick={() => props.onSelect(row.id)}
                className="flex items-center gap-2.5 px-3.5 py-1.5 text-[12.5px] text-muted-foreground aria-[current=true]:bg-state-active">
                <Icon name={row.undone ? "RotateCcw" : "Check"} className="size-3 shrink-0" />
                <span className={`min-w-0 flex-1 truncate ${row.undone ? "line-through" : ""}`}>{row.text} <span className="text-muted-foreground/70">· {row.who}</span></span>
                <time className="text-[11.5px]">{clock(row.at, day.timeZone)}</time>
                {row.undone ? <span className="text-[11.5px]">Undone</span>
                  : row.undo ? <button type="button" className="text-primary hover:underline" onClick={() => props.onUndo(row)}>Undo</button>
                  : row.link ? <button type="button" className="text-primary hover:underline" onClick={() => props.onOpenHandled(row)}>{row.link.label}</button> : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      {handled.length ? (
        <button type="button" aria-expanded={props.handledOpen} onClick={() => props.onHandledOpen(!props.handledOpen)} data-testid="home-handled"
          className="flex h-[42px] shrink-0 items-center gap-2 border-t border-border bg-muted/30 px-3.5 text-left text-[13px] text-muted-foreground hover:text-foreground">
          <Icon name="ChevronRight" className={`size-3 transition-transform ${props.handledOpen ? "rotate-90" : ""}`} />
          Handled for you today <span className="text-muted-foreground/70">· {live}</span>
          <span className="ml-auto text-xs">{props.handledOpen ? <>Clear all <Kbd>⇧E</Kbd></> : "Show"}</span>
        </button>
      ) : null}
    </section>
  );
}

function MoreChips({ chips, onFilter }: { chips: { id: string; name: string; count: number }[]; onFilter(id: string): void }) {
  return (
    <details className="relative">
      <summary className={`${CHIP} cursor-pointer list-none border-transparent`}>More</summary>
      <div className="absolute top-6 left-0 z-10 flex min-w-36 flex-col rounded-md border border-border bg-popover p-1 shadow-md">
        {chips.map((chip) => (
          <button key={chip.id} type="button" className="flex items-center gap-2 rounded px-2 py-1 text-left text-[12.5px] hover:bg-state-hover" onClick={(event) => { (event.currentTarget.closest("details") as HTMLDetailsElement).open = false; onFilter(chip.id); }}>
            {chip.name}<span className="ml-auto text-[11px] text-muted-foreground">{chip.count}</span>
          </button>
        ))}
      </div>
    </details>
  );
}

function NowLine({ now, timeZone }: { now: number; timeZone: string }) {
  return (
    <div aria-hidden className="grid h-3 grid-cols-[44px_1fr] items-center gap-x-2.5 pr-3.5 pl-3" data-testid="home-now-line">
      <span className="text-center text-[10.5px] font-semibold text-success">{clock(now, timeZone)}</span>
      <i className="h-[1.5px] bg-success/75" />
    </div>
  );
}

function Row({ row, day, now, selected, onSelect }: { row: FeedHomeRow; day: { start: number; end: number; timeZone: string }; now: number; selected: boolean; onSelect(id: string): void }) {
  const { item } = row;
  const timed = row.at != null;
  const read = !item.unread;
  const who = sender(item);
  const line = itemLine(item);
  const note = marker(item);
  const inSoon = soon(row, now);
  let left: ReactNode;
  if (row.overdue) left = <span className="text-[11px] font-semibold text-destructive">Overdue</span>;
  else if (timed) {
    const otherDay = row.at! >= day.end || row.at! < day.start;
    const label = otherDay ? new Date(row.at!).toLocaleDateString("en-US", { weekday: "short", timeZone: day.timeZone }) : clock(row.at!, day.timeZone);
    left = (
      <span className={`text-[12.5px] leading-tight font-semibold tabular-nums ${row.snoozed ? "text-muted-foreground" : ""}`}>
        {label}{inSoon ? <small className="block text-[10.5px] font-semibold text-success">{inSoon}</small> : null}
      </span>
    );
  } else {
    left = (
      <span aria-hidden className="grid size-[30px] place-items-center rounded-full text-[11px] font-semibold text-black/80"
        style={{ background: read ? "var(--muted)" : `hsl(${avatarHue(who)} 55% 80%)`, ...(read ? { color: "var(--muted-foreground)" } : {}) }}>
        {initials(who)}
      </span>
    );
  }
  return (
    <button type="button" data-row={item.id} data-testid="feed-row" data-unread={item.unread ? "" : undefined} aria-current={selected ? "true" : undefined} onClick={() => onSelect(item.id)}
      className="relative grid w-full grid-cols-[44px_1fr_auto] items-center gap-x-2.5 border-t border-border/50 py-2 pr-3.5 pl-3 text-left text-[13px] first:border-t-transparent hover:bg-state-hover aria-[current=true]:bg-state-active aria-[current=true]:before:absolute aria-[current=true]:before:inset-y-0 aria-[current=true]:before:left-0 aria-[current=true]:before:w-0.5 aria-[current=true]:before:bg-primary">
      <span className="grid place-items-center text-center">{left}</span>
      <span className="min-w-0">
        <span className="flex min-w-0 items-center gap-1.5">
          <b className={`truncate ${read || row.snoozed ? "font-medium text-muted-foreground" : "font-semibold text-foreground"}`}>{timed ? item.title : who}</b>
          {item.priority === "high" ? <Pill tone="high">High</Pill> : null}
          {note ? <Pill>{note}</Pill> : null}
        </span>
        <span className="block truncate text-[12.5px] text-muted-foreground">
          {timed ? detail(row, day) : <><em className={`not-italic ${read ? "" : "text-foreground/85"}`}>{item.title}</em>{line && line !== item.title ? ` — ${line}` : ""}</>}
        </span>
      </span>
      <span className="flex items-center gap-1 self-start pt-px text-xs text-muted-foreground">
        {row.snoozed ? <><Icon name="studio/moon" className="size-3" />Snoozed</> : timed ? item.publisher.title : ago(item.surfacedAt, now, day.start, day.timeZone)}
      </span>
    </button>
  );
}

function Pill({ tone, children }: { tone?: "high"; children: ReactNode }) {
  const color = tone === "high" ? "bg-warning text-black/85" : "bg-muted text-muted-foreground";
  return <span className={`inline-flex h-[17px] shrink-0 items-center whitespace-nowrap rounded px-1.5 text-[11px] font-medium ${color}`}>{children}</span>;
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded border border-border px-1 font-sans text-[10.5px] font-medium text-muted-foreground">{children}</kbd>;
}
