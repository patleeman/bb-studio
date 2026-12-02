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
import { createMock, ics } from "./mock-fastmail.mjs";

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
  editJson(join(calDir, "settings.json"), (s) => Object.assign(s, { credentialsFile: join(root, "caldav.env"), caldavUrl: mock.base }));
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
    mock.addEmail({ id: "E2", from: [{ name: "Shop", email: "news@shop.example.test" }], subject: "Sale", "header:List-Unsubscribe:asText": "<mailto:u@shop>" });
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
    assert.equal(events[2].data.repliesToMyThread, true);
    assert.ok(src.lines.findLastIndex((l) => "cursor" in l) > src.lines.findIndex((l) => l.id === "mail:E4"));

    const results = await runRules(mailDir, events);
    assert.deepEqual(results.map((r) => [r.id, r.result, r.owner, r.note]), [
      ["mail:E1", "wake", "run_comms1", "known correspondent"],
      ["mail:E2", "drop", undefined, "no-reply sender"],
      ["mail:E3", "wake", "run_comms1", "reply in your thread"],
      ["mail:E4", "ask", "run_comms1", "unknown sender"],
    ]);
    assert.equal(results[3].question, "Does this need Alex?");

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
    assert.equal(soon.card.secondary[0].href, "https://meet.google.com/aaa-bbbb-ccc");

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

  test("Join on a 'starts soon' card opens the call link (through settings.openCommand)", async () => {
    const opener = join(root, "opener");
    writeFileSync(opener, `#!/bin/sh\nprintf '%s' "$1" > "${join(root, "opened.txt")}"\n`, { mode: 0o755 });
    editJson(join(calDir, "settings.json"), (s) => (s.openCommand = [opener]));
    const r = await runPoll(calDir, { cursor });
    const soon = r.events.find((e) => e.kind === "cal.soon");
    const joined = await runAction(calDir, "event", { action: "join", event: soon, item: {} });
    assert.equal(joined.code, 0, joined.stderr);
    assert.deepEqual(joined.out, { ok: true, note: "Opened the call on the Mac" });
    assert.equal(readFileSync(join(root, "opened.txt"), "utf8"), "https://meet.google.com/aaa-bbbb-ccc");
    const noLink = await runAction(calDir, "event", { action: "join", event: { ...soon, data: { ...soon.data, conference: "javascript:alert(1)" } }, item: {} });
    assert.equal(noLink.code, 1);
    assert.equal(noLink.out.note, "This event has no call link");
    cursor = r.cursor;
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
