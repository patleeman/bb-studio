#!/usr/bin/env node
// Checks the real Fastmail account. Prints statuses, names of capabilities and counts only:
// never a credential, address, subject or event title.
//
//   node test/live-check.mjs mail [--dir <installed fastmail-mail>]
//       read-only: the JMAP session, the current Email state, and the EventSource until its
//       first ping (about 30 s).
//   node test/live-check.mjs mail-actions [--dir <installed fastmail-mail>]
//       read-only: the actions token's session (is the account writable, is Email submission
//       there, is a snooze capability there) and how many identities it may send as. Sends nothing.
//   node test/live-check.mjs contacts [--query <text>] [--dir <installed fastmail-mail>]
//       read-only: with the actions token, whether the session offers JMAP contacts (RFC 9610) and
//       how many people a lookup finds (default query "a"). Prints the count only, no names or
//       addresses; the query is never printed.
//   node test/live-check.mjs calendar [--dir <installed fastmail-calendar>]
//       read-only: PROPFIND the calendar home, a sync-collection REPORT, a 2-day range REPORT.
//   node test/live-check.mjs invite-roundtrip --calendar <name or number> [--dir …]
//       WRITES: creates a test event 30 days out with a made-up organizer (example.invalid,
//       SCHEDULE-AGENT=CLIENT so the server sends no scheduling mail), accepts it through the
//       invite helper, checks the stored PARTSTAT, then deletes it.
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const mode = args[0];

async function mail() {
  process.env.SIGNALS_DIR = resolve(opt("--dir") ?? join(here, "..", "mail"));
  const { loadSettings, readSecrets } = await import("../lib/util.mjs");
  const { Jmap } = await import("../lib/jmap.mjs");
  const settings = loadSettings({ sessionUrl: "https://api.fastmail.com/jmap/session", credentialsFile: "~/.config/staff/fastmail-api.env", tokenKey: "FASTMAIL_API_TOKEN" });
  const token = readSecrets(settings, [settings.tokenKey])[settings.tokenKey];
  console.log("token present:", Boolean(token), "length:", token?.length ?? 0);
  if (!token) process.exit(78);
  const jmap = new Jmap({ sessionUrl: settings.sessionUrl, token });
  try {
    const session = await jmap.connect();
    console.log("session: ok; capabilities:", Object.keys(session.capabilities).join(", "));
    console.log("calendars over JMAP:", "urn:ietf:params:jmap:calendars" in session.capabilities);
    console.log("account read-only:", session.accounts?.[jmap.accountId]?.isReadOnly ?? "unknown");
    console.log("eventSourceUrl present:", Boolean(session.eventSourceUrl));
  } catch (err) {
    console.log("session failed:", err.message);
    process.exit(err.isAuth ? 78 : 1);
  }
  const { state } = await jmap.one("Email/get", { ids: [] });
  console.log("Email state readable:", Boolean(state));
  const { list } = await jmap.one("Mailbox/get", { properties: ["role"] });
  console.log("mailboxes:", list.length, "with sent role:", list.some((m) => m.role === "sent"));
  const started = Date.now();
  const ctrl = new AbortController();
  const seen = [];
  const timer = setTimeout(() => ctrl.abort(), 45_000);
  try {
    await jmap.listen({
      types: "Email,Mailbox", ping: 15, signal: ctrl.signal,
      onOpen: () => console.log(`EventSource: open after ${Date.now() - started} ms`),
      onEvent: ({ event }) => {
        seen.push(event);
        if (event === "ping") ctrl.abort();
      },
    });
  } catch (err) {
    if (!ctrl.signal.aborted) console.log("EventSource failed:", err.message);
  }
  clearTimeout(timer);
  console.log(`EventSource events in ${Math.round((Date.now() - started) / 1000)} s:`, seen.join(", ") || "none");
}

async function mailActions() {
  process.env.SIGNALS_DIR = resolve(opt("--dir") ?? join(here, "..", "mail"));
  const { loadSettings } = await import("../lib/util.mjs");
  const { ACTIONS_DEFAULTS, ActionError, openActions } = await import("../lib/mail-actions.mjs");
  const { SUBMISSION, USING_SUBMISSION } = await import("../lib/jmap.mjs");
  const settings = loadSettings(ACTIONS_DEFAULTS);
  let jmap;
  try {
    jmap = await openActions(settings, { needsSubmission: true, timeoutMs: 15_000 });
  } catch (err) {
    console.log(err instanceof ActionError ? `not ready: ${err.message}` : `session failed: ${err.message}`);
    process.exit(err instanceof ActionError ? 78 : 1);
  }
  const caps = Object.keys(jmap.session.capabilities);
  console.log("session: ok; capabilities:", caps.join(", "));
  console.log("account writable:", !jmap.session.accounts?.[jmap.accountId]?.isReadOnly, "submission:", caps.includes(SUBMISSION));
  console.log("Fastmail-side snooze capability:", caps.some((c) => /snooze/i.test(c)));
  const { list } = await jmap.one("Identity/get", {}, USING_SUBMISSION);
  console.log("identities:", list.length);
  if (!list.length) { console.log("not ready: the account has no sending identity."); process.exit(78); }
  console.log('ready: email cards can act. Turn them on with "mailCards": true in the mail source\'s settings.json.');
}

async function contacts() {
  process.env.SIGNALS_DIR = resolve(opt("--dir") ?? join(here, "..", "mail"));
  const { loadSettings } = await import("../lib/util.mjs");
  const { ACTIONS_DEFAULTS, ActionError, openActions } = await import("../lib/mail-actions.mjs");
  const { CONTACTS, contactsAccount, searchContacts } = await import("../lib/contacts.mjs");
  let jmap;
  try {
    jmap = await openActions(loadSettings(ACTIONS_DEFAULTS), { needsSubmission: false, timeoutMs: 15_000 });
  } catch (err) {
    console.log(err instanceof ActionError ? `not ready: ${err.message}` : `session failed: ${err.message}`);
    process.exit(err instanceof ActionError ? 78 : 1);
  }
  console.log("contacts capability:", CONTACTS in (jmap.session.capabilities ?? {}), "contacts account:", Boolean(contactsAccount(jmap.session)));
  const found = await searchContacts(jmap, opt("--query") ?? "a").catch((err) => {
    console.log("lookup failed:", err.message);
    process.exit(1);
  });
  if (!found.available) { console.log(`not ready: ${found.note}`); process.exit(78); }
  console.log("people found:", found.people.length);
}

async function calendar({ roundtrip }) {
  process.env.SIGNALS_DIR = resolve(opt("--dir") ?? join(here, "..", "calendar"));
  const { openCalendar, watchedCalendars } = await import("../lib/account.mjs");
  const { settings, dav, me, error } = openCalendar();
  if (error) {
    console.log(error);
    process.exit(78);
  }
  let cals;
  try {
    cals = await watchedCalendars(dav, settings);
  } catch (err) {
    console.log("PROPFIND failed:", err.message);
    process.exit(err.isAuth ? 78 : 1);
  }
  console.log("PROPFIND: ok; event calendars:", cals.length, "with sync tokens:", cals.filter((c) => c.syncToken).length);
  for (const [i, cal] of cals.entries()) {
    const sync = await dav.sync(cal.href, cal.syncToken);
    const range = await dav.range(cal.href, Date.now(), Date.now() + 2 * 86400_000);
    console.log(`calendar ${i + 1}: sync REPORT ok (changes since now: ${sync.changed.length + sync.removed.length}); events in the next 2 days: ${range.length}`);
  }
  if (!roundtrip) return;

  const name = opt("--calendar");
  const cal = cals.find((c) => c.name === name) ?? cals[Number(name) - 1];
  if (!cal) {
    console.log("no calendar with that name; names are not printed. Pass --calendar <display name or 1-based number>.");
    process.exit(2);
  }
  const { parseEvents } = await import("../lib/ical.mjs");
  const { answerInvite } = await import("../lib/invite.mjs");
  const [myAddress] = me;
  const uid = `signals-live-check-${randomUUID()}`;
  const href = new URL(`${uid}.ics`, dav.url(cal.href)).pathname;
  const start = new Date(Date.now() + 30 * 86400_000);
  start.setUTCHours(8, 0, 0, 0);
  const stamp = (d) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const ics = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Signals live check//EN", "BEGIN:VEVENT", `UID:${uid}`, `DTSTAMP:${stamp(new Date())}`,
    `DTSTART:${stamp(start)}`, `DTEND:${stamp(new Date(start.getTime() + 15 * 60_000))}`, "SUMMARY:Signals invite test (deleted automatically)",
    "ORGANIZER;CN=Signals Test;SCHEDULE-AGENT=CLIENT:mailto:organizer@example.invalid",
    `ATTENDEE;CN=Me;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;SCHEDULE-AGENT=CLIENT:mailto:${myAddress}`,
    "END:VEVENT", "END:VCALENDAR", "",
  ].join("\r\n");
  let created = false;
  try {
    await dav.put(href, ics);
    created = true;
    console.log("test event: created");
    const done = await answerInvite({ dav, settings, me, uid, href, answer: "accept" });
    console.log("answer through the helper:", done.answer);
    const { data } = await dav.get(href);
    const [ev] = parseEvents(data, { me });
    console.log("stored PARTSTAT for the user:", ev.myStatus);
  } finally {
    if (created) {
      const { etag } = await dav.get(href).catch(() => ({}));
      await dav.delete(href, etag ?? undefined);
      const gone = await dav.get(href).then(() => false, (err) => err.status === 404);
      console.log("test event deleted:", gone);
    }
  }
}

if (mode === "mail") await mail();
else if (mode === "mail-actions") await mailActions();
else if (mode === "contacts") await contacts();
else if (mode === "calendar") await calendar({ roundtrip: false });
else if (mode === "invite-roundtrip") await calendar({ roundtrip: true });
else {
  console.log("usage: live-check.mjs mail | mail-actions | contacts | calendar | invite-roundtrip --calendar <name> [--dir <source folder>]");
  process.exit(2);
}
