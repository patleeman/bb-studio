// Home's one list (the approved V1, round 13): which group each open item
// goes in, in what order, the filter chips, and the Handled for you rows.
// Pure: the server builds feed.home from it, and the desktop and the phone
// draw what it answers.
//
// The time-anchor rule:
// - Now & next: items anchored to today, overdue items, unanswered invites
//   (to answer, under today), and snoozed items at their wake time.
// - A meeting never goes overdue: it leaves when it ends (its default expiry).
// - Items anchored after today wait under "Tomorrow N ›" (`later`).
// - The Inbox: everything else, Needs you first, then priority, then newest.
// - Handled for you: the publishers' handled entries and the older digest
//   items' entries, for today only.
import type { FeedAnchor, FeedFilterSpec, FeedItem, FeedPublisher } from "./contract";

/** Studio's Needs you publisher (src/needs-you/publisher.ts): its items carry the Needs you marker. */
export const NEEDS_YOU_PUBLISHER_ID = "studio-needs-you";

export const isNeedsYou = (item: Pick<FeedItem, "publisher">) => item.publisher.type === "plugin" && item.publisher.id === NEEDS_YOU_PUBLISHER_ID;

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** The item's anchor: the publisher's, else the kind's (an event's or invite's start, a task's due); null: no time. */
export function anchorOf(item: Pick<FeedItem, "kind" | "payload">, given: FeedAnchor | null | undefined): FeedAnchor | null {
  if (given) return given;
  const payload = item.payload as Record<string, unknown>;
  if (item.kind === "event" || item.kind === "invite") {
    const start = num(payload.start);
    const end = num(payload.end);
    return start == null ? null : { type: "start", at: start, ...(end != null ? { end } : {}) };
  }
  if (item.kind === "task") {
    const due = num(payload.due);
    return due == null ? null : { type: "due", at: due };
  }
  return null;
}

/** When a start anchor ends (a meeting leaves the list then): its end, else its start. Null for due and remind. */
export const anchorEnd = (anchor: FeedAnchor | null) => (anchor?.type === "start" ? anchor.end ?? anchor.at : null);

// Days on the user's clock ---------------------------------------------------------

/** The time zone to use: the client's when it is a real one, else this process's. */
export function zoneOrLocal(timeZone: string | null | undefined): string {
  if (timeZone) {
    try { new Intl.DateTimeFormat("en-US", { timeZone }); return timeZone; } catch { /* unknown zone */ }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function wallClock(at: number, timeZone: string) {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    formatters.set(timeZone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(at).map((part) => [part.type, part.value]));
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour), minute: Number(parts.minute), second: Number(parts.second) };
}

/** How far the zone's wall clock is ahead of UTC at `at`, in ms. */
function offset(at: number, timeZone: string): number {
  const wall = wallClock(at, timeZone);
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) - Math.floor(at / 1000) * 1000;
}

/** Midnight of a calendar day in the zone (a day may overflow: Date.UTC carries it). */
function midnight(year: number, month: number, day: number, timeZone: string): number {
  const guess = Date.UTC(year, month - 1, day);
  const first = guess - offset(guess, timeZone);
  // Again from the first answer, for a day whose offset differs from the guess's (DST).
  return guess - offset(first, timeZone);
}

export interface HomeDay {
  /** Today's midnight, tomorrow's, and the day after's (ms), on the user's clock. */
  start: number;
  end: number;
  tomorrowEnd: number;
  timeZone: string;
}

export function homeDay(now: number, timeZone: string): HomeDay {
  const { year, month, day } = wallClock(now, timeZone);
  return { start: midnight(year, month, day, timeZone), end: midnight(year, month, day + 1, timeZone), tomorrowEnd: midnight(year, month, day + 2, timeZone), timeZone };
}

// Filters ---------------------------------------------------------------------------

/** A publisher's declared filter, as the store keeps it. `keyPrefix` binds it to part of the publisher's keys (a Signals source's). */
export interface FilterDeclaration {
  publisher: Pick<FeedPublisher, "type" | "id">;
  spec: FeedFilterSpec;
  /** Studio's own scope for it (a Signals source's key prefix); the publisher's own match comes on top. */
  scopePrefix: string | null;
}

/** One chip: every declared filter with this name, from any publisher. */
export interface HomeFilter { id: string; name: string; icon: string | null; declarations: FilterDeclaration[] }

/** A chip's id: its name, lowercased, words joined by "-". Filters whose names give the same id are one chip. */
export const filterId = (name: string) => name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "filter";

/** Merges declarations by name, in the order they were first declared. */
export function mergeFilters(declarations: FilterDeclaration[]): HomeFilter[] {
  const byId = new Map<string, HomeFilter>();
  for (const declaration of declarations) {
    const id = filterId(declaration.spec.name);
    const merged = byId.get(id) ?? { id, name: declaration.spec.name, icon: declaration.spec.icon ?? null, declarations: [] };
    merged.icon ??= declaration.spec.icon ?? null;
    merged.declarations.push(declaration);
    byId.set(id, merged);
  }
  return [...byId.values()];
}

const samePublisher = (a: Pick<FeedPublisher, "type" | "id">, b: Pick<FeedPublisher, "type" | "id">) => a.type === b.type && a.id === b.id;

/** Whether one declaration takes the item: the publisher's, inside its scope, and its match (or the item named the filter). */
export function declarationMatches(declaration: FilterDeclaration, item: Pick<FeedItem, "publisher" | "kind" | "key" | "tags" | "filters">): boolean {
  if (!samePublisher(declaration.publisher, item.publisher)) return false;
  if (declaration.scopePrefix && !item.key.startsWith(declaration.scopePrefix)) return false;
  if (item.filters.includes(declaration.spec.id)) return true;
  const { kind, tag, keyPrefix } = declaration.spec.match;
  return (!kind || item.kind === kind) && (!tag || item.tags.includes(tag)) && (!keyPrefix || item.key.startsWith(keyPrefix));
}

/** The chips an item is in. */
export const filtersOf = (item: Pick<FeedItem, "publisher" | "kind" | "key" | "tags" | "filters">, filters: HomeFilter[]) =>
  filters.filter((filter) => filter.declarations.some((declaration) => declarationMatches(declaration, item))).map((filter) => filter.id);

// The list --------------------------------------------------------------------------

/** One row of Home's list; both groups share the shape. */
export interface HomeRow {
  item: FeedItem;
  /** The time the left column shows (the anchor, or a snoozed item's wake time); null in the Inbox. */
  at: number | null;
  /** A meeting's end. */
  end: number | null;
  /** Past its due or remind time: red Overdue. */
  overdue: boolean;
  /** Snoozed: dimmed at its wake time, with a moon. */
  snoozed: boolean;
  /** An invite waiting for an answer, shown under today whatever its day. */
  toAnswer: boolean;
  needsYou: boolean;
  /** The chips it is in. */
  filters: string[];
}

/** One Handled for you row. */
export interface HandledRow {
  /** fh_…: a publisher's entry; fd_…#<entry>: an older digest item's entry. */
  id: string;
  text: string;
  who: string;
  at: number;
  undo: boolean;
  link: { label: string; href: string } | null;
  undone: boolean;
  publisher: FeedPublisher;
}

export interface HomeInput {
  /** Open items (state new), held publishers' left out. */
  items: FeedItem[];
  snoozed: FeedItem[];
  handled: HandledRow[];
  filters: FilterDeclaration[];
  now: number;
  day: HomeDay;
}

export interface HomeView {
  /** Today's rows: overdue first, then by time. The client shows 4, then "N more today". */
  next: HomeRow[];
  /** After today, by time: "Tomorrow N ›" (`tomorrow` of them are tomorrow). */
  later: HomeRow[];
  tomorrow: number;
  inbox: HomeRow[];
  handled: HandledRow[];
  /** The chips with something in them, most first; All is the client's. */
  filters: { id: string; name: string; icon: string | null; count: number }[];
  /** Needs you items in either group (the pill, the badge). */
  needsYou: number;
}

const PRIORITY = { high: 0, normal: 1, low: 2 } as const;

const unanswered = (item: FeedItem) => item.kind === "invite" && ((item.payload as { response?: unknown }).response ?? "none") === "none";

/** The digest kind's entries as Handled rows (the older way to say what was handled). */
export function digestRows(item: FeedItem): HandledRow[] {
  const entries = (item.payload as { entries?: { id: string; text: string; at?: number; undoable?: boolean }[] }).entries ?? [];
  const canUndo = item.actions.some((action) => action.id === "undo");
  return entries.map((entry) => ({
    id: `${item.id}#${entry.id}`, text: entry.text, who: item.publisher.title, at: entry.at ?? item.createdAt,
    undo: !!entry.undoable && canUndo, link: null, undone: false, publisher: item.publisher,
  }));
}

export function homeView(input: HomeInput): HomeView {
  const { now, day } = input;
  const merged = mergeFilters(input.filters);
  const next: HomeRow[] = [];
  const later: HomeRow[] = [];
  const inbox: HomeRow[] = [];
  const handled = [...input.handled];
  const row = (item: FeedItem, extra: Partial<HomeRow>): HomeRow => ({
    item, at: null, end: null, overdue: false, snoozed: false, toAnswer: false, needsYou: isNeedsYou(item), filters: filtersOf(item, merged), ...extra,
  });

  for (const item of input.items) {
    if (item.kind === "digest") { handled.push(...digestRows(item).filter((entry) => entry.at >= day.start)); continue; }
    const anchor = item.anchor;
    if (unanswered(item) && anchor) { next.push(row(item, { at: anchor.at, end: anchorEnd(anchor), toAnswer: true })); continue; }
    if (!anchor) { inbox.push(row(item, {})); continue; }
    if (anchor.type === "start") {
      const end = anchorEnd(anchor)!;
      // Over: it leaves the list (its default expiry closes it at the next sweep).
      if (end <= now) continue;
      (anchor.at < day.end ? next : later).push(row(item, { at: anchor.at, end }));
      continue;
    }
    if (anchor.at < now) next.push(row(item, { at: anchor.at, overdue: true }));
    else (anchor.at < day.end ? next : later).push(row(item, { at: anchor.at }));
  }
  for (const item of input.snoozed) {
    if (item.snoozeUntil == null) continue;
    (item.snoozeUntil < day.end ? next : later).push(row(item, { at: item.snoozeUntil, snoozed: true }));
  }

  const byTime = (a: HomeRow, b: HomeRow) => (a.at ?? 0) - (b.at ?? 0);
  next.sort((a, b) => Number(b.overdue) - Number(a.overdue) || byTime(a, b));
  later.sort(byTime);
  inbox.sort((a, b) => Number(b.needsYou) - Number(a.needsYou) || PRIORITY[a.item.priority] - PRIORITY[b.item.priority] || b.item.surfacedAt - a.item.surfacedAt);
  handled.sort((a, b) => b.at - a.at);

  const listed = [...next, ...later, ...inbox];
  const filters = merged
    .map((filter) => ({ id: filter.id, name: filter.name, icon: filter.icon, count: listed.filter((each) => each.filters.includes(filter.id)).length }))
    .filter((filter) => filter.count > 0)
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return {
    next, later, inbox, handled, filters,
    tomorrow: later.filter((each) => (each.at ?? 0) < day.tomorrowEnd).length,
    needsYou: listed.filter((each) => each.needsYou && !each.snoozed).length,
  };
}

/**
 * The title-bar line outside Home: the next timed row due within the hour
 * (or overdue), and how many need you. Null hides the line.
 */
export function headsUp(view: Pick<HomeView, "next" | "needsYou">, now: number, withinMs = 60 * 60_000): { next: HomeRow | null; needsYou: number } | null {
  const next = view.next.find((each) => !each.snoozed && !each.toAnswer && each.at != null && (each.overdue || each.at - now <= withinMs) && (each.end == null || each.end > now)) ?? null;
  return next || view.needsYou ? { next, needsYou: view.needsYou } : null;
}
