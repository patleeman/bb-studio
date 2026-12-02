// Fastmail calendar over CalDAV: changed objects → cal.* events, and the "starts soon" check.
import { parseEvents } from "./ical.mjs";
import { clip, shortHash } from "./util.mjs";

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
 * This source's open calendar cards (from readCards): the "starts soon" and invite cards, with the
 * time and title they show now. Cards with an action running are left out.
 */
export function calendarCards(cards) {
  return cards
    .filter((c) => (c.kind === "cal.soon" || c.kind === "cal.invite") && typeof c.data?.uid === "string" && typeof c.data?.href === "string" && !c.working)
    .map((c) => ({
      id: c.id, kind: c.kind, uid: c.data.uid, href: c.data.href, calendarHref: c.data.calendarHref ?? null,
      recurrenceId: num(c.data.recurrenceId),
      start: num(c.payload?.start) ?? num(c.data.start), end: num(c.payload?.end) ?? num(c.data.end),
      title: typeof c.payload?.title === "string" ? c.payload.title : null,
      location: typeof c.payload?.location === "string" ? c.payload.location : null,
    }));
}

/**
 * The occurrence a card shows, in a calendar object as it is now (its parsed VEVENTs), or null
 * when it's gone. An occurrence of a series is its override, else the series moved by as much as
 * the series' own start moved (`prev`: the index entry from before this run); an EXDATE removes it.
 */
export function instanceOf(events, card, prev) {
  const mine = events.filter((e) => e.uid === card.uid);
  const master = mine.find((e) => e.recurrenceId === null) ?? null;
  if (card.recurrenceId === null) return master ?? mine[0] ?? null;
  const own = mine.find((e) => e.recurrenceId === card.recurrenceId);
  if (own) return own;
  if (!master) return null;
  if (master.exdates?.includes(card.recurrenceId)) return { ...master, status: "CANCELLED" };
  if (!master.recurring) return master;
  const shift = num(prev?.start) !== null ? master.start - prev.start : 0;
  return { ...master, recurrenceId: card.recurrenceId, start: card.recurrenceId + shift, end: card.recurrenceId + shift + (master.end - master.start) };
}

const ANSWERED = new Set(["accepted", "declined", "tentative"]);
/** The place a card shows for an event, as eventData and the rules' payload make it. */
const shownPlace = (ev) => {
  const place = (ev.location ? clip(ev.location, 300) : null) || ev.conference;
  return place ? String(place).slice(0, 500) : null;
};

/**
 * What happened to the event behind each card: [{card, change, ev, obj}], change one of
 * cancelled (gone or STATUS:CANCELLED), answered (an invite the user answered), declined (a soon
 * card's meeting the user declined), moved (a new start or end) or edited (title or place).
 * objects: Map hrefKey → {href, etag, data} of the objects looked at; removed: Set of hrefKeys gone.
 * A card whose object wasn't looked at is skipped. ctx: {me, tz}.
 */
export function cardChanges({ cards, objects, removed, prevIndex = {}, ctx }) {
  const out = [];
  for (const card of cards) {
    const key = hrefKey(card.href);
    if (removed.has(key)) {
      out.push({ card, change: "cancelled", ev: null, obj: null });
      continue;
    }
    const obj = objects.get(key);
    if (!obj) continue;
    const ev = instanceOf(parseEvents(obj.data, { me: ctx.me, fallbackTz: ctx.tz }), card, prevIndex[card.href] ?? prevIndex[obj.href]);
    let change = null;
    if (!ev || ev.status === "CANCELLED") change = "cancelled";
    else if (card.kind === "cal.invite" && ANSWERED.has(ev.myStatus)) change = "answered";
    else if (card.kind === "cal.soon" && ev.myStatus === "declined") change = "declined";
    else if (ev.start !== card.start || Math.max(ev.end, ev.start) !== card.end) change = "moved";
    else if ((card.title !== null && clip(ev.summary, 300) !== card.title) || (card.location ?? null) !== shownPlace(ev)) change = "edited";
    if (change) out.push({ card, change, ev: ev ?? null, obj });
  }
  return out;
}

const SYNC_LABEL = { cancelled: "Cancelled", answered: "Answered", declined: "Declined", moved: "Moved", edited: "Changed" };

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
 * Checks open cards against the calendar now, for a resync (an expired sync token) or the live
 * check: reads each card's object (multiget, then a GET for any it didn't answer, so only a 404
 * counts as gone). Returns cardChanges' list. Reads only.
 */
export async function checkCalendarCards({ dav, cards, prevIndex = {}, ctx }) {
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
  return cardChanges({ cards, objects, removed, prevIndex, ctx });
}
