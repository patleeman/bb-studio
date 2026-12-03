// End to end against the fake Fastmail: install the templates into a scratch Signals folder, run
// the sources, rules and actions the way the Signals runner does (test/harness.mjs).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { killAll, run, runAction, runPoll, runRules, startPush } from "./harness.mjs";
import { createEvil, createMock, ics } from "./mock-fastmail.mjs";
import { placeHash } from "../lib/util.mjs";

const templates = join(dirname(fileURLToPath(import.meta.url)), "..");
const MIN = 60_000;
const HOUR = 60 * MIN;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await sleep(25);
  }
  throw new Error("condition not met in time");
}

let mock, root, mailDir, calDir;

/** The invite CLI, as Comms would call it (from any directory). */
async function invite(...args) {
  const r = await run(join(calDir, "invite"), args, { cwd: root });
  return JSON.parse(r.stdout);
}

function editJson(path, change) {
  const value = JSON.parse(readFileSync(path, "utf8"));
  change(value);
  writeFileSync(path, JSON.stringify(value, null, 2));
}

before(async () => {
  mock = await createMock();
  root = mkdtempSync(join(tmpdir(), "signals-fastmail-"));
  const signals = join(root, "signals");
  execFileSync(join(templates, "install"), ["--signals", signals, "--comms", "run_comms1", "--home", "run_home1", "--user-name", "Alex", "--timezone", "UTC"]);
  mailDir = join(signals, "sources", "fastmail-mail");
  calDir = join(signals, "sources", "fastmail-calendar");
  writeFileSync(join(root, "api.env"), `FASTMAIL_API_TOKEN=${mock.token}\n`, { mode: 0o600 });
  writeFileSync(join(root, "caldav.env"), `FASTMAIL_USERNAME=${mock.user}\nFASTMAIL_CALDAV_APP_PASSWORD="${mock.password}"\n`, { mode: 0o600 });
  editJson(join(mailDir, "settings.json"), (s) => Object.assign(s, { credentialsFile: join(root, "api.env"), sessionUrl: mock.sessionUrl, heartbeatSeconds: 1 }));
  // These tests cover the "starts soon" and invite paths as they work without meeting cards, and
  // invites that wake Comms; "meeting cards" below runs with the defaults.
  editJson(join(calDir, "settings.json"), (s) => Object.assign(s, { credentialsFile: join(root, "caldav.env"), caldavUrl: mock.base, meetingCards: false, invites: "wake" }));
});

after(async () => {
  killAll();
  await mock.close();
  rmSync(root, { recursive: true, force: true });
});

describe("install", () => {
  test("copies each source with lib/, sets owners and settings, and keeps config on upgrade", async () => {
    const mail = JSON.parse(readFileSync(join(mailDir, "source.json"), "utf8"));
    const cal = JSON.parse(readFileSync(join(calDir, "source.json"), "utf8"));
    assert.equal(mail.owner, "run_comms1");
    assert.equal(mail.mode, "push");
    assert.equal(cal.owner, "run_home1");
    assert.equal(cal.mode, "poll");
    assert.ok(existsSync(join(calDir, "lib", "caldav.mjs")));
    assert.ok(existsSync(join(calDir, "actions", "answer-invite")));
    const settings = JSON.parse(readFileSync(join(calDir, "settings.json"), "utf8"));
    assert.equal(settings.homeOwner, "run_home1");
    assert.equal(settings.commsOwner, "run_comms1");
    assert.equal(settings.userName, "Alex");
    const out = execFileSync(join(templates, "install"), ["--signals", join(root, "signals"), "--comms", "run_comms1", "--home", "run_home1"], { encoding: "utf8" });
    assert.match(out, /upgraded fastmail-mail .*config kept/);
    assert.equal(JSON.parse(readFileSync(join(calDir, "settings.json"), "utf8")).caldavUrl, mock.base);
  });
});

describe("mail push source", () => {
  test("streams new mail as events, then the rules decide each", async () => {
    // Before the source starts: the user wrote to a friend, and started a thread.
    mock.addEmail({ id: "S1", mailboxIds: { "mb-sent": true }, from: [{ email: mock.user }], to: [{ name: "Friend", email: "friend@example.test" }] });
    mock.addEmail({ id: "S2", threadId: "T-mine", mailboxIds: { "mb-sent": true }, from: [{ email: mock.user }], to: [{ email: "group@lists.example.test" }] });

    const src = startPush(mailDir);
    const firstCursor = await src.next((l) => "cursor" in l);
    assert.ok(JSON.parse(firstCursor.cursor).mail);
    await src.next((l) => l.status === "connected");
    await until(() => mock.clientCount() > 0 && existsSync(join(mailDir, "state", "correspondents.json")));
    const cache = JSON.parse(readFileSync(join(mailDir, "state", "correspondents.json"), "utf8"));
    assert.ok(cache.addresses.includes("friend@example.test"));

    mock.addEmail({ id: "E1", from: [{ name: "Friend", email: "friend@example.test" }], subject: "Dinner?", preview: "Are you free Friday" });
    mock.addEmail({ id: "E2", from: [{ name: "Shop", email: "news@shop.example.test" }], subject: "Sale", "header:List-Unsubscribe": " <mailto:u@shop>" });
    mock.addEmail({ id: "E3", threadId: "T-mine", from: [{ name: "Robin", email: "robin@example.test" }], subject: "Re: plan", inReplyTo: ["S2@example.test"] });
    mock.addEmail({ id: "E4", from: [{ name: "Stranger", email: "someone@example.test" }], subject: "Quick question" });
    mock.addEmail({ id: "E5", mailboxIds: { "mb-drafts": true }, keywords: { $draft: true } });
    const last = await src.next((l) => l.id === "mail:E4", 8000);
    assert.equal(last.kind, "mail.new");
    const events = src.lines.filter((l) => l.kind);
    assert.deepEqual(events.map((e) => e.id), ["mail:E1", "mail:E2", "mail:E3", "mail:E4"]);
    const e1 = events[0];
    assert.equal(e1.summary, "Friend: Dinner? — Are you free Friday");
    assert.equal(e1.link, "https://app.fastmail.com/mail/Inbox/TE1.E1");
    assert.equal(events[1].data.listUnsubscribe, true);
    assert.equal(events[2].data.repliesToMyThread, true);
    assert.ok(src.lines.findLastIndex((l) => "cursor" in l) > src.lines.findIndex((l) => l.id === "mail:E4"));

    // With mailCards on (off by default until the actions token checks out): mail that needs the user is an email card acting on the message.
    assert.equal(e1.data.text, "Hi there");
    // mailFilter "none" (the default with cards): every email is a card; Comms is woken as well where the rules would wake it.
    editJson(join(mailDir, "settings.json"), (s) => { s.mailCards = true; delete s.mailFilter; });
    const unfiltered = await runRules(mailDir, events);
    assert.deepEqual(unfiltered.map((r) => [r.id, r.result, r.note, r.wake]), [
      ["mail:E1", "card", "known correspondent", { owner: "run_comms1", note: "known correspondent" }],
      ["mail:E2", "card", "no filter", undefined],
      ["mail:E3", "card", "reply in your thread", { owner: "run_comms1", note: "reply in your thread" }],
      ["mail:E4", "card", "no filter", undefined],
    ]);
    assert.equal(unfiltered[1].card.kind, "email");
    // mailFilter "rules": today's filters, unchanged.
    editJson(join(mailDir, "settings.json"), (s) => { s.mailFilter = "rules"; });
    const results = await runRules(mailDir, events);
    assert.deepEqual(results.map((r) => [r.id, r.result, r.owner, r.note]), [
      ["mail:E1", "card", undefined, "known correspondent"],
      ["mail:E2", "drop", undefined, "no-reply sender"],
      ["mail:E3", "card", undefined, "reply in your thread"],
      ["mail:E4", "ask", "run_comms1", "unknown sender"],
    ]);
    assert.deepEqual(results[0].card.payload, {
      from: { name: "Friend", address: "friend@example.test" }, to: [{ name: mock.user, address: mock.user }],
      subject: "Dinner?", received: e1.at, body: "Hi there",
      mail: { emailId: "E1", threadId: "TE1", url: "https://app.fastmail.com/mail/Inbox/TE1.E1" },
      replyTo: [{ name: "friend@example.test", address: "friend@example.test" }],
      forwardTo: [{ address: "group@lists.example.test" }],
    });
    assert.deepEqual(results[0].card.actions, [{ id: "archive", type: "script", script: "mail" }, { id: "send", type: "script", script: "mail" }, { id: "forward", type: "script", script: "mail" }, "snooze", { id: "read", type: "script", script: "mail" }, "wont_do"]);
    assert.equal(results[0].card.finish, "archive");
    assert.equal(results[0].rank, "history+jev");
    assert.equal(results[3].question, "Does this need Alex?");
    assert.deepEqual(Object.keys(results[3].options), ["card", "digest", "drop"]);
    assert.equal(results[3].card.kind, "email");
    // Without mailCards (the template's default): wake Comms, as before.
    editJson(join(mailDir, "settings.json"), (s) => { s.mailCards = false; });
    const woken = await runRules(mailDir, events);
    assert.deepEqual(woken.map((r) => [r.id, r.result, r.owner]), [
      ["mail:E1", "wake", "run_comms1"], ["mail:E2", "drop", undefined], ["mail:E3", "wake", "run_comms1"], ["mail:E4", "ask", "run_comms1"],
    ]);
    assert.deepEqual(Object.keys(woken[3].options), ["wake", "digest", "drop"]);

    // Heartbeats while idle.
    const n = src.lines.length;
    await src.next((l) => l.status === "connected", 3000, n);

    // Stop, miss a message while down, restart from the cursor: only the missed one comes.
    const cursor = src.lines.findLast((l) => "cursor" in l).cursor;
    assert.equal(await src.stop(), 0);
    mock.addEmail({ id: "E6", from: [{ name: "Friend", email: "friend@example.test" }], subject: "Also" });
    const again = startPush(mailDir, { cursor });
    const caught = await again.next((l) => l.kind, 5000);
    assert.equal(caught.id, "mail:E6");
    await sleep(300);
    assert.equal(again.lines.filter((l) => l.kind).length, 1);
    await again.stop();
  });

  test("exits when Signals closes its stdin", async () => {
    const src = startPush(mailDir);
    await src.next((l) => l.status === "connected");
    const started = Date.now();
    assert.equal(await src.closeStdin(), 0);
    assert.ok(Date.now() - started < 2000);
  });

  test("a rejected token stops with exit 78", async () => {
    mock.setFailAuth(true);
    try {
      const src = startPush(mailDir, { cursor: '{"v":1,"mail":"100"}' });
      assert.equal(await src.exited, 78);
      assert.match(src.lines.at(-1).note, /rejected the API token \(HTTP 401\)/);
      assert.doesNotMatch(src.stderr + JSON.stringify(src.lines), new RegExp(mock.token));
    } finally {
      mock.setFailAuth(false);
    }
  });

  test("a missing token file stops with exit 78 and says where", async () => {
    editJson(join(mailDir, "settings.json"), (s) => (s.credentialsFile = join(root, "missing.env")));
    try {
      const src = startPush(mailDir);
      assert.equal(await src.exited, 78);
      assert.match(src.lines[0].note, /No FASTMAIL_API_TOKEN in .*missing\.env/);
    } finally {
      editJson(join(mailDir, "settings.json"), (s) => (s.credentialsFile = join(root, "api.env")));
    }
  });

  test("credentialsCommand: the token comes from the command (over credentialsFile); a failure stops with exit 78 and no output", async () => {
    const secret = join(root, "secret");
    writeFileSync(secret, `#!/usr/bin/env node
if (process.argv[2] === "fail") { console.log("FASTMAIL_API_TOKEN=${mock.token}"); console.error("${mock.token}"); process.exit(2); }
console.log("# from the store\\nexport FASTMAIL_API_TOKEN='${mock.token}'");\n`, { mode: 0o755 });
    editJson(join(mailDir, "settings.json"), (s) => Object.assign(s, { credentialsCommand: [secret, "env", "fastmail"], credentialsFile: join(root, "missing.env") }));
    try {
      let src = startPush(mailDir);
      await src.next((l) => "cursor" in l);
      await src.stop();
      assert.doesNotMatch(src.stderr + JSON.stringify(src.lines), new RegExp(mock.token));
      editJson(join(mailDir, "settings.json"), (s) => (s.credentialsCommand = [secret, "fail"]));
      src = startPush(mailDir);
      assert.equal(await src.exited, 78);
      assert.equal(src.lines[0].note, "the credentials command secret failed: exit 2");
      assert.doesNotMatch(src.stderr + JSON.stringify(src.lines), new RegExp(mock.token));
      editJson(join(mailDir, "settings.json"), (s) => (s.credentialsCommand = ["secret", "env"]));
      src = startPush(mailDir);
      assert.equal(await src.exited, 78);
      assert.match(src.lines[0].note, /absolute path/);
    } finally {
      editJson(join(mailDir, "settings.json"), (s) => { delete s.credentialsCommand; s.credentialsFile = join(root, "api.env"); });
    }
  });

  test("an expired Email state starts over from now instead of failing", async () => {
    const src = startPush(mailDir, { cursor: '{"v":1,"mail":"1"}' });
    const c = await src.next((l) => "cursor" in l);
    assert.notEqual(JSON.parse(c.cursor).mail, "1");
    assert.equal(src.lines.filter((l) => l.kind).length, 0);
    await src.stop();
  });
});

describe("calendar poll source", () => {
  const org = { name: "Org Person", address: "org@example.test" };
  let cursor;
  let inviteEvent;

  test("a first run saves positions only", async () => {
    mock.setEvent("work", "old.ics", ics({ uid: "old", start: Date.now() + 48 * HOUR, end: Date.now() + 49 * HOUR }));
    const r = await runPoll(calDir);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.events, []);
    cursor = r.cursor;
    assert.deepEqual(Object.keys(JSON.parse(cursor).cals).length, 2);
    // Nothing changed: still no events, same cursor.
    const r2 = await runPoll(calDir, { cursor });
    assert.deepEqual(r2.events, []);
    assert.equal(r2.cursor, cursor);
  });

  test("credentialsCommand gives the username and app password; a failing command exits 78 with no output", async () => {
    const secret = join(root, "caldav-secret");
    writeFileSync(secret, `#!/usr/bin/env node
if (process.argv[2] === "fail") { console.log("FASTMAIL_CALDAV_APP_PASSWORD=${mock.password}"); process.exit(4); }
console.log("FASTMAIL_USERNAME=${mock.user}\\nFASTMAIL_CALDAV_APP_PASSWORD=\\"${mock.password}\\"");\n`, { mode: 0o755 });
    editJson(join(calDir, "settings.json"), (s) => (s.credentialsCommand = [secret]));
    try {
      let r = await runPoll(calDir, { cursor });
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(r.events, []);
      editJson(join(calDir, "settings.json"), (s) => (s.credentialsCommand = [secret, "fail"]));
      r = await runPoll(calDir, { cursor });
      assert.equal(r.code, 78);
      assert.match(r.stderr, /the credentials command caldav-secret failed: exit 4/);
      assert.doesNotMatch(r.stderr + JSON.stringify(r.lines), new RegExp(mock.password));
    } finally {
      editJson(join(calDir, "settings.json"), (s) => { delete s.credentialsCommand; });
    }
  });

  test("new events, invites and 'starts soon' become events; the rules route them", async () => {
    const now = Date.now();
    mock.setEvent("work", "invite.ics", ics({ uid: "inv-1", summary: "Pitch review", start: now + 3 * HOUR, end: now + 4 * HOUR, created: now,
      organizer: org, attendees: [{ name: "User", address: mock.user }, { name: "Sam", address: "sam@example.test" }], location: "https://zoom.us/j/42" }));
    mock.setEvent("personal", "standup.ics", ics({ uid: "standup", summary: "Standup", start: now + 8 * MIN, end: now + 23 * MIN, created: now,
      description: "https://meet.google.com/aaa-bbbb-ccc" }));
    const r = await runPoll(calDir, { cursor });
    assert.equal(r.code, 0, r.stderr);
    const byKind = Object.fromEntries(r.events.map((e) => [e.kind, e]));
    assert.deepEqual(Object.keys(byKind).sort(), ["cal.invite", "cal.new", "cal.soon"]);
    inviteEvent = byKind["cal.invite"];
    assert.equal(inviteEvent.data.conference, "https://zoom.us/j/42");
    assert.equal(inviteEvent.data.calendar, "Work");
    assert.equal(byKind["cal.soon"].data.conference, "https://meet.google.com/aaa-bbbb-ccc");
    cursor = r.cursor;

    const results = Object.fromEntries((await runRules(calDir, r.events, { id: "fastmail-calendar" })).map((x) => [x.id, x]));
    assert.deepEqual([results[inviteEvent.id].result, results[inviteEvent.id].owner, results[inviteEvent.id].priority], ["wake", "run_comms1", "normal"]);
    assert.deepEqual([results[byKind["cal.new"].id].result, results[byKind["cal.new"].id].owner, results[byKind["cal.new"].id].priority], ["wake", "run_home1", "urgent"]);
    const soon = results[byKind["cal.soon"].id];
    assert.equal(soon.result, "card");
    assert.equal(soon.card.primary.href, "https://meet.google.com/aaa-bbbb-ccc");

    // The next poll: nothing changed; the soon event repeats with the same id (Signals dedupes it).
    const r2 = await runPoll(calDir, { cursor });
    assert.deepEqual(r2.events.map((e) => e.id), [byKind["cal.soon"].id]);
  });

  test("the invite CLI lists the invite; the card action accepts it through CalDAV", async () => {
    const list = await invite("list");
    assert.deepEqual(list.invites.map((i) => i.uid), ["inv-1"]);

    const dry = await invite("answer", "inv-1", "decline", "--dry-run");
    assert.equal(dry.dryRun, true);
    assert.equal(mock.puts.length, 0);

    const item = { key: `signals:fastmail-calendar:${inviteEvent.id}`, kind: "invite", title: "Invite: Pitch review", payload: {} };
    const r = await runAction(calDir, "answer-invite", { source: "fastmail-calendar", action: "accept", edits: {}, event: inviteEvent, item });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.out, { ok: true, note: "Accepted; Org Person gets the reply" });
    assert.equal(mock.puts.length, 1);
    const put = mock.puts[0].data;
    assert.match(put, new RegExp(`PARTSTAT=ACCEPTED:mailto:${mock.user}`));
    assert.match(put, /PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:sam@example.test/);

    // Accepting doesn't come back as a calendar change (only the user's answer changed).
    const after = await runPoll(calDir, { cursor });
    const repeat = after.events.find((e) => e.kind !== "cal.soon");
    assert.equal(repeat?.id ?? inviteEvent.id, inviteEvent.id);
    cursor = after.cursor;
    assert.deepEqual((await invite("list")).invites, []);

    // Through the CLI as Comms would: tentative, then a bad answer.
    const cli = await invite("answer", "inv-1", "tentative");
    assert.equal(cli.answer, "tentative");
    const bad = await run(join(calDir, "invite"), ["answer", "inv-1", "sure"]);
    assert.equal(bad.status, 1);
    assert.match(JSON.parse(bad.stdout).error, /accept, decline or tentative/);
  });

  test("answering an event the user organizes, or one that's gone, fails the card with a reason", async () => {
    const now = Date.now();
    mock.setEvent("personal", "mine.ics", ics({ uid: "mine", start: now + 5 * HOUR, end: now + 6 * HOUR }));
    const own = await runAction(calDir, "answer-invite", { action: "decline", event: { data: { uid: "mine" } }, item: {} });
    assert.equal(own.code, 1);
    assert.match(own.out.note, /nothing to answer/);
    const gone = await runAction(calDir, "answer-invite", { action: "accept", event: { data: { uid: "nope", href: "/dav/calendars/user/x/work/nope.ics" } }, item: {} });
    assert.equal(gone.code, 1);
    assert.match(gone.out.note, /no longer in the calendar/);
    cursor = (await runPoll(calDir, { cursor })).cursor;
  });

  test("a moved event is cal.changed; a deleted one is cal.cancelled", async () => {
    const now = Date.now();
    mock.setEvent("personal", "standup.ics", ics({ uid: "standup", summary: "Standup", start: now + 60 * MIN, end: now + 75 * MIN, sequence: 1 }));
    const r = await runPoll(calDir, { cursor });
    const changed = r.events.find((e) => e.kind === "cal.changed");
    assert.ok(changed, JSON.stringify(r.events));
    assert.ok(changed.data.previous);
    mock.deleteEvent("personal", "standup.ics");
    const r2 = await runPoll(calDir, { cursor: r.cursor });
    const cancelled = r2.events.find((e) => e.kind === "cal.cancelled");
    assert.equal(cancelled.data.uid, "standup");
    const [res] = await runRules(calDir, [cancelled], { id: "fastmail-calendar" });
    assert.deepEqual([res.result, res.owner, res.priority], ["wake", "run_home1", "urgent"]);
    cursor = r2.cursor;
  });

  test("an expired sync token restarts from now", async () => {
    const c = JSON.parse(cursor);
    c.cals[Object.keys(c.cals)[0]] = "https://example.test/sync/other-1";
    const r = await runPoll(calDir, { cursor: JSON.stringify(c) });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /sync token expired/);
  });

  test("a refused login stops with exit 78 and never prints the password", async () => {
    mock.setFailAuth(true);
    try {
      const r = await runPoll(calDir, { cursor });
      assert.equal(r.code, 78);
      assert.match(r.lines.at(-1).note, /refused the login \(HTTP 401\)/);
      assert.doesNotMatch(r.stderr + JSON.stringify(r.lines), new RegExp(mock.password));
    } finally {
      mock.setFailAuth(false);
    }
  });
});

describe("hostile input and conflicts", () => {
  const org = { name: "Org Person", address: "org@example.test" };
  let evil;
  before(async () => { evil = await createEvil(); });
  after(async () => { await evil.close(); });

  test("a JMAP session pointing elsewhere stops the mail source; the token never leaves", async () => {
    mock.hooks.session = { apiUrl: `${evil.base}/jmap/api/` };
    try {
      const src = startPush(mailDir, { cursor: '{"v":1,"mail":"100"}' });
      assert.equal(await src.exited, 78);
      assert.match(src.lines.at(-1).note, /refusing the session's apiUrl/);
    } finally {
      mock.hooks.session = {};
    }
    mock.hooks.session = { eventSourceUrl: `${evil.base}/es?types={types}&closeafter={closeafter}&ping={ping}` };
    try {
      const src = startPush(mailDir, { cursor: '{"v":1,"mail":"100"}' });
      assert.equal(await src.exited, 78);
    } finally {
      mock.hooks.session = {};
    }
    assert.deepEqual(evil.hits, []);
  });

  test("hrefs off the CalDAV origin, from the server's XML, --href or a card's event, are never requested", async () => {
    const first = await runPoll(calDir);
    mock.hooks.syncHrefs = [`${evil.base}/steal.ics`, "//evil.example/steal.ics"];
    try {
      mock.setEvent("work", "plain.ics", ics({ uid: "plain", start: Date.now() + 5 * HOUR, end: Date.now() + 6 * HOUR }));
      const r = await runPoll(calDir, { cursor: first.cursor });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stderr, /skipped 2 href\(s\) off the CalDAV origin/);
      assert.ok(r.events.some((e) => e.data?.uid === "plain")); // the real change still comes through
    } finally {
      mock.hooks.syncHrefs = [];
    }
    const cli = await run(join(calDir, "invite"), ["answer", "plain", "accept", "--href", `${evil.base}/x.ics`], { cwd: root });
    assert.equal(cli.status, 1);
    assert.match(JSON.parse(cli.stdout).error, /refusing a CalDAV href/);
    const card = await runAction(calDir, "answer-invite", { action: "accept", event: { data: { uid: "plain", href: "https://evil.example/x.ics" } }, item: {} });
    assert.equal(card.code, 1);
    assert.match(card.out.note, /refusing a CalDAV href/);
    assert.deepEqual(evil.hits, []);
  });

  test("an ETag conflict reads the event again and retries once; a second conflict fails", async () => {
    const now = Date.now();
    const invite = (uid) => ics({ uid, summary: "Review", start: now + 30 * HOUR, end: now + 31 * HOUR, organizer: org, attendees: [{ name: "User", address: mock.user }] });
    mock.setEvent("work", "c1.ics", invite("c1"));
    mock.hooks.conflictPuts = 1;
    const before = mock.puts.length;
    const ok = await run(join(calDir, "invite"), ["answer", "c1", "accept"], { cwd: root });
    assert.equal(ok.status, 0, ok.stdout);
    assert.equal(mock.puts.length, before + 1);
    assert.match(mock.calendars.get("work").objects.get("c1.ics").data, new RegExp(`PARTSTAT=ACCEPTED:mailto:${mock.user}`));

    mock.setEvent("work", "c2.ics", invite("c2"));
    mock.hooks.conflictPuts = 2;
    const bad = await run(join(calDir, "invite"), ["answer", "c2", "accept"], { cwd: root });
    mock.hooks.conflictPuts = 0;
    assert.equal(bad.status, 1);
    assert.match(JSON.parse(bad.stdout).error, /kept changing/);
    assert.match(mock.calendars.get("work").objects.get("c2.ics").data, /PARTSTAT=NEEDS-ACTION/);
  });

  test("answering one occurrence of a series adds its override and leaves the series", async () => {
    const start = Date.UTC(2027, 0, 4, 15);
    const series = ics({ uid: "weekly", summary: "Weekly", start, end: start + 30 * MIN, organizer: org, attendees: [{ name: "User", address: mock.user }] })
      .replace("SEQUENCE:0", "SEQUENCE:0\r\nRRULE:FREQ=WEEKLY;COUNT=5");
    mock.setEvent("work", "weekly.ics", series);
    const second = start + 7 * 24 * HOUR;
    const r = await run(join(calDir, "invite"), ["answer", "weekly", "decline", "--recurrence-id", new Date(second).toISOString()], { cwd: root });
    assert.equal(r.status, 0, r.stdout);
    assert.equal(JSON.parse(r.stdout).recurrenceId, second);
    const stored = mock.calendars.get("work").objects.get("weekly.ics").data;
    const { parseEvents } = await import("../lib/ical.mjs");
    const events = parseEvents(stored, { me: new Set([mock.user]) });
    assert.deepEqual(events.map((e) => [e.recurrenceId, e.myStatus]), [[null, "none"], [second, "declined"]]);
  });
});

describe("changes made in Fastmail to open cards", () => {
  // cards.json as Signals writes it: the source's cards still on Home.
  const mailCard = (email, extra = {}) => ({
    id: `mail:${email.id}`, kind: "mail.new", key: `signals:fastmail-mail:mail:${email.id}`, state: "open", unread: true, working: false,
    at: Date.parse(email.receivedAt), ref: { emailId: email.id, threadId: email.threadId, mailboxIds: ["mb-inbox"], subject: email.subject }, ...extra,
  });
  // A calendar card as the rules make it: its ref holds the event's ids, times, title and a hash of its place.
  const asCard = (e, payload) => ({
    id: e.id, kind: e.kind, key: `signals:fastmail-calendar:${e.id}`, state: "open", unread: true, working: false, at: e.at,
    ref: { uid: e.data.uid, href: e.data.href, calendarHref: e.data.calendarHref, start: payload.start, end: payload.end, title: payload.title, place: placeHash(payload.location) },
  });
  const writeCards = (dir, cards) => writeFileSync(join(dir, "cards.json"), JSON.stringify({ v: 1, at: Date.now(), cards }));
  const from = { name: "Friend", email: "friend@example.test" };

  test("mail: read, archived, trashed, destroyed and replied-to mail behind open cards becomes mail.sync; the rules update those cards", async () => {
    const mails = ["F1", "F2", "F3", "F4", "F5", "F6"].map((id) => mock.addEmail({ id, from: [from], subject: `About ${id}` }));
    writeCards(mailDir, [...mails.slice(0, 5).map((m) => mailCard(m)), mailCard(mails[5], { working: true })]);
    const p = startPush(mailDir);
    await p.next((l) => "cursor" in l);
    const sync = (card) => p.next((l) => l.kind === "mail.sync" && l.data.card === card);
    mock.updateEmail("F1", { "keywords/$seen": true });
    mock.updateEmail("F2", { "mailboxIds/mb-inbox": null, "mailboxIds/mb-archive": true });
    mock.updateEmail("F3", { "mailboxIds/mb-inbox": null, "mailboxIds/mb-trash": true });
    mock.destroyEmail("F4");
    // A reply drafted, then sent: only the sent message counts.
    mock.addEmail({ id: "D5", threadId: "TF5", mailboxIds: { "mb-drafts": true }, keywords: { $draft: true }, from: [{ email: mock.user }], to: [from], subject: "Re: About F5" });
    mock.updateEmail("D5", { "mailboxIds/mb-drafts": null, "mailboxIds/mb-sent": true, "keywords/$draft": null });
    // A card with an action running is the action's to settle.
    mock.updateEmail("F6", { "mailboxIds/mb-inbox": null, "mailboxIds/mb-archive": true });
    const events = await Promise.all(["mail:F1", "mail:F2", "mail:F3", "mail:F4", "mail:F5"].map(sync));
    assert.deepEqual(events.map((e) => e.data.change), ["read", "archived", "deleted", "deleted", "replied"]);
    assert.equal(events[1].summary, "Archived in Fastmail: About F2");
    await sleep(300);
    assert.equal(p.lines.filter((l) => l.kind === "mail.sync").length, 5, JSON.stringify(p.lines.filter((l) => l.kind === "mail.sync")));
    assert.ok(!p.lines.some((l) => l.kind === "mail.new" && l.data.emailId === "D5"));
    const results = await runRules(mailDir, events);
    assert.deepEqual(results.map((r) => [r.result, r.updates]), [
      ["drop", [{ id: "mail:F1", read: true }]],
      ["drop", [{ id: "mail:F2", close: "archived", note: "in Fastmail" }]],
      ["drop", [{ id: "mail:F3", close: "deleted", note: "in Fastmail" }]],
      ["drop", [{ id: "mail:F4", close: "deleted", note: "in Fastmail" }]],
      ["drop", [{ id: "mail:F5", close: "replied", note: "in Fastmail" }]],
    ]);
    // Read only reads: the source never writes to Fastmail.
    assert.equal(mock.writes.filter((w) => ["F1", "F2", "F3", "F5"].includes(w.update)).length, 0);
    await p.stop();
  });

  test("mail: where the message went decides the outcome: Junk, another folder, Snoozed (with its wake time, or left open), only Sent/All", async () => {
    const wake = Math.floor(Date.now() / 1000) * 1000 + 5 * HOUR;
    // J3 is snoozed with a wake time (Fastmail's snooze extension); J4 without one.
    const mails = ["J1", "J2", "J3", "J4", "J5"].map((id) => mock.addEmail({ id, from: [from], subject: `About ${id}`, ...(id === "J3" ? { snoozed: { until: new Date(wake).toISOString() } } : {}) }));
    writeCards(mailDir, mails.map((m) => mailCard(m)));
    mock.hooks.snooze = true;
    const p = startPush(mailDir);
    try {
      await p.next((l) => "cursor" in l);
      const sync = (card) => p.next((l) => l.kind === "mail.sync" && l.data.card === card);
      mock.updateEmail("J1", { "mailboxIds/mb-inbox": null, "mailboxIds/mb-junk": true });
      mock.updateEmail("J2", { "mailboxIds/mb-inbox": null, "mailboxIds/mb-receipts": true });
      mock.updateEmail("J3", { "mailboxIds/mb-inbox": null, "mailboxIds/mb-snoozed": true });
      mock.updateEmail("J4", { "mailboxIds/mb-inbox": null, "mailboxIds/mb-snoozed": true }); // no wake time known
      mock.updateEmail("J5", { "mailboxIds/mb-inbox": null, "mailboxIds/mb-sent": true });
      const events = await Promise.all(["mail:J1", "mail:J2", "mail:J3", "mail:J5"].map(sync));
      assert.deepEqual(events.map((e) => e.data.change), ["junk", "filed", "snoozed", "archived"]);
      assert.equal(events[1].data.folder, "Receipts");
      assert.equal(events[2].data.until, wake);
      await sleep(300);
      assert.ok(!p.lines.some((l) => l.kind === "mail.sync" && l.data.card === "mail:J4"));
      const results = await runRules(mailDir, events);
      assert.deepEqual(results.map((r) => r.updates), [
        [{ id: "mail:J1", close: "junk", note: "in Fastmail" }],
        [{ id: "mail:J2", close: "filed", note: "in Receipts in Fastmail" }],
        [{ id: "mail:J3", snooze: wake }],
        [{ id: "mail:J5", close: "archived", note: "in Fastmail" }],
      ]);
    } finally {
      mock.hooks.snooze = false;
      await p.stop();
    }
  });

  test("mail: a sent message counts as a reply only to the card's sender or quoting it; a forward to someone else is forwarded", async () => {
    const mails = ["K1", "K2", "K3", "K4"].map((id) => mock.addEmail({ id, from: [from], replyTo: id === "K4" ? [{ email: "list@example.test" }] : null, subject: `About ${id}` }));
    writeCards(mailDir, mails.map((m) => mailCard(m)));
    const p = startPush(mailDir);
    try {
      await p.next((l) => "cursor" in l);
      const other = [{ name: "Other", email: "other@example.test" }];
      const sent = (id, k, extra) => mock.addEmail({ id, threadId: `T${k}`, mailboxIds: { "mb-sent": true }, keywords: { $seen: true }, from: [{ email: mock.user }], ...extra });
      sent("S1", "K1", { to: other, subject: "Fwd: About K1", references: [`K1@example.test`] }); // a forward: forwarded
      sent("S2", "K2", { to: other, subject: "About K2 too" }); // to someone else, quoting nothing: no change
      sent("S3", "K3", { to: other, subject: "Re: About K3", inReplyTo: [`K3@example.test`] }); // answers it, to another: replied
      sent("S4", "K4", { to: [{ email: "list@example.test" }], subject: "Re: About K4" }); // to its Reply-To: replied
      const events = await Promise.all(["mail:K1", "mail:K3", "mail:K4"].map((card) => p.next((l) => l.kind === "mail.sync" && l.data.card === card)));
      assert.deepEqual(events.map((e) => e.data.change), ["forwarded", "replied", "replied"]);
      await sleep(300);
      assert.ok(!p.lines.some((l) => l.kind === "mail.sync" && l.data.card === "mail:K2"));
      assert.deepEqual((await runRules(mailDir, [events[0]]))[0].updates, [{ id: "mail:K1", close: "forwarded", note: "in Fastmail" }]);
    } finally {
      await p.stop();
    }
  });

  test("mail: when the server forgot the saved Email state, every open card is checked against Fastmail", async () => {
    const [g1, g2, g3] = ["G1", "G2", "G3"].map((id) => mock.addEmail({ id, from: [from], subject: `About ${id}` }));
    const old = String(mock.hooks.changesFloor + 1);
    mock.updateEmail("G2", { "mailboxIds/mb-inbox": null, "mailboxIds/mb-archive": true });
    mock.updateEmail("G3", { "keywords/$seen": true });
    writeCards(mailDir, [mailCard(g1), mailCard(g2), mailCard(g3, { unread: false })]);
    mock.forgetEmailStates();
    const p = startPush(mailDir, { cursor: JSON.stringify({ v: 1, mail: old }) });
    const cursor = await p.next((l) => "cursor" in l);
    const events = p.lines.filter((l) => l.kind === "mail.sync");
    assert.deepEqual(events.map((e) => [e.data.card, e.data.change]), [["mail:G2", "archived"]]);
    assert.equal(Number(JSON.parse(cursor.cursor).mail), mock.hooks.changesFloor - 1); // the state from before the check
    await until(() => /3 open card\(s\) checked/.test(p.stderr));
    await p.stop();
    mock.hooks.changesFloor = 50;
  });

  test("calendar: a moved, answered or deleted event behind an open card becomes cal.sync; the rules update or close the card", async () => {
    const now = Math.floor(Date.now() / 1000) * 1000;
    const link = "https://meet.google.com/aaa-bbbb-ccc";
    const org = { name: "Org Person", address: "org@example.test" };
    const pitch = (start, partstat = "NEEDS-ACTION") => ics({ uid: "pitch", summary: "Pitch", start, end: start + HOUR, created: now, organizer: org, attendees: [{ name: "User", address: mock.user, partstat }] });
    const putsBefore = mock.puts.length;
    const first = await runPoll(calDir);
    mock.setEvent("personal", "demo.ics", ics({ uid: "demo", summary: "Demo", start: now + 8 * MIN, end: now + 30 * MIN, created: now, description: link }));
    mock.setEvent("work", "pitch.ics", pitch(now + 3 * HOUR));
    const r1 = await runPoll(calDir, { cursor: first.cursor });
    const soon = r1.events.find((e) => e.kind === "cal.soon" && e.data.uid === "demo");
    const inv = r1.events.find((e) => e.kind === "cal.invite" && e.data.uid === "pitch");
    assert.ok(soon && inv, JSON.stringify(r1.events.map((e) => e.id)));
    writeCards(calDir, [asCard(soon, { title: "Demo", start: soon.data.start, end: soon.data.end, location: link }), asCard(inv, { title: "Pitch", start: inv.data.start, end: inv.data.end })]);

    // Moved 3 minutes earlier, and the invite accepted in Fastmail.
    mock.setEvent("personal", "demo.ics", ics({ uid: "demo", summary: "Demo", start: now + 5 * MIN, end: now + 30 * MIN, created: now, description: link, sequence: 1 }));
    mock.setEvent("work", "pitch.ics", pitch(now + 3 * HOUR, "ACCEPTED"));
    const r2 = await runPoll(calDir, { cursor: r1.cursor });
    const syncs = r2.events.filter((e) => e.kind === "cal.sync");
    assert.deepEqual(syncs.map((e) => [e.data.card, e.data.change]).sort(), [[inv.id, "answered"], [soon.id, "moved"]].sort());
    // No second soon card for the moved meeting: the open one is updated instead.
    assert.ok(!r2.events.some((e) => e.kind === "cal.soon" && e.data.uid === "demo"), JSON.stringify(r2.events.map((e) => e.id)));
    const results = await runRules(calDir, syncs, { id: "fastmail-calendar", now });
    const byCard = Object.fromEntries(results.map((r) => [r.updates[0].id, r.updates[0]]));
    assert.equal(byCard[soon.id].card.payload.start, now + 5 * MIN);
    assert.equal(byCard[soon.id].card.title, "Demo in 5 min");
    assert.deepEqual(byCard[inv.id], { id: inv.id, close: "accepted", note: "in Fastmail" });

    // Deleted: the soon card closes as cancelled.
    mock.deleteEvent("personal", "demo.ics");
    const r3 = await runPoll(calDir, { cursor: r2.cursor });
    const gone = r3.events.find((e) => e.kind === "cal.sync");
    assert.deepEqual([gone.data.card, gone.data.change], [soon.id, "cancelled"]);
    assert.deepEqual((await runRules(calDir, [gone], { id: "fastmail-calendar", now }))[0].updates, [{ id: soon.id, close: "cancelled", note: "in Fastmail" }]);
    assert.equal(mock.puts.length, putsBefore); // nothing was written to the calendar

    // The sync token expires while the invite is cancelled: every open card of that calendar is checked.
    writeCards(calDir, [asCard(inv, { title: "Pitch", start: inv.data.start, end: inv.data.end })]);
    mock.setEvent("work", "pitch.ics", ics({ uid: "pitch", summary: "Pitch", start: now + 3 * HOUR, end: now + 4 * HOUR, created: now, organizer: org, attendees: [{ name: "User", address: mock.user }], status: "CANCELLED" }));
    mock.expireSync("work");
    const r4 = await runPoll(calDir, { cursor: r3.cursor });
    assert.equal(r4.code, 0, r4.stderr);
    assert.deepEqual(r4.events.filter((e) => e.kind === "cal.sync").map((e) => [e.data.card, e.data.change]), [[inv.id, "cancelled"]]);
    assert.match(r4.stderr, /sync token expired; starting from now .*1 open card\(s\) checked/);
    rmSync(join(calDir, "cards.json"), { force: true });
    rmSync(join(mailDir, "cards.json"), { force: true });
  });

  test("calendar: an event moved to another calendar (gone from one, the same UID in another) updates its card, in a batch and on a resync", async () => {
    const now = Math.floor(Date.now() / 1000) * 1000;
    const link = "https://meet.google.com/ddd-eeee-fff";
    const first = await runPoll(calDir);
    const demo = (start, uid = "hop") => ics({ uid, summary: "Hop", start, end: start + 20 * MIN, created: now, description: link });
    mock.setEvent("personal", "hop.ics", demo(now + 8 * MIN));
    const r1 = await runPoll(calDir, { cursor: first.cursor });
    const soon = r1.events.find((e) => e.kind === "cal.soon" && e.data.uid === "hop");
    assert.ok(soon, JSON.stringify(r1.events.map((e) => e.id)));
    writeCards(calDir, [asCard(soon, { title: "Hop", start: soon.data.start, end: soon.data.end, location: link })]);

    // In one batch: deleted from personal, created in work with the same UID.
    mock.deleteEvent("personal", "hop.ics");
    mock.setEvent("work", "hop-moved.ics", demo(now + 8 * MIN));
    const r2 = await runPoll(calDir, { cursor: r1.cursor });
    const syncs = r2.events.filter((e) => e.kind === "cal.sync");
    assert.deepEqual(syncs.map((e) => [e.data.card, e.data.change]), [[soon.id, "edited"]], JSON.stringify(r2.events.map((e) => e.id)));
    assert.match(syncs[0].data.href, /\/work\/hop-moved\.ics$/);
    assert.ok(!r2.events.some((e) => e.kind === "cal.cancelled" || (e.kind === "cal.sync" && e.data.change === "cancelled")), JSON.stringify(r2.events.map((e) => e.id)));
    const [result] = await runRules(calDir, syncs, { id: "fastmail-calendar", now });
    assert.match(result.updates[0].card.ref.href, /\/work\/hop-moved\.ics$/);
    assert.equal(result.updates[0].close, undefined);

    // On a resync: the card's calendar token expired while its event moved to the other calendar.
    mock.deleteEvent("work", "hop-moved.ics");
    mock.setEvent("personal", "hop2.ics", demo(now + 8 * MIN, "hop2"));
    const r3 = await runPoll(calDir, { cursor: r2.cursor });
    const soon2 = r3.events.find((e) => e.kind === "cal.soon" && e.data.uid === "hop2");
    assert.ok(soon2, JSON.stringify(r3.events.map((e) => e.id)));
    writeCards(calDir, [asCard(soon2, { title: "Hop", start: soon2.data.start, end: soon2.data.end, location: link })]);
    mock.deleteEvent("personal", "hop2.ics");
    mock.setEvent("work", "hop2.ics", demo(now + 6 * MIN, "hop2"));
    mock.expireSync("personal");
    const r4 = await runPoll(calDir, { cursor: r3.cursor });
    assert.equal(r4.code, 0, r4.stderr);
    assert.match(r4.stderr, /sync token expired; .*1 open card\(s\) checked/);
    const moved = r4.events.filter((e) => e.kind === "cal.sync");
    assert.deepEqual(moved.map((e) => [e.data.card, e.data.change]), [[soon2.id, "moved"]], JSON.stringify(r4.events.map((e) => e.id)));
    assert.match(moved[0].data.href, /\/work\/hop2\.ics$/);
    mock.deleteEvent("work", "hop2.ics");
    rmSync(join(calDir, "cards.json"), { force: true });
  });

  test("live-check sync reads the installed sources' cards.json, checks them read-only and prints counts only", async () => {
    const h1 = mock.addEmail({ id: "H1", from: [from], subject: "Secret subject one" });
    const h2 = mock.addEmail({ id: "H2", from: [from], subject: "Secret subject two" });
    mock.updateEmail("H2", { "mailboxIds/mb-inbox": null, "mailboxIds/mb-archive": true });
    writeCards(mailDir, [mailCard(h1, { unread: false }), mailCard(h2)]);
    const now = Date.now();
    mock.setEvent("personal", "lc.ics", ics({ uid: "lc", summary: "Secret meeting", start: now + 2 * HOUR, end: now + 3 * HOUR }));
    const href = `/dav/calendars/user/${mock.user}/personal/lc.ics`;
    writeCards(calDir, [{ id: "soon:lc:1", kind: "cal.soon", state: "open", unread: true, working: false, at: now,
      ref: { uid: "lc", href, calendarHref: `/dav/calendars/user/${mock.user}/personal/`, start: now + 5 * MIN, end: now + 30 * MIN, title: "Secret meeting", place: null } }]);
    const writes = mock.writes.length;
    const puts = mock.puts.length;
    const r = await run(process.execPath, [join(templates, "test", "live-check.mjs"), "sync", "--signals", join(root, "signals")], { cwd: root });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.stdout, "mail: open cards checked: 2; would change: 1 (archived 1)\ncalendar: open cards checked: 1; would change: 1 (moved 1)\n");
    assert.doesNotMatch(r.stdout + r.stderr, /Secret|example\.test/);
    assert.equal(mock.writes.length, writes);
    assert.equal(mock.puts.length, puts);
    rmSync(join(calDir, "cards.json"), { force: true });
    rmSync(join(mailDir, "cards.json"), { force: true });
  });
});

describe("meeting cards", () => {
  // Its own fake Fastmail and Signals folder, with the calendar source's defaults (meetingCards on, invite cards).
  let fake, home, dir;
  const link = "https://meet.google.com/aaa-bbbb-ccc";
  const at = (ms) => Math.floor(ms / 1000) * 1000;

  before(async () => {
    fake = await createMock();
    home = mkdtempSync(join(tmpdir(), "signals-meetings-"));
    const signals = join(home, "signals");
    execFileSync(join(templates, "install"), ["--signals", signals, "--comms", "run_comms1", "--home", "run_home1", "--timezone", "UTC"]);
    dir = join(signals, "sources", "fastmail-calendar");
    writeFileSync(join(home, "caldav.env"), `FASTMAIL_USERNAME=${fake.user}\nFASTMAIL_CALDAV_APP_PASSWORD="${fake.password}"\n`, { mode: 0o600 });
    editJson(join(dir, "settings.json"), (s) => Object.assign(s, { credentialsFile: join(home, "caldav.env"), caldavUrl: fake.base }));
  });
  after(async () => {
    await fake.close();
    rmSync(home, { recursive: true, force: true });
  });

  /** Signals' part: publish the rules' cards and apply their updates to cards.json, as the core does. */
  const listed = [];
  const seen = new Set();
  async function settle(all) {
    // A repeated event id is a duplicate: Signals drops it.
    const events = all.filter((e) => !seen.has(e.id));
    for (const e of events) seen.add(e.id);
    if (!events.length) return [];
    const results = await runRules(dir, events, { id: "fastmail-calendar" });
    const byId = new Map(events.map((e) => [e.id, e]));
    for (const r of results) {
      if (r.result === "card") listed.push({ id: r.id, kind: byId.get(r.id).kind, key: `signals:fastmail-calendar:${r.id}`, state: "open", unread: true, working: false, at: Date.now(), ref: r.card.ref, card: r.card, priority: r.priority });
      for (const u of r.updates ?? []) {
        const i = listed.findIndex((c) => c.id === u.id);
        if (i < 0) continue;
        if (u.close) listed.splice(i, 1);
        else if (u.card) listed[i] = { ...listed[i], ref: u.card.ref, card: u.card, priority: u.priority ?? listed[i].priority };
      }
    }
    writeFileSync(join(dir, "cards.json"), JSON.stringify({ v: 1, at: Date.now(), cards: listed.map(({ card: _card, priority: _priority, ...c }) => c) }));
    return results;
  }

  test("the first run fills the window; a meeting moves, gets its soon promotion, and is cancelled; no second card, and Home isn't woken", async () => {
    const now = at(Date.now());
    const series = ics({ uid: "daily", summary: "Standup", start: now + 2 * HOUR, end: now + 2 * HOUR + 15 * MIN, rrule: "FREQ=DAILY;COUNT=5", description: link });
    fake.setEvent("work", "daily.ics", series);
    fake.setEvent("personal", "lunch.ics", ics({ uid: "lunch", summary: "Lunch", start: now + 3 * HOUR, end: now + 4 * HOUR, location: "Cafe" }));
    fake.setEvent("personal", "far.ics", ics({ uid: "far", summary: "Far", start: now + 5 * 24 * HOUR, end: now + 5 * 24 * HOUR + HOUR }));
    fake.setEvent("personal", "holiday.ics", ics({ uid: "hol", summary: "Holiday", start: Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate() + 1), end: Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate() + 2), allDay: true }));

    // First run: no cursor yet, but the window is read: a card per timed instance through tomorrow.
    const r1 = await runPoll(dir);
    assert.equal(r1.code, 0, r1.stderr);
    const meet = r1.events.filter((e) => e.kind === "cal.meeting");
    // Standup today, Lunch today, Standup tomorrow (Standup's later days, Far and the all-day Holiday aren't in it).
    const tomorrowStart = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate() + 2);
    const expected = [["daily", now + 2 * HOUR], ["lunch", now + 3 * HOUR], ["daily", now + 26 * HOUR]].filter(([, s]) => s < tomorrowStart);
    assert.deepEqual(meet.map((e) => [e.data.uid, e.data.start]), expected);
    assert.deepEqual(r1.events.filter((e) => e.kind !== "cal.meeting"), []);
    const results = await settle(meet);
    assert.ok(results.every((r) => r.result === "card" && r.priority === "normal"));
    const lunch = listed.find((c) => c.ref.title === "Lunch");
    assert.deepEqual(lunch.card.payload, { title: "Lunch", start: now + 3 * HOUR, end: now + 4 * HOUR, location: "Cafe", calendar: "Personal" });
    assert.equal(lunch.card.expiresAt, now + 4 * HOUR);

    // Nothing changed: nothing printed.
    const r2 = await runPoll(dir, { cursor: r1.cursor });
    assert.deepEqual(r2.events, []);

    // Lunch moves an hour later: its card updates in place; the cal.changed doesn't wake Home.
    fake.setEvent("personal", "lunch.ics", ics({ uid: "lunch", summary: "Lunch", start: now + 4 * HOUR, end: now + 5 * HOUR, location: "Cafe", sequence: 1 }));
    const r3 = await runPoll(dir, { cursor: r2.cursor });
    // Seen for the first time by the change feed, it's cal.new to the source; the rules drop it.
    assert.deepEqual(r3.events.map((e) => [e.kind, e.data.change ?? null]).sort(), [["cal.new", null], ["cal.sync", "moved"]]);
    // Meeting cards' events come first in a poll, so a bulk change can't push them over the rate limit.
    assert.equal(r3.events[0].kind, "cal.sync");
    const res3 = await settle(r3.events);
    assert.deepEqual(res3.map((r) => r.result).sort(), ["drop", "drop"]);
    assert.ok(!res3.some((r) => r.result === "wake"));
    assert.equal(listed.find((c) => c.ref.title === "Lunch").ref.start, now + 4 * HOUR);
    assert.equal(listed.length, meet.length);

    // Lunch moves to 7 minutes from now: in its last minutes, so the same card is raised with Join first.
    fake.setEvent("personal", "lunch.ics", ics({ uid: "lunch", summary: "Lunch", start: now + 7 * MIN, end: now + HOUR, location: "Cafe", description: link, sequence: 2 }));
    const r4 = await runPoll(dir, { cursor: r3.cursor });
    // No separate "starts soon" card for it.
    assert.ok(!r4.events.some((e) => e.kind === "cal.soon"), JSON.stringify(r4.events.map((e) => e.kind)));
    const sync4 = r4.events.find((e) => e.kind === "cal.sync");
    assert.deepEqual([sync4.data.change, sync4.data.soon], ["moved", true]);
    await settle(r4.events);
    const raised = listed.find((c) => c.ref.title === "Lunch");
    assert.equal(raised.priority, "urgent");
    assert.deepEqual(raised.card.actions[0], { id: "join", label: "Join", type: "link", href: link, outcome: "done" });
    assert.equal(raised.ref.soon, true);

    // One occurrence of the series cancelled in Fastmail, and Lunch deleted: both cards close, "in Fastmail".
    fake.setEvent("work", "daily.ics", ics({ uid: "daily", summary: "Standup", start: now + 2 * HOUR, end: now + 2 * HOUR + 15 * MIN, rrule: "FREQ=DAILY;COUNT=5", description: link,
      overrides: [{ recurrenceId: now + 2 * HOUR, start: now + 2 * HOUR, end: now + 2 * HOUR + 15 * MIN, status: "CANCELLED" }] }));
    fake.deleteEvent("personal", "lunch.ics");
    const r5 = await runPoll(dir, { cursor: r4.cursor });
    const closes = r5.events.filter((e) => e.kind === "cal.sync").map((e) => [e.data.title, e.data.change]).sort();
    assert.deepEqual(closes, [["Lunch", "cancelled"], ["Standup", "cancelled"]]);
    const res5 = await settle(r5.events);
    assert.deepEqual(res5.flatMap((r) => r.updates ?? []).map((u) => [u.close, u.note]), [["cancelled", "in Fastmail"], ["cancelled", "in Fastmail"]]);
    assert.ok(!res5.some((r) => r.result === "wake"));
    assert.deepEqual(listed.map((c) => [c.ref.title, c.ref.recurrenceId]), expected.length === 3 ? [["Standup", now + 26 * HOUR]] : []);
    assert.equal(fake.puts.length, 0); // read only
  });

  test("an invite is an invite card (the default), and its meeting card comes once it's accepted", async () => {
    const now = at(Date.now());
    const pitch = (partstat) => ics({ uid: "pitch", summary: "Pitch", start: now + 5 * HOUR, end: now + 6 * HOUR, created: now,
      organizer: { name: "Org Person", address: "org@example.test" }, attendees: [{ name: "User", address: fake.user, partstat }] });
    const r0 = await runPoll(dir);
    fake.setEvent("work", "pitch.ics", pitch("NEEDS-ACTION"));
    const r1 = await runPoll(dir, { cursor: r0.cursor });
    assert.deepEqual(r1.events.map((e) => e.kind), ["cal.invite"]);
    const [inv] = await settle(r1.events);
    assert.equal(inv.result, "card");
    assert.equal(inv.card.kind, "invite");
    assert.deepEqual([inv.card.primary.label, ...inv.card.secondary.map((a) => a.label)], ["Accept", "Maybe", "Decline"]);
    // Waiting on the invite card: no meeting card.
    const r2 = await runPoll(dir, { cursor: r1.cursor });
    assert.deepEqual(r2.events, []);
    // Accepted in Fastmail: the invite card closes as accepted, and the meeting card comes.
    fake.setEvent("work", "pitch.ics", pitch("ACCEPTED"));
    const r3 = await runPoll(dir, { cursor: r2.cursor });
    // The cal.invite repeats under its id (the user's own answer is no change to it): Signals drops it.
    assert.deepEqual(r3.events.map((e) => [e.kind, e.data.change ?? null]).sort(), [["cal.invite", null], ["cal.meeting", null], ["cal.sync", "answered"]]);
    await settle(r3.events);
    assert.deepEqual(listed.filter((c) => c.ref.title === "Pitch").map((c) => c.kind), ["cal.meeting"]);
  });

  test("live-check meetings reads the window and cards.json read-only and prints counts only", async () => {
    const statePath = join(dir, "state", "meetings.json");
    const before = readFileSync(statePath, "utf8");
    fake.setEvent("personal", "secret.ics", ics({ uid: "secret", summary: "Secret meeting", start: Date.now() + HOUR, end: Date.now() + 2 * HOUR }));
    const r = await run(process.execPath, [join(templates, "test", "live-check.mjs"), "meetings", "--signals", join(home, "signals")], { cwd: home });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const lines = r.stdout.trim().split("\n");
    assert.match(lines[0], /^meetings: on; window: 2 day\(s\), \d+ h left$/);
    assert.match(lines[1], /^meetings: events in the window: \d+; open meeting cards: \d+$/);
    assert.match(lines[2], /^meetings: cards it would publish: 1; changes it would make: 0 \(none\)$/);
    assert.doesNotMatch(r.stdout + r.stderr, /Secret|example\.test|meet\.google/);
    assert.equal(readFileSync(statePath, "utf8"), before);
    assert.equal(fake.puts.length, 0);
  });
});
