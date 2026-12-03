// Unit tests for meeting cards (lib/meetings.mjs) and their rules: node --test test/
import assert from "node:assert/strict";
import { test } from "node:test";
import { dayStart, instanceKey, meetingCards, meetingId, meetingRun, meetingWindow, missingChange, planMeetings, REPRINT_MS, windowInstances } from "../lib/meetings.mjs";
import { decide, decideCalendar, decideCalendarSync, meetingCard } from "../lib/rules.mjs";
import { placeHash, shortHash } from "../lib/util.mjs";
import { expandIcs, ics } from "./mock-fastmail.mjs";

const ME = "user@example.test";
const me = new Set([ME]);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NY = "America/New_York";
// Wed 2 Dec 2026, 10:00 in New York (15:00 UTC).
const NOW = Date.UTC(2026, 11, 2, 15, 0, 0);
const LINK = "https://meet.google.com/aaa-bbbb-ccc";
const org = { name: "Org", address: "org@example.test" };

// ---- The window, on the user's clock

test("meetingWindow: from now through the end of tomorrow on the user's clock; meetingWindowDays 1 is today only", () => {
  assert.deepEqual(meetingWindow(NOW, NY), { start: NOW, end: Date.UTC(2026, 11, 4, 5, 0), days: 2 });
  assert.equal(meetingWindow(NOW, NY, 1).end, Date.UTC(2026, 11, 3, 5, 0));
  assert.equal(meetingWindow(NOW, NY, 7).end, Date.UTC(2026, 11, 9, 5, 0));
  // Late in the evening it is still today: 23:30 in New York is 04:30 UTC the next day.
  const late = Date.UTC(2026, 11, 3, 4, 30);
  assert.equal(meetingWindow(late, NY).end, Date.UTC(2026, 11, 4, 5, 0));
  // In UTC, and an unknown zone falls back to UTC.
  assert.equal(meetingWindow(NOW, "UTC").end, Date.UTC(2026, 11, 4));
  assert.equal(meetingWindow(NOW, "Not/AZone").end, Date.UTC(2026, 11, 4));
  // Out-of-range days are clamped.
  assert.equal(meetingWindow(NOW, "UTC", 0).days, 2);
  assert.equal(meetingWindow(NOW, "UTC", 99).days, 14);
});

test("meetingWindow across DST: the day after a change ends at local midnight; Santiago's skipped midnight starts the day at 01:00", () => {
  // Spring forward in New York on Sun 8 Mar 2026: the window from Sat 7 Mar ends Mon 9 Mar 00:00 EDT (04:00 UTC).
  assert.equal(meetingWindow(Date.UTC(2026, 2, 7, 17), NY).end, Date.UTC(2026, 2, 9, 4));
  // Fall back on Sun 1 Nov 2026: from Sat 31 Oct the window ends Mon 2 Nov 00:00 EST (05:00 UTC).
  assert.equal(meetingWindow(Date.UTC(2026, 9, 31, 16), NY).end, Date.UTC(2026, 10, 2, 5));
  // Chile springs forward at midnight on 6 Sep 2026: that day starts at 01:00 local (04:00 UTC).
  assert.equal(dayStart(2026, 9, 6, "America/Santiago"), Date.UTC(2026, 8, 6, 4));
  assert.equal(meetingWindow(Date.UTC(2026, 8, 4, 16), "America/Santiago").end, Date.UTC(2026, 8, 6, 4));
  // A zone ahead of UTC: Tokyo's tomorrow ends at 15:00 UTC.
  assert.equal(meetingWindow(NOW, "Asia/Tokyo").end, Date.UTC(2026, 11, 4, 15));
});

// ---- Planning against cards.json

/** A fake CalDAV over {calHref: {file: ics}} that expands ranges as a server does. */
function fakeDav(cals) {
  const etag = (data) => `"${shortHash(data)}"`;
  const all = () => Object.entries(cals).flatMap(([cal, files]) => Object.entries(files).map(([file, data]) => ({ cal, href: `${cal}${file}`, data })));
  return {
    ranges: 0,
    async range(calHref, from, to) {
      this.ranges++;
      return Object.entries(cals[calHref] ?? {}).map(([file, data]) => ({ href: `${calHref}${file}`, etag: etag(data), data: expandIcs(data, from, to) })).filter((o) => o.data);
    },
    async multiget(_calHref, hrefs) {
      return all().filter((o) => hrefs.includes(o.href)).map((o) => ({ href: o.href, etag: etag(o.data), data: o.data }));
    },
    async get(href) {
      const hit = all().find((o) => o.href === href);
      if (!hit) throw Object.assign(new Error("gone"), { status: 404 });
      return { data: hit.data, etag: etag(hit.data) };
    },
    async byUid(calHref, uid) {
      return all().filter((o) => o.cal === calHref && o.data.includes(`UID:${uid}\r\n`)).map((o) => ({ href: o.href, etag: etag(o.data), data: o.data }));
    },
  };
}

const WORK = { name: "Work", href: "/cal/work/" };
const HOME = { name: "Home", href: "/cal/home/" };
const settings = { timezone: NY, soonMinutes: 10, calendarLink: "https://app.fastmail.com/calendar/" };
const ctxAt = (now) => ({ now, me, tz: NY, link: "https://app.fastmail.com/calendar/" });

/** The card cards.json lists for a cal.meeting event once the rules published it. */
function asCard(event, extra = {}) {
  const card = meetingCard(event, settings);
  return { id: event.id, kind: "cal.meeting", key: `signals:fastmail-calendar:${event.id}`, state: "open", unread: true, working: false, at: event.at, ref: card.ref, ...extra };
}

async function runAt(now, dav, cards, state = {}, extra = {}) {
  return meetingRun({ dav, settings: { ...settings, ...extra.settings }, calendars: extra.calendars ?? [WORK, HOME], cards, closed: extra.closed ?? [], state, ctx: ctxAt(now), inviteUids: extra.inviteUids });
}

/** cards.json's `closed` entry for a card: how the feed closed it, and the outcome. */
const asClosed = (card, outcome, how = outcome === "wont_do" ? "wont_do" : "done") => ({ id: card.id, kind: card.kind, key: card.key, how, outcome, at: card.at, ref: card.ref });

test("meetingRun: each timed meeting in the window gets one card; all-day, declined, cancelled, over and later ones don't; a card listed in cards.json is covered", async () => {
  const dav = fakeDav({
    [WORK.href]: {
      "a.ics": ics({ uid: "a", summary: "Design review", start: NOW + 2 * HOUR, end: NOW + 3 * HOUR, location: "Room 4", description: LINK,
        organizer: org, attendees: [{ name: "User", address: ME, partstat: "ACCEPTED" }, { name: "Sam", address: "sam@example.test", partstat: "TENTATIVE" }] }),
      "tomorrow.ics": ics({ uid: "t", summary: "Planning", start: NOW + DAY, end: NOW + DAY + HOUR }),
      "later.ics": ics({ uid: "later", summary: "Offsite", start: NOW + 3 * DAY, end: NOW + 3 * DAY + HOUR }),
      "allday.ics": ics({ uid: "ad", summary: "Holiday", start: Date.UTC(2026, 11, 3), end: Date.UTC(2026, 11, 4), allDay: true }),
      "declined.ics": ics({ uid: "dec", summary: "Optional", start: NOW + 4 * HOUR, end: NOW + 5 * HOUR, organizer: org, attendees: [{ name: "User", address: ME, partstat: "DECLINED" }] }),
      "cancelled.ics": ics({ uid: "can", summary: "Gone", start: NOW + 4 * HOUR, end: NOW + 5 * HOUR, status: "CANCELLED" }),
      "over.ics": ics({ uid: "over", summary: "Breakfast", start: NOW - 2 * HOUR, end: NOW - HOUR }),
    },
    [HOME.href]: { "now.ics": ics({ uid: "now", summary: "Dentist", start: NOW - 10 * MIN, end: NOW + 20 * MIN }) },
  });
  const r = await runAt(NOW, dav, []);
  assert.deepEqual(r.events.map((e) => e.kind), ["cal.meeting", "cal.meeting", "cal.meeting"]);
  // By start: the one in progress first.
  assert.deepEqual(r.events.map((e) => e.data.uid), ["now", "a", "t"]);
  assert.deepEqual(r.counts, { inWindow: 3, openCards: 0, publish: 3, changes: 0, byChange: {} });
  const a = r.events[1];
  assert.equal(a.id, meetingId(instanceKey("a", null), NOW + 2 * HOUR));
  assert.equal(a.data.calendar, "Work");
  assert.equal(a.data.conference, LINK);
  assert.equal(a.data.location, "Room 4");
  assert.equal(a.data.soon, false);
  // Printed moments ago: it waits for Signals to list it.
  assert.deepEqual((await runAt(NOW + REPRINT_MS - 1000, dav, [], r.state)).events, []);
  // Listed in cards.json: covered, so nothing, even with no memory.
  const covered = await runAt(NOW + MIN, dav, r.events.map((e) => asCard(e)), {});
  assert.deepEqual(covered.events, []);
});

test("meetingRun: as the day rolls over, tomorrow's meetings come into the window with no change in CalDAV", async () => {
  const dav = fakeDav({ [WORK.href]: { "fri.ics": ics({ uid: "fri", summary: "Friday sync", start: Date.UTC(2026, 11, 4, 15), end: Date.UTC(2026, 11, 4, 16) }) } });
  // Wednesday: Friday is after tomorrow.
  const wed = await runAt(NOW, dav, []);
  assert.deepEqual(wed.events, []);
  // Wednesday 23:59 in New York: still not.
  const late = await runAt(Date.UTC(2026, 11, 3, 4, 59), dav, [], wed.state);
  assert.deepEqual(late.events, []);
  // Thursday 00:00 in New York: Friday is tomorrow now.
  const thu = await runAt(Date.UTC(2026, 11, 3, 5, 0), dav, [], late.state);
  assert.deepEqual(thu.events.map((e) => [e.kind, e.data.uid]), [["cal.meeting", "fri"]]);
});

test("meetingRun: a recurring meeting is one card per instance in the window; an instance cancelled in Fastmail closes only its card", async () => {
  const start = NOW + HOUR;
  const series = (extra = {}) => ics({ uid: "daily", summary: "Standup", start, end: start + 15 * MIN, rrule: "FREQ=DAILY;COUNT=10", description: LINK, ...extra });
  const files = { "daily.ics": series() };
  const dav = fakeDav({ [WORK.href]: files });
  const r = await runAt(NOW, dav, []);
  // Today 11:00 and tomorrow 11:00 (Friday's is after the window).
  assert.deepEqual(r.events.map((e) => [e.data.uid, e.data.recurrenceId]), [["daily", start], ["daily", start + DAY]]);
  assert.notEqual(r.events[0].id, r.events[1].id);
  const cards = r.events.map((e) => asCard(e));
  assert.deepEqual(cards.map((c) => c.ref.recurrenceId), [start, start + DAY]);

  // Tomorrow's occurrence cancelled (an override with STATUS:CANCELLED): only its card closes.
  files["daily.ics"] = series({ overrides: [{ recurrenceId: start + DAY, start: start + DAY, end: start + DAY + 15 * MIN, status: "CANCELLED" }] });
  const r2 = await runAt(NOW + MIN, dav, cards, r.state);
  assert.deepEqual(r2.events.map((e) => [e.kind, e.data.card, e.data.change]), [["cal.sync", r.events[1].id, "cancelled"]]);

  // Today's occurrence moved half an hour later: its card moves in place.
  files["daily.ics"] = series({ overrides: [{ recurrenceId: start, start: start + 30 * MIN, end: start + 45 * MIN }] });
  const r3 = await runAt(NOW + 2 * MIN, dav, cards, {});
  assert.deepEqual(r3.events.map((e) => [e.data.change, e.data.start, e.data.previous.start]), [["moved", start + 30 * MIN, start]]);

  // An EXDATE removes today's occurrence: the card isn't in the expansion, the object says why.
  files["daily.ics"] = series({ exdates: [start] });
  const r4 = await runAt(NOW + 3 * MIN, dav, cards, {});
  assert.deepEqual(r4.events.map((e) => [e.data.card, e.data.change]), [[r.events[0].id, "cancelled"]]);
});

test("meetingRun: moved within the window updates in place; moved out of it, deleted or declined closes; an ended one is left to expire", async () => {
  const files = { "m.ics": ics({ uid: "m", summary: "1:1", start: NOW + 2 * HOUR, end: NOW + 3 * HOUR, organizer: org, attendees: [{ name: "User", address: ME, partstat: "ACCEPTED" }] }) };
  const dav = fakeDav({ [WORK.href]: files });
  const [pub] = (await runAt(NOW, dav, [])).events;
  const card = asCard(pub);

  files["m.ics"] = ics({ uid: "m", summary: "1:1", start: NOW + 5 * HOUR, end: NOW + 6 * HOUR, sequence: 1, organizer: org, attendees: [{ name: "User", address: ME, partstat: "ACCEPTED" }] });
  const moved = await runAt(NOW, dav, [card]);
  assert.deepEqual(moved.events.map((e) => [e.kind, e.data.cardKind, e.data.change, e.data.start]), [["cal.sync", "cal.meeting", "moved", NOW + 5 * HOUR]]);
  assert.equal(moved.counts.publish, 0); // the same instance: no second card

  files["m.ics"] = ics({ uid: "m", summary: "1:1 (renamed)", start: NOW + 2 * HOUR, end: NOW + 3 * HOUR, location: "Cafe", organizer: org, attendees: [{ name: "User", address: ME, partstat: "ACCEPTED" }] });
  assert.deepEqual((await runAt(NOW, dav, [card])).events.map((e) => [e.data.change, e.data.title]), [["edited", "1:1 (renamed)"]]);

  // Next week: out of the window. The card closes as moved and the instance has no card.
  files["m.ics"] = ics({ uid: "m", summary: "1:1", start: NOW + 7 * DAY, end: NOW + 7 * DAY + HOUR, sequence: 2, organizer: org, attendees: [{ name: "User", address: ME, partstat: "ACCEPTED" }] });
  const out = await runAt(NOW, dav, [card]);
  assert.deepEqual(out.events.map((e) => e.data.change), ["left"]);

  files["m.ics"] = ics({ uid: "m", summary: "1:1", start: NOW + 2 * HOUR, end: NOW + 3 * HOUR, organizer: org, attendees: [{ name: "User", address: ME, partstat: "DECLINED" }] });
  assert.deepEqual((await runAt(NOW, dav, [card])).events.map((e) => e.data.change), ["declined"]);

  delete files["m.ics"];
  const gone = await runAt(NOW, dav, [card]);
  assert.deepEqual(gone.events.map((e) => e.data.change), ["cancelled"]);
  // Ended: nothing (its card expires at its end), even with the object gone.
  assert.deepEqual((await runAt(NOW + 3 * HOUR + MIN, dav, [card])).events, []);
});

test("meetingRun: cards.json is the truth: a card that never reached Home (rate, cardCap) is printed again on the next poll, under a new id", async () => {
  const dav = fakeDav({ [WORK.href]: { "b.ics": ics({ uid: "b", summary: "Board", start: NOW + 2 * HOUR, end: NOW + 3 * HOUR }) } });
  const first = await runAt(NOW, dav, []);
  const id = first.events[0].id;
  // The next poll, a minute later: not open in cards.json and not closed there, so it was lost. Again, with a new id.
  const second = await runAt(NOW + MIN, dav, [], first.state);
  assert.deepEqual(second.events.map((e) => [e.kind, e.id]), [["cal.meeting", `${id}:1`]]);
  // Listed: nothing more.
  assert.deepEqual((await runAt(NOW + 2 * MIN, dav, [asCard(second.events[0])], second.state)).events, []);
  // Card changes too: one that didn't take is printed again, with a new id.
  const card = asCard(first.events[0]);
  const moved = fakeDav({ [WORK.href]: { "b.ics": ics({ uid: "b", summary: "Board", start: NOW + 4 * HOUR, end: NOW + 5 * HOUR, sequence: 1 }) } });
  const m1 = await runAt(NOW, moved, [card], {});
  const m2 = await runAt(NOW + MIN, moved, [card], m1.state);
  assert.deepEqual(m2.events.map((e) => e.id), [`${m1.events[0].id}:1`]);
});

test("meetingRun: a card the user closed isn't published again unless its meeting moves to another day; one the source closed comes back with its meeting", async () => {
  const at = (start) => ics({ uid: "w", summary: "Weekly", start, end: start + HOUR, organizer: org, attendees: [{ name: "User", address: ME, partstat: "ACCEPTED" }] });
  const files = { "w.ics": at(NOW + 2 * HOUR) };
  const dav = fakeDav({ [WORK.href]: files });
  const card = asCard((await runAt(NOW, dav, [])).events[0]);
  // The user tapped Won't go. Moved later the same day: still closed.
  files["w.ics"] = at(NOW + 5 * HOUR);
  assert.deepEqual((await runAt(NOW + MIN, dav, [], {}, { closed: [asClosed(card, "wont_do")] })).events, []);
  // Joined (Join closes as done): the same.
  assert.deepEqual((await runAt(NOW + MIN, dav, [], {}, { closed: [asClosed(card, "done")] })).events, []);
  // Moved to tomorrow: a new day, a new card.
  files["w.ics"] = at(NOW + DAY);
  assert.deepEqual((await runAt(NOW + MIN, dav, [], {}, { closed: [asClosed(card, "wont_do")] })).events.map((e) => e.data.start), [NOW + DAY]);
  // The source closed it (declined in Fastmail), then it was accepted again: it comes back.
  files["w.ics"] = at(NOW + 2 * HOUR);
  const back = await runAt(NOW + MIN, dav, [], {}, { closed: [asClosed(card, "declined")] });
  assert.deepEqual(back.events.map((e) => e.kind), ["cal.meeting"]);
  // While the user's close holds, the meeting is still the meeting cards': no "starts soon" card for it.
  assert.ok((await runAt(NOW + MIN, dav, [], {}, { closed: [asClosed(card, "wont_do")] })).owned.has(instanceKey("w", null)));
});

test("meetingRun: a single meeting made recurring (or a series made single) keeps its card, re-keyed in place", async () => {
  const start = NOW + 2 * HOUR;
  const files = { "x.ics": ics({ uid: "x", summary: "Sync", start, end: start + HOUR }) };
  const dav = fakeDav({ [WORK.href]: files });
  const single = asCard((await runAt(NOW, dav, [])).events[0]);
  assert.equal(single.ref.recurrenceId, undefined);
  // Made a daily series: today's instance is the same meeting; tomorrow's is new.
  files["x.ics"] = ics({ uid: "x", summary: "Sync", start, end: start + HOUR, rrule: "FREQ=DAILY;COUNT=3" });
  const r = await runAt(NOW, dav, [single]);
  assert.deepEqual(r.events.map((e) => [e.kind, e.data.change ?? null, e.data.start]), [["cal.sync", "edited", start], ["cal.meeting", null, start + DAY]]);
  const rekeyed = asCard({ ...r.events[0], id: single.id });
  assert.equal(rekeyed.ref.recurrenceId, start);
  const tomorrow = asCard(r.events[1]);
  assert.deepEqual((await runAt(NOW, dav, [rekeyed, tomorrow], r.state)).events, []);
  // Back to a single event: today's card follows again; tomorrow's occurrence no longer exists, so its card closes as cancelled.
  files["x.ics"] = ics({ uid: "x", summary: "Sync", start, end: start + HOUR, sequence: 1 });
  const r2 = await runAt(NOW, dav, [rekeyed, tomorrow], r.state);
  assert.deepEqual(r2.events.map((e) => [e.data.card, e.data.change]).sort(), [[tomorrow.id, "cancelled"], [single.id, "edited"]].sort());
  assert.equal(asCard({ ...r2.events.find((e) => e.data.card === single.id), id: single.id }).ref.recurrenceId, undefined);
});

test("meetingRun: an open card outside the window closes, recurring or not: a calendar now skipped, a smaller window", async () => {
  const dav = fakeDav({
    [WORK.href]: { "far.ics": ics({ uid: "far", summary: "Tomorrow late", start: NOW + 20 * HOUR, end: NOW + 21 * HOUR }) },
    [HOME.href]: { "h.ics": ics({ uid: "h", summary: "Gym", start: NOW + HOUR, end: NOW + 2 * HOUR }) },
  });
  const cards = (await runAt(NOW, dav, [])).events.map((e) => asCard(e));
  // Home added to skipCalendars: its card closes (moved out).
  const skip = await runAt(NOW, dav, cards, {}, { settings: { skipCalendars: ["Home"] } });
  assert.deepEqual(skip.events.map((e) => [e.data.title, e.data.change]), [["Gym", "left"]]);
  // meetingWindowDays 1: tomorrow's card closes.
  const today = await runAt(NOW, dav, cards, {}, { settings: { meetingWindowDays: 1 } });
  assert.deepEqual(today.events.map((e) => [e.data.title, e.data.change]), [["Tomorrow late", "left"]]);
  // A single event still in the window, in a calendar that was read, that the range didn't list: left alone.
  const blind = { ...dav, range: async () => [] };
  const kept = await runAt(NOW, blind, cards.filter((c) => c.ref.title === "Gym"));
  assert.deepEqual(kept.events.filter((e) => e.kind === "cal.sync"), []);
});

test("meetingRun: an invite accepted in its last minutes: its meeting card closes the open \"starts soon\" card", async () => {
  const files = { "i.ics": ics({ uid: "late", summary: "Call", start: NOW + 6 * MIN, end: NOW + 30 * MIN, description: LINK, organizer: org, attendees: [{ name: "User", address: ME, partstat: "ACCEPTED" }] }) };
  const dav = fakeDav({ [WORK.href]: files });
  const soon = { id: `soon:late:${NOW + 6 * MIN}`, kind: "cal.soon", key: "k", state: "open", working: false, at: NOW, ref: { uid: "late", href: `${WORK.href}i.ics`, start: NOW + 6 * MIN, end: NOW + 30 * MIN, title: "Call", place: null } };
  const r = await runAt(NOW, dav, [soon]);
  assert.deepEqual(r.events.map((e) => [e.kind, e.data.replaces]), [["cal.meeting", [soon.id]]]);
  const [result] = decide({ now: NOW, events: r.events }, { settings }).results;
  assert.equal(result.result, "card");
  assert.deepEqual(result.resolves, [soon.id]);
});

test("meetingRun: in its last minutes a card is raised once (soon); a meeting first seen then is published raised", async () => {
  const files = { "s.ics": ics({ uid: "s", summary: "Standup", start: NOW + 30 * MIN, end: NOW + 45 * MIN, description: LINK }) };
  const dav = fakeDav({ [WORK.href]: files });
  const [pub] = (await runAt(NOW, dav, [])).events;
  assert.equal(pub.data.soon, false);
  const card = asCard(pub);
  // 25 minutes later the meeting starts in 5.
  const soon = await runAt(NOW + 25 * MIN, dav, [card]);
  assert.deepEqual(soon.events.map((e) => [e.data.change, e.data.soon, e.data.minutes]), [["soon", true, 5]]);
  const raised = asCard({ ...pub, data: soon.events[0].data });
  assert.equal(raised.ref.soon, true);
  assert.deepEqual((await runAt(NOW + 26 * MIN, dav, [raised])).events, []);
  // Created 8 minutes before it starts: the card goes out raised.
  files["late.ics"] = ics({ uid: "late", summary: "Quick call", start: NOW + 8 * MIN, end: NOW + 20 * MIN, description: LINK });
  const late = await runAt(NOW, dav, [card]);
  const quick = late.events.find((e) => e.data.uid === "late");
  assert.equal(quick.data.soon, true);
  assert.ok(late.owned.has(instanceKey("late", null)));
});

test("meetingRun: an invite waiting on its invite card gets no meeting card until answered; skipped calendars aren't read", async () => {
  const files = { "i.ics": ics({ uid: "inv", summary: "Pitch", start: NOW + 3 * HOUR, end: NOW + 4 * HOUR, organizer: org, attendees: [{ name: "User", address: ME }] }) };
  const dav = fakeDav({ [WORK.href]: files, [HOME.href]: { "h.ics": ics({ uid: "h", summary: "Gym", start: NOW + HOUR, end: NOW + 2 * HOUR }) } });
  const inviteCard = { id: "cal:inv:x", kind: "cal.invite", key: "k", state: "open", working: false, ref: { uid: "inv", href: `${WORK.href}i.ics` } };
  const skip = { settings: { skipCalendars: ["home"] } };
  // Printed as cal.invite this run, or open on an invite card: no meeting card.
  assert.deepEqual((await runAt(NOW, dav, [], {}, { ...skip, inviteUids: new Set(["inv"]) })).events, []);
  const before = dav.ranges;
  assert.deepEqual((await runAt(NOW, dav, [inviteCard], {}, skip)).events, []);
  assert.equal(dav.ranges - before, 1); // Home is skipped: one range read, Work's
  // No invite card (invites "wake", or the user closed it): the meeting gets its card.
  assert.deepEqual((await runAt(NOW, dav, [], {}, skip)).events.map((e) => e.data.uid), ["inv"]);
  // Accepted: its card comes.
  files["i.ics"] = ics({ uid: "inv", summary: "Pitch", start: NOW + 3 * HOUR, end: NOW + 4 * HOUR, organizer: org, attendees: [{ name: "User", address: ME, partstat: "ACCEPTED" }] });
  assert.deepEqual((await runAt(NOW, dav, [inviteCard], {}, skip)).events.map((e) => e.data.uid), ["inv"]);
  // Skipped by href works too.
  assert.deepEqual((await runAt(NOW, dav, [], {}, { settings: { skipCalendars: [WORK.href, HOME.href] } })).events, []);
});

test("planMeetings and missingChange: pure checks", () => {
  const window = meetingWindow(NOW, NY);
  const instances = windowInstances([{ cal: WORK, objects: [{ href: "/cal/work/x.ics", data: ics({ uid: "x", start: NOW + HOUR, end: NOW + 2 * HOUR }) }] }], { me, tz: NY });
  const plan = planMeetings({ instances, cards: [], now: NOW, window, leadMs: 10.5 * MIN });
  assert.deepEqual(plan.publish.map((p) => p.key), [instanceKey("x", null)]);
  assert.deepEqual(meetingCards([{ id: "e", kind: "cal.meeting", working: true, ref: { uid: "x", href: "/h" } }]), []);
  const card = { id: "c", recurrenceId: null };
  assert.equal(missingChange(card, { change: "cancelled" }), "cancelled");
  assert.equal(missingChange(card, { change: "moved" }), "left");
  assert.equal(missingChange(card, null), "left"); // not in the window: it goes
  assert.equal(missingChange(card, null, { calendarRead: true, inWindow: true }), null); // the range missed it: it stays
  assert.equal(missingChange({ ...card, recurrenceId: 5 }, null, { calendarRead: true, inWindow: true }), "left");
});

// ---- The rules

const meetingEvent = (extra = {}) => ({
  kind: "cal.meeting", id: "meet:abc:1", at: NOW, summary: "Design review — Wed 2 Dec, 12:00–13:00",
  data: { uid: "a", href: "/cal/work/a.ics", calendar: "Work", calendarHref: "/cal/work/", start: NOW + 2 * HOUR, end: NOW + 3 * HOUR, title: "Design review",
    location: "Room 4", conference: LINK, attendees: [{ name: "Sam", address: "sam@example.test", status: "tentative" }], soon: false, ...extra },
});

test("decideCalendar: cal.meeting is an event card anchored at its start, with Open in Fastmail first and Join next; raised in its last minutes with Join first", () => {
  const r = decideCalendar(meetingEvent(), { settings, now: NOW });
  assert.equal(r.result, "card");
  assert.equal(r.priority, "normal");
  const c = r.card;
  assert.equal(c.kind, "event");
  assert.equal(c.title, "Design review");
  assert.deepEqual(c.payload, { title: "Design review", start: NOW + 2 * HOUR, end: NOW + 3 * HOUR, location: "Room 4", attendees: [{ name: "Sam", response: "tentative" }], calendar: "Work" });
  assert.deepEqual(c.actions, [
    { id: "calendar", label: "Open in Fastmail", type: "link", href: "https://app.fastmail.com/calendar/" },
    { id: "join", label: "Join", type: "link", href: LINK },
    "snooze", "wont_do",
  ]);
  assert.equal(c.summary, "Wed 2 Dec, 12:00–13:00 · Room 4");
  assert.equal(c.expiresAt, NOW + 3 * HOUR);
  assert.deepEqual(c.ref, { uid: "a", href: "/cal/work/a.ics", calendarHref: "/cal/work/", start: NOW + 2 * HOUR, end: NOW + 3 * HOUR, title: "Design review", place: placeHash("Room 4") });
  const soon = decideCalendar(meetingEvent({ soon: true, minutes: 8 }), { settings, now: NOW });
  assert.equal(soon.priority, "urgent");
  assert.deepEqual(soon.card.actions[0], { id: "join", label: "Join", type: "link", href: LINK, outcome: "done" });
  assert.equal(soon.card.ref.soon, true);
  // No call link: Open in Fastmail only; raised all the same.
  const plain = decideCalendar(meetingEvent({ conference: null, soon: true }), { settings, now: NOW });
  assert.deepEqual(plain.card.actions.map((a) => a.id ?? a), ["calendar", "snooze", "wont_do"]);
  assert.equal(plain.priority, "urgent");
});

test("decideCalendarSync: a meeting card moves, is raised, or closes as cancelled, declined or moved, in Fastmail", () => {
  const sync = (change, extra = {}) => ({ kind: "cal.sync", id: `calsync:x:${change}`, at: NOW, summary: "x", data: { ...meetingEvent(extra).data, card: "meet:abc:1", cardKind: "cal.meeting", change, previous: { start: NOW, end: NOW + HOUR }, ...extra } });
  assert.deepEqual(decideCalendarSync(sync("cancelled"), { now: NOW, settings }).updates, [{ id: "meet:abc:1", close: "cancelled", note: "in Fastmail" }]);
  assert.deepEqual(decideCalendarSync(sync("declined"), { now: NOW, settings }).updates, [{ id: "meet:abc:1", close: "declined", note: "in Fastmail" }]);
  assert.deepEqual(decideCalendarSync(sync("left"), { now: NOW, settings }).updates, [{ id: "meet:abc:1", close: "moved", note: "in Fastmail" }]);
  const moved = decideCalendarSync(sync("moved"), { now: NOW, settings });
  assert.equal(moved.result, "drop");
  assert.equal(moved.updates[0].priority, "normal");
  assert.equal(moved.updates[0].card.payload.start, NOW + 2 * HOUR);
  const soon = decideCalendarSync(sync("soon", { soon: true, minutes: 5 }), { now: NOW, settings });
  assert.equal(soon.updates[0].priority, "urgent");
  assert.equal(soon.updates[0].card.actions[0].id, "join");
  // Moved to before now: it closes as moved.
  assert.deepEqual(decideCalendarSync(sync("moved", { start: NOW - 2 * HOUR, end: NOW - HOUR }), { now: NOW, settings }).updates[0].close, "moved");
});

test("decideCalendar: changes the meeting cards show don't wake Home; others still do", () => {
  const s = { ...settings, homeOwner: "run_home" };
  const change = (kind, start, extra = {}) => ({ kind, id: `cal:x:${kind}:${start}`, at: NOW, summary: "x", data: { uid: "x", start, end: start + HOUR, meetingCards: true, ...extra } });
  assert.deepEqual(decideCalendar(change("cal.new", NOW + HOUR), { settings: s, now: NOW }), { id: `cal:x:cal.new:${NOW + HOUR}`, result: "drop", note: "its meeting card shows it" });
  assert.equal(decideCalendar(change("cal.cancelled", NOW + 20 * HOUR), { settings: s, now: NOW }).result, "drop");
  // Moved from tomorrow to next week: its card closes as moved; Home isn't woken.
  assert.equal(decideCalendar(change("cal.changed", NOW + 7 * DAY, { previous: { start: NOW + 20 * HOUR, end: NOW + 21 * HOUR } }), { settings: s, now: NOW }).result, "drop");
  // After the window: as before (the digest).
  assert.equal(decideCalendar(change("cal.new", NOW + 3 * DAY), { settings: s, now: NOW }).result, "digest");
  // A skipped calendar's or an all-day change (no meetingCards flag): Home is woken as before.
  assert.equal(decideCalendar(change("cal.new", NOW + HOUR, { meetingCards: undefined }), { settings: s, now: NOW }).result, "wake");
});

test("decide: a cal.meeting batch through the rules entry point", () => {
  const { results } = decide({ now: NOW, events: [meetingEvent()] }, { settings });
  assert.equal(results[0].result, "card");
});
