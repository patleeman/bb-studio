// Script actions: the runner finds the folder from the card's publisher and Signals' own key,
// runs a plain-named script from that source's actions/ (never a path or a link out of it), passes
// the call on stdin, reads one JSON line back, and holds one action per card, within its limit.
import { appendFileSync, chmodSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { feedItem } from "../feed/test/items";
import type { FeedItem } from "../feed/contract";
import { migratedSqlDb } from "../test/migrated-db";
import { SIGNALS_PUBLISHER_ID } from "./script-actions";
import { SignalsService } from "./service";
import { READ_STDIN, scratchRoot, script, source, until } from "./test/fixtures";

const services: SignalsService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map((s) => s.dispose())); });

const SOURCE = `import { readFileSync } from "node:fs";
const lines = readFileSync("events.jsonl", "utf8").split("\\n").filter((l) => l.trim());
const from = Number(process.env.SIGNALS_CURSOR || 0) || 0;
for (const line of lines.slice(from)) process.stdout.write(line + "\\n");
process.stdout.write(JSON.stringify({ cursor: String(lines.length) }) + "\\n");`;
const RULES = `${READ_STDIN}
const { events } = await readInput();
process.stdout.write(JSON.stringify({ results: events.map((e) => ({ id: e.id, result: "card", card: { kind: "text", title: e.summary, summary: e.summary, payload: { markdown: e.summary }, primary: { id: "go", label: "Go" } } })) }));`;
// Echoes what it got, and answers as the call's input asks.
const ECHO = `${READ_STDIN}
import { writeFileSync } from "node:fs";
const input = await readInput();
writeFileSync("got.json", JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: Object.keys(process.env).sort(), input }));
const want = input.input ?? {};
if (want.sleep) await new Promise((done) => setTimeout(done, want.sleep));
if (want.exit) { process.stderr.write("it broke\\n"); process.exit(want.exit); }
process.stdout.write(JSON.stringify(want.answer ?? { ok: true, note: "Done it", outcome: "archived" }) + "\\nignored second line\\n");`;

async function stage(actionMs = 30_000) {
  const root = scratchRoot();
  const dir = source(root, "mail", { mode: "poll", command: ["source"], rules: "rules", interval: 30 }, { source: SOURCE, rules: RULES, "actions/mail": ECHO });
  writeFileSync(join(dir, "events.jsonl"), "");
  const keys: string[] = [];
  const signals = new SignalsService({
    db: migratedSqlDb(), root,
    feed: { publish: async (spec) => { keys.push(String(spec.key)); return { status: "created" as const }; }, resolve: () => {} },
    wake: async () => {}, defaultBot: () => "bot_main", changed: () => {}, warn: () => {},
    timing: { batchMs: 20, wakeBatchMs: 50, healthMs: 3_600_000, backoffBaseMs: 50, backoffMaxMs: 200, pollMs: 60, actionMs },
  });
  services.push(signals);
  await signals.start();
  appendFileSync(join(dir, "events.jsonl"), JSON.stringify({ kind: "mail.new", id: "mail:M1", at: 1, summary: "Sam: Venue", from: { name: "Sam", address: "sam@example.test" }, data: { emailId: "M1" } }) + "\n");
  await until(() => keys.length === 1, 8000, "card published");
  const item: FeedItem = feedItem("email", { id: "fd_1", key: keys[0]!, publisher: { type: "plugin", id: SIGNALS_PUBLISHER_ID, title: "Signals" }, payload: { mail: { emailId: "FROM-PAYLOAD" } } });
  const call = (overrides: Partial<Parameters<SignalsService["runScriptAction"]>[0]> = {}) =>
    signals.runScriptAction({ item, actionId: "archive", script: "mail", edits: { "draft.body": "Hi" }, input: null, ...overrides });
  const got = () => JSON.parse(readFileSync(join(dir, "got.json"), "utf8"));
  return { root, dir, item, call, got, signals };
}

describe("running a script action", () => {
  it("runs the card source's actions/<script> with the action as its argument and the call on stdin", async () => {
    const { call, got, dir, item } = await stage();
    expect(await call({ input: { forward: { to: [{ address: "kim@example.test" }], note: "FYI" } } })).toEqual({ ok: true, note: "Done it", outcome: "archived" });
    const seen = got();
    expect(seen.argv).toEqual(["archive"]);
    expect(seen.cwd).toBe(realpathSync(dir));
    // Signals' fixed environment only: nothing inherited, no secrets.
    const allowed = ["HOME", "LANG", "PATH", "SIGNALS_CURSOR", "SIGNALS_DIR", "SIGNALS_MODE", "SIGNALS_SOURCE", "TMPDIR", "TZ", "USER"];
    expect(seen.env.filter((k: string) => !allowed.includes(k) && !k.startsWith("__CF"))).toEqual([]);
    expect(seen.input).toMatchObject({
      source: "mail", action: "archive", key: `${item.key}:archive`,
      item: { key: item.key, kind: "email", title: item.title, payload: { mail: { emailId: "FROM-PAYLOAD" } } },
      edits: { "draft.body": "Hi" }, input: { forward: { to: [{ address: "kim@example.test" }], note: "FYI" } },
      // Signals' own stored event for the card: the script trusts its emailId over the payload's.
      event: { kind: "mail.new", id: "mail:M1", data: { emailId: "M1" } },
    });
  });

  it("maps the answer: ok false, a non-zero exit, a bad outcome name, no output", async () => {
    const { call } = await stage();
    expect(await call({ input: { answer: { ok: false, note: "Fastmail said no" } } })).toEqual({ ok: false, note: "Fastmail said no", outcome: null });
    expect(await call({ input: { exit: 3 } })).toEqual({ ok: false, note: "it broke", outcome: null });
    expect(await call({ input: { answer: { ok: true, note: "Fine", outcome: "Not An Outcome!" } } })).toEqual({ ok: true, note: "Fine", outcome: null });
    expect(await call({ input: { answer: "just text" } })).toEqual({ ok: true, note: null, outcome: null });
  });

  it("stops a script at the limit and says so", async () => {
    const { call } = await stage(400);
    const started = Date.now();
    expect(await call({ input: { sleep: 5_000 } })).toEqual({ ok: false, note: "The action timed out.", outcome: null });
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  it("runs one action per card at a time", async () => {
    const { call } = await stage();
    const first = call({ input: { sleep: 500 } });
    expect(await call()).toEqual({ ok: false, note: "An action is already running on this card.", outcome: null });
    expect((await first).ok).toBe(true);
    expect((await call()).ok).toBe(true);
  });
});

describe("refusals", () => {
  it("only Signals' own cards, with a key it gave and a card it published", async () => {
    const { call, item } = await stage();
    expect(await call({ item: { ...item, publisher: { type: "plugin", id: "someone-else", title: "X" } } })).toMatchObject({ ok: false, note: "Only a Signals source's cards run its scripts." });
    expect(await call({ item: { ...item, publisher: { type: "thread", id: "thr_x", title: "X" } } })).toMatchObject({ ok: false });
    for (const key of ["signals:other:mail:M1", "signals:mail:mail:M2", "mail:M1"]) {
      expect(await call({ item: { ...item, key } })).toMatchObject({ ok: false, note: "Signals no longer has the source of this card." });
    }
  });

  it("plain script names only: no paths, no climbing out, nothing missing or not executable", async () => {
    const { call, dir } = await stage();
    for (const name of ["../rules", "actions/mail", "/bin/sh", "", "Mail", ".hidden", "a/b"]) {
      expect((await call({ script: name })).ok, name).toBe(false);
    }
    expect(await call({ script: "nope" })).toMatchObject({ ok: false, note: "actions/nope: not found." });
    writeFileSync(join(dir, "actions", "plain"), "#!/bin/sh\necho '{}'\n");
    chmodSync(join(dir, "actions", "plain"), 0o644);
    expect(await call({ script: "plain" })).toMatchObject({ ok: false, note: "actions/plain: not executable (chmod +x)." });
  });

  it("refuses a link that resolves outside the source's folder, even to another source's script", async () => {
    const { call, dir, root } = await stage();
    const other = join(root, "sources", "other", "actions");
    mkdirSync(other, { recursive: true });
    script(join(other, "steal"), "process.stdout.write('{\"ok\":true}')");
    symlinkSync(join(other, "steal"), join(dir, "actions", "steal"));
    expect(await call({ script: "steal" })).toMatchObject({ ok: false, note: "actions/steal: leaves the source folder." });
    script(join(dir, "inside"), "process.stdout.write('{\"ok\":true,\"note\":\"inside\"}')");
    symlinkSync(join(dir, "inside"), join(dir, "actions", "alias"));
    expect(await call({ script: "alias" })).toEqual({ ok: true, note: "inside", outcome: null });
  });
});
