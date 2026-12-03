// Fastmail calendar over CalDAV: changed objects → cal.* events, and the "starts soon" check.
import { parseEvents } from "./ical.mjs";
import { clip, placeHash, shortHash } from "./util.mjs";

const DAY = 86400_000;

/** "Tue 2 Dec, 10:00–10:30" in the user's timezone. */
export function when(ev, tz) {
  const opts = { timeZone: tz, weekday: "short", day: "numeric", month: "short" };
  const day = new Intl.DateTimeFormat("en-GB", opts).format(ev.start);
  if (ev.allDay) return `${day}, all day`;
  const time = (ms) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);
  return `${day}, ${time(ev.start)}–${time(ev.end)}`;
}

/** What makes a change worth an event: not other people's answers, not the user's own answer. */
export const fingerprint = (ev) =>
  shortHash(JSON.stringify([ev.summary, ev.start, ev.end, ev.allDay, ev.status, ev.location, ev.conference, ev.sequence,
    ev.attendees.map((a) => a.address).sort()]));

/** The main VEVENT of a calendar object: the master, else the first override. */
export const mainEvent = (events) => events.find((e) => e.recurrenceId === null) ?? events[0] ?? null;

function eventData(ev, cal, href) {
  return {
    uid: ev.uid,
    href,
    calendar: cal.name,
    calendarHref: cal.href,
    start: ev.start,
    end: ev.end,
    allDay: ev.allDay,
    timeZone: ev.tz,
    location: ev.location ? clip(ev.location, 300) : null,
    conference: ev.conference,
    organizer: ev.organizer,
    attendees: ev.attendees.slice(0, 25).map(({ name, address, status }) => ({ name: clip(name, 100), address, status })),
    attendeeCount: ev.attendees.length,
    myStatus: ev.myStatus,
    iAmOrganizer: ev.iAmOrganizer,
    needsAnswer: !ev.iAmOrganizer && ev.myStatus === "none",
    status: ev.status,
    sequence: ev.sequence,
    recurring: ev.recurring,
    ...(ev.recurrenceId !== null ? { recurrenceId: ev.recurrenceId } : {}),
  };
}

const LABEL = { "cal.new": "New", "cal.changed": "Changed", "cal.cancelled": "Cancelled", "cal.invite": "Invite" };

function toEvent(kind, ev, cal, href, ctx, extra = {}) {
  const by = ev.organizer && !ev.iAmOrganizer ? ` (from ${ev.organizer.name})` : "";
  return {
    kind,
    id: kind === "cal.cancelled" ? `cal:${ev.uid}:cancelled:${ev.start}` : `cal:${ev.uid}:${fingerprint(ev)}`,
    at: ev.lastModified && ev.lastModified <= ctx.now ? ev.lastModified : ctx.now,
    ...(ev.organizer && !ev.iAmOrganizer ? { from: { name: clip(ev.organizer.name, 200), address: ev.organizer.address } } : {}),
    summary: clip(`${LABEL[kind]}: ${ev.summary} — ${when(ev, ctx.tz)}${by}`, 1000),
    ...(ctx.link ? { link: ctx.link } : {}),
    data: { ...eventData(ev, cal, href), ...extra },
  };
}

/**
 * Turns changed calendar objects into events, updating `index` (href → what was last seen).
 * objects: [{href, data}] from one calendar; removed: [href]. Returns the events.
 * ctx: {now, me: Set, tz, link}. A repeat of a change already seen gives the same event id,
 * so a replay after a restart is dropped as a duplicate by Signals.
 */
export function classify({ cal, objects, removed, index, ctx }) {
  const out = [];
  for (const obj of objects) {
    const ev = mainEvent(parseEvents(obj.data, { me: ctx.me, fallbackTz: ctx.tz }));
    if (!ev || !ev.uid) continue;
    const fp = fingerprint(ev);
    const prev = index[obj.href];
    let kind;
    if (prev && prev.fp === fp && !prev.removedAt) kind = prev.kind;
    else if (ev.status === "CANCELLED") kind = "cal.cancelled";
    else if (!prev || prev.removedAt) {
      const recent = ev.created === null || ctx.now - ev.created < 2 * DAY;
      kind = !ev.iAmOrganizer && ev.myStatus === "none" ? "cal.invite" : recent ? "cal.new" : "cal.changed";
    } else kind = "cal.changed";
    const extra = prev && prev.fp !== fp && kind === "cal.changed"
      ? { previous: { summary: prev.summary, start: prev.start, end: prev.end } }
      : prev?.previous && prev.fp === fp ? { previous: prev.previous } : {};
    out.push(toEvent(kind, ev, cal, obj.href, ctx, extra));
    index[obj.href] = { uid: ev.uid, fp, kind, summary: ev.summary, start: ev.start, end: ev.end, recurring: ev.recurring,
      cal: cal.href, ...(extra.previous ? { previous: extra.previous } : {}), seenAt: ctx.now };
  }
  for (const href of removed) {
    const prev = index[href];
    if (!prev) continue; // never seen: nothing useful to say
    if (prev.kind === "cal.cancelled" && !prev.removedAt) {
      index[href] = { ...prev, removedAt: ctx.now };
      continue; // already announced as cancelled, then deleted
    }
    const ev = { uid: prev.uid, summary: prev.summary, start: prev.start, end: prev.end, allDay: false, tz: ctx.tz,
      status: "CANCELLED", sequence: 0, location: null, conference: null, organizer: null, attendees: [], myStatus: null,
      iAmOrganizer: true, recurring: prev.recurring, recurrenceId: null, lastModified: null };
    out.push(toEvent("cal.cancelled", ev, cal, href, ctx, { removed: true }));
    index[href] = { ...prev, kind: "cal.cancelled", removedAt: prev.removedAt ?? ctx.now };
  }
  return out;
}

/** Drops index entries for events that ended over a week ago (not recurring) and old removals. */
export function pruneIndex(index, now) {
  for (const [href, e] of Object.entries(index)) {
    if (e.removedAt && now - e.removedAt > 7 * DAY) delete index[href];
    else if (!e.recurring && e.end && now - e.end > 7 * DAY) delete index[href];
  }
  return index;
}

/**
 * cal.soon events for instances starting within `leadMs` (from a server-expanded range query).
 * Skips all-day, cancelled and declined events. The id is per instance, so each starts one card.
 */
export function soonEvents({ cal, objects, ctx, leadMs }) {
  const out = [];
  for (const obj of objects) {
    for (const ev of parseEvents(obj.data, { me: ctx.me, fallbackTz: ctx.tz })) {
      if (ev.allDay || ev.status === "CANCELLED" || ev.myStatus === "declined") continue;
      const until = ev.start - ctx.now;
      if (until <= 0 || until > leadMs) continue;
      const minutes = Math.max(1, Math.round(until / 60_000));
      out.push({
        kind: "cal.soon",
        id: `soon:${ev.uid}:${ev.start}`,
        at: ctx.now,
        summary: clip(`${ev.summary} starts in ${minutes} minute${minutes === 1 ? "" : "s"} — ${when(ev, ctx.tz)}`, 1000),
        ...(ev.conference ? { link: ev.conference } : ctx.link ? { link: ctx.link } : {}),
        data: { ...eventData(ev, cal, obj.href), minutes },
      });
    }
  }
  return out;
}

// Changes made in Fastmail to the events behind open cards --------------------------------------

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** An href as a map key: the server may percent-encode the same href differently in two answers. */
export const hrefKey = (href) => {
  try {
    return decodeURIComponent(String(href));
  } catch {
    return String(href);
  }
};

/**
 * This source's open calendar cards (from readCards; the card's `ref`, which the rules put there):
 * the "starts soon" and invite cards, with the time, title and place hash they show now. Cards with
 * an action running are left out.
 */
export function calendarCards(cards) {
  return cards
    .filter((c) => (c.kind === "cal.soon" || c.kind === "cal.invite") && typeof c.ref?.uid === "string" && typeof c.ref?.href === "string" && !c.working)
    .map((c) => ({
      id: c.id, kind: c.kind, uid: c.ref.uid, href: c.ref.href, calendarHref: typeof c.ref.calendarHref === "string" ? c.ref.calendarHref : null,
      recurrenceId: num(c.ref.recurrenceId), start: num(c.ref.start), end: num(c.ref.end),
      title: typeof c.ref.title === "string" ? c.ref.title : null, place: typeof c.ref.place === "string" ? c.ref.place : null,
    }));
}

const DAY_MS = 86400_000;
const WEEKDAY = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
/** The local calendar day of `ms` in `tz`, as a day number (days since 1970-01-01). */
function dayNumber(ms, tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz || "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(ms).map((p) => [p.type, p.value]));
  return Date.UTC(+parts.year, +parts.month - 1, +parts.day) / DAY_MS;
}
const weekdayOf = (day) => (((day + 4) % 7) + 7) % 7;
const monthOf = (day) => { const d = new Date(day * DAY_MS); return d.getUTCFullYear() * 12 + d.getUTCMonth(); };

/**
 * Which occurrence (0 = DTSTART's) `occ` is in a series, for the RRULE shapes simple enough to count
 * here (DAILY, WEEKLY with or without plain BYDAY, MONTHLY, YEARLY; INTERVAL, WKST); null otherwise.
 */
function occurrenceIndex(rule, start, occ, tz) {
  const interval = Math.max(1, Number(rule.INTERVAL) || 1);
  if (Object.keys(rule).some((k) => !["FREQ", "INTERVAL", "COUNT", "UNTIL", "WKST", "BYDAY"].includes(k))) return null;
  const d0 = dayNumber(start, tz);
  const d1 = dayNumber(occ, tz);
  if (d1 < d0 || d1 - d0 > 40_000) return null;
  const whole = (n) => (n % interval === 0 ? n / interval : null);
  if (rule.FREQ === "WEEKLY") {
    const days = rule.BYDAY ? rule.BYDAY.split(",").map((x) => WEEKDAY[x]) : [weekdayOf(d0)];
    if (days.some((d) => d === undefined)) return null;
    const wkst = WEEKDAY[rule.WKST ?? "MO"] ?? 1;
    const weekStart = (d) => d - ((weekdayOf(d) - wkst + 7) % 7);
    let count = 0;
    for (let d = d0; d < d1; d++) if (days.includes(weekdayOf(d)) && ((weekStart(d) - weekStart(d0)) / 7) % interval === 0) count++;
    return count;
  }
  if (rule.BYDAY) return null;
  if (rule.FREQ === "DAILY") return whole(d1 - d0);
  if (rule.FREQ === "MONTHLY") return whole(monthOf(d1) - monthOf(d0));
  if (rule.FREQ === "YEARLY") return whole((monthOf(d1) - monthOf(d0)) / 12);
  return null;
}

/** False when the series' RRULE ends before `occ`: past its UNTIL, or past its COUNT. */
export function inSeries(master, occ) {
  if (!master.rrule) return master.recurring || occ === master.start; // RDATE series: not checked here
  const rule = Object.fromEntries(master.rrule.split(";").map((part) => part.split("=")).filter(([k, v]) => k && v).map(([k, v]) => [k.toUpperCase(), v.toUpperCase()]));
  if (rule.UNTIL) {
    const m = rule.UNTIL.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
    // A DATE: through that whole day, in the event's zone. A UTC time: up to it. (A floating time isn't checked.)
    if (m && m[4] === undefined && dayNumber(occ, master.tz) > Date.UTC(+m[1], +m[2] - 1, +m[3]) / DAY_MS) return false;
    if (m && m[7] && occ > Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])) return false;
  }
  if (rule.COUNT) {
    const index = occurrenceIndex(rule, master.start, occ, master.tz);
    if (index !== null && index >= Number(rule.COUNT)) return false;
  }
  return true;
}

/**
 * The occurrence a card shows, in a calendar object as it is now (its parsed VEVENTs), or null
 * when it's gone. An occurrence of a series is its override, else the series moved by as much as
 * the series' own start moved (`prev`: the index entry from before this run); an EXDATE removes
 * it, and so does a series that now ends before it (UNTIL, COUNT, or no RRULE any more).
 */
export function instanceOf(events, card, prev) {
  const mine = events.filter((e) => e.uid === card.uid);
  const master = mine.find((e) => e.recurrenceId === null) ?? null;
  if (card.recurrenceId === null) return master ?? mine[0] ?? null;
  const own = mine.find((e) => e.recurrenceId === card.recurrenceId);
  if (own) return own;
  if (!master) return null;
  if (master.exdates?.includes(card.recurrenceId)) return { ...master, status: "CANCELLED" };
  const shift = num(prev?.start) !== null ? master.start - prev.start : 0;
  const occ = { ...master, recurrenceId: card.recurrenceId, start: card.recurrenceId + shift, end: card.recurrenceId + shift + (master.end - master.start) };
  if (!inSeries(master, occ.start)) return { ...occ, status: "CANCELLED" };
  return master.recurring ? occ : master;
}

const ANSWERED = new Set(["accepted", "declined", "tentative"]);
/** The place a card shows for an event, as eventData and the rules' payload make it. */
export const shownPlace = (ev) => {
  const place = (ev.location ? clip(ev.location, 300) : null) || ev.conference;
  return place ? String(place).slice(0, 500) : null;
};

/**
 * What happened to the event behind each card: [{card, change, ev, obj}], change one of
 * cancelled (gone or STATUS:CANCELLED), answered (an invite the user answered), declined (a soon
 * card's meeting the user declined), moved (a new start or end) or edited (title, place, or
 * another calendar). objects: Map hrefKey → {href, etag, data} of the objects looked at (any
 * calendar); removed: Set of hrefKeys gone. A card whose object went is first looked for by its
 * UID among the objects (an event moved to another calendar is a delete and a create): found, it
 * is that event, never cancelled. A card whose object wasn't looked at is skipped. ctx: {me, tz}.
 */
export function cardChanges({ cards, objects, removed, prevIndex = {}, ctx }) {
  const out = [];
  let byUid = null;
  const parse = (obj) => parseEvents(obj.data, { me: ctx.me, fallbackTz: ctx.tz });
  const elsewhere = (uid) => {
    if (!byUid) {
      byUid = new Map();
      for (const obj of objects.values()) for (const e of parse(obj)) if (e.uid && !byUid.has(e.uid)) byUid.set(e.uid, obj);
    }
    return byUid.get(uid) ?? null;
  };
  for (const card of cards) {
    const key = hrefKey(card.href);
    let obj = removed.has(key) ? null : objects.get(key);
    if (removed.has(key)) {
      obj = elsewhere(card.uid);
      if (!obj) {
        out.push({ card, change: "cancelled", ev: null, obj: null });
        continue;
      }
    }
    if (!obj) continue;
    const ev = instanceOf(parse(obj), card, prevIndex[card.href] ?? prevIndex[obj.href]);
    const relocated = hrefKey(obj.href) !== key;
    let change = null;
    if (!ev || ev.status === "CANCELLED") change = "cancelled";
    else if (card.kind === "cal.invite" && ANSWERED.has(ev.myStatus)) change = "answered";
    else if ((card.kind === "cal.soon" || card.kind === "cal.meeting") && ev.myStatus === "declined") change = "declined";
    else if (ev.start !== card.start || Math.max(ev.end, ev.start) !== card.end) change = "moved";
    else if (relocated || (card.title !== null && clip(ev.summary, 300) !== card.title) || (card.place !== null && placeHash(shownPlace(ev)) !== card.place)) change = "edited";
    if (change) out.push({ card, change, ev: ev ?? null, obj });
  }
  return out;
}

const SYNC_LABEL = { cancelled: "Cancelled", answered: "Answered", declined: "Declined", moved: "Moved", edited: "Changed", left: "Moved", soon: "Starts soon" };

/**
 * A cal.sync event: the event behind an open card changed in Fastmail. data: the card's event id
 * and kind, the change, and the event as it is now (eventData, its title, and for a soon card the
 * minutes to go). The id changes with the object's ETag, so each new change is its own event.
 */
export function calendarSyncEvent({ card, change, ev, obj }, cal, ctx) {
  const shown = ev ?? { start: card.start ?? ctx.now, end: card.end ?? card.start ?? ctx.now, allDay: false };
  const title = ev?.summary ?? card.title ?? "Event";
  const stamp = obj?.etag ?? (ev ? `${ev.start}:${ev.end}:${ev.status}:${ev.myStatus}` : "gone");
  return {
    kind: "cal.sync",
    id: `calsync:${shortHash(card.id)}:${change}:${shortHash(String(stamp))}`,
    at: ctx.now,
    summary: clip(`${SYNC_LABEL[change]} in Fastmail: ${title} — ${when(shown, ctx.tz)}`, 1000),
    ...(ctx.link ? { link: ctx.link } : {}),
    data: {
      card: card.id, cardKind: card.kind, change,
      ...(ev ? eventData(ev, cal ?? { name: null, href: card.calendarHref }, obj?.href ?? card.href) : { uid: card.uid, href: card.href, start: shown.start, end: shown.end }),
      title: clip(title, 300),
      ...(card.kind === "cal.soon" && ev ? { minutes: Math.max(1, Math.round((ev.start - ctx.now) / 60_000)) } : {}),
      previous: { start: card.start, end: card.end },
    },
  };
}

/**
 * Looks for each gone card's event in `calendars` by its UID (an event moved to another calendar),
 * adding what it finds to `objects` (and to `calOf`, hrefKey → calendar). Reads only.
 */
export async function findMoved({ dav, cards, objects, removed, calendars, calOf = new Map() }) {
  const lost = [...new Set(cards.filter((c) => removed.has(hrefKey(c.href))).map((c) => c.uid))];
  for (const uid of lost) {
    const known = [...objects.values()].some((obj) => parseEvents(obj.data).some((e) => e.uid === uid));
    if (known) continue;
    for (const cal of calendars ?? []) {
      const [hit] = await dav.byUid(cal.href, uid);
      if (hit && !removed.has(hrefKey(hit.href))) {
        objects.set(hrefKey(hit.href), hit);
        calOf.set(hrefKey(hit.href), cal);
        break;
      }
    }
  }
}

/**
 * Checks open cards against the calendar now, for a resync (an expired sync token) or the live
 * check: reads each card's object (multiget, then a GET for any it didn't answer, so only a 404
 * counts as gone), and looks for a gone one's UID in `calendars` (moved to another calendar).
 * Returns cardChanges' list. Reads only.
 */
export async function checkCalendarCards({ dav, cards, prevIndex = {}, ctx, calendars = [], calOf = new Map() }) {
  const objects = new Map();
  const removed = new Set();
  const byCal = new Map();
  for (const card of cards) {
    const cal = card.calendarHref ?? card.href.replace(/[^/]*$/, "");
    byCal.set(cal, [...(byCal.get(cal) ?? []), card]);
  }
  for (const [cal, list] of byCal) {
    const hrefs = [...new Set(list.map((c) => c.href))];
    for (let i = 0; i < hrefs.length; i += 50) {
      for (const obj of await dav.multiget(cal, hrefs.slice(i, i + 50))) objects.set(hrefKey(obj.href), obj);
    }
    for (const href of hrefs) {
      if (objects.has(hrefKey(href))) continue;
      try {
        const { data, etag } = await dav.get(href);
        objects.set(hrefKey(href), { href, etag, data });
      } catch (err) {
        if (err.status === 404 || err.status === 410) removed.add(hrefKey(href));
        else if (!err.status) throw err;
      }
    }
  }
  await findMoved({ dav, cards, objects, removed, calendars, calOf });
  return cardChanges({ cards, objects, removed, prevIndex, ctx });
}
