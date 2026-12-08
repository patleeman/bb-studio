// Home's triage card stream: date + filter chips at the top, NOW & NEXT (today's
// timed items with the now-line), the INBOX, held/probation publisher groups,
// and Handled for you folded at the bottom. Each item renders as a compact
// self-contained triage card with a capped preview and inline actions; clicking
// a card body (or pressing ↵) expands the full FeedCard in the detail pane.
import { type ReactNode, type RefObject } from "react";
import { Icon } from "../../kit/ui/icon";
import type { FeedActionInput, FeedBriefAccent, FeedHandledRow, FeedHomeRow, FeedItem, FeedItemAction } from "../contract";
import type { FeedBriefPayload } from "../brief";
import { defaultEdits, primaryBlocked } from "../validate";
import { actionForKey, FeedActionBar, FeedAskPanel, useFeedActions } from "./actions";
import type { FeedCardControl } from "./FeedCard";
import {
  ago, clock, dayTitle, detail, itemLine, marker, nowLineIndex, sender, soon, timeOfDay, type HomeListView,
} from "./home-format";
import type { Edits } from "./renderers";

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
  /** Click on a card body: select and expand the detail pane. */
  onExpand(id: string): void;
  /** Whether the right-hand detail pane is open (controls centered stream vs split layout). */
  detailOpen: boolean;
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
  /** Inline card action handlers (run directly without opening the detail pane). */
  onAct(item: FeedItem, action: FeedItemAction, edits: Edits, input: FeedActionInput | null): void;
  onSnooze(item: FeedItem, until: number): void;
  onPickTime(item: FeedItem): void;
  onOpen(href: string, title: string): void;
  /** Keyboard control ref + menu states for the focused inline card while detail is closed. */
  controlRef: { current: FeedCardControl | null };
  snoozeOpen: boolean;
  onSnoozeOpenChange(open: boolean): void;
  moreOpen: boolean;
  onMoreOpenChange(open: boolean): void;
}

const SECTION_LABEL = "flex h-7 items-center pt-1 text-[11px] font-semibold tracking-[0.04em] uppercase text-muted-foreground";
const CHIP = "inline-flex h-[24px] items-center gap-1 whitespace-nowrap rounded-full border border-border bg-card/60 px-2.5 text-[11.5px] font-medium text-muted-foreground hover:text-foreground aria-pressed:border-foreground/20 aria-pressed:bg-state-active aria-pressed:text-foreground";
const MORE_CHIPS = 4;

const BRIEF_TAG_TONES: Record<FeedBriefAccent, string> = {
  blue: "border-blue-500/25 bg-blue-500/10 text-blue-700 dark:text-blue-300",
  green: "border-success/25 bg-success/10 text-success-foreground",
  amber: "border-warning/25 bg-warning/10 text-warning-text",
  violet: "border-violet-500/25 bg-violet-500/10 text-violet-700 dark:text-violet-300",
  red: "border-destructive/25 bg-destructive/10 text-destructive-text",
  gray: "border-border bg-muted/60 text-muted-foreground",
};

export function HomeList(props: HomeListProps) {
  const { view, day, now, filters, filter, selected, handled, detailOpen } = props;
  const shownChips = filters.slice(0, MORE_CHIPS);
  const extraChips = filters.slice(MORE_CHIPS);
  const nowAt = nowLineIndex(view.next, now);
  const empty = !view.next.length && !view.tomorrow.length && !view.inbox.length;
  const live = handled.filter((row) => !row.undone).length;

  const renderCard = (row: FeedHomeRow) => {
    const isFocused = selected === row.item.id;
    const ownsKeyboard = isFocused && !detailOpen;
    return (
      <TriageCard
        key={row.item.id}
        row={row}
        day={day}
        now={now}
        selected={isFocused}
        botName={row.item.botId ? props.botNames?.get(row.item.botId) : undefined}
        onExpand={props.onExpand}
        onAct={props.onAct}
        onSnooze={props.onSnooze}
        onPickTime={props.onPickTime}
        onOpen={props.onOpen}
        controlRef={ownsKeyboard ? props.controlRef : undefined}
        snoozeOpen={ownsKeyboard ? props.snoozeOpen : undefined}
        onSnoozeOpenChange={ownsKeyboard ? props.onSnoozeOpenChange : undefined}
        moreOpen={ownsKeyboard ? props.moreOpen : undefined}
        onMoreOpenChange={ownsKeyboard ? props.onMoreOpenChange : undefined}
      />
    );
  };

  return (
    <section
      aria-label="Home list"
      data-testid="home-list"
      data-layout={detailOpen ? "split" : "stream"}
      className={detailOpen
        ? "flex w-[440px] shrink-0 flex-col overflow-hidden rounded-lg border border-border bg-background/50 @max-3xl/bot-page:w-full"
        : "mx-auto flex min-h-0 w-full max-w-[720px] flex-1 flex-col overflow-hidden"}
    >
      <header className={`shrink-0 ${detailOpen ? "border-b border-border px-3.5 pt-3 pb-2.5" : "px-1 pt-1 pb-3"}`}>
        <div className="flex items-baseline gap-2">
          <h2 className="text-[15px] font-semibold" data-testid="home-day">{dayTitle(now, day.timeZone)}</h2>
          <span className="ml-auto text-xs text-muted-foreground">{timeOfDay(now, day.timeZone)}</span>
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filters">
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
          {!detailOpen ? (
            <span className="hidden items-center gap-1 text-[11px] text-muted-foreground sm:inline-flex">
              <Kbd>j</Kbd>/<Kbd>k</Kbd> move · <Kbd>e</Kbd> finish · <Kbd>↵</Kbd> expand
            </span>
          ) : null}
        </div>
        {props.query !== null ? (
          <input ref={props.searchRef} value={props.query} placeholder="Search Home" aria-label="Search Home" data-testid="home-search"
            onChange={(event) => props.onQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") { event.preventDefault(); props.onQuery(null); }
              else if (event.key === "Enter") { event.preventDefault(); props.onSearchSubmit(); }
            }}
            className="mt-2 h-8 w-full rounded-md border border-border bg-card px-2.5 text-[12.5px] outline-none focus-visible:ring-2 focus-visible:ring-ring" />
        ) : null}
      </header>

      <div ref={props.listRef} className={`min-h-0 flex-1 overflow-y-auto ${detailOpen ? "px-3 py-2.5" : "px-1 pb-4"}`} data-testid="feed-list">
        {view.next.length || view.moreToday || props.tomorrow ? (
          <div className="mb-4 flex flex-col gap-2.5 rounded-xl bg-foreground/[0.025] p-2.5" data-testid="home-next">
            <div className={`${SECTION_LABEL} px-1`}>
              Now &amp; next
              <span className="ml-auto flex gap-1 text-[11.5px] font-medium normal-case">
                {view.moreToday > 0 ? <button type="button" className="hover:text-foreground" onClick={() => props.onNextOpen(true)} data-testid="home-more-today">{view.moreToday} more today</button> : null}
                {view.moreToday > 0 && props.tomorrow ? <span aria-hidden>·</span> : null}
                {props.tomorrow ? <button type="button" className="hover:text-foreground" aria-expanded={props.tomorrowOpen} onClick={() => props.onTomorrowOpen(!props.tomorrowOpen)} data-testid="home-tomorrow">Tomorrow {props.tomorrow} ›</button> : null}
              </span>
            </div>
            {view.next.map((row, index) => (
              <div key={row.item.id} className="flex flex-col gap-2">
                {index === nowAt ? <NowLine now={now} timeZone={day.timeZone} /> : null}
                {renderCard(row)}
              </div>
            ))}
            {nowAt === view.next.length && view.next.length ? <NowLine now={now} timeZone={day.timeZone} /> : null}
            {view.tomorrow.length ? <div className={`${SECTION_LABEL} px-1 normal-case`}>Tomorrow</div> : null}
            {view.tomorrow.map(renderCard)}
          </div>
        ) : null}

        {view.inbox.length ? (
          <div className="flex flex-col gap-2.5">
            {view.next.length || view.moreToday || props.tomorrow ? (
              <div className={`${SECTION_LABEL} px-1`}>Inbox<span className="ml-auto text-[11.5px] font-medium normal-case">{view.inbox.length}</span></div>
            ) : null}
            {view.inbox.map(renderCard)}
          </div>
        ) : null}

        {empty ? <p className="px-3.5 py-10 text-center text-[13px] text-muted-foreground" data-testid="feed-empty">{props.query || filter ? "Nothing matches." : "Inbox clear."}</p> : null}

        {props.held.map((group) => {
          const groupBotId = group.items[0]?.botId ?? "";
          const botName = groupBotId ? props.botNames?.get(groupBotId) : undefined;
          return (
            <div key={`${groupBotId}:${group.publisher.type}:${group.publisher.id}`} className="mt-4 border-t border-border pt-2" data-testid="feed-held">
              <div className="flex items-center gap-2 px-1 py-1.5 text-[12.5px] text-muted-foreground">
                <Icon name="Pause" className="size-3.5" />
                <span><b className="font-medium text-foreground/80">{group.publisher.title}</b>{botName ? <span data-testid="feed-held-bot" className="ml-1.5 rounded bg-foreground/[0.06] px-1.5 py-0.5 text-[10.5px] font-normal text-muted-foreground">{botName}</span> : null} · {group.items.length} held</span>
                <button type="button" className="ml-auto hover:text-foreground" onClick={() => props.onHeldOpen(!props.heldOpen)}>{props.heldOpen ? "Hide" : "Show"}</button>
              </div>
              {props.heldOpen ? (
                <div className="mt-1.5 flex flex-col gap-2 opacity-65">
                  {group.items.map((item) => renderCard({ item, at: null, end: null, overdue: false, snoozed: false, toAnswer: false, filters: [] }))}
                </div>
              ) : null}
            </div>
          );
        })}

        {props.handledOpen ? (
          <ul className="mt-4 rounded-lg border border-border bg-card py-1" data-testid="home-handled-rows">
            {handled.map((row) => (
              <li key={row.id} data-row={row.id} tabIndex={-1} aria-current={selected === row.id ? "true" : undefined} onClick={() => props.onExpand(row.id)}
                className="flex cursor-pointer items-center gap-2.5 px-3.5 py-1.5 text-[12.5px] text-muted-foreground hover:bg-state-hover aria-[current=true]:bg-state-active">
                <Icon name={row.undone ? "RotateCcw" : "Check"} className="size-3 shrink-0" />
                <span className={`min-w-0 flex-1 truncate ${row.undone ? "line-through" : ""}`}>{row.text} <span className="text-muted-foreground/70">· {row.who}</span></span>
                <time className="text-[11.5px]">{clock(row.at, day.timeZone)}</time>
                {row.undone ? <span className="text-[11.5px]">Undone</span>
                  : row.undo ? <button type="button" className="text-primary hover:underline" onClick={(event) => { event.stopPropagation(); props.onUndo(row); }}>Undo</button>
                  : row.link ? <button type="button" className="text-primary hover:underline" onClick={(event) => { event.stopPropagation(); props.onOpenHandled(row); }}>{row.link.label}</button> : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      {handled.length ? (
        <button type="button" aria-expanded={props.handledOpen} onClick={() => props.onHandledOpen(!props.handledOpen)} data-testid="home-handled"
          className={`flex h-[40px] shrink-0 items-center gap-2 border-t border-border bg-muted/30 px-3.5 text-left text-[13px] text-muted-foreground hover:text-foreground ${detailOpen ? "" : "rounded-lg border"}`}>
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
    <div aria-hidden className="grid h-3 grid-cols-[44px_1fr] items-center gap-x-2 px-1" data-testid="home-now-line">
      <span className="text-center text-[10.5px] font-semibold text-success">{clock(now, timeZone)}</span>
      <i className="h-[1.5px] bg-success/75" />
    </div>
  );
}

function kindDot(row: FeedHomeRow): string {
  const { item } = row;
  if (row.overdue || item.priority === "high" || item.kind === "decision" || item.kind === "task") return "bg-amber-400";
  if (item.kind === "email") return "bg-blue-400";
  if (item.kind === "brief") return "bg-violet-400";
  if (item.kind === "event" || item.kind === "invite") return "bg-emerald-400";
  return "bg-muted-foreground/60";
}

function previewText(row: FeedHomeRow, day: { start: number; timeZone: string }): string {
  const { item } = row;
  if (item.kind === "brief") {
    const payload = item.payload as Partial<FeedBriefPayload>;
    if (typeof payload.lead === "string" && payload.lead.trim()) return payload.lead.trim();
    return item.summary?.trim() || itemLine(item);
  }
  if (item.kind === "event" || item.kind === "invite") return detail(row, day);
  if (row.at != null) return detail(row, day);
  if (item.kind === "email") {
    if (item.summary?.trim() && item.summary.trim() !== item.title.trim()) return item.summary.trim();
    const body = (item.payload as { body?: string }).body?.trim();
    return body || item.summary || "";
  }
  return item.summary?.trim() || itemLine(item);
}

function draftPreview(item: FeedItem): string | null {
  if (item.kind !== "email" && item.kind !== "waiting" && item.kind !== "github_pr") return null;
  const edited = typeof item.edits["draft.body"] === "string" ? item.edits["draft.body"] : undefined;
  const body = edited ?? (item.payload as { draft?: { body?: string } }).draft?.body;
  const trimmed = body?.trim();
  return trimmed ? trimmed : null;
}

function briefSections(item: FeedItem): { label: string; accent: FeedBriefAccent; count: number }[] {
  if (item.kind !== "brief") return [];
  const sections = (item.payload as Partial<FeedBriefPayload>).sections;
  if (!Array.isArray(sections)) return [];
  return sections.map((section) => ({
    label: section.label,
    accent: section.accent ?? "gray",
    count: Array.isArray(section.items) ? section.items.length : 0,
  }));
}

interface TriageCardProps {
  row: FeedHomeRow;
  day: { start: number; end: number; timeZone: string };
  now: number;
  selected: boolean;
  botName?: string | undefined;
  onExpand(id: string): void;
  onAct(item: FeedItem, action: FeedItemAction, edits: Edits, input: FeedActionInput | null): void;
  onSnooze(item: FeedItem, until: number): void;
  onPickTime(item: FeedItem): void;
  onOpen(href: string, title: string): void;
  controlRef?: { current: FeedCardControl | null } | undefined;
  snoozeOpen?: boolean | undefined;
  onSnoozeOpenChange?: ((open: boolean) => void) | undefined;
  moreOpen?: boolean | undefined;
  onMoreOpenChange?: ((open: boolean) => void) | undefined;
}

function TriageCard({
  row, day, now, selected, botName, onExpand, onAct, onSnooze, onPickTime, onOpen,
  controlRef, snoozeOpen, onSnoozeOpenChange, moreOpen, onMoreOpenChange,
}: TriageCardProps) {
  const { item } = row;
  const timed = row.at != null;
  const read = !item.unread;
  const who = sender(item);
  const note = marker(item);
  const inSoon = soon(row, now);
  const body = previewText(row, day);
  const draft = draftPreview(item);
  const sections = briefSections(item);
  const busy = !!item.working;
  const failed = item.outcome && !item.outcome.ok ? item.outcome.note ?? "It didn't work." : null;
  const primary = item.actions[0];
  const blocked = primaryBlocked(item, { ...defaultEdits(item), ...item.edits });
  const runnable = (action: FeedItemAction) => (action.type !== "agent" && action.type !== "script") || (!busy && (action !== primary || !blocked));

  const send = (action: FeedItemAction, input: FeedActionInput | null) => {
    const edits = { ...(action.id === primary?.id ? defaultEdits(item) : {}), ...item.edits };
    onAct(item, action, edits, input);
  };
  const steps = useFeedActions(item, {
    onAct: send,
    onOpen,
    onSnoozeMenu: () => onSnoozeOpenChange?.(true),
  });

  if (controlRef) {
    controlRef.current = {
      primary: () => { if (primary && runnable(primary)) steps.run(primary); },
      key: (letter) => {
        const action = actionForKey(item, letter);
        if (!action) return false;
        if (runnable(action)) steps.run(action);
        return true;
      },
    };
  }

  const timeLabel = timed
    ? (row.at! >= day.end || row.at! < day.start
      ? new Date(row.at!).toLocaleDateString("en-US", { weekday: "short", timeZone: day.timeZone })
      : clock(row.at!, day.timeZone))
    : ago(item.surfacedAt, now, day.start, day.timeZone);

  const showWho = who && who !== item.publisher.title;

  return (
    <article
      data-row={item.id}
      data-testid="feed-row"
      data-kind={item.kind}
      data-unread={item.unread ? "" : undefined}
      aria-current={selected ? "true" : undefined}
      tabIndex={-1}
      onClick={() => onExpand(item.id)}
      className="group relative flex cursor-pointer flex-col gap-2 rounded-xl border border-border bg-card px-4 py-3.5 text-left transition-colors hover:border-foreground/20 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none aria-[current=true]:border-primary/50 aria-[current=true]:ring-1 aria-[current=true]:ring-primary/20"
    >
      <div className="flex items-center justify-between gap-2 text-[11.5px] text-muted-foreground">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span aria-hidden className={`size-[7px] shrink-0 rounded-full ${kindDot(row)}`} />
          <strong className="truncate font-medium text-foreground/90">{item.publisher.title}</strong>
          {showWho ? <span className="truncate">· {who}</span> : null}
          {botName ? <span data-testid="triage-bot-badge" className="rounded bg-foreground/[0.06] px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground">{botName}</span> : null}
          {row.overdue ? <Pill tone="danger">Overdue</Pill> : null}
          {inSoon ? <Pill tone="success">{inSoon}</Pill> : null}
          {row.snoozed ? <Pill><Icon name="studio/moon" className="mr-0.5 size-2.5" />Snoozed</Pill> : null}
          {item.priority === "high" ? <Pill tone="high">High</Pill> : null}
          {note ? <Pill>{note}</Pill> : null}
        </div>
        <span className="shrink-0 tabular-nums">{timeLabel}</span>
      </div>

      <button
        type="button"
        data-testid="triage-title"
        onClick={(event) => { event.stopPropagation(); onExpand(item.id); }}
        className={`block w-full rounded-sm text-left text-[14px] leading-snug focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${read || row.snoozed ? "font-medium text-foreground/85" : "font-semibold text-foreground"}`}
      >
        {item.title}
      </button>

      {body && body !== item.title ? (
        <p data-testid="triage-body" className="line-clamp-3 text-[13px] leading-relaxed text-muted-foreground">
          {body}
        </p>
      ) : null}

      {draft ? (
        <div data-testid="triage-draft" className="line-clamp-2 rounded-md border-l-2 border-success bg-muted/40 px-2.5 py-1.5 text-[12px] leading-snug text-foreground/85">
          <strong className="font-medium text-foreground">Draft:</strong> {draft}
        </div>
      ) : null}

      {sections.length > 0 ? (
        <div data-testid="triage-brief-tags" className="flex flex-wrap gap-1.5">
          {sections.map((section, idx) => (
            <span key={idx} data-testid="triage-brief-tag" className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium ${BRIEF_TAG_TONES[section.accent] ?? BRIEF_TAG_TONES.gray}`}>
              {section.label} · {section.count}
            </span>
          ))}
        </div>
      ) : null}

      {failed ? <p role="alert" className="rounded-md bg-destructive/10 px-2.5 py-1.5 text-[12px] text-destructive">{failed}</p> : null}

      <div className="flex items-center justify-between gap-2 pt-0.5" data-testid="triage-actions" onClick={(event) => event.stopPropagation()}>
        <FeedActionBar
          item={item}
          run={steps.run}
          busy={busy}
          failed={!!failed}
          blocked={blocked}
          now={now}
          compact
          snoozeOpen={snoozeOpen}
          onSnoozeOpenChange={onSnoozeOpenChange}
          onSnooze={(until) => onSnooze(item, until)}
          onPickTime={() => onPickTime(item)}
          moreOpen={moreOpen}
          onMoreOpenChange={onMoreOpenChange}
        />
        {item.kind === "brief" ? (
          <span className="shrink-0 text-[11.5px] text-muted-foreground">{itemLine(item)}</span>
        ) : null}
      </div>

      {steps.ask ? (
        <div onClick={(event) => event.stopPropagation()}>
          <FeedAskPanel item={item} ask={steps.ask} onReason={steps.reason} onRecipients={steps.recipients} onConfirm={steps.confirm} onCancel={steps.cancel} />
        </div>
      ) : null}
    </article>
  );
}

function Pill({ tone, children }: { tone?: "high" | "danger" | "success"; children: ReactNode }) {
  const color = tone === "high"
    ? "bg-warning text-black/85"
    : tone === "danger"
      ? "bg-destructive/15 text-destructive"
      : tone === "success"
        ? "bg-success/15 text-success"
        : "bg-muted text-muted-foreground";
  return <span className={`inline-flex h-[18px] shrink-0 items-center whitespace-nowrap rounded-full px-1.5 text-[10.5px] font-medium ${color}`}>{children}</span>;
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded border border-border px-1 font-sans text-[10.5px] font-medium text-muted-foreground">{children}</kbd>;
}
