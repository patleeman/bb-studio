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
