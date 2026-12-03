// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import type { FeedHomeRow, FeedItem } from "../contract";
import { EXAMPLES, feedItem } from "../test/items";
import { actionHint } from "./actions";
import { ago, changedSpan, detail, homeSections, initials, marker, navOrder, nowLineIndex, sender, soon } from "./home-format";
import { homeKey } from "./keys";
import { stripWindow } from "./MeetingBody";

const NOW = Date.UTC(2026, 11, 1, 13, 48);
const MIN = 60_000, HOUR = 60 * MIN;
const DAY_START = Date.UTC(2026, 11, 1);

const row = (id: string, overrides: Partial<FeedHomeRow> = {}, item: Partial<FeedItem> = {}): FeedHomeRow =>
  ({ item: feedItem("task", { id, ...item }), at: null, end: null, overdue: false, snoozed: false, toAnswer: false, filters: [], ...overrides });

describe("Home rows", () => {
  it("says in 12m inside 30 minutes and now while a meeting runs", () => {
    expect(soon(row("a", { at: NOW + 12 * MIN }), NOW)).toBe("in 12m");
    expect(soon(row("a", { at: NOW + 45 * MIN }), NOW)).toBeNull();
    expect(soon(row("a", { at: NOW - MIN, end: NOW + 30 * MIN }), NOW)).toBe("now");
    expect(soon(row("a", { at: NOW + 5 * MIN, overdue: true }), NOW)).toBeNull();
  });

  it("dates an Inbox row by minutes, today's time, then the day", () => {
    expect(ago(NOW - 20 * MIN, NOW, DAY_START, "UTC")).toBe("20m");
    expect(ago(Date.UTC(2026, 11, 1, 9, 12), NOW, DAY_START, "UTC")).toBe("9:12");
    expect(ago(Date.UTC(2026, 10, 30, 9), NOW, DAY_START, "UTC")).toBe("Mon");
    expect(ago(Date.UTC(2026, 10, 2), NOW, DAY_START, "UTC")).toBe("Nov 2");
  });

  it("says when an overdue row was due in the user's zone, not the machine's", () => {
    const tokyoStart = Date.UTC(2026, 10, 30, 15); // Dec 1, midnight in Tokyo
    const due = row("a", { at: Date.UTC(2026, 11, 1, 0, 30), overdue: true }, { publisher: { type: "thread", id: "thr_x", title: "Bills" } });
    expect(detail(due, { start: tokyoStart, timeZone: "Asia/Tokyo" })).toBe("Bills · was due at 9:30");
    expect(detail(due, { start: DAY_START, timeZone: "UTC" })).toBe("Bills · was due at 12:30");
  });

  it("names an email by its sender, with initials, and marks a drafted reply", () => {
    const mail = feedItem("email");
    expect(sender(mail)).toBe("Ines Varga");
    expect(initials("Ines Varga")).toBe("IV");
    expect(initials("bufo")).toBe("b");
    expect(marker(mail)).toBe("Reply drafted");
    expect(marker(feedItem("email", { working: { actionId: "send", at: 1 } }))).toBe("Working…");
  });

  it("puts the now-line before the first row that hasn't started, under the overdue ones", () => {
    expect(nowLineIndex([{ at: NOW - HOUR, overdue: true }, { at: NOW + HOUR, overdue: false }], NOW)).toBe(1);
    expect(nowLineIndex([{ at: NOW - HOUR, overdue: true }], NOW)).toBe(1);
  });
});

describe("Home's list", () => {
  const data = {
    next: ["a", "b", "c", "d", "e"].map((id, index) => row(id, { at: NOW + (index + 1) * HOUR, filters: index % 2 ? ["mail"] : [] })),
    later: [row("t", { at: DAY_START + 30 * HOUR }), row("w", { at: DAY_START + 100 * HOUR })],
    inbox: [row("m", { filters: ["mail"] }, { title: "Renewal questions" }), row("x")],
    day: { tomorrowEnd: DAY_START + 48 * HOUR },
  };

  it("caps Now & next at 4, opens tomorrow's rows, and filters and searches both groups", () => {
    const folded = homeSections(data, { filter: null, query: "", nextOpen: false, tomorrowOpen: false });
    expect(folded.next.map((each) => each.item.id)).toEqual(["a", "b", "c", "d"]);
    expect(folded.moreToday).toBe(1);
    expect(homeSections(data, { filter: null, query: "", nextOpen: true, tomorrowOpen: true }).tomorrow.map((each) => each.item.id)).toEqual(["t"]);
    expect(folded.tomorrowCount).toBe(1);
    expect(homeSections(data, { filter: "mail", query: "", nextOpen: false, tomorrowOpen: false }).tomorrowCount).toBe(0);
    const mail = homeSections(data, { filter: "mail", query: "", nextOpen: false, tomorrowOpen: false });
    expect([...mail.next, ...mail.inbox].map((each) => each.item.id)).toEqual(["b", "d", "m"]);
    expect(homeSections(data, { filter: null, query: "renewal", nextOpen: false, tomorrowOpen: false }).inbox.map((each) => each.item.id)).toEqual(["m"]);
  });

  it("moves through Now & next, the Inbox, then Handled", () => {
    const view = homeSections(data, { filter: null, query: "", nextOpen: false, tomorrowOpen: false });
    expect(navOrder(view, [{ id: "fh_1" }])).toEqual(["a", "b", "c", "d", "m", "x", "fh_1"]);
  });

  it("marks only what an edit changed", () => {
    expect(changedSpan("Hi Ines, yes.", "Hi Ines, yes. 15% off year two.")).toEqual({ head: "Hi Ines, yes.", changed: " 15% off year two.", tail: "" });
    expect(changedSpan("a b c", "a X c")).toEqual({ head: "a ", changed: "X", tail: " c" });
  });
});

describe("Home's keys", () => {
  const press = (key: string, extra: Partial<KeyboardEvent> = {}) => homeKey({ key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, target: document.body, isComposing: false, defaultPrevented: false, ...extra } as KeyboardEvent);
  it("maps Home's keys over the feed's, and leaves typing alone but for Esc and ⌘↵", () => {
    expect(press("Enter")).toBe("open");
    expect(press("Enter", { metaKey: true })).toBe("primary");
    expect(press("n")).toBe("nowNext");
    expect(press("t")).toBe("ask");
    expect(press(".")).toBe("more");
    expect(press("/")).toBe("search");
    expect(press("?")).toBe("help");
    expect(press("E", { shiftKey: true })).toBe("clearHandled");
    expect(press("e")).toEqual({ letter: "e" });
    expect(press("j")).toBe("next");
    expect(press("Escape")).toBe("escape");
    const input = document.createElement("input");
    expect(press("n", { target: input })).toBeNull();
    expect(press("Escape", { target: input })).toBe("escape");
  });

  it("shows each action's key on the pane's buttons", () => {
    const mail = feedItem("email", {}, { ...EXAMPLES.email, primary: undefined, secondary: undefined });
    const hints = Object.fromEntries(mail.actions.map((action, index) => [action.id, actionHint(mail, action, index)]));
    // With its draft, Send reply leads (⌘↵) and Archive is the finish (E).
    expect(hints).toMatchObject({ send: "⌘↵", archive: "E", snooze: "S", wont_do: "W" });
    // Without a draft, Archive leads and is the finish: its button shows ⌘↵ (E runs it too).
    const plain = feedItem("email", {}, { ...EXAMPLES.email, payload: { ...EXAMPLES.email.payload, draft: undefined }, primary: undefined, secondary: undefined });
    expect(Object.fromEntries(plain.actions.map((action, index) => [action.id, actionHint(plain, action, index)]))).toMatchObject({ archive: "⌘↵", draft: null, snooze: "S", wont_do: "W" });
  });
});

describe("the afternoon strip", () => {
  it("is noon to 6 PM, widened to hold the meeting and its clash", () => {
    expect(stripWindow({ start: DAY_START + 14 * HOUR, end: DAY_START + 15 * HOUR }, null, DAY_START)).toEqual({ from: DAY_START + 12 * HOUR, to: DAY_START + 18 * HOUR });
    expect(stripWindow({ start: DAY_START + 9 * HOUR, end: DAY_START + 10 * HOUR }, { start: DAY_START + 17 * HOUR, end: DAY_START + 19 * HOUR }, DAY_START)).toEqual({ from: DAY_START + 8 * HOUR, to: DAY_START + 20 * HOUR });
  });
});
