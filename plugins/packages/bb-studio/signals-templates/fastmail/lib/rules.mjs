// The Fastmail rules: what each mail and calendar event becomes. Pure functions; the `rules`
// scripts feed them stdin and the source folder's settings and caches.
import { when } from "./calendar.mjs";
import { httpsLink } from "./ical.mjs";
import { meetingWindow } from "./meetings.mjs";
import { clip, lower, placeHash } from "./util.mjs";

const HOUR = 3600_000;

/** Sender local parts that are never a person. */
const NO_REPLY = /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|notifications?|notify|mailer-daemon|postmaster|bounces?|newsletters?|news|marketing|promo(?:tions)?|updates?|alerts?|automated|digest|mailer)(?:[+._-].*)?$/i;

const localPart = (address) => lower(address).split("@")[0];
const domainOf = (address) => lower(address).split("@")[1] ?? "";

/**
 * The named filters (settings.mailFilters) that can be turned back on one at a time while
 * settings.mailFilter is "none". The first four match automatedReason's branches; "jev" asks Jev
 * about the rest, as the "rules" mode does.
 */
export const MAIL_FILTERS = ["bulk", "no-reply", "drop-senders", "newsletter", "jev"];

/**
 * Why a mail is automated (a short reason), or null for mail that looks like it's from a person.
 * `only`: check just these named filters (MAIL_FILTERS); omitted, every one.
 */
export function automatedReason(data, from, settings = {}, only = null) {
  const on = (name) => !only || only.has(name);
  const auto = lower(data.autoSubmitted);
  if (on("bulk") && auto && auto !== "no") return `Auto-Submitted: ${auto}`;
  const precedence = lower(data.precedence);
  if (on("bulk") && ["bulk", "junk", "list"].includes(precedence)) return `Precedence: ${precedence}`;
  if (on("no-reply") && from?.address && NO_REPLY.test(localPart(from.address))) return "no-reply sender";
  for (const pattern of on("drop-senders") ? settings.dropSenders ?? [] : []) {
    let re;
    try {
      re = new RegExp(pattern, "i");
    } catch {
      continue; // a bad pattern in settings skips itself, not every mail
    }
    if (re.test(lower(from?.address))) return `sender matches ${pattern}`;
  }
  if (on("newsletter") && data.listId) return "mailing list";
  if (on("newsletter") && data.listUnsubscribe) return "newsletter (List-Unsubscribe)";
  if (on("bulk") && data.autoResponseSuppress) return "automated (X-Auto-Response-Suppress)";
  return null;
}

/** Hard signs a machine sent it: a reply in the user's thread from these is still dropped. */
const isMachine = (data, from) =>
  (lower(data.autoSubmitted) && lower(data.autoSubmitted) !== "no") || ["bulk", "junk"].includes(lower(data.precedence)) ||
  (from?.address && NO_REPLY.test(localPart(from.address)));

/** At most this many suggestions for Forward's recipients. */
export const FORWARD_SUGGESTIONS = 20;

/**
 * Forward's suggested recipients: people the user forwarded to recently, then the people they
 * wrote to most recently (the correspondents cache's `recent`), never the sender or the user.
 */
export function forwardSuggestions(recent, sender) {
  const out = [];
  const skip = lower(sender);
  for (const pass of [true, false]) {
    for (const r of recent ?? []) {
      if (out.length >= FORWARD_SUGGESTIONS) return out;
      if (!r?.address || r.address === skip || Boolean(r.forward) !== pass || out.some((o) => o.address === r.address)) continue;
      out.push({ ...(r.name ? { name: r.name } : {}), address: r.address });
    }
  }
  return out;
}

/** The actions that run actions/mail (the feed merges these onto the email kind's defaults). */
const mailScript = (id, extra = {}) => ({ id, type: "script", script: "mail", ...extra });

const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const listed = (addresses, max) => {
  const text = addresses.join(", ");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

/**
 * Who Send reply writes to, as actions/mail picks it: the message's Reply-To, else its sender.
 * `elsewhere`: Reply-To names someone other than the sender, so the card says so and Send asks.
 */
export function replyTarget(event) {
  const from = event.from?.address;
  const replyTo = (event.data?.replyTo ?? []).filter((a) => typeof a === "string" && a);
  const to = replyTo.length ? replyTo : from ? [from] : [];
  return { to, elsewhere: replyTo.length > 0 && replyTo.some((a) => !same(a, from)) };
}

/**
 * The email card for a mail.new event: the message; Archive (the primary), Send reply, Forward and
 * Mark read through actions/mail (with no draft yet, the feed shows Send reply as Draft reply,
 * which wakes Comms through Signals to write one); Snooze and Won't reply from the feed; Open in
 * Fastmail from payload.mail.url. `contacts`: Forward's suggestions. Signals may move another of
 * these to the front (rank, settings.primaryRanking: docs/signals.md, "Ranking an email's primary");
 * once a draft is on the card, Send reply leads.
 */
export function emailCard(event, contacts = []) {
  const d = event.data ?? {};
  const from = event.from ?? { name: "Unknown sender" };
  const subject = d.subject || "(no subject)";
  const target = replyTarget(event);
  const send = target.elsewhere
    ? mailScript("send", { confirm: `Send your reply to ${listed(target.to, 120)}? That's the message's Reply-To, not the sender${from.address ? ` (${listed([from.address], 100)})` : ""}.` })
    : mailScript("send");
  return {
    kind: "email",
    title: `${from.name}: ${subject}`.slice(0, 300),
    summary: event.summary,
    ...(target.elsewhere ? { reason: `Reply goes to ${listed(target.to, 200)}, not the sender` } : {}),
    payload: {
      from: { name: from.name, ...(from.address ? { address: from.address } : {}) },
      ...(d.to?.length ? { to: d.to.slice(0, 50).map((address) => ({ name: address, address })) } : {}),
      subject: subject.slice(0, 500),
      received: event.at,
      body: d.text || d.preview || "",
      mail: { emailId: d.emailId, ...(d.threadId ? { threadId: d.threadId } : {}), ...(event.link ? { url: event.link } : {}) },
      ...(target.to.length ? { replyTo: target.to.slice(0, 50).map((address) => ({ name: address, address })) } : {}),
      ...(contacts.length ? { forwardTo: contacts } : {}),
    },
    actions: [mailScript("archive"), send, mailScript("forward"), "snooze", mailScript("read"), "wont_do"],
    finish: "archive",
    // What the source needs to find the message again (cards.json): ids and the subject, no body or addresses.
    ref: { emailId: d.emailId, ...(d.threadId ? { threadId: d.threadId } : {}), ...(d.mailboxIds?.length ? { mailboxIds: d.mailboxIds.slice(0, 20) } : {}), subject: clip(subject, 300) },
  };
}

/**
 * The mail filter in use: "none" (every email a card) by default when mailCards is on, else
 * "rules". "none" needs mailCards: without cards there is nothing to show every email as.
 */
export function mailFilterOf(settings) {
  if (settings.mailCards !== true) return "rules";
  return settings.mailFilter === "rules" ? "rules" : "none";
}

/** Why the rules would wake Comms for this mail (the note), or null: the "rules" mode's wake rows. */
function wakeReason(data, from, { settings, known }) {
  if (data.repliesToMyThread && !isMachine(data, from)) return "reply in your thread";
  if (automatedReason(data, from, settings)) return null;
  const address = lower(from?.address);
  if (address && known.has(address)) return "known correspondent";
  if (address && (settings.knownDomains ?? []).map(lower).includes(domainOf(address))) return "known domain";
  return null;
}

/**
 * One mail.new event's result.
 * ctx: {settings, known: Set<address>, recent?: the cache's recent recipients} (known: people
 * the user has sent mail to).
 *
 * settings.mailFilter "rules" (mailFilterOf): mail the rules pick wakes Comms, or with
 * settings.mailCards becomes an email card that acts on the message; automated mail drops; Jev is
 * asked about the rest.
 *
 * "none": every email is a card; only mail the user sent is dropped. When the rules would wake
 * Comms (a reply in the user's thread, a known correspondent or domain), the card result carries
 * `wake`, so Comms is woken too and can put a reply draft on the card. settings.mailFilters turns
 * named filters (MAIL_FILTERS) back on: an automated one drops what it matches (never a reply in
 * the user's thread from a person, as in "rules"); "jev" asks Jev about mail no wake is for.
 */
export function decideMail(event, { settings, known, recent = [] }) {
  const data = event.data ?? {};
  const from = event.from ?? null;
  const comms = settings.commsOwner || undefined;
  const cards = settings.mailCards === true && Boolean(data.emailId);
  const card = () => emailCard(event, forwardSuggestions(recent, from?.address));
  if (data.isFromMe) return { id: event.id, result: "drop", note: "sent by you" };
  if (cards && mailFilterOf(settings) === "none") return decideMailUnfiltered(event, { settings, known }, card);
  const wake = (note) => (cards
    ? { id: event.id, result: "card", priority: "normal", card: card(), note }
    : { id: event.id, result: "wake", ...(comms ? { owner: comms } : {}), priority: "normal", note });
  if (data.repliesToMyThread && !isMachine(data, from)) return wake("reply in your thread");
  const automated = automatedReason(data, from, settings);
  if (automated) return { id: event.id, result: "drop", note: automated };
  const address = lower(from?.address);
  if (address && known.has(address)) return wake("known correspondent");
  if (address && (settings.knownDomains ?? []).map(lower).includes(domainOf(address))) return wake("known domain");
  return jevAsk(event, settings, cards ? card() : null);
}

/** The "rules" mode's question to Jev about an unknown sender; its fallback is the digest. */
function jevAsk(event, settings, card) {
  const comms = settings.commsOwner || undefined;
  return {
    id: event.id,
    result: "ask",
    ...(comms ? { owner: comms } : {}),
    question: `Does this need ${settings.userName || "the user"}?`,
    options: { [card ? "card" : "wake"]: "It needs a reply or a decision", digest: "FYI only", drop: "Spam, marketing or automated" },
    ...(card ? { card } : {}),
    fallback: "digest",
    note: "unknown sender",
  };
}

/** mailFilter "none": see decideMail. */
function decideMailUnfiltered(event, ctx, card) {
  const { settings } = ctx;
  const data = event.data ?? {};
  const from = event.from ?? null;
  const comms = settings.commsOwner || undefined;
  const filters = new Set((Array.isArray(settings.mailFilters) ? settings.mailFilters : []).map((name) => lower(name)).filter((name) => MAIL_FILTERS.includes(name)));
  const reason = wakeReason(data, from, ctx);
  if (reason !== "reply in your thread") {
    const filtered = automatedReason(data, from, settings, filters);
    if (filtered) return { id: event.id, result: "drop", note: filtered };
  }
  if (reason) return { id: event.id, result: "card", priority: "normal", card: card(), note: reason, wake: { ...(comms ? { owner: comms } : {}), note: reason } };
  if (filters.has("jev")) return jevAsk(event, settings, card());
  return { id: event.id, result: "card", priority: "normal", card: card(), note: "no filter" };
}

const ATTENDEE_RESPONSE = new Set(["accepted", "declined", "tentative", "none"]);

const eventPayload = (data, title) => ({
  title,
  start: data.start,
  end: Math.max(data.end, data.start),
  ...(data.allDay ? { allDay: true } : {}),
  ...(data.location || data.conference ? { location: String(data.location || data.conference).slice(0, 500) } : {}),
  ...(data.attendees?.length
    ? { attendees: data.attendees.map((a) => ({ name: a.name || a.address, ...(ATTENDEE_RESPONSE.has(a.status) ? { response: a.status } : {}) })) }
    : {}),
  ...(data.calendar ? { calendar: String(data.calendar).slice(0, 200) } : {}),
});

/**
 * What the calendar source needs to find a card's event again (cards.json): its ids, the time and
 * title the card shows, and a hash of its place. No attendees, no description.
 */
const calendarRef = (d, payload) => ({
  uid: d.uid, href: d.href, ...(d.calendarHref ? { calendarHref: d.calendarHref } : {}),
  ...(typeof d.recurrenceId === "number" ? { recurrenceId: d.recurrenceId } : {}),
  start: payload.start, end: payload.end, title: payload.title, place: placeHash(payload.location),
});

const titleOf = (event) => (typeof event.data?.title === "string" && event.data.title
  ? event.data.title.slice(0, 300)
  : String(event.summary).replace(/^(New|Changed|Cancelled|Invite): /, "").split(" — ")[0].slice(0, 300) || "Event");

/**
 * The "starts in N minutes" card, for events with an https call link. Its primary, Join, is the
 * link itself: the app opens it on the device showing the card and marks the card done (the feed
 * allows a link primary only here). No action script; the feed draws Snooze itself.
 */
export function soonCard(event) {
  const d = event.data;
  const title = event.data?.title ? titleOf(event) : `${titleOf(event).replace(/ starts in \d+ minutes?$/, "")}`;
  const payload = eventPayload(d, title);
  return {
    kind: "event",
    title: `${title} in ${d.minutes} min`.slice(0, 300),
    summary: event.summary,
    payload,
    primary: { id: "join", label: "Join", href: httpsLink(d.conference) },
    expiresAt: Math.max(d.end, d.start + 60_000),
    ref: calendarRef(d, payload),
  };
}

/** Where "Open in Fastmail" goes when settings.calendarLink is empty or not https. */
const FASTMAIL_CALENDAR = "https://app.fastmail.com/calendar/";

/**
 * A meeting's card (a cal.meeting event, or a cal.sync update of one): kind `event`, anchored at
 * its start in Now & next, with its end, place, attendees and calendar, leaving at its end
 * (expiresAt). Its actions: Open in Fastmail, then Join (the call link), the feed's Snooze and
 * Won't go. In its last minutes (data.soon) Join leads and closes the card when tapped (the
 * "starts soon" card it replaces did the same); the rules raise its priority then.
 */
export function meetingCard(event, settings = {}) {
  const d = event.data;
  const title = titleOf(event);
  const payload = eventPayload(d, title);
  const join = httpsLink(d.conference);
  const open = { id: "calendar", label: "Open in Fastmail", type: "link", href: httpsLink(settings.calendarLink) ?? FASTMAIL_CALENDAR };
  const soon = d.soon === true;
  const actions = soon && join
    ? [{ id: "join", label: "Join", type: "link", href: join, outcome: "done" }, open, "snooze", "wont_do"]
    : [open, ...(join ? [{ id: "join", label: "Join", type: "link", href: join }] : []), "snooze", "wont_do"];
  const shown = { start: d.start, end: Math.max(d.end, d.start), allDay: false };
  return {
    kind: "event",
    title,
    summary: clip(`${when(shown, settings.timezone || "UTC")}${payload.location ? ` · ${payload.location}` : ""}`, 1000),
    payload,
    actions,
    expiresAt: Math.max(d.end, d.start + 60_000),
    ref: { ...calendarRef(d, payload), ...(soon ? { soon: true } : {}) },
  };
}

/** An invite card whose buttons answer it through CalDAV (actions/answer-invite). */
export function inviteCard(event) {
  const d = event.data;
  const title = titleOf(event);
  const base = eventPayload(d, title);
  return {
    kind: "invite",
    title: `Invite: ${title}`.slice(0, 300),
    summary: event.summary,
    ref: calendarRef(d, base),
    payload: { ...base, organizer: { name: d.organizer?.name || d.organizer?.address || "Organizer", ...(d.organizer?.address ? { address: d.organizer.address } : {}) }, response: "none" },
    primary: { id: "accept", label: "Accept" },
    secondary: [{ id: "tentative", label: "Maybe" }, { id: "decline", label: "Decline" }],
    expiresAt: Math.max(d.end, d.start),
    action: "answer-invite",
  };
}

/** Where a sync update says the change happened (the card's note and its Handled row). */
export const SYNC_NOTE = "in Fastmail";

/**
 * A mail.sync event (the source saw the mail behind an open card change in Fastmail): read marks
 * the card read and keeps it; archived, deleted and replied close it with that outcome.
 */
export function decideMailSync(event, { now = Date.now() } = {}) {
  const d = event.data ?? {};
  const known = ["read", "archived", "deleted", "replied", "forwarded", "junk", "filed", "snoozed"];
  if (typeof d.card !== "string" || !known.includes(d.change)) return { id: event.id, result: "drop", note: "unknown mail change" };
  if (d.change === "read") return { id: event.id, result: "drop", note: `read ${SYNC_NOTE}`, updates: [{ id: d.card, read: true }] };
  if (d.change === "snoozed") {
    // Snoozed in Fastmail: the card sleeps as long; with no wake time, it stays as it is.
    if (typeof d.until !== "number" || d.until <= now) return { id: event.id, result: "drop", note: `snoozed ${SYNC_NOTE}, no wake time` };
    return { id: event.id, result: "drop", note: `snoozed ${SYNC_NOTE}`, updates: [{ id: d.card, snooze: d.until }] };
  }
  if (d.change === "filed") {
    const note = `in ${String(d.folder || "a folder").replace(/\s+/g, " ").slice(0, 60)} ${SYNC_NOTE}`;
    return { id: event.id, result: "drop", note: `filed ${note}`, updates: [{ id: d.card, close: "filed", note }] };
  }
  return { id: event.id, result: "drop", note: `${d.change} ${SYNC_NOTE}`, updates: [{ id: d.card, close: d.change, note: SYNC_NOTE }] };
}

/**
 * A cal.sync event (the event behind an open soon or invite card changed in Fastmail):
 * - cancelled or deleted: the card closes as cancelled;
 * - an invite answered: it closes with the answer (accepted, declined, tentative); a soon card's
 *   meeting declined closes as declined;
 * - moved or edited: the card is published again with the new time (its anchor follows the
 *   payload) and expiry; a soon card whose meeting moved more than 2 h away (or is over), or lost
 *   its call link, closes as moved.
 */
export function decideCalendarSync(event, { now, settings = {} }) {
  const d = event.data ?? {};
  const close = (outcome, note) => ({ id: event.id, result: "drop", note: `${note} ${SYNC_NOTE}`, updates: [{ id: d.card, close: outcome, note: SYNC_NOTE }] });
  if (typeof d.card !== "string" || !["cal.soon", "cal.invite", "cal.meeting"].includes(d.cardKind)) return { id: event.id, result: "drop", note: "unknown calendar change" };
  if (d.cardKind === "cal.meeting") return decideMeetingSync(event, { now, settings, close });
  if (d.change === "cancelled") return close("cancelled", "cancelled");
  if (d.change === "answered" && ["accepted", "declined", "tentative"].includes(d.myStatus)) return close(d.myStatus, `answered ${d.myStatus}`);
  if (d.change === "declined") return close("declined", "declined");
  if (d.change !== "moved" && d.change !== "edited") return { id: event.id, result: "drop", note: "unknown calendar change" };
  if (typeof d.start !== "number" || typeof d.end !== "number") return { id: event.id, result: "drop", note: "no time" };
  if (d.cardKind === "cal.soon") {
    if (d.start - now > 2 * HOUR || Math.max(d.end, d.start + 60_000) <= now) return close("moved", "moved");
    if (!httpsLink(d.conference)) return close("moved", "lost its call link");
    const minutes = Math.max(1, Math.round((d.start - now) / 60_000));
    return { id: event.id, result: "drop", note: `${d.change} ${SYNC_NOTE}`, updates: [{ id: d.card, card: soonCard({ ...event, data: { ...d, minutes } }) }] };
  }
  return { id: event.id, result: "drop", note: `${d.change} ${SYNC_NOTE}`, updates: [{ id: d.card, card: inviteCard(event) }] };
}

/**
 * A change to a meeting card (lib/meetings.mjs): cancelled, declined and left (moved out of the
 * window) close it, with a Handled row ("Cancelled in Fastmail: Standup"); moved, edited and soon
 * publish it again in place, urgent in its last minutes. A meeting moved to before now closes as moved.
 */
function decideMeetingSync(event, { now, settings, close }) {
  const d = event.data;
  if (d.change === "cancelled") return close("cancelled", "cancelled");
  if (d.change === "declined") return close("declined", "declined");
  if (d.change === "left") return close("moved", "moved");
  if (!["moved", "edited", "soon"].includes(d.change)) return { id: event.id, result: "drop", note: "unknown calendar change" };
  if (typeof d.start !== "number" || typeof d.end !== "number") return { id: event.id, result: "drop", note: "no time" };
  if (Math.max(d.end, d.start + 60_000) <= now) return close("moved", "moved");
  const note = d.change === "soon" ? "starts soon: raised, Join first" : `${d.change} ${SYNC_NOTE}`;
  return { id: event.id, result: "drop", note, updates: [{ id: d.card, card: meetingCard(event, settings), priority: d.soon === true ? "urgent" : "normal" }] };
}

/** What Home should do with its own meeting item for a calendar change (Home owns those items; Signals never edits them). */
function homeNote(event, urgency) {
  const d = event.data ?? {};
  const moved = event.kind === "cal.changed" && d.previous && (d.previous.start !== d.start || d.previous.end !== d.end);
  const what = event.kind === "cal.cancelled"
    ? `cancelled ${SYNC_NOTE}: close your Now & next item for this meeting (uid in data)`
    : moved ? `moved ${SYNC_NOTE}: update your Now & next item to the new time (data.previous has the old one)`
      : event.kind === "cal.changed" ? `changed ${SYNC_NOTE}: update your Now & next item if it shows this meeting` : null;
  return (what ? `${urgency}; ${what}` : urgency).slice(0, 200);
}

/**
 * One calendar event's result. ctx: {settings, now}.
 * - cal.meeting: the meeting card (urgent in its last minutes).
 * - cal.soon: the template card (urgent, so quiet hours don't hold it) when there's a call link;
 *   without one there's nothing to join. Meetings with a meeting card get none.
 * - cal.invite: an invite card (Accept, Maybe, Decline); with settings.invites "wake", wake Comms.
 * - cal.new / changed / cancelled that meeting cards show (data.meetingCards, at the new or the
 *   old time in the window): drop, the card shows it.
 * - other cal.new / changed / cancelled within 24 h (either the new or the old time): wake Home,
 *   urgent within 2 h. Later ones go to the digest; events the user declined too.
 */
export function decideCalendar(event, { settings, now }) {
  const d = event.data ?? {};
  const home = settings.homeOwner || undefined;
  const comms = settings.commsOwner || undefined;
  if (event.kind === "cal.meeting") {
    if (typeof d.start !== "number" || typeof d.end !== "number") return { id: event.id, result: "drop", note: "no time" };
    // data.replaces: the "starts soon" cards of the same meeting (an invite accepted in its last minutes): closed as it goes out.
    const replaces = Array.isArray(d.replaces) ? d.replaces.filter((id) => typeof id === "string" && id).slice(0, 20) : [];
    return { id: event.id, result: "card", priority: d.soon === true ? "urgent" : "normal", card: meetingCard(event, settings), ...(replaces.length ? { resolves: replaces } : {}) };
  }
  if (d.meetingCards === true && ["cal.new", "cal.changed", "cal.cancelled"].includes(event.kind)) {
    const window = meetingWindow(now, settings.timezone, settings.meetingWindowDays);
    const shows = (start, end) => typeof start === "number" && start < window.end && Math.max(typeof end === "number" ? end : start, start + 60_000) > now;
    if (shows(d.start, d.end) || shows(d.previous?.start, d.previous?.end)) return { id: event.id, result: "drop", note: "its meeting card shows it" };
  }
  if (event.kind === "cal.soon") {
    if (settings.soonCards === false) return { id: event.id, result: "drop", note: "soon cards are off" };
    if (!httpsLink(d.conference)) return { id: event.id, result: "drop", note: "no call link" };
    return { id: event.id, result: "card", priority: "urgent", card: soonCard(event) };
  }
  const starts = [d.start, d.previous?.start].filter((s) => typeof s === "number");
  const ends = [d.end, d.previous?.end].filter((s) => typeof s === "number");
  const soonest = Math.min(...starts.filter((s, i) => (ends[i] ?? s) > now).map((s) => s - now), Infinity);
  const urgent = soonest <= 2 * HOUR;
  if (event.kind === "cal.invite") {
    if (settings.invites !== "wake") return { id: event.id, result: "card", priority: urgent ? "urgent" : "normal", card: inviteCard(event) };
    return { id: event.id, result: "wake", ...(comms ? { owner: comms } : {}), priority: urgent ? "urgent" : "normal", note: "invite" };
  }
  if (d.removed && !d.start) return { id: event.id, result: "drop", note: "removed, time unknown" };
  if (d.myStatus === "declined" && event.kind !== "cal.cancelled") return { id: event.id, result: "digest", note: "you declined it" };
  if (soonest <= 24 * HOUR) {
    return { id: event.id, result: "wake", ...(home ? { owner: home } : {}), priority: urgent ? "urgent" : "normal", note: homeNote(event, urgent ? "within 2 h" : "within 24 h") };
  }
  return { id: event.id, result: "digest", note: soonest === Infinity ? "in the past" : "more than 24 h away" };
}

/** All results for a rules batch. `known` and `recent` come from the correspondents cache. */
/** How Signals picks an email card's primary (settings.primaryRanking): "off", "history" or "history+jev" (the default). */
export const PRIMARY_RANKINGS = ["off", "history", "history+jev"];
export const primaryRankingOf = (settings) => (PRIMARY_RANKINGS.includes(settings.primaryRanking) ? settings.primaryRanking : "history+jev");

/**
 * An email card result (or an ask that may become one) with settings.primaryRanking for Signals.
 * Mail the automated checks flag (bulk, no-reply, a newsletter, dropSenders), whether or not those
 * filters drop it now, never asks Jev: "history" at most, so Archive without history. The user's
 * own domains (`ownDomains`) never stand in for a sender (rankDomain false).
 */
function withRank(result, event, settings, ownDomains) {
  if (result.card?.kind !== "email") return result;
  let rank = primaryRankingOf(settings);
  if (rank === "history+jev" && automatedReason(event.data ?? {}, event.from ?? null, settings)) rank = "history";
  const domain = domainOf(event.from?.address ?? "");
  return { ...result, rank, ...(domain && ownDomains.has(domain) ? { rankDomain: false } : {}) };
}

/** The domains of the user's own addresses (settings.myAddresses and the From addresses learned from Sent). */
export function ownDomainsOf(addresses) {
  return new Set([...addresses].map((address) => domainOf(address)).filter(Boolean));
}

export function decide(input, { settings, known = new Set(), recent = [], ownDomains = new Set() }) {
  const now = input.now ?? Date.now();
  const results = [];
  for (const event of input.events ?? []) {
    try {
      if (event.kind === "mail.new") results.push(withRank(decideMail(event, { settings, known, recent }), event, settings, ownDomains));
      else if (event.kind === "mail.sync") results.push(decideMailSync(event, { now }));
      else if (event.kind === "cal.sync") results.push(decideCalendarSync(event, { now, settings }));
      else if (event.kind?.startsWith("cal.")) results.push(decideCalendar(event, { settings, now }));
    } catch (err) {
      results.push({ id: event.id, result: "digest", note: `rules error: ${String(err.message).slice(0, 150)}` });
    }
  }
  return { results };
}
