// Meeting cards: every timed meeting from now through the end of tomorrow is an `event` card on
// Home, kept in step with the calendar on every poll. Each run reads the window (a server-expanded
// range query, so each instance of a recurring meeting is its own), compares it with the meeting
// cards Signals listed in cards.json, and prints:
//   cal.meeting  a card to publish, for an instance in the window that has none;
//   cal.sync     a change to an open meeting card (cardKind "cal.meeting"): moved, edited, soon
//                (its last minutes: raised, Join first), cancelled, declined, or left (moved out
//                of the window).
// An ended meeting needs nothing: its card expires at its end.
import { calendarSyncEvent, checkCalendarCards, hrefKey, shownPlace, when } from "./calendar.mjs";
import { parseEvents } from "./ical.mjs";
import { clip, lower, placeHash, shortHash } from "./util.mjs";

const DAY = 86400_000;
/** At most this many cards published, and this many card changes, per run (the rest come next run). */
export const MEETING_PUBLISH_MAX = 25;
export const MEETING_SYNC_MAX = 25;
/** How long the source remembers an event id it printed (so it never prints one twice). */
const SENT_TTL = 3 * DAY;

// Days on the user's clock -------------------------------------------------------------------

const formatters = new Map();
function wallDate(ms, tz) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
    formatters.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(ms).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day };
}
const dateNumber = (ms, tz) => {
  const { y, m, d } = wallDate(ms, tz);
  return y * 10_000 + m * 100 + d;
};

/**
 * The first instant of a calendar day in `tz` (day numbers may overflow: Date.UTC carries them).
 * Midnight, or the first minute that has the date where midnight is skipped by a DST change.
 */
export function dayStart(y, m, d, tz) {
  const guess = Date.UTC(y, m - 1, d);
  const t = new Date(guess);
  const want = t.getUTCFullYear() * 10_000 + (t.getUTCMonth() + 1) * 100 + t.getUTCDate();
  // Search the minutes within ±15 h of UTC midnight for the first one with the date.
  let low = Math.floor((guess - 15 * 3600_000) / 60_000);
  let high = Math.ceil((guess + 15 * 3600_000) / 60_000);
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (dateNumber(mid * 60_000, tz) >= want) high = mid;
    else low = mid + 1;
  }
  return low * 60_000;
}

/** A known IANA zone, else UTC. */
export function zoneOr(tz) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz || "UTC" });
    return tz || "UTC";
  } catch {
    return "UTC";
  }
}

/** The window: from now to the start of the day `days` days after today (2: through tomorrow). */
export function meetingWindow(now, tz, days = 2) {
  const zone = zoneOr(tz);
  const n = Math.min(14, Math.max(1, Math.floor(Number(days)) || 2));
  const { y, m, d } = wallDate(now, zone);
  return { start: now, end: dayStart(y, m, d + n, zone), days: n };
}

/** The meeting-card settings, with their defaults. */
export function meetingSettings(settings) {
  return {
    on: settings.meetingCards !== false,
    days: settings.meetingWindowDays ?? 2,
    skip: (Array.isArray(settings.skipCalendars) ? settings.skipCalendars : []).map((s) => String(s)),
    leadMs: (Number(settings.soonMinutes) || 10) * 60_000 + 30_000,
  };
}

/** Whether a calendar is skipped (settings.skipCalendars, by name, case aside, or by href). */
export const skipped = (cal, skip) => !!cal && skip.some((s) => lower(s) === lower(cal.name) || hrefKey(s) === hrefKey(cal.href));

// Instances and cards ------------------------------------------------------------------------

/** One instance's key: its UID and recurrence id (none for a single event). */
export const instanceKey = (uid, recurrenceId) => `${uid}\u0000${typeof recurrenceId === "number" ? recurrenceId : ""}`;
/** A meeting has at least a minute, so a zero-length one still shows until a minute after it starts. */
export const endOf = (ev) => Math.max(ev.end, ev.start + 60_000);

/** Why an instance gets no meeting card (null: it gets one). */
export function notAMeeting(ev, { now, window }) {
  if (ev.allDay) return "all day";
  if (ev.status === "CANCELLED") return "cancelled";
  if (ev.myStatus === "declined") return "declined";
  if (endOf(ev) <= now) return "over";
  if (ev.start >= window.end) return "after the window";
  return null;
}

/** The open meeting cards in cards.json (the rules' `ref`), less those with an action running. */
export function meetingCards(cards) {
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return cards
    .filter((c) => c.kind === "cal.meeting" && typeof c.ref?.uid === "string" && typeof c.ref?.href === "string" && !c.working)
    .map((c) => ({
      id: c.id, kind: c.kind, uid: c.ref.uid, href: c.ref.href, calendarHref: typeof c.ref.calendarHref === "string" ? c.ref.calendarHref : null,
      recurrenceId: num(c.ref.recurrenceId), start: num(c.ref.start), end: num(c.ref.end),
      title: typeof c.ref.title === "string" ? c.ref.title : null, place: typeof c.ref.place === "string" ? c.ref.place : null,
      soon: c.ref.soon === true,
    }));
}

/** The place a card shows, hashed as the card's ref keeps it. */
const placeOf = (ev) => placeHash(shownPlace(ev));

/** The event id that publishes an instance's card: per instance and start, and a new one after the source closed it. */
export function meetingId(key, start, gen = 0) {
  return `meet:${shortHash(key)}:${start}${gen ? `:${gen}` : ""}`;
}

/** The fields the rules need for a meeting card, from an instance (as eventData in calendar.mjs, plus the title and `soon`). */
export function meetingData(ev, cal, href, { now, leadMs }) {
  const soon = ev.start - now <= leadMs && endOf(ev) > now;
  return {
    uid: ev.uid, href, calendar: cal?.name ?? null, calendarHref: cal?.href ?? null,
    start: ev.start, end: ev.end, allDay: false, timeZone: ev.tz,
    title: clip(ev.summary || "Event", 300),
    location: ev.location ? clip(ev.location, 300) : null,
    conference: ev.conference,
    organizer: ev.organizer,
    attendees: ev.attendees.slice(0, 25).map(({ name, address, status }) => ({ name: clip(name, 100), address, status })),
    attendeeCount: ev.attendees.length,
    myStatus: ev.myStatus, iAmOrganizer: ev.iAmOrganizer, status: ev.status, recurring: ev.recurring,
    ...(ev.recurrenceId !== null ? { recurrenceId: ev.recurrenceId } : {}),
    soon,
    ...(soon ? { minutes: Math.max(1, Math.round((ev.start - now) / 60_000)) } : {}),
  };
}

function meetingEvent(inst, id, ctx, leadMs) {
  const { ev, cal, href } = inst;
  return {
    kind: "cal.meeting",
    id,
    at: ctx.now,
    summary: clip(`${ev.summary || "Event"} — ${when(ev, ctx.tz)}`, 1000),
    ...(ctx.link ? { link: ctx.link } : {}),
    data: meetingData(ev, cal, href, { now: ctx.now, leadMs }),
  };
}

/** A change to an open meeting card, as a cal.sync event (calendarSyncEvent's, with the meeting fields). */
function meetingSync(card, change, inst, ctx, leadMs, stamp) {
  const base = calendarSyncEvent({ card, change, ev: inst?.ev ?? null, obj: inst ? { href: inst.href, etag: stamp } : { etag: stamp } }, inst?.cal ?? null, ctx);
  return {
    ...base,
    data: {
      ...base.data,
      ...(inst ? meetingData(inst.ev, inst.cal, inst.href, { now: ctx.now, leadMs }) : {}),
      card: card.id, cardKind: "cal.meeting", change,
      previous: { start: card.start, end: card.end },
    },
  };
}

/**
 * The instances in the window, from range answers [{cal, objects}]: Map instanceKey → {ev, cal,
 * href, etag}. A UID seen in two calendars counts once (the first). Instances of a series the
 * server didn't expand count as the series' own start only.
 */
export function windowInstances(answers, { me, tz }) {
  const out = new Map();
  for (const { cal, objects } of answers) {
    for (const obj of objects) {
      for (const ev of parseEvents(obj.data, { me, fallbackTz: tz })) {
        if (!ev.uid) continue;
        const key = instanceKey(ev.uid, ev.recurrenceId);
        if (!out.has(key)) out.set(key, { ev, cal, href: obj.href, etag: obj.etag ?? null });
      }
    }
  }
  return out;
}

/**
 * Compares the window with the open meeting cards (pure). Returns
 *   syncs:    [{card, change, inst}] for cards found in the window that changed;
 *   missing:  cards whose instance isn't in the window (the caller checks why);
 *   publish:  instances that need a card, by start;
 *   owned:    keys of the instances meeting cards cover (no separate "starts soon" card for these).
 * `pendingInvite(ev)`: the instance waits for the user's answer on an invite card (no meeting card meanwhile).
 */
export function planMeetings({ instances, cards, now, window, leadMs, pendingInvite = () => false }) {
  const syncs = [];
  const missing = [];
  const covered = new Set();
  for (const card of cards) {
    const key = instanceKey(card.uid, card.recurrenceId);
    covered.add(key);
    if (card.end !== null && card.end <= now) continue; // over: its card expires at its end
    const inst = instances.get(key);
    if (!inst) {
      missing.push(card);
      continue;
    }
    const { ev, cal } = inst;
    let change = null;
    if (ev.status === "CANCELLED") change = "cancelled";
    else if (ev.myStatus === "declined") change = "declined";
    else if (ev.allDay) change = "left";
    else if (ev.start !== card.start || Math.max(ev.end, ev.start) !== card.end) change = "moved";
    else if ((card.title !== null && clip(ev.summary || "Event", 300) !== card.title) || (card.place !== null && placeOf(ev) !== card.place) ||
      (card.calendarHref && cal?.href && hrefKey(card.calendarHref) !== hrefKey(cal.href))) change = "edited";
    else if (!card.soon && ev.start - now <= leadMs && endOf(ev) > now) change = "soon";
    if (change) syncs.push({ card, change, inst });
  }
  const owned = new Set();
  const publish = [];
  for (const [key, inst] of instances) {
    if (notAMeeting(inst.ev, { now, window })) continue;
    if (pendingInvite(inst.ev)) continue;
    owned.add(key);
    if (!covered.has(key)) publish.push({ key, ...inst });
  }
  publish.sort((a, b) => a.ev.start - b.ev.start);
  for (const key of covered) owned.add(key);
  return { syncs, missing, publish, owned };
}

/**
 * Why a card whose instance isn't in the window anymore goes, from checkCalendarCards' answer for
 * it (null: no change, or not sure): cancelled and declined stay; any other change, a recurring
 * meeting whose instance the server no longer lists, or a skipped calendar, is `left`.
 */
export function missingChange(card, found, { skippedCal = false } = {}) {
  if (found?.change === "cancelled") return "cancelled";
  if (found?.change === "declined") return "declined";
  if (found) return "left";
  if (skippedCal || card.recurrenceId !== null) return "left";
  return null;
}

/** The source's memory (state/meetings.json): ids it printed, and a generation per instance it closed. */
export function pruneMeetingState(state, now) {
  const sent = Object.fromEntries(Object.entries(state?.sent ?? {}).filter(([, at]) => typeof at === "number" && now - at < SENT_TTL));
  const gen = Object.fromEntries(Object.entries(state?.gen ?? {}).filter(([, g]) => g && typeof g.n === "number" && now - g.at < 16 * DAY));
  return { v: 1, sent, gen };
}

/**
 * One run's meeting work: the range reads, the plan, the reads that tell why a card's instance
 * left the window, and the events to print. Reads only; `state` comes back changed (the caller
 * saves it after printing). ctx: {now, me, tz, link}. Returns {events, owned, counts}.
 */
export async function meetingRun({ dav, settings, calendars, cards, state, ctx, prevIndex = {}, inviteUids = new Set() }) {
  const ms = meetingSettings(settings);
  const window = meetingWindow(ctx.now, ctx.tz, ms.days);
  const mine = calendars.filter((cal) => !skipped(cal, ms.skip));
  const answers = [];
  for (const cal of mine) answers.push({ cal, objects: await dav.range(cal.href, window.start, window.end) });
  const instances = windowInstances(answers, ctx);
  const open = meetingCards(cards);
  // Invites waiting on an invite card (open, or printed this run) get their meeting card once answered.
  const inviteOpen = new Set([...inviteUids, ...cards.filter((c) => c.kind === "cal.invite" && typeof c.ref?.uid === "string").map((c) => c.ref.uid)]);
  const pendingInvite = (ev) => !ev.iAmOrganizer && ev.myStatus === "none" && inviteOpen.has(ev.uid);
  const plan = planMeetings({ instances, cards: open, now: ctx.now, window, leadMs: ms.leadMs, pendingInvite });

  const next = pruneMeetingState(state, ctx.now);
  const syncs = [];
  for (const { card, change, inst } of plan.syncs) syncs.push(meetingSync(card, change, inst, ctx, ms.leadMs, inst.etag ?? `${inst.ev.start}:${inst.ev.end}:${inst.ev.status}:${inst.ev.myStatus}:${inst.ev.summary}`));
  if (plan.missing.length) {
    const calOf = new Map();
    const found = new Map((await checkCalendarCards({ dav, cards: plan.missing, prevIndex, ctx, calendars, calOf })).map((c) => [c.card.id, c]));
    for (const card of plan.missing) {
      const hit = found.get(card.id);
      const where = hit?.obj ? calOf.get(hrefKey(hit.obj.href)) ?? calendars.find((c) => hrefKey(hit.obj.href).startsWith(hrefKey(c.href))) : null;
      const change = missingChange(card, hit, { skippedCal: !!where && skipped(where, ms.skip) });
      if (!change) continue;
      const inst = hit?.ev ? { ev: hit.ev, cal: where ?? null, href: hit.obj?.href ?? card.href, etag: hit.obj?.etag ?? null } : null;
      syncs.push(meetingSync(card, change, inst, ctx, ms.leadMs, hit?.obj?.etag ?? (hit ? `${hit.change}` : "gone")));
    }
  }

  const events = [];
  for (const e of syncs) {
    if (events.length >= MEETING_SYNC_MAX) break;
    if (next.sent[e.id]) continue;
    next.sent[e.id] = ctx.now;
    events.push(e);
    // A closed card's instance gets a new card id if it comes back (un-cancelled, accepted again).
    const card = open.find((c) => c.id === e.data.card);
    if (card && ["cancelled", "declined", "left"].includes(e.data.change)) {
      const k = shortHash(instanceKey(card.uid, card.recurrenceId));
      next.gen[k] = { n: (next.gen[k]?.n ?? 0) + 1, at: ctx.now };
    }
  }
  let published = 0;
  let wouldPublish = 0;
  for (const inst of plan.publish) {
    const id = meetingId(inst.key, inst.ev.start, next.gen[shortHash(inst.key)]?.n ?? 0);
    if (next.sent[id]) continue;
    wouldPublish++;
    if (published >= MEETING_PUBLISH_MAX) continue;
    next.sent[id] = ctx.now;
    events.push(meetingEvent(inst, id, ctx, ms.leadMs));
    published++;
  }
  let inWindow = 0;
  for (const inst of instances.values()) if (!notAMeeting(inst.ev, { now: ctx.now, window })) inWindow++;
  return {
    events, owned: plan.owned, state: next, window,
    counts: { inWindow, openCards: open.length, publish: wouldPublish, changes: syncs.length, byChange: syncs.reduce((by, e) => ({ ...by, [e.data.change]: (by[e.data.change] ?? 0) + 1 }), {}) },
  };
}
