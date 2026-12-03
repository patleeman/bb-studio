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
//   node test/live-check.mjs sync [--signals <Signals data folder>] [--mail-dir …] [--calendar-dir …]
//       read-only: reads the open cards Signals listed in each installed source's cards.json and
//       checks each one against Fastmail as a resync would (the mail's Inbox, Trash, $seen and
//       replies in Sent; the event's time, status and the user's answer). Prints counts only: open
//       cards checked, and how many would change, by change. Changes nothing, prints no event.
//   node test/live-check.mjs meetings [--signals <Signals data folder>] [--dir <installed fastmail-calendar>]
//       read-only: reads the meeting window (now through the end of tomorrow, or the source's
//       meetingWindowDays) as the source does, and compares it with the meeting cards in the source's
//       cards.json. Prints counts only: events in the window, open meeting cards, cards it would
//       publish, and changes it would make, by change. Saves no state, prints no event.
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

async function sync() {
  const signals = opt("--signals");
  const mailDir = resolve(opt("--mail-dir") ?? (signals ? join(signals, "sources", "fastmail-mail") : join(here, "..", "mail")));
  const calDir = resolve(opt("--calendar-dir") ?? (signals ? join(signals, "sources", "fastmail-calendar") : join(here, "..", "calendar")));
  const counts = (changes) => {
    const by = {};
    for (const { change } of changes) by[change] = (by[change] ?? 0) + 1;
    return Object.entries(by).map(([k, n]) => `${k} ${n}`).join(", ") || "none";
  };
  const { readCards, loadSettings, readSecrets, stateFile } = await import("../lib/util.mjs");
  let failed = false;

  // Mail: the read-only token, as the source uses it.
  process.env.SIGNALS_DIR = mailDir;
  const { MailSync, mailCards } = await import("../lib/mail.mjs");
  const { Jmap } = await import("../lib/jmap.mjs");
  const mailOpen = mailCards(readCards(mailDir));
  if (!mailOpen.length) console.log("mail: open cards checked: 0; would change: 0");
  else {
    const settings = loadSettings({ sessionUrl: "https://api.fastmail.com/jmap/session", credentialsFile: "~/.config/staff/fastmail-api.env", tokenKey: "FASTMAIL_API_TOKEN", myAddresses: [] }, mailDir);
    const token = readSecrets(settings, [settings.tokenKey])[settings.tokenKey];
    if (!token) {
      console.log("mail: no read-only token; skipped");
      failed = true;
    } else {
      try {
        const jmap = new Jmap({ sessionUrl: settings.sessionUrl, token });
        await jmap.connect();
        const mail = new MailSync({ jmap, cache: stateFile("correspondents.json", mailDir), settings, log: () => {} });
        const changes = await mail.checkCards(mailOpen, { touched: null });
        console.log(`mail: open cards checked: ${mailOpen.length}; would change: ${changes.length} (${counts(changes)})`);
      } catch (err) {
        // A status or the error's kind only: a message may hold a path with the account's address.
        console.log("mail: check failed:", err.status ? `HTTP ${err.status}` : err.name ?? "error");
        failed = true;
      }
    }
  }

  // Calendar: CalDAV reads (multiget, GET) only.
  process.env.SIGNALS_DIR = calDir;
  const { openCalendar, watchedCalendars } = await import("../lib/account.mjs");
  const { calendarCards, checkCalendarCards } = await import("../lib/calendar.mjs");
  const calOpen = calendarCards(readCards(calDir));
  if (!calOpen.length) console.log("calendar: open cards checked: 0; would change: 0");
  else {
    const { settings, dav, me, error } = openCalendar();
    if (error) {
      console.log("calendar: credentials missing; skipped");
      failed = true;
    } else {
      try {
        const prevIndex = stateFile("calendar-index.json", calDir).read({});
        const calendars = await watchedCalendars(dav, settings);
        const changes = await checkCalendarCards({ dav, cards: calOpen, prevIndex, ctx: { me, tz: settings.timezone, now: Date.now() }, calendars });
        console.log(`calendar: open cards checked: ${calOpen.length}; would change: ${changes.length} (${counts(changes)})`);
      } catch (err) {
        // A status or the error's kind only: a message may hold a path with the account's address.
        console.log("calendar: check failed:", err.status ? `HTTP ${err.status}` : err.name ?? "error");
        failed = true;
      }
    }
  }
  if (failed) process.exit(1);
}

async function meetings() {
  const signals = opt("--signals");
  const calDir = resolve(opt("--dir") ?? (signals ? join(signals, "sources", "fastmail-calendar") : join(here, "..", "calendar")));
  process.env.SIGNALS_DIR = calDir;
  const { readCards, readClosedCards, stateFile } = await import("../lib/util.mjs");
  const { openCalendar, watchedCalendars } = await import("../lib/account.mjs");
  const { meetingRun, meetingSettings } = await import("../lib/meetings.mjs");
  const { settings, dav, me, error } = openCalendar();
  if (error) {
    console.log("meetings: credentials missing; skipped");
    process.exit(78);
  }
  const counts = (by) => Object.entries(by).map(([k, n]) => `${k} ${n}`).join(", ") || "none";
  try {
    const calendars = await watchedCalendars(dav, settings);
    const now = Date.now();
    const ctx = { now, me, tz: settings.timezone, link: settings.calendarLink };
    // The state as saved (what was already printed), read only: nothing here is written.
    const state = stateFile("meetings.json", calDir).read({});
    const prevIndex = stateFile("calendar-index.json", calDir).read({});
    const run = await meetingRun({ dav, settings, calendars, cards: readCards(calDir), closed: readClosedCards(calDir), state, ctx, prevIndex });
    const days = meetingSettings(settings).days;
    console.log(`meetings: ${meetingSettings(settings).on ? "on" : "off"}; window: ${days} day(s), ${Math.round((run.window.end - now) / 3600_000)} h left`);
    console.log(`meetings: events in the window: ${run.counts.inWindow}; open meeting cards: ${run.counts.openCards}`);
    console.log(`meetings: cards it would publish: ${run.counts.publish}; changes it would make: ${run.counts.changes} (${counts(run.counts.byChange)})`);
  } catch (err) {
    // A status or the error's kind only: a message may hold a path with the account's address.
    console.log("meetings: check failed:", err.status ? `HTTP ${err.status}` : err.name ?? "error");
    process.exit(1);
  }
}

if (mode === "mail") await mail();
else if (mode === "meetings") await meetings();
else if (mode === "sync") await sync();
else if (mode === "mail-actions") await mailActions();
else if (mode === "contacts") await contacts();
else if (mode === "calendar") await calendar({ roundtrip: false });
else if (mode === "invite-roundtrip") await calendar({ roundtrip: true });
else {
  console.log("usage: live-check.mjs mail | mail-actions | contacts | calendar | sync [--signals <folder>] | meetings [--signals <folder>] | invite-roundtrip --calendar <name> [--dir <source folder>]");
  process.exit(2);
}
