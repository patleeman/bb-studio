// The mail action script (mail/actions/mail) against the strict fake Fastmail: send, archive and
// mark read act once, however often they run; a failed or refused send never reports as sent; the
// read-only token never writes; a slow server ends in a clear note within the time limit.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { killAll, runAction } from "./harness.mjs";
import { createMock } from "./mock-fastmail.mjs";
import { stampMessageId } from "../lib/mail-actions.mjs";

const templates = join(dirname(fileURLToPath(import.meta.url)), "..");
let mock, root, mailDir;

function editSettings(change) {
  const path = join(mailDir, "settings.json");
  const value = JSON.parse(readFileSync(path, "utf8"));
  change(value);
  writeFileSync(path, JSON.stringify(value, null, 2));
}
const useToken = (token) => writeFileSync(join(root, "actions.env"), token ? `FASTMAIL_ACTIONS_TOKEN=${token}\n` : "", { mode: 0o600 });

let n = 0;
/** A message from Sam in the inbox, unread, with an earlier one in the same thread. */
function incoming(partial = {}) {
  n++;
  const threadId = `TT${n}`;
  const earlier = mock.addEmail({ id: `E${n}a`, threadId, subject: "Venue", messageId: [`e${n}a@example.test`] });
  const latest = mock.addEmail({ id: `E${n}b`, threadId, subject: "Venue", messageId: [`e${n}b@example.test`], references: [`e${n}a@example.test`], ...partial });
  return { earlier, latest, threadId };
}

const card = (email, { key = `mail:${email.id}`, draft = "Thursday works. See you there.", from = "sam@example.test", to } = {}) => ({
  key, kind: "email", title: "Sam asked about the venue",
  payload: {
    from: { name: "Sam Example", address: from }, subject: "Venue", received: 1, body: "Is Thursday still on?",
    ...(draft == null ? {} : { draft: { body: draft, ...(to ? { to } : {}) } }),
    mail: { source: "fastmail-mail", emailId: email.id, threadId: email.threadId },
  },
});
const act = (action, item, edits = {}) => runAction(mailDir, "mail", { source: "fastmail-mail", action, edits, item }, { id: "fastmail-mail" });

before(async () => {
  mock = await createMock();
  root = mkdtempSync(join(tmpdir(), "signals-fastmail-actions-"));
  const signals = join(root, "signals");
  execFileSync(join(templates, "install"), ["--signals", signals, "--comms", "run_comms1", "--home", "run_home1"]);
  mailDir = join(signals, "sources", "fastmail-mail");
  writeFileSync(join(root, "api.env"), `FASTMAIL_API_TOKEN=${mock.token}\n`, { mode: 0o600 });
  editSettings((s) => Object.assign(s, { credentialsFile: join(root, "api.env"), actionsCredentialsFile: join(root, "actions.env"), sessionUrl: mock.sessionUrl }));
  useToken(mock.writeToken);
});
afterEach(() => { useToken(mock.writeToken); Object.assign(mock.hooks, { delayMs: 0, delayMethod: null, failSubmissions: 0 }); });
after(async () => {
  killAll();
  await mock.close();
  rmSync(root, { recursive: true, force: true });
});

describe("install", () => {
  test("installs the mail action with the source and a separate actions token setting", () => {
    const settings = JSON.parse(readFileSync(join(mailDir, "settings.json"), "utf8"));
    assert.equal(settings.actionsTokenKey, "FASTMAIL_ACTIONS_TOKEN");
    assert.notEqual(settings.actionsTokenKey, settings.tokenKey);
    assert.ok(readFileSync(join(mailDir, "actions", "mail"), "utf8").startsWith("#!/usr/bin/env node"));
  });
});

describe("credentials", () => {
  test("no actions token: the card says what to create, and nothing reaches Fastmail's API", async () => {
    useToken(null);
    const { latest } = incoming();
    const before = mock.stats.api;
    const r = await act("archive", card(latest));
    assert.equal(r.code, 1);
    assert.equal(r.out.ok, false);
    assert.match(r.out.note, /Email \(read and write\) and Email submission: save one as FASTMAIL_ACTIONS_TOKEN in .*actions\.env/);
    assert.equal(mock.stats.api, before);
  });

  test("the mail source's read-only token is refused for actions before any write", async () => {
    useToken(mock.token);
    const { latest } = incoming();
    const writes = mock.writes.length;
    for (const action of ["archive", "read", "send"]) {
      const r = await act(action, card(latest));
      assert.equal(r.out.ok, false, action);
      assert.match(r.out.note, /read-only/);
    }
    assert.equal(mock.writes.length, writes);
    assert.equal(mock.sent.length, 0);
    assert.ok(mock.email(latest.id).mailboxIds["mb-inbox"]);
  });

  test("a refused token says so", async () => {
    useToken("not-a-token");
    const { latest } = incoming();
    const r = await act("read", card(latest));
    assert.match(r.out.note, /refused the actions token \(HTTP 401\)/);
  });
});

describe("archive", () => {
  test("moves the whole thread from the Inbox to the Archive, once", async () => {
    const { earlier, latest } = incoming();
    const r = await act("archive", card(latest));
    assert.deepEqual([r.code, r.out], [0, { ok: true, note: "Archived", outcome: "archived" }]);
    for (const e of [earlier, latest]) assert.deepEqual(mock.email(e.id).mailboxIds, { "mb-archive": true });
    const writes = mock.writes.length;
    const again = await act("archive", card(latest));
    assert.deepEqual(again.out, { ok: true, note: "Already archived", outcome: "already_archived" });
    assert.equal(mock.writes.length, writes, "the second run changes nothing");
  });

  test("a double tap (two runs at once) still ends with the thread archived once", async () => {
    const { latest } = incoming();
    const [a, b] = await Promise.all([act("archive", card(latest)), act("archive", card(latest))]);
    assert.ok(a.out.ok && b.out.ok);
    assert.deepEqual(mock.email(latest.id).mailboxIds, { "mb-archive": true });
  });

  test("a message that's gone fails the card with the reason", async () => {
    const r = await act("archive", card({ id: "nope", threadId: "Tnope" }));
    assert.equal(r.code, 1);
    assert.match(r.out.note, /gone from Fastmail/);
  });
});

describe("mark read", () => {
  test("marks the thread's unread messages $seen, and the second run changes nothing", async () => {
    const { earlier, latest } = incoming();
    const r = await act("read", card(latest));
    assert.deepEqual(r.out, { ok: true, note: "Marked read", outcome: "read" });
    for (const e of [earlier, latest]) assert.equal(mock.email(e.id).keywords.$seen, true);
    assert.ok(mock.email(latest.id).mailboxIds["mb-inbox"], "it stays in the Inbox");
    const writes = mock.writes.length;
    assert.deepEqual((await act("read", card(latest))).out, { ok: true, note: "Already read", outcome: "already_read" });
    assert.equal(mock.writes.length, writes);
  });
});

describe("send", () => {
  test("goes to the message's Reply-To when it has one, as the card shows (replyTarget)", async () => {
    const { latest } = incoming({ replyTo: [{ name: "Venue list", email: "venue-list@example.test" }] });
    const r = await act("send", card(latest), { "draft.body": "Count me in." });
    assert.equal(r.code, 0, JSON.stringify(r.out) + r.stderr);
    assert.deepEqual(mock.sent.at(-1).to, ["venue-list@example.test"]);
    const { replyTarget } = await import("../lib/rules.mjs");
    assert.deepEqual(replyTarget({ from: { address: "sam@example.test" }, data: { replyTo: ["venue-list@example.test"] } }).to, mock.sent.at(-1).to);
  });

  test("sends the edited draft as a threaded reply from the addressed identity, files it in Sent, marks the message answered", async () => {
    const { latest } = incoming();
    const r = await act("send", card(latest), { "draft.body": "Thursday at 7 works." });
    assert.equal(r.code, 0, JSON.stringify(r.out) + r.stderr);
    assert.deepEqual(r.out, { ok: true, note: "Sent to sam@example.test", outcome: "sent" });
    const out = mock.sent.at(-1);
    assert.equal(out.from, mock.user);
    assert.deepEqual(out.to, ["sam@example.test"]);
    assert.equal(out.subject, "Re: Venue");
    assert.equal(out.body, "Thursday at 7 works.");
    assert.deepEqual(out.inReplyTo, [latest.messageId[0]]);
    assert.deepEqual(out.references, [...latest.references, latest.messageId[0]]);
    assert.deepEqual(out.messageId, [stampMessageId("reply", `mail:${latest.id}`, latest.id, mock.user)]);
    const stored = mock.email(out.emailId);
    assert.deepEqual(stored.mailboxIds, { "mb-sent": true });
    assert.equal(stored.keywords.$draft, undefined);
    assert.equal(stored.threadId, latest.threadId);
    assert.equal(mock.email(latest.id).keywords.$answered, true);
  });

  test("a second tap or a retry finds the reply in Sent and never sends it twice", async () => {
    const { latest } = incoming();
    const first = await act("send", card(latest));
    assert.equal(first.out.ok, true);
    const count = mock.sent.length;
    const again = await act("send", card(latest));
    assert.deepEqual(again.out, { ok: true, note: "Already sent", outcome: "already_sent" });
    const both = await Promise.all([act("send", card(latest)), act("send", card(latest))]);
    assert.ok(both.every((r) => r.out.ok));
    assert.equal(mock.sent.length, count, "sent exactly once");
  });

  test("two runs at once send once: the second waits for the first, then finds it sent", async () => {
    const { latest } = incoming();
    mock.hooks.delayMs = 300;
    const runs = await Promise.all([act("send", card(latest)), act("send", card(latest))]);
    mock.hooks.delayMs = 0;
    assert.equal(mock.sent.filter((s) => s.inReplyTo?.[0] === latest.messageId[0]).length, 1);
    assert.deepEqual(runs.map((r) => r.out.note).sort(), ["Already sent", "Sent to sam@example.test"]);
  });

  test("a refused submission fails the card, leaves no draft behind, and a retry then sends", async () => {
    const { latest } = incoming();
    mock.hooks.failSubmissions = 1;
    const drafts = mock.emailsIn("mb-drafts").length;
    const r = await act("send", card(latest));
    assert.equal(r.code, 1);
    assert.equal(r.out.ok, false);
    assert.match(r.out.note, /^Fastmail didn't send it: forbiddenToSend/);
    assert.equal(mock.emailsIn("mb-drafts").length, drafts, "the draft was taken away again");
    assert.equal(mock.email(latest.id).keywords.$answered, undefined);
    const retry = await act("send", card(latest));
    assert.equal(retry.out.ok, true);
    assert.equal(mock.sent.filter((s) => s.inReplyTo?.[0] === latest.messageId[0]).length, 1);
  });

  test("a draft left by an interrupted run is replaced, not sent alongside", async () => {
    const { latest } = incoming();
    const id = stampMessageId("reply", `mail:${latest.id}`, latest.id, mock.user);
    mock.addEmail({ id: `L${latest.id}`, mailboxIds: { "mb-drafts": true }, keywords: { $draft: true }, messageId: [id], from: [{ email: mock.user }] });
    const r = await act("send", card(latest));
    assert.equal(r.out.ok, true);
    assert.equal(mock.email(`L${latest.id}`), null);
    assert.equal(mock.sent.filter((s) => s.messageId[0] === id).length, 1);
  });

  test("a card whose sender doesn't match the message sends nothing", async () => {
    const { latest } = incoming();
    const before = mock.sent.length;
    const r = await act("send", card(latest, { from: "someone-else@example.test" }));
    assert.equal(r.out.ok, false);
    assert.match(r.out.note, /doesn't match the message/);
    assert.equal(mock.sent.length, before);
  });

  test("an empty reply sends nothing", async () => {
    const { latest } = incoming();
    const r = await act("send", card(latest), { "draft.body": "   " });
    assert.deepEqual([r.code, r.out.note], [1, "The reply is empty."]);
  });

  test("the draft's own recipients replace the sender", async () => {
    const { latest } = incoming();
    const r = await act("send", card(latest, { to: [{ name: "Kim", address: "kim@example.test" }] }));
    assert.deepEqual(r.out, { ok: true, note: "Sent to kim@example.test", outcome: "sent" });
  });

  test("a send Fastmail took but answered too late: a clear note within the limit, and the retry finds it sent", async () => {
    const { latest } = incoming();
    Object.assign(mock.hooks, { delayMs: 12_000, delayMethod: "EmailSubmission/set" });
    const started = Date.now();
    const r = await act("send", card(latest));
    assert.ok(Date.now() - started < 28_000, "under Signals' 30 s");
    assert.equal(r.out.ok, false);
    assert.match(r.out.note, /didn't answer in time.*never sends it twice/);
    assert.equal(mock.sent.filter((s) => s.inReplyTo?.[0] === latest.messageId[0]).length, 1, "Fastmail did send it");
    mock.hooks.delayMs = 0;
    const retry = await act("send", card(latest));
    assert.deepEqual(retry.out, { ok: true, note: "Already sent", outcome: "already_sent" });
    assert.equal(mock.sent.filter((s) => s.inReplyTo?.[0] === latest.messageId[0]).length, 1);
  });

  test("a slow read ends in a plain time-out note", async () => {
    const { latest } = incoming();
    mock.hooks.delayMs = 12_000;
    const r = await act("read", card(latest));
    assert.deepEqual(r.out, { ok: false, note: "Fastmail didn't answer in time. Try again." });
  });
});

describe("the plain input (no feed card)", () => {
  test("send takes {key, email, reply} and stamps the key, not a card", async () => {
    const { latest } = incoming();
    const input = { action: "send", key: "any-stable-key", email: { emailId: latest.id, expectFrom: "sam@example.test" }, reply: { body: "Plain input works.", to: "kim@example.test, lee@example.test" } };
    const r = await runAction(mailDir, "mail", input, { id: "fastmail-mail" });
    assert.deepEqual(r.out, { ok: true, note: "Sent to kim@example.test, lee@example.test", outcome: "sent" });
    assert.deepEqual(mock.sent.at(-1).messageId, [stampMessageId("reply", "any-stable-key", latest.id, mock.user)]);
    assert.deepEqual(mock.sent.at(-1).to, ["kim@example.test", "lee@example.test"]);
    const again = await runAction(mailDir, "mail", input, { id: "fastmail-mail" });
    assert.equal(again.out.outcome, "already_sent");
  });
});

describe("Studio's script action shape", () => {
  test("the emailId comes from Signals' stored event, not the payload; input.forward is the forward", async () => {
    const { latest } = incoming();
    const decoy = incoming().latest;
    const call = {
      source: "fastmail-mail", action: "forward", key: "signals:fastmail-mail:mail:x:forward",
      item: { key: "signals:fastmail-mail:mail:x", kind: "email", title: "t", payload: { from: { name: "Sam", address: "sam@example.test" }, mail: { emailId: decoy.id } } },
      edits: {}, input: { forward: { to: [{ name: "Kim", address: "kim@example.test" }], note: "See below" } },
      event: { kind: "mail.new", id: `mail:${latest.id}`, from: { name: "Sam", address: "sam@example.test" }, data: { emailId: latest.id } },
    };
    const r = await runAction(mailDir, "mail", call, { id: "fastmail-mail" });
    assert.equal(r.out.outcome, "forwarded", JSON.stringify(r.out));
    assert.equal(mock.email(latest.id).keywords.$forwarded, true);
    assert.equal(mock.email(decoy.id).keywords.$forwarded, undefined);
    assert.match(mock.sent.at(-1).body, /^See below/);
  });
});

describe("forward", () => {
  const fwd = (latest, forward, key = `mail:${latest.id}`) =>
    runAction(mailDir, "mail", { action: "forward", key, email: { emailId: latest.id }, forward }, { id: "fastmail-mail" });

  test("forwards inline with the note, the header block and the text; attachments go along by blob; $forwarded", async () => {
    const { latest } = incoming({ body: "Is Thursday still on?\nThe venue is booked.", attachments: [{ blobId: "Gmap", type: "application/pdf", name: "map.pdf", size: 10 }], hasAttachment: true });
    const r = await fwd(latest, { to: [{ name: "Kim", address: "kim@example.test" }], note: "FYI, see below." });
    assert.equal(r.code, 0, JSON.stringify(r.out) + r.stderr);
    assert.deepEqual(r.out, { ok: true, note: "Forwarded to kim@example.test", outcome: "forwarded" });
    const out = mock.sent.at(-1);
    assert.deepEqual(out.to, ["kim@example.test"]);
    assert.equal(out.subject, "Fwd: Venue");
    assert.match(out.body, /^FYI, see below\.\n\n---------- Forwarded message ----------\nFrom: Sam Example <sam@example\.test>\nDate: .+\nSubject: Venue\nTo: User <user@example\.test>\n\nIs Thursday still on\?\nThe venue is booked\.$/);
    assert.deepEqual(out.attachments, ["Gmap"]);
    assert.equal(out.inReplyTo, null, "a forward is not a reply");
    assert.equal(mock.email(latest.id).keywords.$forwarded, true);
    assert.deepEqual(mock.email(out.emailId).mailboxIds, { "mb-sent": true });
  });

  test("the same forward twice goes once; to someone else it's a new forward", async () => {
    const { latest } = incoming();
    const count = mock.sent.length;
    assert.equal((await fwd(latest, { to: "kim@example.test" })).out.outcome, "forwarded");
    const [a, b] = await Promise.all([fwd(latest, { to: "kim@example.test" }), fwd(latest, { to: [{ address: "KIM@example.test" }] })]);
    assert.deepEqual([a.out.outcome, b.out.outcome], ["already_forwarded", "already_forwarded"]);
    assert.equal((await fwd(latest, { to: "lee@example.test" })).out.outcome, "forwarded");
    assert.equal(mock.sent.length, count + 2);
  });

  test("an HTML-only message forwards as text", async () => {
    const { latest } = incoming({ body: "<p>Hello <b>there</b></p><p>Line two &amp; more</p>", bodyType: "text/html" });
    assert.equal((await fwd(latest, { to: "kim@example.test" })).out.ok, true);
    assert.match(mock.sent.at(-1).body, /\n\nHello there\nLine two & more$/);
  });

  test("no recipient, a bad address or a refused submission: nothing sent, and the reason", async () => {
    const { latest } = incoming();
    const count = mock.sent.length;
    assert.equal((await fwd(latest, {})).out.note, "Forward needs someone to send it to.");
    assert.equal((await fwd(latest, { to: "not an address" })).out.note, "Forward needs someone to send it to.");
    mock.hooks.failSubmissions = 1;
    const refused = await fwd(latest, { to: "kim@example.test" });
    assert.deepEqual([refused.code, refused.out.ok], [1, false]);
    assert.match(refused.out.note, /^Fastmail didn't send it: forbiddenToSend/);
    assert.equal(mock.sent.length, count);
    assert.equal(mock.email(latest.id).keywords.$forwarded, undefined);
  });

  test("the read-only token can't forward", async () => {
    useToken(mock.token);
    const { latest } = incoming();
    assert.match((await fwd(latest, { to: "kim@example.test" })).out.note, /read-only/);
  });

  test("a forward Fastmail took but answered too late: the retry finds it sent", async () => {
    const { latest } = incoming();
    Object.assign(mock.hooks, { delayMs: 12_000, delayMethod: "EmailSubmission/set" });
    const r = await fwd(latest, { to: "kim@example.test" });
    assert.match(r.out.note, /The forward may have gone out/);
    mock.hooks.delayMs = 0;
    assert.equal((await fwd(latest, { to: "kim@example.test" })).out.outcome, "already_forwarded");
    assert.equal(mock.sent.filter((x) => x.subject === "Fwd: Venue" && x.references?.includes(latest.messageId[0])).length, 1);
  });
});

describe("refusals", () => {
  test("an unknown action is refused without a request", async () => {
    const before = mock.stats.sessions;
    const r = await act("delete", card({ id: "x", threadId: "T" }));
    assert.match(r.out.note, /Unknown mail action delete/);
    assert.equal(mock.stats.sessions, before);
  });
});
