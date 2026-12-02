// Forward's contacts lookup (lib/contacts.mjs, actions/mail "lookup") against the fake Fastmail's
// ContactCard (RFC 9610): names and addresses only, at most 20, the actions token only, and a clear
// answer when the token has no contacts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { killAll, runAction } from "./harness.mjs";
import { createMock } from "./mock-fastmail.mjs";
import { CONTACTS_MAX, cardAddresses, cardName, contactsAccount, lookupQuery, peopleFrom } from "../lib/contacts.mjs";

const templates = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("contacts: pure parts", () => {
  test("a card's name: full, else its components without separators", () => {
    assert.equal(cardName({ name: { full: "  Ines  Varga " } }), "Ines Varga");
    assert.equal(cardName({ name: { components: [{ kind: "given", value: "Theo" }, { kind: "separator", value: "," }, { kind: "surname", value: "Lind" }] } }), "Theo Lind");
    assert.equal(cardName({}), "");
    assert.equal(cardName({ name: { full: "Line\nbreak\u0007" } }), "Line break");
  });

  test("a card's addresses: preferred first, only ones the feed takes", () => {
    const card = { emails: { a: { address: "work@example.test" }, b: { address: "home@example.test", pref: 1 }, c: { address: "no-dot@localhost" }, d: { address: "a, b@example.test" }, e: { address: 7 } } };
    assert.deepEqual(cardAddresses(card), ["home@example.test", "work@example.test"]);
    assert.deepEqual(cardAddresses({}), []);
  });

  test("people: one per address, closest to the query first, at most 20, names and addresses only", () => {
    const cards = [
      { id: "1", name: { full: "Bea Ortiz" }, emails: { x: { address: "bea@example.test" } }, notes: "private" },
      { id: "2", name: { full: "Sam Ortiz" }, emails: { x: { address: "sam@example.test" } } },
      { id: "3", name: { full: "Ortiz Lab" }, emails: { x: { address: "lab@example.test" }, y: { address: "SAM@example.test" } } },
    ];
    assert.deepEqual(peopleFrom(cards, "ortiz"), [
      { name: "Ortiz Lab", address: "lab@example.test" },
      { name: "Bea Ortiz", address: "bea@example.test" },
      { name: "Sam Ortiz", address: "sam@example.test" },
    ]);
    const many = Array.from({ length: 30 }, (_, i) => ({ name: { full: `P${i}` }, emails: { x: { address: `p${i}@example.test` } } }));
    assert.equal(peopleFrom(many, "p").length, CONTACTS_MAX);
    assert.deepEqual(peopleFrom([{ emails: { x: { address: "x@example.test" } } }], "x"), [{ address: "x@example.test" }]);
  });

  test("the query: one line, trimmed, at most 100 characters; anything else is nothing", () => {
    assert.equal(lookupQuery("  sam\n o "), "sam o");
    assert.equal(lookupQuery("x".repeat(300)).length, 100);
    assert.equal(lookupQuery(null), "");
  });

  test("the contacts account comes from the session's capability, not the mail account", () => {
    assert.equal(contactsAccount({ capabilities: {}, primaryAccounts: { "urn:ietf:params:jmap:contacts": "A1" } }), null);
    assert.equal(contactsAccount({ capabilities: { "urn:ietf:params:jmap:contacts": {} }, primaryAccounts: { "urn:ietf:params:jmap:contacts": "A9" } }), "A9");
  });
});

describe("contacts: the lookup through actions/mail", () => {
  let mock, root, mailDir;
  const useToken = (token) => writeFileSync(join(root, "actions.env"), token ? `FASTMAIL_ACTIONS_TOKEN=${token}\n` : "", { mode: 0o600 });
  const lookup = (query, kind = "recipients") => runAction(mailDir, "mail", { source: "fastmail-mail", action: "lookup", lookup: { kind, query } }, { id: "fastmail-mail" });

  before(async () => {
    mock = await createMock();
    root = mkdtempSync(join(tmpdir(), "signals-fastmail-contacts-"));
    const signals = join(root, "signals");
    execFileSync(join(templates, "install"), ["--signals", signals, "--comms", "run_comms1", "--home", "run_home1"]);
    mailDir = join(signals, "sources", "fastmail-mail");
    writeFileSync(join(root, "api.env"), `FASTMAIL_API_TOKEN=${mock.token}\n`, { mode: 0o600 });
    const path = join(mailDir, "settings.json");
    const settings = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...settings, credentialsFile: join(root, "api.env"), actionsCredentialsFile: join(root, "actions.env"), sessionUrl: mock.sessionUrl }, null, 2));
    useToken(mock.writeToken);
    mock.addContact({ name: { full: "Ines Varga" }, emails: { w: { address: "ines@example.test", pref: 1 }, h: { address: "ines.home@example.test" } } });
    mock.addContact({ name: { components: [{ kind: "given", value: "Theo" }, { kind: "surname", value: "Lind" }] }, emails: { w: { address: "theo@example.test" } } });
    mock.addContact({ name: { full: "No Address" } });
    for (let i = 0; i < 25; i++) mock.addContact({ name: { full: `Group member ${i}` }, emails: { w: { address: `member${i}@lists.example.test` } } });
  });
  afterEach(() => { useToken(mock.writeToken); Object.assign(mock.hooks, { noContacts: false, textFilterOnly: false, delayMs: 0, delayMethod: null }); });
  after(async () => {
    killAll();
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("finds people by name and by address, names and addresses only, and writes nothing", async () => {
    const writes = mock.writes.length;
    const byName = await lookup("ines");
    assert.equal(byName.code, 0);
    assert.deepEqual(byName.out, { ok: true, available: true, people: [{ name: "Ines Varga", address: "ines@example.test" }, { name: "Ines Varga", address: "ines.home@example.test" }], note: null });
    const byAddress = await lookup("theo@");
    assert.deepEqual(byAddress.out.people, [{ name: "Theo Lind", address: "theo@example.test" }]);
    assert.deepEqual(mock.stats.contactQueries.at(-1), { operator: "OR", conditions: [{ name: "theo@" }, { email: "theo@" }] });
    assert.equal(mock.writes.length, writes);
    // The script's log says how many, never who.
    assert.doesNotMatch(byName.stderr, /ines|Varga/i);
  });

  test("at most 20 people", async () => {
    const r = await lookup("member");
    assert.equal(r.out.ok, true);
    assert.equal(r.out.people.length, 20);
  });

  test("nothing typed: no request to Fastmail's contacts", async () => {
    const queries = mock.stats.contactQueries.length;
    const r = await lookup("   ");
    assert.deepEqual(r.out, { ok: true, available: true, people: [], note: null });
    assert.equal(mock.stats.contactQueries.length, queries);
  });

  test("a server that only takes the free-text filter is asked again with it", async () => {
    mock.hooks.textFilterOnly = true;
    const r = await lookup("lind");
    assert.deepEqual(r.out.people, [{ name: "Theo Lind", address: "theo@example.test" }]);
    assert.deepEqual(mock.stats.contactQueries.at(-1), { text: "lind" });
  });

  test("a token without contacts: not available, and the note says so", async () => {
    mock.hooks.noContacts = true;
    const r = await lookup("ines");
    assert.equal(r.code, 0);
    assert.equal(r.out.available, false);
    assert.deepEqual(r.out.people, []);
    assert.match(r.out.note, /doesn't share contacts with this token .*Contacts scope/);
  });

  test("never the mail source's read-only token: with only that one set as the actions token, nothing is looked up", async () => {
    useToken(mock.token);
    const queries = mock.stats.contactQueries.length;
    const r = await lookup("ines");
    assert.equal(r.code, 1);
    assert.equal(r.out.ok, false);
    assert.match(r.out.note, /read-only/);
    assert.equal(mock.stats.contactQueries.length, queries);
  });

  test("no actions token: says what to save, and reaches nothing", async () => {
    useToken(null);
    const api = mock.stats.api;
    const r = await lookup("ines");
    assert.equal(r.out.ok, false);
    assert.match(r.out.note, /FASTMAIL_ACTIONS_TOKEN/);
    assert.equal(mock.stats.api, api);
  });

  test("an unknown lookup kind is refused", async () => {
    const r = await lookup("ines", "calendars");
    assert.equal(r.code, 1);
    assert.equal(r.out.ok, false);
  });

  test("a slow Fastmail ends within the lookup's limit with a note", async () => {
    Object.assign(mock.hooks, { delayMs: 12_000, delayMethod: "ContactCard/query" });
    const started = Date.now();
    const r = await lookup("ines");
    assert.ok(Date.now() - started < 10_000);
    assert.equal(r.out.ok, false);
    assert.match(r.out.note, /didn't answer in time/);
  });
});
