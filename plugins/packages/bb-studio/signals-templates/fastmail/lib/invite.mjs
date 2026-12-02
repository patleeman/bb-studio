// Answering calendar invites through CalDAV: set the user's PARTSTAT on the event and PUT it back.
// Fastmail's CalDAV server does the scheduling itself (implicit scheduling, RFC 6638): when an
// attendee's PARTSTAT changes it sends the iTIP REPLY to the organizer, so no mail is sent here.
import { watchedCalendars } from "./account.mjs";
import { parseEvents, setPartstat } from "./ical.mjs";

export const ANSWERS = { accept: "accepted", accepted: "accepted", decline: "declined", declined: "declined", tentative: "tentative", maybe: "tentative" };

const holds = (data, uid) => parseEvents(data).some((e) => e.uid === uid);

/**
 * The object holding an event: by href when known and it still holds the uid (parsed, not a
 * substring), else a UID search across the watched calendars. Every href, ours or the server's,
 * goes through CalDav.url, which refuses any origin but the CalDAV server's.
 */
export async function findEvent(dav, settings, { uid, href }) {
  if (href) {
    try {
      const { data, etag } = await dav.get(href);
      if (!uid || holds(data, uid)) return { href, data, etag };
    } catch (err) {
      if (err.status !== 404) throw err;
    }
  }
  if (!uid) throw new Error("no event uid");
  for (const cal of await watchedCalendars(dav, settings)) {
    const [hit] = await dav.byUid(cal.href, uid);
    if (hit) {
      const fresh = await dav.get(hit.href);
      if (holds(fresh.data, uid)) return { href: hit.href, data: fresh.data, etag: fresh.etag };
    }
  }
  throw new Error("the event is no longer in the calendar");
}

/**
 * Answers an invite: the series (recurrenceId null: the master only) or one occurrence
 * (recurrenceId in ms: its override, added when missing). Returns {href, answer, summary,
 * organizer}. With dryRun, makes no change. The PUT carries If-Match with the ETag just read; when
 * the event changed in between (HTTP 412) it reads it again and tries once more.
 */
export async function answerInvite({ dav, settings, me, uid, href, recurrenceId = null, answer, dryRun = false }) {
  const status = ANSWERS[String(answer).toLowerCase()];
  if (!status) throw new Error(`the answer must be accept, decline or tentative, not "${answer}"`);
  for (let attempt = 0; attempt < 2; attempt++) {
    const found = await findEvent(dav, settings, { uid, href });
    const events = parseEvents(found.data, { me, fallbackTz: settings.timezone }).filter((e) => !uid || e.uid === uid);
    const master = events.find((e) => e.recurrenceId === null) ?? events[0];
    const ev = (recurrenceId === null ? master : events.find((e) => e.recurrenceId === recurrenceId)) ?? master;
    if (!ev) throw new Error("the event is no longer in the calendar");
    if (ev.iAmOrganizer && !ev.attendees.some((a) => me.has(a.address))) throw new Error("you organize this event; there is nothing to answer");
    const { ics, changed } = setPartstat(found.data, me, status, { uid: ev.uid, recurrenceId, fallbackTz: settings.timezone });
    if (!changed) throw new Error(recurrenceId === null ? "you aren't an attendee of this event" : "you aren't an attendee of that occurrence");
    const result = { href: found.href, answer: status, summary: ev.summary, organizer: ev.organizer?.name ?? null, ...(recurrenceId !== null ? { recurrenceId } : {}) };
    if (dryRun) return { ...result, dryRun: true };
    if (!found.etag) throw new Error("the server gave no ETag for the event; not writing without one");
    try {
      await dav.put(found.href, ics, found.etag);
      return result;
    } catch (err) {
      if (err.status !== 412) throw err;
      if (attempt) throw new Error("the event kept changing while answering; try again");
      href = found.href;
    }
  }
  throw new Error("unreachable");
}

/**
 * Invites waiting for an answer in the next `days` days, one per UID: [{uid, href, summary, start,
 * organizer}]. The server expands series into occurrences, so this lists the series; answering it
 * answers the series (pass a recurrence id to answer one occurrence).
 */
export async function pendingInvites({ dav, settings, me, days = 60, now = Date.now() }) {
  const out = new Map();
  for (const cal of await watchedCalendars(dav, settings)) {
    for (const obj of await dav.range(cal.href, now, now + days * 86400_000)) {
      for (const ev of parseEvents(obj.data, { me, fallbackTz: settings.timezone })) {
        if (ev.iAmOrganizer || ev.myStatus !== "none" || ev.status === "CANCELLED" || out.has(ev.uid)) continue;
        out.set(ev.uid, { uid: ev.uid, href: obj.href, calendar: cal.name, summary: ev.summary, start: ev.start, end: ev.end, organizer: ev.organizer });
      }
    }
  }
  return [...out.values()].sort((a, b) => a.start - b.start);
}
