// Answering calendar invites through CalDAV: set the user's PARTSTAT on the event and PUT it back.
// Fastmail's CalDAV server does the scheduling itself (implicit scheduling, RFC 6638): when an
// attendee's PARTSTAT changes it sends the iTIP REPLY to the organizer, so no mail is sent here.
import { watchedCalendars } from "./account.mjs";
import { parseEvents, setPartstat } from "./ical.mjs";

export const ANSWERS = { accept: "accepted", accepted: "accepted", decline: "declined", declined: "declined", tentative: "tentative", maybe: "tentative" };

/** The object holding an event: by href when known (and still holding the uid), else a UID search. */
export async function findEvent(dav, settings, { uid, href }) {
  if (href) {
    try {
      const { data, etag } = await dav.get(href);
      if (!uid || data.includes(uid)) return { href, data, etag };
    } catch (err) {
      if (err.status !== 404) throw err;
    }
  }
  if (!uid) throw new Error("no event uid");
  for (const cal of await watchedCalendars(dav, settings)) {
    const [hit] = await dav.byUid(cal.href, uid);
    if (hit) {
      const fresh = await dav.get(hit.href);
      return { href: hit.href, data: fresh.data, etag: fresh.etag ?? hit.etag };
    }
  }
  throw new Error("the event is no longer in the calendar");
}

/**
 * Answers an invite. Returns {href, answer, summary, organizer}. With dryRun, makes no change.
 * Retries once when the event changed between the read and the write (HTTP 412).
 */
export async function answerInvite({ dav, settings, me, uid, href, answer, dryRun = false }) {
  const status = ANSWERS[String(answer).toLowerCase()];
  if (!status) throw new Error(`the answer must be accept, decline or tentative, not "${answer}"`);
  for (let attempt = 0; attempt < 2; attempt++) {
    const found = await findEvent(dav, settings, { uid, href });
    const [ev] = parseEvents(found.data, { me, fallbackTz: settings.timezone }).filter((e) => !uid || e.uid === uid);
    if (!ev) throw new Error("the event is no longer in the calendar");
    if (ev.iAmOrganizer && !ev.attendees.some((a) => me.has(a.address))) throw new Error("you organize this event; there is nothing to answer");
    const { ics, changed } = setPartstat(found.data, me, status);
    if (!changed) throw new Error("you aren't an attendee of this event");
    const result = { href: found.href, answer: status, summary: ev.summary, organizer: ev.organizer?.name ?? null };
    if (dryRun) return { ...result, dryRun: true };
    try {
      await dav.put(found.href, ics, found.etag ?? undefined);
      return result;
    } catch (err) {
      if (err.status !== 412 || attempt) throw err;
      href = found.href;
    }
  }
  throw new Error("unreachable");
}

/** Invites waiting for an answer in the next `days` days: [{uid, href, summary, start, organizer}]. */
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
