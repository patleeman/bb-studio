// The Fastmail rules: what each mail and calendar event becomes. Pure functions; the `rules`
// scripts feed them stdin and the source folder's settings and caches.
import { httpsLink } from "./ical.mjs";
import { lower } from "./util.mjs";

const HOUR = 3600_000;

/** Sender local parts that are never a person. */
const NO_REPLY = /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|notifications?|notify|mailer-daemon|postmaster|bounces?|newsletters?|news|marketing|promo(?:tions)?|updates?|alerts?|automated|digest|mailer)(?:[+._-].*)?$/i;

const localPart = (address) => lower(address).split("@")[0];
const domainOf = (address) => lower(address).split("@")[1] ?? "";

/** Why a mail is automated (a short reason), or null for mail that looks like it's from a person. */
export function automatedReason(data, from, settings = {}) {
  const auto = lower(data.autoSubmitted);
  if (auto && auto !== "no") return `Auto-Submitted: ${auto}`;
  const precedence = lower(data.precedence);
  if (["bulk", "junk", "list"].includes(precedence)) return `Precedence: ${precedence}`;
  if (from?.address && NO_REPLY.test(localPart(from.address))) return "no-reply sender";
  for (const pattern of settings.dropSenders ?? []) {
    let re;
    try {
      re = new RegExp(pattern, "i");
    } catch {
      continue; // a bad pattern in settings skips itself, not every mail
    }
    if (re.test(lower(from?.address))) return `sender matches ${pattern}`;
  }
  if (data.listId) return "mailing list";
  if (data.listUnsubscribe) return "newsletter (List-Unsubscribe)";
  if (data.autoResponseSuppress) return "automated (X-Auto-Response-Suppress)";
  return null;
}

/** Hard signs a machine sent it: a reply in the user's thread from these is still dropped. */
const isMachine = (data, from) =>
  (lower(data.autoSubmitted) && lower(data.autoSubmitted) !== "no") || ["bulk", "junk"].includes(lower(data.precedence)) ||
  (from?.address && NO_REPLY.test(localPart(from.address)));

/**
 * One mail.new event's result.
 * ctx: {settings, known: Set<address>} (known: people the user has sent mail to).
 */
export function decideMail(event, { settings, known }) {
  const data = event.data ?? {};
  const from = event.from ?? null;
  const comms = settings.commsOwner || undefined;
  const wake = (note) => ({ id: event.id, result: "wake", ...(comms ? { owner: comms } : {}), priority: "normal", note });
  if (data.isFromMe) return { id: event.id, result: "drop", note: "sent by you" };
  if (data.repliesToMyThread && !isMachine(data, from)) return wake("reply in your thread");
  const automated = automatedReason(data, from, settings);
  if (automated) return { id: event.id, result: "drop", note: automated };
  const address = lower(from?.address);
  if (address && known.has(address)) return wake("known correspondent");
  if (address && (settings.knownDomains ?? []).map(lower).includes(domainOf(address))) return wake("known domain");
  return {
    id: event.id,
    result: "ask",
    ...(comms ? { owner: comms } : {}),
    question: `Does this need ${settings.userName || "the user"}?`,
    options: { wake: "It needs a reply or a decision", digest: "FYI only", drop: "Spam, marketing or automated" },
    fallback: "digest",
    note: "unknown sender",
  };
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

const titleOf = (event) => String(event.summary).replace(/^(New|Changed|Cancelled|Invite): /, "").split(" — ")[0].slice(0, 300) || "Event";

/**
 * The "starts in N minutes" card, for events with an https call link. Its primary, Join, is the
 * link itself: the app opens it on the device showing the card and marks the card done (the feed
 * allows a link primary only here). No action script; the feed draws Snooze itself.
 */
export function soonCard(event) {
  const d = event.data;
  const title = `${titleOf(event).replace(/ starts in \d+ minutes?$/, "")}`;
  return {
    kind: "event",
    title: `${title} in ${d.minutes} min`.slice(0, 300),
    summary: event.summary,
    payload: eventPayload(d, title),
    primary: { id: "join", label: "Join", href: httpsLink(d.conference) },
    expiresAt: Math.max(d.end, d.start + 60_000),
  };
}

/** An invite card whose buttons answer it through CalDAV (actions/answer-invite). */
export function inviteCard(event) {
  const d = event.data;
  const title = titleOf(event);
  return {
    kind: "invite",
    title: `Invite: ${title}`.slice(0, 300),
    summary: event.summary,
    payload: { ...eventPayload(d, title), organizer: { name: d.organizer?.name || d.organizer?.address || "Organizer", ...(d.organizer?.address ? { address: d.organizer.address } : {}) }, response: "none" },
    primary: { id: "accept", label: "Accept" },
    secondary: [{ id: "tentative", label: "Maybe" }, { id: "decline", label: "Decline" }],
    expiresAt: Math.max(d.end, d.start),
    action: "answer-invite",
  };
}

/**
 * One calendar event's result. ctx: {settings, now}.
 * - cal.soon: the template card (urgent, so quiet hours don't hold it) when there's a call link;
 *   without one there's nothing to join, and Home was already woken for it.
 * - cal.invite: wake Comms (or an invite card when settings.invites is "card").
 * - cal.new / changed / cancelled within 24 h (either the new or the old time): wake Home,
 *   urgent within 2 h. Later ones go to the digest; events the user declined too.
 */
export function decideCalendar(event, { settings, now }) {
  const d = event.data ?? {};
  const home = settings.homeOwner || undefined;
  const comms = settings.commsOwner || undefined;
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
    if (settings.invites === "card") return { id: event.id, result: "card", priority: urgent ? "urgent" : "normal", card: inviteCard(event) };
    return { id: event.id, result: "wake", ...(comms ? { owner: comms } : {}), priority: urgent ? "urgent" : "normal", note: "invite" };
  }
  if (d.removed && !d.start) return { id: event.id, result: "drop", note: "removed, time unknown" };
  if (d.myStatus === "declined" && event.kind !== "cal.cancelled") return { id: event.id, result: "digest", note: "you declined it" };
  if (soonest <= 24 * HOUR) {
    return { id: event.id, result: "wake", ...(home ? { owner: home } : {}), priority: urgent ? "urgent" : "normal", note: urgent ? "within 2 h" : "within 24 h" };
  }
  return { id: event.id, result: "digest", note: soonest === Infinity ? "in the past" : "more than 24 h away" };
}

/** All results for a rules batch. `known` is the correspondents cache. */
export function decide(input, { settings, known = new Set() }) {
  const now = input.now ?? Date.now();
  const results = [];
  for (const event of input.events ?? []) {
    try {
      if (event.kind === "mail.new") results.push(decideMail(event, { settings, known }));
      else if (event.kind?.startsWith("cal.")) results.push(decideCalendar(event, { settings, now }));
    } catch (err) {
      results.push({ id: event.id, result: "digest", note: `rules error: ${String(err.message).slice(0, 150)}` });
    }
  }
  return { results };
}
