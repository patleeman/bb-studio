// What Home's rows say: the left column's time or avatar, the two lines,
// the right side, and the markers. Pure, so the list and its tests share it.
import type { FeedHomeRow, FeedItem } from "../contract";
import { briefLine, type FeedBriefPayload } from "../brief";

const MIN = 60_000;

/** "2:00", "11:30": the time without AM/PM, as the left column shows it. */
export function clock(at: number, timeZone?: string): string {
  return new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", ...(timeZone ? { timeZone } : {}) }).replace(/\s?[AP]M$/i, "");
}

/** "in 12m" inside 30 minutes, "now" while it runs; null otherwise. */
export function soon(row: Pick<FeedHomeRow, "at" | "end" | "overdue" | "snoozed">, now: number): string | null {
  if (row.at == null || row.overdue || row.snoozed) return null;
  if (row.at <= now) return row.end != null && row.end > now ? "now" : null;
  const minutes = Math.ceil((row.at - now) / MIN);
  return minutes <= 30 ? `in ${minutes}m` : null;
}

/** "Wednesday, Dec 2". */
export function dayTitle(at: number, timeZone?: string): string {
  return new Date(at).toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric", ...(timeZone ? { timeZone } : {}) });
}

/** "1:48 PM". */
export function timeOfDay(at: number, timeZone?: string): string {
  return new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", ...(timeZone ? { timeZone } : {}) });
}

/** An Inbox row's right side: "20m", "3h" today within hours, "9:12" earlier today, else "Mon" or "Nov 28". */
export function ago(at: number, now: number, dayStart: number, timeZone?: string): string {
  const minutes = Math.max(0, Math.floor((now - at) / MIN));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (at >= dayStart) return clock(at, timeZone);
  const days = (dayStart - at) / (24 * 60 * MIN);
  return new Date(at).toLocaleDateString("en-US", days < 6 ? { weekday: "short", ...(timeZone ? { timeZone } : {}) } : { month: "short", day: "numeric", ...(timeZone ? { timeZone } : {}) });
}

/** Who an Inbox row is from: an email's sender, a waiting item's person, else the publisher. */
export function sender(item: FeedItem): string {
  const payload = item.payload as { from?: { name?: string }; who?: { name?: string } };
  if (item.kind === "email" && payload.from?.name) return payload.from.name;
  if (item.kind === "waiting" && payload.who?.name) return payload.who.name;
  return item.publisher.title;
}

/** An item's quiet line after its title: a brief's "8 items across 3 sections" (never its Markdown), else the summary. */
export function itemLine(item: Pick<FeedItem, "kind" | "payload" | "summary">): string {
  if (item.kind === "brief" && Array.isArray((item.payload as Partial<FeedBriefPayload>).sections)) return briefLine(item.payload as FeedBriefPayload);
  return item.summary;
}

/** Up to two initials: "Ines Varga" → "IV", "bufo" → "b". */
export function initials(name: string): string {
  const words = name.split(/[\s·]+/).filter((word) => /[A-Za-z0-9]/.test(word));
  if (words.length === 1) return words[0]![0]!;
  return words.slice(0, 2).map((word) => word[0]!.toUpperCase()).join("");
}

const AVATAR_HUES = [262, 36, 160, 222, 12, 300, 190, 95];

/** A steady soft color for a name. */
export function avatarHue(name: string): number {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return AVATAR_HUES[Math.abs(hash) % AVATAR_HUES.length]!;
}

/** A timed row's second line: where and with whom for a meeting, the publisher's reason for the rest. */
export function detail(row: FeedHomeRow, day: { start: number; timeZone: string }): string {
  const { item } = row;
  const payload = item.payload as { location?: string; attendees?: { name: string }[]; conflict?: { title: string } };
  if (row.toAnswer) return [`To answer`, payload.conflict ? `clashes with ${payload.conflict.title}` : null].filter(Boolean).join(" · ");
  if (row.snoozed) return "Back from snooze";
  if (item.kind === "event" || item.kind === "invite") {
    const people = payload.attendees?.map((person) => person.name.split(" ")[0]).slice(0, 3).join(", ");
    const parts = [payload.location, people].filter(Boolean);
    if (parts.length) return parts.join(" · ");
  }
  if (row.overdue && row.at != null) {
    const days = Math.ceil((day.start - row.at) / (24 * 60 * MIN));
    const when = row.at >= day.start ? `was due at ${clock(row.at, day.timeZone)}` : days <= 1 ? "was due yesterday" : `was due ${days} days ago`;
    return `${item.publisher.title} · ${when}`;
  }
  return item.kind === "brief" ? itemLine(item) : item.reason ?? item.summary;
}

/** The neutral marker on a row: what state it's in ("Reply drafted", "Working…"). */
export function marker(item: FeedItem): string | null {
  if (item.working) return "Working…";
  if (item.outcome && !item.outcome.ok) return "Didn't go through";
  const draft = (item.payload as { draft?: { body?: string } }).draft?.body?.trim();
  if (draft && (item.kind === "email" || item.kind === "waiting" || item.kind === "github_pr")) return item.kind === "waiting" ? "Nudge drafted" : "Reply drafted";
  return null;
}

/** Where the now-line goes among today's timed rows: before the first that hasn't started (overdue rows sit above it). */
export function nowLineIndex(rows: readonly Pick<FeedHomeRow, "at" | "overdue">[], now: number): number {
  const index = rows.findIndex((row) => !row.overdue && row.at != null && row.at > now);
  return index < 0 ? rows.length : index;
}

/** Now & next shows this many rows before "N more today". */
export const NEXT_CAP = 4;

export interface HomeListView {
  /** Today's timed rows shown (the first four unless opened). */
  next: FeedHomeRow[];
  /** Today's rows past the cap, while folded. */
  moreToday: number;
  /** Tomorrow's rows, when "Tomorrow N ›" is open. */
  tomorrow: FeedHomeRow[];
  /** How many rows tomorrow holds under the chip and search ("Tomorrow N ›"). */
  tomorrowCount: number;
  inbox: FeedHomeRow[];
}

export interface HomeListInput {
  next: readonly FeedHomeRow[];
  later: readonly FeedHomeRow[];
  inbox: readonly FeedHomeRow[];
  day: { tomorrowEnd: number };
}

/** Whether a row matches what was typed after /: its title, summary, sender or publisher. */
export function matchesQuery(row: FeedHomeRow, query: string): boolean {
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const { item } = row;
  const haystack = [item.title, item.summary, item.reason ?? "", sender(item), item.publisher.title].join(" ").toLocaleLowerCase();
  return words.every((word) => haystack.includes(word));
}

/** What the list shows under a chip (null: All) and a search: both groups filter alike. */
export function homeSections(data: HomeListInput, options: { filter: string | null; query: string; nextOpen: boolean; tomorrowOpen: boolean }): HomeListView {
  const keep = (row: FeedHomeRow) => (!options.filter || row.filters.includes(options.filter)) && matchesQuery(row, options.query);
  const today = data.next.filter(keep);
  const next = options.nextOpen ? today : today.slice(0, NEXT_CAP);
  const tomorrowRows = data.later.filter((row) => row.at != null && row.at < data.day.tomorrowEnd).filter(keep);
  return { next, moreToday: today.length - next.length, tomorrow: options.tomorrowOpen ? tomorrowRows : [], tomorrowCount: tomorrowRows.length, inbox: data.inbox.filter(keep) };
}

/** J/K's order: Now & next, then the Inbox, then Handled when it's open. */
export function navOrder(view: HomeListView, handled: readonly { id: string }[] = []): string[] {
  return [...view.next, ...view.tomorrow, ...view.inbox].map((row) => row.item.id).concat(handled.map((row) => row.id));
}


/** An edit as the text around it and what changed: the common start and end stay plain, the middle is marked. */
export function changedSpan(before: string, after: string): { head: string; changed: string; tail: string } {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  return { head: after.slice(0, start), changed: after.slice(start, after.length - end), tail: after.slice(after.length - end) };
}
