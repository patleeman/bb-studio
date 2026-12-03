// Unit tests for the parsers and rules: node --test test/
import assert from "node:assert/strict";
import { test } from "node:test";
import { calendarCards, calendarSyncEvent, cardChanges, classify, fingerprint, inSeries, instanceOf, pruneIndex, soonEvents } from "../lib/calendar.mjs";
import { placeHash } from "../lib/util.mjs";
import { responses, tag } from "../lib/caldav.mjs";
import { conferenceLink, parseEvents, parseLine, setPartstat, unfold, zonedToUtc } from "../lib/ical.mjs";
import { sseParser } from "../lib/jmap.mjs";
import { mailCards, mailSyncEvent, sentAddresses, toMailEvent } from "../lib/mail.mjs";
import { automatedReason, decide, decideCalendar, decideCalendarSync, decideMail, decideMailSync, MAIL_FILTERS, mailFilterOf } from "../lib/rules.mjs";
import { ics } from "./mock-fastmail.mjs";

const ME = "user@example.test";
const me = new Set([ME]);
const NOW = Date.UTC(2026, 11, 2, 15, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;

// ---- iCalendar

test("parseLine handles quoted parameters with colons and semicolons", () => {
  const p = parseLine('ATTENDEE;CN="Example, Robin: PM";PARTSTAT=ACCEPTED:mailto:robin@example.test');
  assert.equal(p.name, "ATTENDEE");
  assert.equal(p.params.CN, "Example, Robin: PM");
  assert.equal(p.params.PARTSTAT, "ACCEPTED");
  assert.equal(p.value, "mailto:robin@example.test");
});

test("unfold joins continuation lines", () => {
  assert.equal(unfold("SUMMARY:Long\r\n  title\r\nUID:1"), "SUMMARY:Long title\r\nUID:1");
});

test("zonedToUtc converts wall time in a zone, across DST", () => {
  assert.equal(zonedToUtc(2026, 12, 2, 10, 0, 0, "America/New_York"), Date.UTC(2026, 11, 2, 15, 0, 0));
  assert.equal(zonedToUtc(2026, 7, 2, 10, 0, 0, "America/New_York"), Date.UTC(2026, 6, 2, 14, 0, 0));
});

test("parseEvents reads times, zones, attendees, the user's status and the call link", () => {
  const text = [
    "BEGIN:VCALENDAR", "BEGIN:VTIMEZONE", "TZID:America/New_York", "END:VTIMEZONE", "BEGIN:VEVENT",
    "UID:abc-1", "SUMMARY:Design review\\, round 2", "DTSTART;TZID=America/New_York:20261202T100000",
    "DURATION:PT45M", "ORGANIZER;CN=Ines Varga:mailto:ines@example.test",
    `ATTENDEE;CN=User;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${ME.toUpperCase()}`,
    "ATTENDEE;CN=Sam;PARTSTAT=ACCEPTED:mailto:sam@example.test",
    "DESCRIPTION:Join: https://zoom.us/j/123456?pwd=abc\\nThanks",
    "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  const [ev] = parseEvents(text, { me, fallbackTz: "UTC" });
  assert.equal(ev.uid, "abc-1");
  assert.equal(ev.summary, "Design review, round 2");
  assert.equal(ev.start, Date.UTC(2026, 11, 2, 15, 0));
  assert.equal(ev.end, ev.start + 45 * MIN);
  assert.equal(ev.myStatus, "none");
  assert.equal(ev.iAmOrganizer, false);
  assert.equal(ev.conference, "https://zoom.us/j/123456?pwd=abc");
  assert.equal(ev.attendees[1].status, "accepted");
});

test("parseEvents treats a DATE start as all day in the fallback zone", () => {
  const [ev] = parseEvents("BEGIN:VEVENT\nUID:d\nDTSTART;VALUE=DATE:20261224\nSUMMARY:Holiday\nEND:VEVENT", { fallbackTz: "America/New_York" });
  assert.equal(ev.allDay, true);
  assert.equal(ev.start, Date.UTC(2026, 11, 24, 5));
  assert.equal(ev.end - ev.start, 24 * HOUR);
  assert.equal(ev.iAmOrganizer, true); // no organizer: the user's own event
});

test("conferenceLink prefers conference properties, then finds Meet and Teams links", () => {
  assert.equal(conferenceLink([{ name: "X-GOOGLE-CONFERENCE", params: {}, value: "https://meet.google.com/abc-defg-hij" }]), "https://meet.google.com/abc-defg-hij");
  assert.equal(conferenceLink([{ name: "LOCATION", params: {}, value: "Room 4 / https://teams.microsoft.com/l/meetup-join/19%3a.)" }]), "https://teams.microsoft.com/l/meetup-join/19%3a");
  assert.equal(conferenceLink([{ name: "LOCATION", params: {}, value: "Café on 5th" }]), null);
});

test("setPartstat changes only the user's attendee line and drops RSVP", () => {
  const text = ics({ uid: "u1", start: NOW, end: NOW + HOUR, organizer: { name: "Org", address: "org@example.test" },
    attendees: [{ name: "User", address: ME }, { name: "Sam", address: "sam@example.test" }] });
  const { ics: out, changed } = setPartstat(text, me, "accepted");
  assert.equal(changed, true);
  const [ev] = parseEvents(out, { me });
  assert.equal(ev.myStatus, "accepted");
  assert.equal(ev.attendees[1].status, "none");
  assert.match(out, /RSVP=TRUE:mailto:sam/);
  assert.doesNotMatch(out.split("\r\n").find((l) => l.includes(ME)), /RSVP/);
  assert.equal(setPartstat(text, new Set(["nobody@example.test"]), "declined").changed, false);
  assert.throws(() => setPartstat(text, me, "maybe"));
});

test("setPartstat folds long attendee lines", () => {
  const long = "A".repeat(90);
  const text = `BEGIN:VEVENT\r\nATTENDEE;CN=${long}:mailto:${ME}\r\nEND:VEVENT\r\n`;
  const { ics: out } = setPartstat(text, me, "declined");
  for (const line of out.split("\r\n")) assert.ok(Buffer.byteLength(line) <= 75, line);
  assert.match(unfold(out), /PARTSTAT=DECLINED/);
});

// ---- CalDAV XML

test("responses and tag read a multistatus with any namespace prefix", () => {
  const xml = `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/a.ics</d:href><d:propstat><d:prop><d:getetag>"1"</d:getetag>
    <cal:calendar-data xmlns:cal="urn:ietf:params:xml:ns:caldav">BEGIN:VCALENDAR&#13;
SUMMARY:A &amp; B</cal:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
    <d:response><d:href>/b.ics</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response><d:sync-token>t2</d:sync-token></d:multistatus>`;
  const rs = responses(xml);
  assert.equal(rs.length, 2);
  assert.equal(rs[0].status, null);
  assert.equal(rs[1].status, 404);
  assert.match(tag(rs[0].block, "calendar-data"), /SUMMARY:A & B/);
  assert.equal(tag(rs[0].block, "getetag"), '"1"');
});

// ---- JMAP push and mail

test("sseParser splits events across chunks and skips comments", () => {
  const got = [];
  const feed = sseParser((e) => got.push(e));
  feed(": hello\n\nevent: state\ndata: {\"a\"");
  feed(":1}\n\nevent: ping\r\ndata: {}\r\n\r\n");
  assert.deepEqual(got.map((e) => [e.event, e.data]), [["state", '{"a":1}'], ["ping", "{}"]]);
});

const roles = new Map([["inbox", "inbox"], ["sent", "sent"], ["drafts", "drafts"], ["junk", "junk"]]);
const baseEmail = {
  id: "M1", threadId: "T1", mailboxIds: { inbox: true }, keywords: {}, from: [{ name: "Ines Varga", email: "Ines@Example.test" }],
  to: [{ email: ME }], cc: [], subject: "Renewal questions", preview: "Pricing, seats, export API",
  receivedAt: new Date(NOW).toISOString(), messageId: ["m1@example.test"], inReplyTo: ["m0@example.test"],
  "header:List-Id:asText": null, "header:List-Unsubscribe": null, "header:Auto-Submitted:asText": null, "header:Precedence:asText": null,
};
const mailCtx = { roles, me, repliesToMe: new Set(), link: "https://app.fastmail.com/mail/Inbox/{threadId}.{emailId}" };

test("toMailEvent builds mail.new with from, summary, link and data", () => {
  const ev = toMailEvent(baseEmail, mailCtx);
  assert.equal(ev.kind, "mail.new");
  assert.equal(ev.id, "mail:M1");
  assert.equal(ev.at, NOW);
  assert.deepEqual(ev.from, { name: "Ines Varga", address: "Ines@Example.test" });
  assert.equal(ev.summary, "Ines Varga: Renewal questions — Pricing, seats, export API");
  assert.equal(ev.link, "https://app.fastmail.com/mail/Inbox/T1.M1");
  assert.equal(ev.data.messageId, "m1@example.test");
  assert.equal(ev.data.inReplyTo, "m0@example.test");
  assert.equal(ev.data.isFromMe, false);
  assert.equal(ev.data.repliesToMyThread, false);
});

test("toMailEvent skips drafts, sent, junk; flags replies in the user's threads", () => {
  assert.equal(toMailEvent({ ...baseEmail, keywords: { $draft: true } }, mailCtx), null);
  assert.equal(toMailEvent({ ...baseEmail, mailboxIds: { sent: true } }, mailCtx), null);
  assert.equal(toMailEvent({ ...baseEmail, mailboxIds: { junk: true } }, mailCtx), null);
  assert.ok(toMailEvent({ ...baseEmail, mailboxIds: { inbox: true, sent: true } }, mailCtx));
  assert.equal(toMailEvent(baseEmail, { ...mailCtx, repliesToMe: new Set(["T1"]) }).data.repliesToMyThread, true);
  assert.equal(toMailEvent({ ...baseEmail, from: [{ email: ME }] }, mailCtx).data.isFromMe, true);
});

test("sentAddresses collects recipients and the user's own addresses", () => {
  const { to, me: own } = sentAddresses([{ from: [{ email: "Me@x.test" }], to: [{ email: "A@x.test" }], cc: [{ email: "b@x.test" }], bcc: null }]);
  assert.deepEqual([...to].sort(), ["a@x.test", "b@x.test"]);
  assert.deepEqual([...own], ["me@x.test"]);
});

// ---- Mail rules

const settings = { userName: "Alex", commsOwner: "run_comms", homeOwner: "run_home" };
const mailEvent = (data = {}, from = { name: "Ines", address: "ines@example.test" }) =>
  ({ kind: "mail.new", id: "mail:M1", summary: "x", from, data: { isFromMe: false, repliesToMyThread: false, ...data } });

test("automatedReason spots lists, bulk, auto-submitted, no-reply and newsletters", () => {
  assert.equal(automatedReason({}, { address: "ines@example.test" }), null);
  assert.match(automatedReason({ autoSubmitted: "auto-generated" }, null), /Auto-Submitted/);
  assert.equal(automatedReason({ autoSubmitted: "no" }, { address: "a@x.test" }), null);
  assert.match(automatedReason({ precedence: "Bulk" }, null), /Precedence/);
  assert.equal(automatedReason({}, { address: "no-reply@x.test" }), "no-reply sender");
  assert.equal(automatedReason({}, { address: "noreply+abc@x.test" }), "no-reply sender");
  assert.equal(automatedReason({}, { address: "notifications@github.test" }), "no-reply sender");
  assert.equal(automatedReason({ listId: "<dev.lists.x>" }, { address: "a@x.test" }), "mailing list");
  assert.match(automatedReason({ listUnsubscribe: true }, { address: "a@x.test" }), /newsletter/);
  assert.match(automatedReason({}, { address: "deals@shop.test" }, { dropSenders: ["@shop\\.test$"] }), /sender matches/);
});

test("decideMail: own mail drops, automated drops, known people and thread replies wake Comms", () => {
  const known = new Set(["ines@example.test"]);
  assert.equal(decideMail(mailEvent({ isFromMe: true }), { settings, known }).result, "drop");
  assert.equal(decideMail(mailEvent({ listId: "<l>" }), { settings, known }).result, "drop");
  assert.deepEqual(decideMail(mailEvent(), { settings, known }), { id: "mail:M1", result: "wake", owner: "run_comms", priority: "normal", note: "known correspondent" });
  const reply = decideMail(mailEvent({ repliesToMyThread: true, listId: "<l>" }, { name: "New", address: "new@example.test" }), { settings, known });
  assert.equal(reply.result, "wake");
  assert.equal(reply.note, "reply in your thread");
  const botReply = decideMail(mailEvent({ repliesToMyThread: true }, { name: "Bot", address: "noreply@example.test" }), { settings, known });
  assert.equal(botReply.result, "drop");
  assert.equal(decideMail(mailEvent({}, { name: "A", address: "a@partner.test" }), { settings: { ...settings, knownDomains: ["partner.test"] }, known }).result, "wake");
});

test("decideMail asks Jev about unknown people, falling back to the digest", () => {
  const r = decideMail(mailEvent({}, { name: "Stranger", address: "stranger@example.test" }), { settings, known: new Set() });
  assert.equal(r.result, "ask");
  assert.equal(r.question, "Does this need Alex?");
  assert.equal(r.fallback, "digest");
  assert.deepEqual(Object.keys(r.options).sort(), ["digest", "drop", "wake"]);
  assert.equal(r.owner, "run_comms");
});

test("decideMail leaves the owner to the source config when commsOwner is empty", () => {
  const r = decideMail(mailEvent(), { settings: {}, known: new Set(["ines@example.test"]) });
  assert.equal(r.result, "wake");
  assert.equal("owner" in r, false);
});

test("mailFilterOf: \"none\" by default with mailCards, \"rules\" when asked for or without cards", () => {
  assert.equal(mailFilterOf({ mailCards: true }), "none");
  assert.equal(mailFilterOf({ mailCards: true, mailFilter: "none" }), "none");
  assert.equal(mailFilterOf({ mailCards: true, mailFilter: "rules" }), "rules");
  assert.equal(mailFilterOf({ mailCards: true, mailFilter: "bogus" }), "none");
  assert.equal(mailFilterOf({ mailCards: false, mailFilter: "none" }), "rules");
  assert.equal(mailFilterOf({}), "rules");
});

const cardSettings = { ...settings, mailCards: true };
const cardMail = (data = {}, from) => mailEvent({ emailId: "M1", subject: "Hello", ...data }, from);

test("mailFilter \"none\": every email is a card, automated or not; only your own mail drops; no Jev, no digest", () => {
  const known = new Set();
  const samples = [
    {}, { listId: "<l>" }, { listUnsubscribe: true }, { autoSubmitted: "auto-generated" }, { precedence: "bulk" }, { autoResponseSuppress: true },
  ];
  for (const data of samples) {
    const r = decideMail(cardMail(data), { settings: cardSettings, known });
    assert.equal(r.result, "card", JSON.stringify(data));
    assert.equal(r.card.kind, "email");
    assert.equal(r.note, "no filter");
    assert.equal(r.wake, undefined);
  }
  assert.equal(decideMail(cardMail({}, { name: "N", address: "noreply@x.test" }), { settings: { ...cardSettings, dropSenders: ["@x\\.test$"] }, known }).result, "card");
  assert.deepEqual(decideMail(cardMail({ isFromMe: true }), { settings: cardSettings, known }), { id: "mail:M1", result: "drop", note: "sent by you" });
  // The card is the same one the rules make, with its normal actions.
  const card = decideMail(cardMail(), { settings: cardSettings, known }).card;
  assert.deepEqual(card.actions.map((a) => a.id ?? a), ["archive", "send", "forward", "snooze", "read", "wont_do"]);
});

test("primaryRanking: each email card result asks Signals to rank its primary (history+jev by default); off, as published", () => {
  const known = new Set();
  const run = (settings, data = {}) => decide({ now: NOW, events: [cardMail(data)] }, { settings: { ...cardSettings, ...settings }, known }).results[0];
  assert.equal(run({}).rank, "history+jev");
  assert.equal(run({ primaryRanking: "history" }).rank, "history");
  assert.equal(run({ primaryRanking: "off" }).rank, "off");
  assert.equal(run({ primaryRanking: "nonsense" }).rank, "history+jev");
  // An ask with a card (the "jev" filter) carries it too; a drop doesn't.
  const asked = run({ mailFilters: ["jev"] });
  assert.equal(asked.result, "ask");
  assert.equal(asked.rank, "history+jev");
  assert.equal(run({}, { isFromMe: true }).rank, undefined);
  // Mail the automated checks flag never asks Jev, even with those filters off: history, else Archive.
  for (const data of [{ listUnsubscribe: true }, { precedence: "bulk" }, { autoSubmitted: "auto-generated" }]) assert.equal(run({}, data).rank, "history", JSON.stringify(data));
  assert.equal(decide({ now: NOW, events: [cardMail({}, { name: "N", address: "noreply@shop.test" })] }, { settings: cardSettings, known }).results[0].rank, "history");
  assert.equal(run({ primaryRanking: "off" }, { listUnsubscribe: true }).rank, "off");
});

test("primaryRanking: the user's own domains never stand in for a sender", async () => {
  const { ownDomainsOf } = await import("../lib/rules.mjs");
  const own = ownDomainsOf(["me@home.test", "Alias@Work.Test", "bad"]);
  assert.deepEqual([...own].sort(), ["home.test", "work.test"]);
  const result = (address) => decide({ now: NOW, events: [cardMail({}, { name: "N", address })] }, { settings: cardSettings, known: new Set(), ownDomains: own }).results[0];
  assert.equal(result("colleague@work.test").rankDomain, false);
  assert.equal(result("ines@example.test").rankDomain, undefined);
});

test("mailFilter \"none\": Comms is woken as well where the rules would wake it", () => {
  const known = new Set(["ines@example.test"]);
  const wakeOf = (event, extra = {}) => decideMail(event, { settings: { ...cardSettings, ...extra }, known });
  assert.deepEqual(wakeOf(cardMail()).wake, { owner: "run_comms", note: "known correspondent" });
  assert.equal(wakeOf(cardMail()).result, "card");
  assert.deepEqual(wakeOf(cardMail({}, { name: "P", address: "p@partner.test" }), { knownDomains: ["partner.test"] }).wake, { owner: "run_comms", note: "known domain" });
  assert.deepEqual(wakeOf(cardMail({ repliesToMyThread: true, listId: "<l>" }, { name: "New", address: "new@example.test" })).wake, { owner: "run_comms", note: "reply in your thread" });
  // Where the rules wouldn't wake: a machine's reply in your thread, automated mail from a known address, a stranger.
  assert.equal(wakeOf(cardMail({ repliesToMyThread: true }, { name: "Bot", address: "noreply@example.test" })).wake, undefined);
  assert.equal(wakeOf(cardMail({ listId: "<l>" })).wake, undefined);
  assert.equal(wakeOf(cardMail({}, { name: "S", address: "s@example.test" })).wake, undefined);
  // No commsOwner: the wake names no owner, and Signals wakes the source's owner.
  assert.deepEqual(decideMail(cardMail(), { settings: { mailCards: true }, known }).wake, { note: "known correspondent" });
});

test("mailFilter \"none\" with mailFilters: each named filter drops only what it matches", () => {
  const known = new Set();
  const run = (filters, data = {}, from, extra = {}) => decideMail(cardMail(data, from), { settings: { ...cardSettings, mailFilters: filters, ...extra }, known });
  assert.deepEqual(MAIL_FILTERS, ["bulk", "no-reply", "drop-senders", "newsletter", "jev"]);
  // bulk: Auto-Submitted, Precedence bulk/junk/list, X-Auto-Response-Suppress.
  assert.deepEqual([run(["bulk"], { autoSubmitted: "auto-replied" }), run(["bulk"], { precedence: "list" }), run(["bulk"], { autoResponseSuppress: true })].map((r) => r.result), ["drop", "drop", "drop"]);
  assert.equal(run(["bulk"], { listId: "<l>" }).result, "card");
  assert.equal(run(["bulk"], {}, { name: "N", address: "noreply@x.test" }).result, "card");
  // no-reply: the sender's local part.
  assert.deepEqual(run(["no-reply"], {}, { name: "N", address: "notifications@x.test" }), { id: "mail:M1", result: "drop", note: "no-reply sender" });
  assert.equal(run(["no-reply"], { precedence: "bulk" }).result, "card");
  // drop-senders: settings.dropSenders.
  assert.match(run(["drop-senders"], {}, { name: "D", address: "deals@shop.test" }, { dropSenders: ["@shop\\.test$"] }).note, /sender matches/);
  assert.equal(run([], {}, { name: "D", address: "deals@shop.test" }, { dropSenders: ["@shop\\.test$"] }).result, "card");
  // newsletter: List-Id, List-Unsubscribe.
  assert.deepEqual([run(["newsletter"], { listId: "<l>" }).note, run(["newsletter"], { listUnsubscribe: true }).note], ["mailing list", "newsletter (List-Unsubscribe)"]);
  assert.equal(run(["newsletter"], { autoSubmitted: "auto-generated" }).result, "card");
  // A person's reply in your thread passes every filter, as in "rules"; names are case-blind, unknown names ignored.
  assert.equal(run(MAIL_FILTERS, { repliesToMyThread: true, listId: "<l>" }, { name: "New", address: "new@example.test" }).result, "card");
  assert.equal(run(["Newsletter"], { listId: "<l>" }).result, "drop");
  assert.equal(run(["everything"], { listId: "<l>" }).result, "card");
  // jev: mail no wake is for goes to Jev, with the card as an option and the digest as the fallback.
  const asked = run(["jev"], {}, { name: "S", address: "s@example.test" });
  assert.equal(asked.result, "ask");
  assert.deepEqual(Object.keys(asked.options), ["card", "digest", "drop"]);
  assert.equal(asked.fallback, "digest");
  assert.equal(asked.card.kind, "email");
  // A known correspondent is still a card and a wake with jev on.
  const knownSettings = { settings: { ...cardSettings, mailFilters: ["jev"] }, known: new Set(["ines@example.test"]) };
  assert.deepEqual(decideMail(cardMail(), knownSettings).wake, { owner: "run_comms", note: "known correspondent" });
});

test("mailFilter \"rules\" with mailCards keeps today's behaviour: drops, cards without a wake, Jev", () => {
  const known = new Set(["ines@example.test"]);
  const rules = { ...cardSettings, mailFilter: "rules", mailFilters: ["bulk"] };
  assert.deepEqual(decideMail(cardMail({ listId: "<l>" }), { settings: rules, known }), { id: "mail:M1", result: "drop", note: "mailing list" });
  const card = decideMail(cardMail(), { settings: rules, known });
  assert.equal(card.result, "card");
  assert.equal(card.wake, undefined);
  assert.equal(decideMail(cardMail({}, { name: "S", address: "s@example.test" }), { settings: rules, known }).result, "ask");
  // No emailId (nothing to act on): the rules decide, as before.
  assert.equal(decideMail(mailEvent(), { settings: cardSettings, known }).result, "wake");
});

// ---- Calendar rules

const calEvent = (kind, start, extra = {}) => ({
  kind, id: `cal:x:${start}`, summary: `New: Sync — Wed`, data: { start, end: start + HOUR, myStatus: "accepted", attendees: [], ...extra },
});

test("decideCalendar: within 24 h wakes Home, urgent within 2 h; later goes to the digest", () => {
  assert.deepEqual(decideCalendar(calEvent("cal.new", NOW + 90 * MIN), { settings, now: NOW }), { id: `cal:x:${NOW + 90 * MIN}`, result: "wake", owner: "run_home", priority: "urgent", note: "within 2 h" });
  const later = decideCalendar(calEvent("cal.changed", NOW + 5 * HOUR), { settings, now: NOW });
  assert.equal(later.result, "wake");
  assert.equal(later.priority, "normal");
  assert.equal(decideCalendar(calEvent("cal.new", NOW + 30 * HOUR), { settings, now: NOW }).result, "digest");
  assert.equal(decideCalendar(calEvent("cal.new", NOW - 5 * HOUR), { settings, now: NOW }).result, "digest");
  // Moved from tomorrow afternoon to next week: the old time was within 24 h.
  const moved = decideCalendar(calEvent("cal.changed", NOW + 7 * 24 * HOUR, { previous: { start: NOW + 20 * HOUR, end: NOW + 21 * HOUR } }), { settings, now: NOW });
  assert.equal(moved.result, "wake");
  assert.equal(decideCalendar(calEvent("cal.cancelled", NOW + HOUR), { settings, now: NOW }).priority, "urgent");
  assert.equal(decideCalendar(calEvent("cal.changed", NOW + HOUR, { myStatus: "declined" }), { settings, now: NOW }).result, "digest");
});

test("decideCalendar: invites become invite cards by default; with invites \"wake\" they wake Comms", () => {
  const inv = calEvent("cal.invite", NOW + 3 * 24 * HOUR, { uid: "u", href: "/h", organizer: { name: "Org", address: "org@example.test" }, myStatus: "none" });
  assert.deepEqual(decideCalendar(inv, { settings: { ...settings, invites: "wake" }, now: NOW }), { id: inv.id, result: "wake", owner: "run_comms", priority: "normal", note: "invite" });
  assert.equal(decideCalendar(inv, { settings: { ...settings, invites: "card" }, now: NOW }).result, "card");
  const card = decideCalendar(inv, { settings, now: NOW });
  assert.equal(card.result, "card");
  assert.equal(card.card.kind, "invite");
  assert.equal(card.card.action, "answer-invite");
  assert.equal(card.card.primary.id, "accept");
  assert.deepEqual(card.card.secondary.map((a) => a.id), ["tentative", "decline"]);
  assert.equal(card.card.payload.organizer.name, "Org");
  assert.equal(card.card.payload.response, "none");
});

test("decideCalendar: cal.soon with a call link becomes an urgent event card whose primary is the Join link", () => {
  const ev = { kind: "cal.soon", id: "soon:u:1", summary: "Standup starts in 10 minutes — Wed 2 Dec, 10:00–10:15",
    data: { start: NOW + 10 * MIN, end: NOW + 25 * MIN, minutes: 10, conference: "https://meet.google.com/abc", attendees: [{ name: "Sam", status: "accepted" }] } };
  const r = decideCalendar(ev, { settings, now: NOW });
  assert.equal(r.result, "card");
  assert.equal(r.priority, "urgent");
  assert.equal(r.card.kind, "event");
  assert.equal(r.card.title, "Standup in 10 min");
  assert.equal(r.card.action, undefined);
  assert.deepEqual(r.card.primary, { id: "join", label: "Join", href: "https://meet.google.com/abc" });
  assert.equal(r.card.secondary, undefined);
  assert.equal(r.card.payload.title, "Standup");
  assert.equal(r.card.payload.location, "https://meet.google.com/abc");
  assert.equal(r.card.expiresAt, NOW + 25 * MIN);
  // No call link (or not https): nothing to join; Home already has the event.
  assert.deepEqual(decideCalendar({ ...ev, data: { ...ev.data, conference: null } }, { settings, now: NOW }), { id: ev.id, result: "drop", note: "no call link" });
  assert.equal(decideCalendar({ ...ev, data: { ...ev.data, conference: "http://x.test/j" } }, { settings, now: NOW }).result, "drop");
  assert.equal(decideCalendar(ev, { settings: { soonCards: false }, now: NOW }).result, "drop");
});

test("decide gives every mail and calendar event a result, and survives a bad event", () => {
  const out = decide({ now: NOW, events: [mailEvent(), calEvent("cal.new", NOW + HOUR), { kind: "cal.new", id: "bad", summary: "x", data: null }] }, { settings, known: new Set() });
  assert.equal(out.results.length, 3);
  assert.equal(out.results[0].result, "ask");
  assert.equal(out.results[1].result, "wake");
});

// ---- Calendar change classification

const cal = { href: "/dav/calendars/user/u/work/", name: "Work" };
const ctx = { now: NOW, me, tz: "UTC", link: null };
const obj = (href, opts) => ({ href, data: ics({ created: NOW - MIN, ...opts }) });

test("classify: new, invite, changed, replay and cancelled", () => {
  const index = {};
  const own = obj("/a.ics", { uid: "a", summary: "Lunch", start: NOW + HOUR, end: NOW + 2 * HOUR });
  const invite = obj("/b.ics", { uid: "b", summary: "Pitch", start: NOW + 3 * HOUR, end: NOW + 4 * HOUR,
    organizer: { name: "Org", address: "org@example.test" }, attendees: [{ name: "User", address: ME }], location: "https://zoom.us/j/9" });
  const first = classify({ cal, objects: [own, invite], removed: [], index, ctx });
  assert.deepEqual(first.map((e) => e.kind), ["cal.new", "cal.invite"]);
  assert.equal(first[1].data.needsAnswer, true);
  assert.equal(first[1].data.conference, "https://zoom.us/j/9");
  assert.equal(first[1].from.address, "org@example.test");
  assert.match(first[1].summary, /^Invite: Pitch — Wed 2 Dec, 18:00–19:00 \(from Org\)$/);

  // The same objects again (a replay after a restart): the same ids, so Signals drops them.
  const again = classify({ cal, objects: [own, invite], removed: [], index, ctx });
  assert.deepEqual(again.map((e) => e.id), first.map((e) => e.id));

  // The user accepts (only their PARTSTAT changes): still the same id, so nothing new.
  const accepted = { href: "/b.ics", data: setPartstat(invite.data, me, "accepted").ics };
  assert.equal(classify({ cal, objects: [accepted], removed: [], index, ctx })[0].id, first[1].id);

  // Moved by an hour: a new id, kind changed, with the previous time.
  const moved = obj("/a.ics", { uid: "a", summary: "Lunch", start: NOW + 2 * HOUR, end: NOW + 3 * HOUR, sequence: 1 });
  const [changed] = classify({ cal, objects: [moved], removed: [], index, ctx });
  assert.equal(changed.kind, "cal.changed");
  assert.notEqual(changed.id, first[0].id);
  assert.equal(changed.data.previous.start, NOW + HOUR);

  // Cancelled by the organizer, then deleted: one cancelled event.
  const cancelled = obj("/b.ics", { uid: "b", summary: "Pitch", start: NOW + 3 * HOUR, end: NOW + 4 * HOUR, status: "CANCELLED",
    organizer: { name: "Org", address: "org@example.test" }, attendees: [{ name: "User", address: ME }] });
  const [c1] = classify({ cal, objects: [cancelled], removed: [], index, ctx });
  assert.equal(c1.kind, "cal.cancelled");
  assert.deepEqual(classify({ cal, objects: [], removed: ["/b.ics"], index, ctx }), []);

  // Deleted outright: cancelled, with what was last seen.
  const [gone] = classify({ cal, objects: [], removed: ["/a.ics"], index, ctx });
  assert.equal(gone.kind, "cal.cancelled");
  assert.equal(gone.data.removed, true);
  assert.equal(gone.data.start, NOW + 2 * HOUR);
  // Deleted again in a replay: the same id.
  assert.equal(classify({ cal, objects: [], removed: ["/a.ics"], index, ctx })[0].id, gone.id);
  // Unknown deletions say nothing.
  assert.deepEqual(classify({ cal, objects: [], removed: ["/zzz.ics"], index, ctx }), []);
});

test("classify: an old event the source never saw counts as changed, not new", () => {
  const old = { href: "/o.ics", data: ics({ uid: "o", start: NOW + HOUR, end: NOW + 2 * HOUR, created: NOW - 30 * 24 * HOUR }) };
  assert.equal(classify({ cal, objects: [old], removed: [], index: {}, ctx })[0].kind, "cal.changed");
});

test("fingerprint ignores answers but not times", () => {
  const [a] = parseEvents(ics({ uid: "f", start: NOW, end: NOW + HOUR, attendees: [{ name: "S", address: "s@x.test" }] }));
  const [b] = parseEvents(ics({ uid: "f", start: NOW, end: NOW + HOUR, attendees: [{ name: "S", address: "s@x.test", partstat: "ACCEPTED" }] }));
  const [c] = parseEvents(ics({ uid: "f", start: NOW + MIN, end: NOW + HOUR }));
  assert.equal(fingerprint(a), fingerprint(b));
  assert.notEqual(fingerprint(a), fingerprint(c));
});

test("pruneIndex drops ended one-off events and old removals, keeps recurring ones", () => {
  const index = { a: { end: NOW - 8 * 24 * HOUR }, b: { end: NOW - 8 * 24 * HOUR, recurring: true }, c: { end: NOW + HOUR }, d: { end: NOW + HOUR, removedAt: NOW - 8 * 24 * HOUR } };
  assert.deepEqual(Object.keys(pruneIndex(index, NOW)), ["b", "c"]);
});

test("soonEvents: only timed, not declined, starting within the lead", () => {
  const objects = [
    { href: "/1", data: ics({ uid: "s1", summary: "Standup", start: NOW + 9 * MIN, end: NOW + 24 * MIN, location: "https://meet.google.com/xyz" }) },
    { href: "/2", data: ics({ uid: "s2", start: NOW + 30 * MIN, end: NOW + HOUR }) },
    { href: "/3", data: ics({ uid: "s3", start: NOW + 5 * MIN, end: NOW + HOUR, status: "CANCELLED" }) },
    { href: "/4", data: ics({ uid: "s4", start: NOW + 5 * MIN, end: NOW + HOUR, organizer: { name: "O", address: "o@x.test" }, attendees: [{ name: "U", address: ME, partstat: "DECLINED" }] }) },
    { href: "/5", data: ics({ uid: "s5", start: NOW - MIN, end: NOW + HOUR }) },
  ];
  const out = soonEvents({ cal, objects, ctx, leadMs: 10 * MIN + 30_000 });
  assert.deepEqual(out.map((e) => e.id), [`soon:s1:${NOW + 9 * MIN}`]);
  assert.equal(out[0].data.minutes, 9);
  assert.equal(out[0].link, "https://meet.google.com/xyz");
  assert.match(out[0].summary, /^Standup starts in 9 minutes/);
});

test("forward suggestions: recent forwards first, then recent correspondents; never the sender or the user; at most 20", async () => {
  const { recentRecipients } = await import("../lib/mail.mjs");
  const { forwardSuggestions } = await import("../lib/rules.mjs");
  const sent = [
    { receivedAt: "2026-11-01T00:00:00Z", subject: "Lunch", to: [{ name: "Old", email: "old@example.test" }] },
    { receivedAt: "2026-11-03T00:00:00Z", subject: "Fwd: Report", to: [{ name: "Kim", email: "KIM@example.test" }], cc: [{ email: "me@example.test" }] },
    { receivedAt: "2026-11-02T00:00:00Z", subject: "Re: Plans", to: [{ name: "Sam", email: "sam@example.test" }, { name: "Lee", email: "lee@example.test" }] },
  ];
  const recent = recentRecipients(sent, new Set(["me@example.test"]), [{ address: "older@example.test", name: "", at: 1, forward: false }, { address: "kim@example.test", name: "Kim", at: 0, forward: false }]);
  assert.deepEqual(recent.map((r) => [r.address, r.forward]), [["kim@example.test", true], ["sam@example.test", false], ["lee@example.test", false], ["old@example.test", false], ["older@example.test", false]]);
  assert.deepEqual(forwardSuggestions(recent, "SAM@example.test".toLowerCase()), [
    { name: "Kim", address: "kim@example.test" }, { name: "Lee", address: "lee@example.test" }, { name: "Old", address: "old@example.test" }, { address: "older@example.test" },
  ]);
  const many = Array.from({ length: 30 }, (_, i) => ({ address: `p${i}@example.test`, forward: i % 2 === 0 }));
  const picked = forwardSuggestions(many, null);
  assert.equal(picked.length, 20);
  assert.ok(picked.slice(0, 15).every((p) => Number(p.address.slice(1, -13)) % 2 === 0));
});

test("an event carries the message's text, newlines kept, HTML as text, clipped", async () => {
  const { plainText, TEXT_MAX } = await import("../lib/mail.mjs");
  assert.equal(plainText({ textBody: [{ partId: "1", type: "text/plain" }], bodyValues: { 1: { value: "Hi,\r\n\r\n\r\nSee you  \nSam" } } }), "Hi,\n\nSee you\nSam");
  assert.equal(plainText({ textBody: [{ partId: "1", type: "text/html" }], bodyValues: { 1: { value: "<style>x{}</style><p>One</p><p>Two &amp; three</p>" } } }), "One\nTwo & three");
  const ev = toMailEvent({ ...baseEmail, textBody: [{ partId: "1", type: "text/plain" }], bodyValues: { 1: { value: "x".repeat(TEXT_MAX + 50) } } }, mailCtx);
  assert.equal(ev.data.text.length, TEXT_MAX);
  assert.ok(ev.data.text.endsWith("…"));
});

test("email card: Reply-To elsewhere is said on the card and Send asks first", async () => {
  const { emailCard, replyTarget } = await import("../lib/rules.mjs");
  const event = (replyTo) => ({ id: "mail:E1", at: 1, summary: "Sam: Venue", from: { name: "Sam", address: "Sam@Example.test" }, data: { emailId: "E1", subject: "Venue", text: "Hi", replyTo } });
  // No Reply-To, or one naming the sender: the reply goes to the sender, nothing to warn about.
  for (const replyTo of [[], ["sam@example.test"], undefined]) {
    const card = emailCard(event(replyTo));
    assert.equal(card.reason, undefined);
    assert.deepEqual(card.actions[1], { id: "send", type: "script", script: "mail" });
    assert.equal(card.payload.replyTo.length, 1);
  }
  assert.deepEqual(replyTarget(event([])), { to: ["Sam@Example.test"], elsewhere: false });
  const card = emailCard(event(["list@example.test", "sam@example.test"]));
  assert.deepEqual(card.payload.replyTo, [{ name: "list@example.test", address: "list@example.test" }, { name: "sam@example.test", address: "sam@example.test" }]);
  assert.equal(card.reason, "Reply goes to list@example.test, sam@example.test, not the sender");
  assert.deepEqual(card.actions[1], { id: "send", type: "script", script: "mail", confirm: "Send your reply to list@example.test, sam@example.test? That's the message's Reply-To, not the sender (Sam@Example.test)." });
  // Many addresses stay within the feed's limits (reason 300, confirm 300, one line).
  const many = emailCard(event(Array.from({ length: 20 }, (_, i) => `person${i}@lists.example.test`)));
  assert.ok(many.reason.length <= 300 && many.actions[1].confirm.length <= 300);
  assert.ok(!/[\r\n]/.test(many.actions[1].confirm));
});

test("mail event: Reply-To addresses go in data.replyTo", () => {
  const ctx = { roles: new Map([["mb-inbox", "inbox"]]), me: new Set(), repliesToMe: new Set(), link: null };
  const email = { id: "E9", threadId: "T9", mailboxIds: { "mb-inbox": true }, keywords: {}, from: [{ name: "Sam", email: "sam@example.test" }], replyTo: [{ name: "List", email: "list@example.test" }], subject: "Hi", preview: "", receivedAt: "2026-01-01T00:00:00Z" };
  assert.deepEqual(toMailEvent(email, ctx).data.replyTo, ["list@example.test"]);
  assert.deepEqual(toMailEvent({ ...email, replyTo: null }, ctx).data.replyTo, []);
});

// ---- Changes made in Fastmail to open cards

test("mailCards reads cards.json's email cards (their ref); mailSyncEvent names the card and the change", () => {
  const cards = mailCards([
    { id: "mail:E1", kind: "mail.new", unread: true, working: false, at: 5, ref: { emailId: "E1", threadId: "T1", subject: "Hi", mailboxIds: ["mb-inbox"] } },
    { id: "mail:E2", kind: "mail.new", working: true, ref: { emailId: "E2" } },
    { id: "mail:E3", kind: "mail.new", data: { emailId: "E3" } }, // no ref: an older card, not checked
    { id: "soon:x:1", kind: "cal.soon", ref: { uid: "x" } },
  ]);
  assert.deepEqual(cards, [{ id: "mail:E1", emailId: "E1", threadId: "T1", mailboxIds: ["mb-inbox"], unread: true, at: 5, subject: "Hi" }]);
  const e = mailSyncEvent(cards[0], "archived", { now: NOW });
  assert.deepEqual(e, { kind: "mail.sync", id: "mailsync:mail:E1:archived", at: NOW, summary: "Archived in Fastmail: Hi", data: { card: "mail:E1", change: "archived", emailId: "E1", threadId: "T1" } });
  assert.equal(mailSyncEvent(cards[0], "read", { now: NOW, stamp: "42" }).id, "mailsync:mail:E1:read:42");
  assert.deepEqual(mailSyncEvent(cards[0], "filed", { now: NOW, extra: { folder: "Receipts" } }).data.folder, "Receipts");
});

test("the email card's ref holds ids and the subject only: no body, no addresses", () => {
  const event = toMailEvent({ id: "M9", threadId: "T9", mailboxIds: { "mb-inbox": true }, from: [{ name: "Sam", email: "sam@example.test" }], subject: "Hi", preview: "secret preview",
    textBody: [{ partId: "1", type: "text/plain" }], bodyValues: { 1: { value: "secret body" } }, receivedAt: new Date(NOW).toISOString() },
  { roles: new Map([["mb-inbox", "inbox"]]), me, repliesToMe: new Set(), link: null });
  const r = decideMail(event, { settings: { mailCards: true }, known: new Set(["sam@example.test"]) });
  assert.deepEqual(r.card.ref, { emailId: "M9", threadId: "T9", mailboxIds: ["mb-inbox"], subject: "Hi" });
});

test("placeOf: Trash deletes, Junk is junk, Archive or only Sent/All archives, Snoozed snoozes, another folder files; the Inbox or no move is nothing", async () => {
  const { MailSync } = await import("../lib/mail.mjs");
  const mail = new MailSync({ jmap: {}, cache: { read: () => ({}) }, settings: {}, log: () => {} });
  const boxes = [["in", "inbox", "Inbox"], ["sent", "sent", "Sent"], ["all", "all", "All Mail"], ["arc", "archive", "Archive"], ["tr", "trash", "Trash"], ["junk", "junk", "Spam"], ["snz", null, "Snoozed"], ["rec", null, "Receipts"]];
  mail.roles = new Map(boxes.map(([id, role]) => [id, role]));
  mail.names = new Map(boxes.map(([id, , name]) => [id, name]));
  mail.inboxId = "in";
  const at = (...ids) => Object.fromEntries(ids.map((id) => [id, true]));
  assert.equal(mail.placeOf(at("in"), ["in"]), null);
  assert.equal(mail.placeOf(at("in", "rec"), ["in"]), null);
  assert.deepEqual(mail.placeOf(at("tr"), ["in"]), { change: "deleted" });
  assert.deepEqual(mail.placeOf(at("junk"), ["in"]), { change: "junk" });
  assert.deepEqual(mail.placeOf(at("arc"), ["in"]), { change: "archived" });
  assert.deepEqual(mail.placeOf(at("all", "sent"), ["in"]), { change: "archived" });
  assert.deepEqual(mail.placeOf({}, ["in"]), { change: "archived" });
  assert.deepEqual(mail.placeOf(at("snz"), ["in"]), { change: "snoozed" });
  assert.deepEqual(mail.placeOf(at("rec"), ["in"]), { change: "filed", folder: "Receipts" });
  // A card for mail a rule filed straight to Receipts: still there is nothing; to Archive is archived.
  assert.equal(mail.placeOf(at("rec"), ["rec"]), null);
  assert.deepEqual(mail.placeOf(at("arc"), ["rec"]), { change: "archived" });
  assert.equal(mail.placeOf(at("in"), null), null); // no mailboxes known: the Inbox is assumed
});

test("decideMailSync: read marks the card read and keeps it; archived, deleted and replied close it in Fastmail", () => {
  const ev = (change) => ({ kind: "mail.sync", id: `s:${change}`, data: { card: "mail:E1", change } });
  assert.deepEqual(decideMailSync(ev("read")), { id: "s:read", result: "drop", note: "read in Fastmail", updates: [{ id: "mail:E1", read: true }] });
  for (const change of ["archived", "deleted", "replied"]) {
    assert.deepEqual(decideMailSync(ev(change)), { id: `s:${change}`, result: "drop", note: `${change} in Fastmail`, updates: [{ id: "mail:E1", close: change, note: "in Fastmail" }] });
  }
  assert.deepEqual(decideMailSync(ev("starred")), { id: "s:starred", result: "drop", note: "unknown mail change" });
  for (const change of ["junk", "forwarded"]) assert.deepEqual(decideMailSync(ev(change)).updates, [{ id: "mail:E1", close: change, note: "in Fastmail" }]);
  assert.deepEqual(decideMailSync({ ...ev("filed"), data: { card: "mail:E1", change: "filed", folder: "Receipts" } }).updates, [{ id: "mail:E1", close: "filed", note: "in Receipts in Fastmail" }]);
  // Snoozed: the card sleeps until the message wakes; with no wake time it stays.
  assert.deepEqual(decideMailSync({ ...ev("snoozed"), data: { card: "mail:E1", change: "snoozed", until: NOW + HOUR } }, { now: NOW }).updates, [{ id: "mail:E1", snooze: NOW + HOUR }]);
  assert.equal(decideMailSync({ ...ev("snoozed"), data: { card: "mail:E1", change: "snoozed" } }, { now: NOW }).updates, undefined);
  // Through decide, like the rules script.
  assert.deepEqual(decide({ now: NOW, events: [ev("read")] }, { settings }).results[0].updates, [{ id: "mail:E1", read: true }]);
});

const calCard = (kind, extra = {}) => ({
  id: kind === "cal.soon" ? `soon:u1:${NOW + 10 * MIN}` : "cal:u1:abc", kind, key: "k", state: "open", unread: true, working: false, at: NOW,
  ref: { uid: "u1", href: "/dav/calendars/user/me/personal/u1.ics", calendarHref: "/dav/calendars/user/me/personal/", start: NOW + 10 * MIN, end: NOW + 25 * MIN,
    title: "Standup", place: placeHash("https://meet.google.com/abc"), ...extra },
});
const standupIcs = (opts = {}) => ics({ uid: "u1", summary: "Standup", start: NOW + 10 * MIN, end: NOW + 25 * MIN, description: "https://meet.google.com/abc", ...opts });
const changesFor = (card, data, extra = {}) => cardChanges({
  cards: calendarCards([card]), objects: new Map(data ? [[card.ref.href, { href: card.ref.href, etag: "e2", data }]] : []), removed: new Set(), ctx: { me, tz: "UTC", now: NOW }, ...extra,
});

test("cardChanges: moved, edited, cancelled, gone, answered, declined; an unchanged or unlooked card is left out", () => {
  const soon = calCard("cal.soon");
  assert.deepEqual(changesFor(soon, standupIcs()), []);
  assert.deepEqual(changesFor(soon, null), []); // not looked at this run
  const moved = changesFor(soon, standupIcs({ start: NOW + 5 * MIN, end: NOW + 20 * MIN }));
  assert.equal(moved[0].change, "moved");
  assert.equal(moved[0].ev.start, NOW + 5 * MIN);
  assert.equal(changesFor(soon, standupIcs({ summary: "Daily standup" }))[0].change, "edited");
  // A long place shows clipped on the card: the same event is no edit.
  const long = "Room 1, ".repeat(50);
  assert.deepEqual(changesFor(calCard("cal.soon", {}), standupIcs({ location: long }), {}).map((c) => c.change), ["edited"]);
  assert.deepEqual(changesFor(calCard("cal.soon", { place: placeHash(`${long.slice(0, 299)}…`) }), standupIcs({ location: long })), []);
  assert.equal(changesFor(soon, standupIcs({ status: "CANCELLED" }))[0].change, "cancelled");
  const gone = cardChanges({ cards: calendarCards([soon]), objects: new Map(), removed: new Set([soon.ref.href]), ctx: { me, tz: "UTC" } });
  assert.deepEqual(gone.map((c) => c.change), ["cancelled"]);
  const declined = ics({ uid: "u1", summary: "Standup", start: NOW + 10 * MIN, end: NOW + 25 * MIN, description: "https://meet.google.com/abc", organizer: { name: "Org", address: "org@example.test" }, attendees: [{ name: "Me", address: ME, partstat: "DECLINED" }] });
  assert.equal(changesFor(soon, declined)[0].change, "declined");
  const invite = calCard("cal.invite");
  const answered = changesFor(invite, declined.replace("DECLINED", "ACCEPTED"));
  assert.deepEqual([answered[0].change, answered[0].ev.myStatus], ["answered", "accepted"]);
  assert.deepEqual(changesFor(invite, declined.replace("DECLINED", "NEEDS-ACTION")), []);
});

test("cardChanges: an event moved to another calendar (gone here, the same UID there) is the same event, never cancelled", () => {
  const soon = calCard("cal.soon");
  const there = { href: "/dav/calendars/user/me/work/u1.ics", etag: "w1", data: standupIcs() };
  const same = cardChanges({ cards: calendarCards([soon]), objects: new Map([[there.href, there]]), removed: new Set([soon.ref.href]), ctx: { me, tz: "UTC" } });
  assert.deepEqual(same.map((c) => [c.change, c.obj.href]), [["edited", there.href]]);
  const later = { ...there, data: standupIcs({ start: NOW + 5 * MIN, end: NOW + 20 * MIN }) };
  assert.deepEqual(cardChanges({ cards: calendarCards([soon]), objects: new Map([[there.href, later]]), removed: new Set([soon.ref.href]), ctx: { me, tz: "UTC" } }).map((c) => c.change), ["moved"]);
  // And the event for it carries the new href, so the card's ref follows it.
  const e = calendarSyncEvent(same[0], { name: "Work", href: "/dav/calendars/user/me/work/" }, { now: NOW, tz: "UTC" });
  assert.deepEqual([e.data.href, e.data.calendarHref, e.data.calendar], [there.href, "/dav/calendars/user/me/work/", "Work"]);
  assert.equal(decideCalendarSync(e, { now: NOW }).updates[0].card.ref.href, there.href);
});

test("inSeries and instanceOf: a series shortened with UNTIL or COUNT ends its later occurrences", () => {
  const day = (n) => NOW + n * 24 * HOUR;
  const master = (rrule, start = day(-3)) => ({ uid: "s1", recurrenceId: null, start, end: start + 30 * MIN, tz: "UTC", recurring: true, rrule, exdates: [], status: "CONFIRMED" });
  assert.equal(inSeries(master("FREQ=DAILY"), day(5)), true);
  assert.equal(inSeries(master(`FREQ=DAILY;UNTIL=${stamp(day(1))}`), day(1)), true);
  assert.equal(inSeries(master(`FREQ=DAILY;UNTIL=${stamp(day(1))}`), day(2)), false);
  assert.equal(inSeries(master(`FREQ=DAILY;UNTIL=${stamp(day(1)).slice(0, 8)}`), day(1)), true); // a DATE: the whole day
  assert.equal(inSeries(master(`FREQ=DAILY;UNTIL=${stamp(day(1)).slice(0, 8)}`), day(2)), false);
  assert.equal(inSeries(master("FREQ=DAILY;COUNT=4"), day(0)), true); // the 4th: -3, -2, -1, 0
  assert.equal(inSeries(master("FREQ=DAILY;COUNT=3"), day(0)), false);
  assert.equal(inSeries(master("FREQ=DAILY;INTERVAL=3;COUNT=2"), day(0)), true); // -3, 0
  assert.equal(inSeries(master("FREQ=DAILY;INTERVAL=3;COUNT=1"), day(0)), false);
  // Weekly on two days: Mon 30 Nov and Wed 2 Dec 2026 are the 1st and 2nd.
  const mon = Date.UTC(2026, 10, 30, 15);
  assert.equal(inSeries(master("FREQ=WEEKLY;BYDAY=MO,WE;COUNT=2", mon), mon + 2 * 24 * HOUR), true);
  assert.equal(inSeries(master("FREQ=WEEKLY;BYDAY=MO,WE;COUNT=2", mon), mon + 7 * 24 * HOUR), false);
  assert.equal(inSeries(master("FREQ=MONTHLY;BYMONTHDAY=2;COUNT=1"), day(30)), true); // too complex to count here: kept
  const card = { uid: "s1", recurrenceId: NOW };
  const series = (rrule) => parseEvents(`BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:s1\r\nDTSTART:${stamp(day(-3))}\r\nDTEND:${stamp(day(-3) + 30 * MIN)}\r\nRRULE:${rrule}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`, { me });
  assert.equal(instanceOf(series("FREQ=DAILY;COUNT=10"), card, null).status, "CONFIRMED");
  assert.equal(instanceOf(series("FREQ=DAILY;COUNT=2"), card, null).status, "CANCELLED");
  assert.equal(instanceOf(series(`FREQ=DAILY;UNTIL=${stamp(day(-1))}`), card, null).status, "CANCELLED");
});

test("instanceOf: an occurrence is its override, else the series moved by as much as its start, unless an EXDATE removed it", () => {
  const card = { uid: "s1", recurrenceId: NOW };
  const series = (start, extra = "") => `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:s1\r\nDTSTART:${stamp(start)}\r\nDTEND:${stamp(start + 30 * MIN)}\r\nRRULE:FREQ=DAILY\r\n${extra}END:VEVENT\r\n`;
  const override = (start) => `BEGIN:VEVENT\r\nUID:s1\r\nRECURRENCE-ID:${stamp(NOW)}\r\nDTSTART:${stamp(start)}\r\nDTEND:${stamp(start + 30 * MIN)}\r\nEND:VEVENT\r\n`;
  const parse = (text) => parseEvents(`${text}END:VCALENDAR\r\n`, { me });
  assert.equal(instanceOf(parse(series(NOW - 24 * HOUR) + override(NOW + HOUR)), card, null).start, NOW + HOUR);
  assert.equal(instanceOf(parse(series(NOW - 24 * HOUR, `EXDATE:${stamp(NOW)}\r\n`)), card, null).status, "CANCELLED");
  // The whole series moved 15 minutes later: so did this occurrence.
  assert.equal(instanceOf(parse(series(NOW - 24 * HOUR + 15 * MIN)), card, { start: NOW - 24 * HOUR }).start, NOW + 15 * MIN);
  assert.equal(instanceOf(parse(series(NOW - 24 * HOUR)), { uid: "other", recurrenceId: null }, null), null);
});
const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

test("calendarSyncEvent carries the card, the change and the event as it is now; its id follows the object's ETag", () => {
  const [change] = changesFor(calCard("cal.soon"), standupIcs({ start: NOW + 5 * MIN, end: NOW + 20 * MIN }));
  const e = calendarSyncEvent(change, { name: "Personal", href: "/cal/" }, { now: NOW, tz: "UTC" });
  assert.equal(e.kind, "cal.sync");
  assert.match(e.id, /^calsync:[0-9a-f]+:moved:[0-9a-f]+$/);
  assert.equal(e.summary, "Moved in Fastmail: Standup — Wed 2 Dec, 15:05–15:20");
  assert.deepEqual([e.data.card, e.data.cardKind, e.data.start, e.data.minutes, e.data.title], [`soon:u1:${NOW + 10 * MIN}`, "cal.soon", NOW + 5 * MIN, 5, "Standup"]);
  assert.deepEqual(e.data.previous, { start: NOW + 10 * MIN, end: NOW + 25 * MIN });
  const again = calendarSyncEvent({ ...change, obj: { ...change.obj, etag: "e3" } }, null, { now: NOW, tz: "UTC" });
  assert.notEqual(again.id, e.id);
});

test("decideCalendarSync: a soon card moves with its meeting, or closes past 2 h; an invite moves; answers and cancels close", () => {
  const sync = (data) => ({ kind: "cal.sync", id: "cs", summary: "Moved in Fastmail: Standup — x", data: { card: "soon:u1:1", cardKind: "cal.soon", title: "Standup", conference: "https://meet.google.com/abc", attendees: [], ...data } });
  const near = decideCalendarSync(sync({ change: "moved", start: NOW + 5 * MIN, end: NOW + 20 * MIN }), { now: NOW });
  assert.equal(near.result, "drop");
  assert.equal(near.updates[0].id, "soon:u1:1");
  assert.deepEqual([near.updates[0].card.title, near.updates[0].card.payload.start, near.updates[0].card.expiresAt], ["Standup in 5 min", NOW + 5 * MIN, NOW + 20 * MIN]);
  assert.deepEqual(decideCalendarSync(sync({ change: "moved", start: NOW + 3 * HOUR, end: NOW + 4 * HOUR }), { now: NOW }).updates, [{ id: "soon:u1:1", close: "moved", note: "in Fastmail" }]);
  assert.deepEqual(decideCalendarSync(sync({ change: "cancelled", start: NOW, end: NOW }), { now: NOW }).updates, [{ id: "soon:u1:1", close: "cancelled", note: "in Fastmail" }]);
  assert.deepEqual(decideCalendarSync(sync({ change: "declined" }), { now: NOW }).updates, [{ id: "soon:u1:1", close: "declined", note: "in Fastmail" }]);
  const inv = (data) => sync({ card: "cal:u1:abc", cardKind: "cal.invite", organizer: { name: "Org", address: "org@example.test" }, ...data });
  const moved = decideCalendarSync(inv({ change: "moved", start: NOW + 5 * HOUR, end: NOW + 6 * HOUR }), { now: NOW });
  assert.deepEqual([moved.updates[0].card.kind, moved.updates[0].card.title, moved.updates[0].card.payload.start, moved.updates[0].card.action], ["invite", "Invite: Standup", NOW + 5 * HOUR, "answer-invite"]);
  assert.deepEqual(decideCalendarSync(inv({ change: "answered", myStatus: "tentative" }), { now: NOW }).updates, [{ id: "cal:u1:abc", close: "tentative", note: "in Fastmail" }]);
});

test("decideCalendar: Home's wake for a moved or cancelled meeting says what to do with its own Now & next item", () => {
  const moved = decideCalendar(calEvent("cal.changed", NOW + HOUR, { previous: { start: NOW + 2 * HOUR, end: NOW + 3 * HOUR } }), { settings, now: NOW });
  assert.equal(moved.note, "within 2 h; moved in Fastmail: update your Now & next item to the new time (data.previous has the old one)");
  assert.match(decideCalendar(calEvent("cal.cancelled", NOW + 5 * HOUR), { settings, now: NOW }).note, /^within 24 h; cancelled in Fastmail: close your Now & next item/);
});
