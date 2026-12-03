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
/** How long the source remembers what it printed. */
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

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** A calendar card of cards.json as the planning reads it (from its `ref`). */
export const cardOf = (c) => ({
  id: c.id, kind: c.kind, uid: c.ref.uid, href: typeof c.ref.href === "string" ? c.ref.href : "", calendarHref: typeof c.ref.calendarHref === "string" ? c.ref.calendarHref : null,
  recurrenceId: num(c.ref.recurrenceId), start: num(c.ref.start), end: num(c.ref.end),
  title: typeof c.ref.title === "string" ? c.ref.title : null, place: typeof c.ref.place === "string" ? c.ref.place : null,
  soon: c.ref.soon === true,
});

/** The open meeting cards in cards.json (the rules' `ref`), less those with an action running. */
export function meetingCards(cards) {
  return cards.filter((c) => c.kind === "cal.meeting" && typeof c.ref?.uid === "string" && typeof c.ref?.href === "string" && !c.working).map(cardOf);
}

/** The place a card shows, hashed as the card's ref keeps it. */
const placeOf = (ev) => placeHash(shownPlace(ev));

/** The event id that publishes an instance's card (meetingRun adds a count when it prints it again). */
export function meetingId(key, start) {
  return `meet:${shortHash(key)}:${start}`;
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

/** Outcomes a rule gave when the source closed a card: its meeting may come back and get a new one. */
const SOURCE_CLOSES = new Set(["cancelled", "declined", "moved"]);

/**
 * The same meeting with its recurrence-id form changed (a single event made recurring, or a series
 * made single): the UID matches, one has a recurrence id and the other none, and the start (or the
 * recurrence id) is the same.
 */
export function sameMeeting(card, ev) {
  if (card.uid !== ev.uid || (card.recurrenceId === null) === (ev.recurrenceId === null)) return false;
  const times = [card.start, card.recurrenceId].filter((t) => t !== null);
  return times.includes(ev.start) || (ev.recurrenceId !== null && times.includes(ev.recurrenceId));
}

/** Each card's instance: by its key, else by UID and start when the recurrence-id form changed. Map card id → key. */
export function matchCards(cards, instances) {
  const out = new Map();
  const taken = new Set();
  for (const card of cards) {
    const key = instanceKey(card.uid, card.recurrenceId);
    if (instances.has(key) && !taken.has(key)) { out.set(card.id, key); taken.add(key); }
  }
  for (const card of cards) {
    if (out.has(card.id)) continue;
    for (const [key, inst] of instances) {
      if (!taken.has(key) && sameMeeting(card, inst.ev)) { out.set(card.id, key); taken.add(key); break; }
    }
  }
  return out;
}

/** The latest closed card for an instance (by key, or the same meeting in the other recurrence-id form), or null. */
function lastClose(closed, key, ev) {
  let best = null;
  for (const c of closed) {
    if (instanceKey(c.uid, c.recurrenceId) !== key && !sameMeeting(c, ev)) continue;
    if (!best || (c.at ?? 0) > (best.at ?? 0)) best = c;
  }
  return best;
}

/**
 * Compares the window with the meeting cards in cards.json (pure). Returns
 *   syncs:    [{card, change, inst}] for open cards found in the window that changed (a card whose
 *             recurrence-id form changed is `edited` at least, so its ref follows);
 *   missing:  open cards whose instance isn't in the window (the caller checks why);
 *   publish:  [{key, ev, cal, href, replaces}] instances that need a card, by start; `replaces`:
 *             the open "starts soon" cards of the same instance (closed when the card goes out);
 *   owned:    keys of the instances meeting cards cover (no separate "starts soon" card for these).
 * A meeting whose last card the user closed (Won't go, Join) gets no new one unless it moved to
 * another day; one the source closed (cancelled, declined, moved out) gets one when it's back.
 * `pendingInvite(ev)`: the instance waits for the user's answer on an invite card.
 */
export function planMeetings({ instances, cards, closed = [], soonCards = [], now, window, leadMs, tz = "UTC", pendingInvite = () => false }) {
  const syncs = [];
  const missing = [];
  const covered = new Set();
  const match = matchCards(cards.filter((c) => !(c.end !== null && c.end <= now)), instances);
  for (const card of cards) {
    if (card.end !== null && card.end <= now) { covered.add(instanceKey(card.uid, card.recurrenceId)); continue; } // over: it expires at its end
    const key = match.get(card.id);
    if (!key) {
      covered.add(instanceKey(card.uid, card.recurrenceId));
      missing.push(card);
      continue;
    }
    covered.add(key);
    const inst = instances.get(key);
    const { ev, cal } = inst;
    let change = null;
    if (ev.status === "CANCELLED") change = "cancelled";
    else if (ev.myStatus === "declined") change = "declined";
    else if (ev.allDay) change = "left";
    else if (ev.start !== card.start || Math.max(ev.end, ev.start) !== card.end) change = "moved";
    else if ((card.title !== null && clip(ev.summary || "Event", 300) !== card.title) || (card.place !== null && placeOf(ev) !== card.place) ||
      (card.calendarHref && cal?.href && hrefKey(card.calendarHref) !== hrefKey(cal.href)) || key !== instanceKey(card.uid, card.recurrenceId)) change = "edited";
    else if (!card.soon && ev.start - now <= leadMs && endOf(ev) > now) change = "soon";
    if (change) syncs.push({ card, change, inst });
  }
  const owned = new Set();
  const publish = [];
  for (const [key, inst] of instances) {
    if (notAMeeting(inst.ev, { now, window })) continue;
    if (pendingInvite(inst.ev)) continue;
    owned.add(key);
    if (covered.has(key)) continue;
    const last = lastClose(closed, key, inst.ev);
    if (last && !SOURCE_CLOSES.has(last.outcome) && (last.start === null || dateNumber(last.start, zoneOr(tz)) === dateNumber(inst.ev.start, zoneOr(tz)))) continue;
    const replaces = soonCards.filter((c) => c.uid === inst.ev.uid && (c.start === inst.ev.start || (c.recurrenceId !== null && c.recurrenceId === inst.ev.recurrenceId))).map((c) => c.id);
    publish.push({ key, ...inst, replaces });
  }
  publish.sort((a, b) => a.ev.start - b.ev.start);
  for (const key of covered) owned.add(key);
  return { syncs, missing, publish, owned };
}

/**
 * Why an open card whose instance isn't in the window goes, from checkCalendarCards' answer for it:
 * cancelled and declined stay; any other change is `left` (moved out). With no change found, it is
 * `left` too (a smaller window, a skipped or unwatched calendar, a series the server no longer
 * expands there), unless it's a single event whose calendar was read and whose time is still in the
 * window: then the range missed it, and it stays (null).
 */
export function missingChange(card, found, { calendarRead = false, inWindow = false } = {}) {
  if (found?.change === "cancelled") return "cancelled";
  if (found?.change === "declined") return "declined";
  if (found) return "left";
  if (card.recurrenceId === null && calendarRead && inWindow) return null;
  return "left";
}

/** How long a printed event waits for Signals to list its card (open or closed) before it's printed again. */
export const REPRINT_MS = 45_000;

/** The source's memory (state/meetings.json): per instance and per card change, how often and when it last printed. */
export function pruneMeetingState(state, now) {
  const keep = (map) => Object.fromEntries(Object.entries(map ?? {}).filter(([, p]) => p && typeof p.n === "number" && typeof p.at === "number" && now - p.at < SENT_TTL));
  return { v: 2, printed: keep(state?.printed), synced: keep(state?.synced) };
}

/** An event id per print: the first is the base id, each reprint (the last one never reached Home) adds its count. */
const nth = (base, n) => (n ? `${base}:${n}` : base);

/**
 * One run's meeting work: the range reads, the plan, the reads that tell why a card's instance
 * left the window, and the events to print (card changes first, then new cards). cards.json is the
 * truth: an instance with no open or closed card is printed again on the next run, under a new id.
 * Reads only; `state` comes back changed (the caller saves it after printing). ctx: {now, me, tz,
 * link}. `closed`: cards.json's closed cards. Returns {events, owned, state, window, counts}.
 */
export async function meetingRun({ dav, settings, calendars, cards, closed = [], state, ctx, prevIndex = {}, inviteUids = new Set() }) {
  const ms = meetingSettings(settings);
  const window = meetingWindow(ctx.now, ctx.tz, ms.days);
  const mine = calendars.filter((cal) => !skipped(cal, ms.skip));
  const answers = [];
  for (const cal of mine) answers.push({ cal, objects: await dav.range(cal.href, window.start, window.end) });
  const instances = windowInstances(answers, ctx);
  const open = meetingCards(cards);
  const shut = closed.filter((c) => c.kind === "cal.meeting" && typeof c.ref?.uid === "string").map((c) => ({ ...cardOf(c), outcome: typeof c.outcome === "string" ? c.outcome : null, at: c.at }));
  const soonCards = cards.filter((c) => c.kind === "cal.soon" && typeof c.ref?.uid === "string").map(cardOf);
  // Invites waiting on an invite card (open, or printed this run) get their meeting card once answered.
  const inviteOpen = new Set([...inviteUids, ...cards.filter((c) => c.kind === "cal.invite" && typeof c.ref?.uid === "string").map((c) => c.ref.uid)]);
  const pendingInvite = (ev) => !ev.iAmOrganizer && ev.myStatus === "none" && inviteOpen.has(ev.uid);
  const plan = planMeetings({ instances, cards: open, closed: shut, soonCards, now: ctx.now, window, leadMs: ms.leadMs, tz: ctx.tz, pendingInvite });

  const next = pruneMeetingState(state, ctx.now);
  const syncs = [];
  for (const { card, change, inst } of plan.syncs) syncs.push(meetingSync(card, change, inst, ctx, ms.leadMs, inst.etag ?? `${inst.ev.start}:${inst.ev.end}:${inst.ev.status}:${inst.ev.myStatus}:${inst.ev.summary}`));
  if (plan.missing.length) {
    const calOf = new Map();
    const found = new Map((await checkCalendarCards({ dav, cards: plan.missing, prevIndex, ctx, calendars, calOf })).map((c) => [c.card.id, c]));
    const readHrefs = new Set(mine.map((c) => hrefKey(c.href)));
    for (const card of plan.missing) {
      const hit = found.get(card.id);
      const where = hit?.obj ? calOf.get(hrefKey(hit.obj.href)) ?? calendars.find((c) => hrefKey(hit.obj.href).startsWith(hrefKey(c.href))) : null;
      const calHref = where?.href ?? card.calendarHref ?? card.href.replace(/[^/]*$/, "");
      const change = missingChange(card, hit, { calendarRead: readHrefs.has(hrefKey(calHref)), inWindow: card.start !== null && card.start < window.end });
      if (!change) continue;
      const inst = hit?.ev ? { ev: hit.ev, cal: where ?? null, href: hit.obj?.href ?? card.href, etag: hit.obj?.etag ?? null } : null;
      syncs.push(meetingSync(card, change, inst, ctx, ms.leadMs, hit?.obj?.etag ?? (hit ? `${hit.change}` : "gone")));
    }
  }

  // A print not yet listed in cards.json (open or closed) waits REPRINT_MS for Signals, then goes again.
  const due = (map, key) => !map[key] || ctx.now - map[key].at >= REPRINT_MS;
  const events = [];
  let changes = 0;
  for (const e of syncs) {
    if (changes >= MEETING_SYNC_MAX || !due(next.synced, e.id)) continue;
    const n = next.synced[e.id] ? next.synced[e.id].n + 1 : 0;
    next.synced[e.id] = { n, at: ctx.now };
    events.push({ ...e, id: nth(e.id, n) });
    changes++;
  }
  let published = 0;
  for (const inst of plan.publish) {
    if (published >= MEETING_PUBLISH_MAX || !due(next.printed, inst.key)) continue;
    const n = next.printed[inst.key] ? next.printed[inst.key].n + 1 : 0;
    next.printed[inst.key] = { n, at: ctx.now };
    const event = meetingEvent(inst, nth(meetingId(inst.key, inst.ev.start), n), ctx, ms.leadMs);
    if (inst.replaces.length) event.data.replaces = inst.replaces.slice(0, 20);
    events.push(event);
    published++;
  }
  let inWindow = 0;
  for (const inst of instances.values()) if (!notAMeeting(inst.ev, { now: ctx.now, window })) inWindow++;
  return {
    events, owned: plan.owned, state: next, window,
    counts: { inWindow, openCards: open.length, publish: plan.publish.length, changes: syncs.length, byChange: syncs.reduce((by, e) => ({ ...by, [e.data.change]: (by[e.data.change] ?? 0) + 1 }), {}) },
  };
}
