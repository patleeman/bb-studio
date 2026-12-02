// Unit tests for the review's blockers and should-fixes: URL pinning (no credentials off the
// Fastmail origin), setPartstat's scope, call-link validation, state file permissions.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CalDav } from "../lib/caldav.mjs";
import { conferenceLink, httpsLink, parseEvents, setPartstat, unfold } from "../lib/ical.mjs";
import { Jmap } from "../lib/jmap.mjs";
import { automatedReason, decideCalendar } from "../lib/rules.mjs";
import { sameOrigin, stateFile, trustedEndpoint } from "../lib/util.mjs";

const ME = "user@example.test";
const me = new Set([ME]);

// ---- URL pinning

const HOSTILE = [
  "https://evil.example/dav/x.ics",
  "//evil.example/dav/x.ics",
  "http://caldav.fastmail.com/dav/x.ics",
  "https://caldav.fastmail.com.evil.example/dav/x.ics",
  "https://caldav.fastmail.com:8443/dav/x.ics",
  "javascript:alert(1)",
];

test("trustedEndpoint takes https fastmail.com hosts and loopback only", () => {
  assert.equal(trustedEndpoint("https://caldav.fastmail.com", "x").origin, "https://caldav.fastmail.com");
  assert.equal(trustedEndpoint("http://127.0.0.1:9", "x").origin, "http://127.0.0.1:9");
  for (const bad of ["http://caldav.fastmail.com", "https://evil.example", "https://fastmail.com.evil.example", "ftp://127.0.0.1", "nonsense"]) {
    assert.throws(() => trustedEndpoint(bad, "x"), (err) => err.refused === true, bad);
  }
});

test("CalDav.url keeps every href on the CalDAV origin", () => {
  const dav = new CalDav({ base: "https://caldav.fastmail.com", username: ME, password: "pw" });
  assert.equal(dav.url("/dav/calendars/user/a/b/c.ics"), "https://caldav.fastmail.com/dav/calendars/user/a/b/c.ics");
  assert.equal(dav.url("https://caldav.fastmail.com/dav/x.ics"), "https://caldav.fastmail.com/dav/x.ics");
  for (const href of HOSTILE) assert.throws(() => dav.url(href), /refusing|isn't a URL/, href);
  assert.throws(() => new CalDav({ base: "https://evil.example", username: ME, password: "pw" }), /https Fastmail URL/);
});

test("no CalDAV request with credentials leaves the origin", async () => {
  const calls = [];
  const dav = new CalDav({ base: "https://caldav.fastmail.com", username: ME, password: "pw", fetch: async (url) => { calls.push(url); throw new Error("no network in tests"); } });
  for (const href of HOSTILE) {
    await assert.rejects(dav.get(href), /refusing|isn't a URL/);
    await assert.rejects(dav.put(href, "x", '"1"'), /refusing|isn't a URL/);
  }
  assert.ok(calls.every((url) => url.startsWith("https://caldav.fastmail.com/")), calls.join(" "));
});

function sessionFetch(session) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url: String(url), auth: Boolean(init?.headers?.Authorization), redirect: init?.redirect });
    return new Response(JSON.stringify({
      username: ME, primaryAccounts: { "urn:ietf:params:jmap:mail": "A1" },
      apiUrl: "https://api.fastmail.com/jmap/api/", eventSourceUrl: "https://api.fastmail.com/jmap/event/?types={types}&closeafter={closeafter}&ping={ping}",
      downloadUrl: "https://www.fastmailusercontent.com/jmap/download/{accountId}/{blobId}/{name}?type={type}", ...session,
    }));
  };
  return { f, calls };
}

test("a JMAP session can't send the token off the Fastmail origins or off https", async () => {
  const good = sessionFetch({});
  const jmap = new Jmap({ sessionUrl: "https://api.fastmail.com/jmap/session", token: "t", fetch: good.f });
  await jmap.connect();
  assert.equal(good.calls[0].redirect, "manual");
  for (const [key, value] of [["apiUrl", "https://evil.example/api"], ["apiUrl", "http://api.fastmail.com/jmap/api/"], ["eventSourceUrl", "//evil.example/es"],
    ["downloadUrl", "https://evil.example/d/{blobId}"], ["downloadUrl", "http://www.fastmailusercontent.com/d"], ["downloadUrl", "https://fastmailusercontent.com.evil.example/d"], ["apiUrl", "https://api.fastmail.com.evil.example/"], ["apiUrl", undefined]]) {
    const bad = sessionFetch({ [key]: value });
    const client = new Jmap({ sessionUrl: "https://api.fastmail.com/jmap/session", token: "t", fetch: bad.f });
    await assert.rejects(client.connect(), /refusing|no apiUrl|isn't a URL/, `${key}=${value}`);
    assert.equal(bad.calls.length, 1); // only the session request, to Fastmail
  }
  assert.throws(() => new Jmap({ sessionUrl: "https://evil.example/jmap/session", token: "t" }), /https Fastmail URL/);
});

test("sameOrigin allows another https fastmail.com host only when asked", () => {
  assert.equal(sameOrigin("https://www.fastmail.com/x", "https://api.fastmail.com/s", "x", { fastmailOk: true }).host, "www.fastmail.com");
  assert.throws(() => sameOrigin("https://www.fastmail.com/x", "https://api.fastmail.com/s", "x"), /refusing/);
});

test("a redirect is refused, never followed with credentials", async () => {
  const redirecting = async () => new Response(null, { status: 302, headers: { Location: "https://evil.example/x" } });
  const jmap = new Jmap({ sessionUrl: "https://api.fastmail.com/jmap/session", token: "t", fetch: redirecting });
  await assert.rejects(jmap.connect(), (err) => err.refused && /redirect \(HTTP 302\)/.test(err.message));
  const dav = new CalDav({ base: "https://caldav.fastmail.com", username: ME, password: "pw", fetch: redirecting });
  await assert.rejects(dav.get("/dav/x.ics"), (err) => err.refused && /redirect/.test(err.message));
  await assert.rejects(dav.put("/dav/x.ics", "x", '"1"'), (err) => err.refused && /redirect/.test(err.message));
});

// ---- setPartstat's scope

const CRLF = "\r\n";
const cal = (...blocks) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...blocks.flat(), "END:VCALENDAR", ""].join(CRLF);
const vevent = (lines, alarm = []) => ["BEGIN:VEVENT", ...lines, ...alarm, "END:VEVENT"];
const ORG = "ORGANIZER;CN=Org:mailto:org@example.test";
const MEA = (stat = "NEEDS-ACTION") => `ATTENDEE;CN=User;PARTSTAT=${stat};RSVP=TRUE:mailto:${ME}`;
const SAM = "ATTENDEE;CN=Sam;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:sam@example.test";
const ALARM = ["BEGIN:VALARM", "ACTION:EMAIL", "TRIGGER:-PT15M", "SUMMARY:Soon", "DESCRIPTION:Soon", `ATTENDEE:mailto:${ME}`, "END:VALARM"];
const partstats = (ics) => unfold(ics).split(/\r?\n/).filter((l) => l.startsWith("ATTENDEE") && l.toLowerCase().includes(ME)).map((l) => l.match(/PARTSTAT=([A-Z-]+)/)?.[1] ?? "none");

test("setPartstat leaves a VALARM's ATTENDEE alone and keeps other lines byte for byte", () => {
  const ics = cal(vevent(["UID:u1", "DTSTART:20261210T150000Z", "DTEND:20261210T160000Z", ORG, MEA(), SAM], ALARM));
  const { ics: out, changed } = setPartstat(ics, me, "accepted", { uid: "u1" });
  assert.equal(changed, true);
  assert.deepEqual(partstats(out), ["ACCEPTED", "none"]); // the event's line, then the alarm's, untouched
  assert.ok(out.includes(`${CRLF}ATTENDEE:mailto:${ME}${CRLF}END:VALARM`));
  assert.ok(out.includes(SAM)); // another attendee untouched
  const keep = (text) => text.split(CRLF).filter((l) => !l.includes(`mailto:${ME}`) || l.startsWith("ATTENDEE:mailto"));
  assert.deepEqual(keep(out), keep(ics));
  // Only on the alarm: nothing to answer.
  const alarmOnly = cal(vevent(["UID:u2", "DTSTART:20261210T150000Z", ORG, SAM], ALARM));
  assert.deepEqual(setPartstat(alarmOnly, me, "accepted", { uid: "u2" }), { ics: alarmOnly, changed: false, created: false });
});

test("setPartstat matches the user's address case-insensitively and only theirs", () => {
  const ics = cal(vevent(["UID:u3", "DTSTART:20261210T150000Z", ORG, `ATTENDEE;PARTSTAT=NEEDS-ACTION:MAILTO:User@Example.TEST`, "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:user@example.test.evil"]));
  const { ics: out } = setPartstat(ics, me, "declined", { uid: "u3" });
  assert.match(out, /PARTSTAT=DECLINED:MAILTO:User@Example\.TEST/);
  assert.match(out, /PARTSTAT=NEEDS-ACTION:mailto:user@example\.test\.evil/);
});

test("setPartstat reads a folded UID and touches only the event with that UID", () => {
  const folded = "UID:abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz01234567" + CRLF + " 89-long";
  const ics = cal(vevent([folded, "DTSTART:20261210T150000Z", ORG, MEA()]), vevent(["UID:other", "DTSTART:20261211T150000Z", ORG, MEA()]));
  const uid = "abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz0123456789-long";
  const { ics: out, changed } = setPartstat(ics, me, "tentative", { uid });
  assert.equal(changed, true);
  assert.deepEqual(partstats(out), ["TENTATIVE", "NEEDS-ACTION"]);
  assert.ok(out.includes(folded)); // the folded line is kept as it was
  assert.equal(parseEvents(out, { me }).find((e) => e.uid === uid).myStatus, "tentative");
});

test("setPartstat on a series: the master alone, one override, or a new override", () => {
  const master = vevent(["UID:s1", "DTSTART;TZID=America/New_York:20261207T100000", "DTEND;TZID=America/New_York:20261207T103000", "RRULE:FREQ=WEEKLY;COUNT=10", ORG, MEA()]);
  const override = vevent(["UID:s1", "RECURRENCE-ID;TZID=America/New_York:20261214T100000", "DTSTART;TZID=America/New_York:20261214T110000",
    "DTEND;TZID=America/New_York:20261214T113000", ORG, MEA("DECLINED")]);
  const ics = cal(master, override);
  const opts = { uid: "s1", fallbackTz: "America/New_York" };

  // The series: the master only; the declined override stays declined.
  assert.deepEqual(partstats(setPartstat(ics, me, "accepted", opts).ics), ["ACCEPTED", "DECLINED"]);

  // One overridden occurrence (its RECURRENCE-ID: 14 Dec 10:00 New York = 15:00 UTC).
  const dec14 = Date.UTC(2026, 11, 14, 15);
  assert.deepEqual(partstats(setPartstat(ics, me, "tentative", { ...opts, recurrenceId: dec14 }).ics), ["NEEDS-ACTION", "TENTATIVE"]);

  // An occurrence with no override yet: one is added after the master, the rest unchanged.
  const dec21 = Date.UTC(2026, 11, 21, 15);
  const added = setPartstat(ics, me, "accepted", { ...opts, recurrenceId: dec21 });
  assert.equal(added.created, true);
  assert.deepEqual(partstats(added.ics), ["NEEDS-ACTION", "ACCEPTED", "DECLINED"]);
  const events = parseEvents(added.ics, { me, fallbackTz: "America/New_York" });
  const made = events.find((e) => e.recurrenceId === dec21);
  assert.equal(made.start, dec21);
  assert.equal(made.end - made.start, 30 * 60_000);
  assert.equal(made.recurring, false); // no RRULE on the override
  assert.equal(made.myStatus, "accepted");

  // Not a series, or not an attendee: nothing changes.
  const single = cal(vevent(["UID:x", "DTSTART:20261210T150000Z", ORG, MEA()]));
  assert.equal(setPartstat(single, me, "accepted", { uid: "x", recurrenceId: dec21 }).changed, false);
});

// ---- Call links

test("httpsLink and conferenceLink accept only well-formed https URLs", () => {
  assert.equal(httpsLink("https://meet.example.com/abc"), "https://meet.example.com/abc");
  for (const bad of ["http://meet.example.com/abc", "https://meet.example.com/a b", "https://", "javascript:alert(1)", "https://x.test/\u0007", ""]) {
    assert.equal(httpsLink(bad), null, bad);
  }
  assert.equal(conferenceLink([{ name: "CONFERENCE", params: {}, value: "https://zoom.us/j/1 2" }]), null);
  assert.equal(conferenceLink([{ name: "CONFERENCE", params: {}, value: "http://zoom.us/j/1" }]), null);
  assert.equal(conferenceLink([{ name: "CONFERENCE", params: {}, value: "https://zoom.us/j/1" }]), "https://zoom.us/j/1");
  const soon = { kind: "cal.soon", id: "s", summary: "x starts in 5 minutes", data: { start: 1, end: 2, minutes: 5, conference: "https://zoom.us/j/1 2" } };
  assert.equal(decideCalendar(soon, { settings: {}, now: 0 }).result, "drop");
});

// ---- Should-fixes

test("state files are readable by the user only", () => {
  const dir = mkdtempSync(join(tmpdir(), "signals-state-"));
  try {
    stateFile("correspondents.json", dir).write({ addresses: ["a@example.test"] });
    assert.equal(statSync(join(dir, "state")).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, "state", "correspondents.json")).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a bad dropSenders pattern skips itself, not the mail", () => {
  assert.equal(automatedReason({}, { address: "a@shop.test" }, { dropSenders: ["(", "@shop\\.test$"] }), "sender matches @shop\\.test$");
  assert.equal(automatedReason({}, { address: "a@x.test" }, { dropSenders: ["("] }), null);
});
