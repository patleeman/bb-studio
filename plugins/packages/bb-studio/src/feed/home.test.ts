import { describe, expect, it } from "vitest";
import { NEEDS_YOU_PUBLISHER } from "../needs-you/publisher";
import type { FeedItem } from "./contract";
import { anchorOf, filterId, filtersOf, headsUp, homeDay, homeView, mergeFilters, NEEDS_YOU_PUBLISHER_ID, type FilterDeclaration, type HomeDay } from "./home";
import { feedItem } from "./test/items";

const ZONE = "America/New_York";
// Wednesday, Dec 2 2026, 1:48 PM in New York.
const NOW = Date.UTC(2026, 11, 2, 18, 48);
const MIN = 60_000;
const HOUR = 60 * MIN;
const day: HomeDay = homeDay(NOW, ZONE);

const email = (overrides: Partial<FeedItem> = {}) => feedItem("email", { id: `fd_mail_${overrides.key ?? "1"}`, ...overrides });
const task = (due: number | undefined, overrides: Partial<FeedItem> = {}) => {
  const base = feedItem("task", {}, { kind: "task", title: "Forward the tax voucher", summary: "Due", payload: { text: "Forward the tax voucher", ...(due != null ? { due } : {}) }, actions: ["complete"] });
  return { ...base, anchor: anchorOf(base, null), ...overrides };
};
const meeting = (start: number, end: number, overrides: Partial<FeedItem> = {}) => {
  const base = feedItem("event", {}, { kind: "event", title: "Design sync", summary: "Zoom", payload: { title: "Design sync", start, end } });
  return { ...base, anchor: anchorOf(base, null), ...overrides };
};
const view = (items: FeedItem[], extra: { snoozed?: FeedItem[]; filters?: FilterDeclaration[] } = {}) =>
  homeView({ items, snoozed: extra.snoozed ?? [], handled: [], filters: extra.filters ?? [], now: NOW, day });

describe("homeDay", () => {
  it("is the user's calendar day, not the server's", () => {
    expect(day.start).toBe(Date.UTC(2026, 11, 2, 5, 0));
    expect(day.end).toBe(Date.UTC(2026, 11, 3, 5, 0));
    expect(day.tomorrowEnd).toBe(Date.UTC(2026, 11, 4, 5, 0));
    expect(homeDay(NOW, "Asia/Tokyo").start).toBe(Date.UTC(2026, 11, 2, 15, 0));
  });

  it("has 23 hours on the day the clocks spring forward", () => {
    const spring = homeDay(Date.UTC(2026, 2, 8, 12, 0), ZONE);
    expect(spring.end - spring.start).toBe(23 * HOUR);
  });

  it("starts at 01:00 where the clocks spring forward at midnight (America/Santiago)", () => {
    // Sept 6 2026: 00:00 doesn't exist in Santiago; the day starts at 01:00 (-03), 04:00 UTC.
    const spring = homeDay(Date.UTC(2026, 8, 6, 15, 0), "America/Santiago");
    expect(spring.start).toBe(Date.UTC(2026, 8, 6, 4, 0));
    expect(spring.end).toBe(Date.UTC(2026, 8, 7, 3, 0));
    const before = homeDay(Date.UTC(2026, 8, 5, 15, 0), "America/Santiago");
    expect(before.end).toBe(spring.start);
    // Falling back at midnight (Apr 5): Apr 4's last hour repeats, and Apr 5 starts after it.
    expect(homeDay(Date.UTC(2026, 3, 5, 15, 0), "America/Santiago").start).toBe(Date.UTC(2026, 3, 5, 4, 0));
  });
});

describe("anchorOf", () => {
  it("takes the publisher's anchor, else the kind's", () => {
    expect(anchorOf(meeting(NOW + HOUR, NOW + 2 * HOUR), null)).toEqual({ type: "start", at: NOW + HOUR, end: NOW + 2 * HOUR });
    expect(anchorOf(task(NOW), null)).toEqual({ type: "due", at: NOW });
    expect(anchorOf(task(undefined), null)).toBeNull();
    expect(anchorOf(email(), null)).toBeNull();
    expect(anchorOf(feedItem("decision"), null)).toBeNull();
    expect(anchorOf(email(), { type: "remind", at: NOW })).toEqual({ type: "remind", at: NOW });
  });
});

describe("homeView", () => {
  it("puts today's timed items in Now & next, overdue first, and the rest in the Inbox", () => {
    const overdue = task(NOW - 20 * HOUR, { id: "fd_overdue" });
    const sync = meeting(NOW + 12 * MIN, NOW + 42 * MIN, { id: "fd_sync" });
    const later = task(NOW + 3 * HOUR, { id: "fd_later" });
    const tomorrow = meeting(day.end + 10 * HOUR, day.end + 11 * HOUR, { id: "fd_tomorrow" });
    const nextWeek = task(day.end + 6 * 24 * HOUR, { id: "fd_week" });
    const mail = email();
    const home = view([sync, mail, tomorrow, later, overdue, nextWeek]);
    expect(home.next.map((row) => row.item.id)).toEqual(["fd_overdue", "fd_sync", "fd_later"]);
    expect(home.next[0]).toMatchObject({ overdue: true, at: NOW - 20 * HOUR });
    expect(home.next[1]).toMatchObject({ overdue: false, end: NOW + 42 * MIN });
    expect(home.later.map((row) => row.item.id)).toEqual(["fd_tomorrow", "fd_week"]);
    expect(home.tomorrow).toBe(1);
    expect(home.inbox.map((row) => row.item.id)).toEqual([mail.id]);
  });

  it("never makes a meeting overdue: it stays while it runs and leaves when it ends", () => {
    const running = meeting(NOW - 10 * MIN, NOW + 20 * MIN, { id: "fd_running" });
    const over = meeting(NOW - 2 * HOUR, NOW - HOUR, { id: "fd_over" });
    const home = view([running, over]);
    expect(home.next.map((row) => row.item.id)).toEqual(["fd_running"]);
    expect(home.next[0]!.overdue).toBe(false);
    expect(home.inbox).toEqual([]);
  });

  it("puts an unanswered invite under today to answer, whatever its day; an answered one by its time", () => {
    const base = feedItem("invite");
    const open = { ...base, id: "fd_invite", anchor: anchorOf(base, null) };
    const answered = { ...open, id: "fd_answered", payload: { ...open.payload, response: "accepted" } };
    const home = view([open, answered]);
    expect(home.next.map((row) => row.item.id)).toEqual(["fd_invite"]);
    expect(home.next[0]).toMatchObject({ toAnswer: true });
    expect(home.later.map((row) => row.item.id)).toEqual(["fd_answered"]);
  });

  it("shows a snoozed item dimmed at its wake time: today in Now & next, later under Tomorrow", () => {
    const today = email({ id: "fd_today", state: "snoozed", snoozeUntil: NOW + 2 * HOUR });
    const monday = email({ id: "fd_monday", state: "snoozed", snoozeUntil: day.end + 3 * 24 * HOUR });
    const home = view([], { snoozed: [today, monday] });
    expect(home.next).toMatchObject([{ item: { id: "fd_today" }, snoozed: true, at: NOW + 2 * HOUR }]);
    expect(home.later).toMatchObject([{ item: { id: "fd_monday" }, snoozed: true }]);
    expect(home.tomorrow).toBe(0);
  });

  it("orders the Inbox: Needs you first, then priority, then newest", () => {
    const needs = { ...feedItem("task"), id: "fd_needs", anchor: null, publisher: { type: "plugin" as const, id: NEEDS_YOU_PUBLISHER_ID, title: "Needs you" }, surfacedAt: NOW - 5 * HOUR };
    const high = email({ id: "fd_high", key: "h", priority: "high", surfacedAt: NOW - 4 * HOUR });
    const old = email({ id: "fd_old", key: "o", surfacedAt: NOW - 3 * HOUR });
    const woken = email({ id: "fd_woken", key: "w", surfacedAt: NOW - MIN });
    const home = view([old, woken, high, needs]);
    expect(home.inbox.map((row) => row.item.id)).toEqual(["fd_needs", "fd_high", "fd_woken", "fd_old"]);
    expect(home.inbox[0]!.needsYou).toBe(true);
    expect(home.needsYou).toBe(1);
    expect(NEEDS_YOU_PUBLISHER_ID).toBe(NEEDS_YOU_PUBLISHER);
  });

  it("turns an older digest item into Handled rows (today's), never an Inbox row", () => {
    const digest = feedItem("digest", { id: "fd_digest", createdAt: NOW - HOUR, payload: { entries: [{ id: "e1", text: "Archived 12 newsletters", undoable: true, at: NOW - HOUR }, { id: "e2", text: "Paid the water bill", at: day.start - HOUR }] } });
    const home = view([digest]);
    expect(home.inbox).toEqual([]);
    expect(home.handled).toMatchObject([{ id: "fd_digest#e1", text: "Archived 12 newsletters", undo: true, who: "Inbox sweep" }]);
  });
});

describe("filters", () => {
  const mail: FilterDeclaration = { publisher: { type: "plugin", id: "studio-signals" }, spec: { id: "mail", name: "Email", icon: "Mail", match: { kind: "email" } }, scopePrefix: "signals:fastmail:" };
  const threadMail: FilterDeclaration = { publisher: { type: "thread", id: "thr_sweep" }, spec: { id: "inbox", name: "email ", match: {} }, scopePrefix: null };
  const jobs: FilterDeclaration = { publisher: { type: "runner", id: "run_jobs" }, spec: { id: "jobs", name: "Job search", match: { tag: "job" } }, scopePrefix: null };

  it("merges filters with the same name into one chip", () => {
    const merged = mergeFilters([mail, threadMail, jobs]);
    expect(merged.map((filter) => [filter.id, filter.name, filter.icon, filter.declarations.length])).toEqual([["email", "Email", "Mail", 2], ["job-search", "Job search", null, 1]]);
    expect(filterId("  Job   Search! ")).toBe("job-search");
  });

  it("matches the declaring publisher's items only, inside its scope, by kind, tag, key prefix or the item's own filter ids", () => {
    const merged = mergeFilters([mail, threadMail, jobs]);
    const signalsMail = email({ publisher: { type: "plugin", id: "studio-signals", title: "Signals" }, key: "signals:fastmail:1" });
    const otherSource = email({ publisher: { type: "plugin", id: "studio-signals", title: "Signals" }, key: "signals:calendar:1" });
    const sweep = feedItem("decision");
    const job = { ...feedItem("text"), publisher: { type: "runner" as const, id: "run_jobs", title: "Job search" }, tags: ["job"] };
    const untagged = { ...job, tags: [] };
    const named = { ...untagged, filters: ["jobs"] };
    expect(filtersOf(signalsMail, merged)).toEqual(["email"]);
    expect(filtersOf(otherSource, merged)).toEqual([]);
    expect(filtersOf(sweep, merged)).toEqual(["email"]);
    expect(filtersOf(job, merged)).toEqual(["job-search"]);
    expect(filtersOf(untagged, merged)).toEqual([]);
    expect(filtersOf(named, merged)).toEqual(["job-search"]);
  });

  it("filter chips count rows in both groups and leave out empty ones", () => {
    const calendar: FilterDeclaration = { publisher: { type: "thread", id: "thr_sweep" }, spec: { id: "cal", name: "Calendar", match: { kind: "event" } }, scopePrefix: null };
    const home = view([meeting(NOW + HOUR, NOW + 2 * HOUR), email()], { filters: [calendar, jobs] });
    expect(home.filters).toEqual([{ id: "calendar", name: "Calendar", icon: null, count: 1 }]);
    expect(home.next[0]!.filters).toEqual(["calendar"]);
  });
});

describe("headsUp", () => {
  it("names what is due within the hour, else what is overdue, and counts what needs you; null hides the line", () => {
    const soon = view([meeting(NOW + 12 * MIN, NOW + HOUR)]);
    expect(headsUp(soon, NOW)?.next?.item.title).toBe("Design sync");
    expect(headsUp(view([meeting(NOW + 3 * HOUR, NOW + 4 * HOUR)]), NOW)).toBeNull();
    const needs = { ...feedItem("task"), anchor: null, publisher: { type: "plugin" as const, id: NEEDS_YOU_PUBLISHER_ID, title: "Needs you" } };
    expect(headsUp(view([needs]), NOW)).toEqual({ next: null, needsYou: 1 });
    expect(headsUp(view([task(NOW - HOUR)]), NOW)?.next?.overdue).toBe(true);
    // Something coming up within the hour comes before what's overdue.
    expect(headsUp(view([task(NOW - 26 * HOUR), meeting(NOW + 12 * MIN, NOW + HOUR)]), NOW)?.next?.item.title).toBe("Design sync");
  });
});
