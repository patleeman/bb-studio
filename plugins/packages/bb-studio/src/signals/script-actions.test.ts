// Script actions: the runner finds the folder from the card's publisher and Signals' own key,
// runs a plain-named script from that source's actions/ (never a path or a link out of it), passes
// the call on stdin, reads one JSON line back, and holds one action per card, within its limit.
import { appendFileSync, chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
// Echoes what it got, and answers as the call's edits.test asks.
const ECHO = `${READ_STDIN}
import { writeFileSync } from "node:fs";
const input = await readInput();
writeFileSync("got.json", JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: Object.keys(process.env).sort(), input }));
const want = input.edits?.test ?? {};
if (want.sleep) await new Promise((done) => setTimeout(done, want.sleep));
if (want.exit) { process.stderr.write("it broke\\n"); process.exit(want.exit); }
process.stdout.write(JSON.stringify(want.answer ?? { ok: true, note: "Done it", outcome: "archived" }) + "\\nignored second line\\n");`;

// An email card in the feed's actions model: a send script, Draft reply when there's no draft.
const ACTION_RULES = `${READ_STDIN}
const { events } = await readInput();
process.stdout.write(JSON.stringify({ results: events.map((e) => ({ id: e.id, result: "card", card: { kind: "email", title: e.summary, summary: e.summary, payload: { subject: "Venue", body: "Is Friday ok?", mail: { emailId: e.data.emailId } }, actions: [{ id: "send", type: "script", script: "mail" }, "snooze"], finish: "send" } })) }));`;

async function stage(actionMs = 30_000, options: { rules?: string; owner?: string; wake?: (owner: string, text: string) => Promise<void> } = {}) {
  const root = scratchRoot();
  const dir = source(root, "mail", { mode: "poll", command: ["source"], rules: "rules", interval: 30, ...(options.owner ? { owner: options.owner } : {}) }, { source: SOURCE, rules: options.rules ?? RULES, "actions/mail": ECHO });
  writeFileSync(join(dir, "events.jsonl"), "");
  const keys: string[] = [];
  const specs: Record<string, unknown>[] = [];
  const resolved: unknown[][] = [];
  // The card as the feed has it now: what it is working on, the user's edits.
  const live: { working: FeedItem["working"]; edits: Record<string, unknown> } = { working: null, edits: {} };
  const signals = new SignalsService({
    db: migratedSqlDb(), root,
    feed: { handled: async () => {}, filters: () => [], publish: async (spec) => { keys.push(String(spec.key)); specs.push(spec); return { status: "created" as const }; }, resolve: (...args) => { resolved.push(args); live.working = null; },
      item: (key) => (keys.includes(key) ? feedItem("email", { key, working: live.working, edits: live.edits }) : null) },
    wake: options.wake ?? (async () => {}), defaultBot: () => "bot_main", changed: () => {}, warn: () => {},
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
  return { root, dir, item, call, got, signals, specs, resolved, live };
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
    expect(await call({ edits: { test: { answer: { ok: false, note: "Fastmail said no" } } } })).toEqual({ ok: false, note: "Fastmail said no", outcome: null });
    expect(await call({ edits: { test: { exit: 3 } } })).toEqual({ ok: false, note: "it broke", outcome: null });
    expect(await call({ edits: { test: { answer: { ok: true, note: "Fine", outcome: "Not An Outcome!" } } } })).toEqual({ ok: true, note: "Fine", outcome: null });
    expect(await call({ edits: { test: { answer: "just text" } } })).toEqual({ ok: true, note: null, outcome: null });
  });

  it("stops a script at the limit and says so", async () => {
    const { call } = await stage(400);
    const started = Date.now();
    expect(await call({ edits: { test: { sleep: 5_000 } } })).toEqual({ ok: false, note: "The action timed out.", outcome: null });
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  it("runs one action per card at a time", async () => {
    const { call } = await stage();
    const first = call({ edits: { test: { sleep: 500 } } });
    expect(await call()).toEqual({ ok: false, note: "An action is already running on this card.", outcome: null });
    expect((await first).ok).toBe(true);
    expect((await call()).ok).toBe(true);
  });
});

describe("a recipients lookup", () => {
  // Answers people for the query, or sleeps / fails as the query asks.
  const LOOKUP = `${READ_STDIN}
import { writeFileSync } from "node:fs";
const input = await readInput();
writeFileSync("looked.json", JSON.stringify({ argv: process.argv.slice(2), input }));
const q = input.lookup?.query ?? "";
if (q === "slow") await new Promise((done) => setTimeout(done, 5_000));
if (q === "broken") { process.stderr.write("it broke\\n"); process.exit(3); }
if (q === "none") { process.stdout.write(JSON.stringify({ ok: true, available: false, people: [], note: "No contacts here." })); process.exit(0); }
process.stdout.write(JSON.stringify({ ok: true, available: true, people: [{ name: "Ines Varga", address: "ines@example.test" }, "junk"], note: null }) + "\\n");`;
  const lookup = async (actionMs = 30_000) => {
    const staged = await stage(actionMs);
    script(join(staged.dir, "actions", "contacts"), LOOKUP);
    const look = (query: string, overrides: Partial<Parameters<SignalsService["runLookup"]>[0]> = {}) =>
      staged.signals.runLookup({ item: staged.item, actionId: "forward", script: "contacts", query, ...overrides });
    const looked = () => JSON.parse(readFileSync(join(staged.dir, "looked.json"), "utf8"));
    return { ...staged, look, looked };
  };

  it("runs the card source's script with lookup and the query on stdin, and passes its people on for the feed to check", async () => {
    const { look, looked, item } = await lookup();
    expect(await look("ines")).toEqual({ people: [{ name: "Ines Varga", address: "ines@example.test" }, "junk"], available: true, note: null });
    expect(looked()).toEqual({ argv: ["lookup"], input: { source: "mail", action: "lookup", actionId: "forward", lookup: { kind: "recipients", query: "ines" }, item: { key: item.key, kind: "email" } } });
    expect(await look("none")).toEqual({ people: [], available: false, note: "No contacts here." });
  });

  it("a failed or slow lookup answers nobody, with why", async () => {
    const { look } = await lookup(400);
    expect(await look("broken")).toEqual({ people: [], available: true, note: "it broke" });
    const started = Date.now();
    expect(await look("slow")).toEqual({ people: [], available: true, note: "The lookup timed out." });
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  it("isn't held by the card's running action", async () => {
    const { look, call } = await lookup();
    const acting = call({ edits: { test: { sleep: 1_500 } } });
    expect((await look("ines")).people).toHaveLength(2);
    expect((await acting).ok).toBe(true);
  });

  it("the newest query wins while two are running: the oldest is stopped and answers busy", async () => {
    const { look } = await lookup();
    const started = Date.now();
    const first = look("slow");
    const second = look("slow");
    // A third query stops the first one's process; the newest always runs.
    expect(await look("ines")).toEqual({ people: [{ name: "Ines Varga", address: "ines@example.test" }, "junk"], available: true, note: null });
    expect(await first).toEqual({ people: [], available: true, note: null, busy: true });
    expect(Date.now() - started).toBeLessThan(4_000);
    // Two running again (the second and a third slow one): the next query stops the second.
    void look("slow");
    expect((await look("ines")).people).toHaveLength(2);
    expect(await second).toEqual({ people: [], available: true, note: null, busy: true });
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  it("a card with no source, or a source that is off, has no lookup (the clients stop asking)", async () => {
    const { look, item, signals } = await lookup();
    expect(await look("ines", { item: { ...item, publisher: { type: "plugin", id: "someone-else", title: "X" } } })).toEqual({ people: [], available: false, note: "Only a Signals source's cards run its scripts." });
    expect(await look("ines", { script: "../rules" })).toMatchObject({ people: [], available: false });
    expect(await look("ines", { item: { ...item, key: "signals:mail:mail:M2" } })).toEqual({ people: [], available: false, note: "Signals no longer has the source of this card." });
    await signals.setEnabled("mail", false);
    expect(await look("ines")).toEqual({ people: [], available: false, note: "mail is turned off in Signals." });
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

  it("refuses a link that resolves outside actions/, even to another source's script or its own folder", async () => {
    const { call, dir, root } = await stage();
    const other = join(root, "sources", "other", "actions");
    mkdirSync(other, { recursive: true });
    script(join(other, "steal"), "process.stdout.write('{\"ok\":true}')");
    symlinkSync(join(other, "steal"), join(dir, "actions", "steal"));
    expect(await call({ script: "steal" })).toMatchObject({ ok: false, note: "actions/steal: leaves the source folder." });
    // Out of actions/ into the source's own folder is out too: only actions/ holds what a card may run.
    script(join(dir, "helper"), "process.stdout.write('{\"ok\":true}')");
    symlinkSync(join(dir, "helper"), join(dir, "actions", "helper"));
    expect(await call({ script: "helper" })).toMatchObject({ ok: false, note: "actions/helper: leaves the actions folder." });
    mkdirSync(join(dir, "actions", "lib"));
    script(join(dir, "actions", "lib", "inside"), "process.stdout.write('{\"ok\":true,\"note\":\"inside\"}')");
    symlinkSync(join(dir, "actions", "lib", "inside"), join(dir, "actions", "alias"));
    expect(await call({ script: "alias" })).toEqual({ ok: true, note: "inside", outcome: null });
  });

  it("refuses an actions folder that is itself a link out of the source", async () => {
    const { call, dir, root } = await stage();
    const other = join(root, "elsewhere");
    mkdirSync(other, { recursive: true });
    script(join(other, "mail"), "process.stdout.write('{\"ok\":true}')");
    rmSync(join(dir, "actions"), { recursive: true });
    symlinkSync(other, join(dir, "actions"));
    expect(await call({ script: "mail" })).toMatchObject({ ok: false, note: "actions/mail: leaves the source folder." });
  });
});

describe("Draft reply", () => {
  const callback = (signals: SignalsService, key: string, actionId = "draft") =>
    signals.callback({ itemId: "fd_1", key, actionId, edits: {} } as never, "bot_main");

  it("publishes the actions list as it is, without Signals' script field", async () => {
    const { specs } = await stage(30_000, { rules: ACTION_RULES, owner: "thr_owner1" });
    expect(specs[0]).toMatchObject({ kind: "email", actions: [{ id: "send", type: "script", script: "mail" }, "snooze"], finish: "send" });
    expect(specs[0]).not.toHaveProperty("primary");
    expect(specs[0]).not.toHaveProperty("action");
  });

  it("wakes the source's owner with the card as data, and the owner's draft comes back on the card, kept open", async () => {
    const wakes: [string, string][] = [];
    const { signals, item, specs, resolved, live } = await stage(30_000, { rules: ACTION_RULES, owner: "thr_owner1", wake: async (owner, text) => { wakes.push([owner, text]); } });
    // Not asked for: no draft goes on the card.
    expect(await signals.attachDraft(item.key, { body: "Unasked" }, async () => true)).toMatchObject({ ok: false, message: expect.stringContaining("isn't waiting for a draft") });
    live.working = { actionId: "draft", at: 1 };
    await callback(signals, item.key);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]![0]).toBe("thr_owner1");
    expect(wakes[0]![1]).toContain("signals_card_draft with that key");
    // Outside text (the card's title, the sender's words) is only in the data block, never in the instruction.
    const [instruction, data] = wakes[0]![1].split("```json signals-card");
    expect(instruction).not.toContain("Sam: Venue");
    expect(data).toContain("Sam: Venue");
    expect(data).toContain(item.key);
    expect(wakes[0]![1]).toContain("```json signals-card");
    expect(wakes[0]![1]).toContain("Is Friday ok?");
    // Working… until the draft comes: nothing resolved yet.
    expect(resolved).toEqual([]);

    const someoneElse = await signals.attachDraft(item.key, { body: "Not mine" }, async (owner) => owner === "thr_other");
    expect(someoneElse).toMatchObject({ ok: false, message: "Only the owner of mail may draft on its cards." });
    expect(await signals.attachDraft("signals:mail:nope", { body: "x" }, async () => true)).toMatchObject({ ok: false });

    expect(await signals.attachDraft(item.key, { body: "Friday works." }, async (owner) => owner === "thr_owner1")).toMatchObject({ ok: true });
    expect(specs.at(-1)).toMatchObject({ key: item.key, payload: { subject: "Venue", draft: { body: "Friday works." } }, actions: [{ id: "send", type: "script", script: "mail" }, "snooze"] });
    expect(resolved).toEqual([[item.key, true, "Draft ready", "bot_main", true]]);
    // One draft per tap: the owner can't swap it afterwards (say, just before Send).
    expect(await signals.attachDraft(item.key, { body: "Swapped" }, async (owner) => owner === "thr_owner1")).toMatchObject({ ok: false });
    expect(specs.at(-1)).toMatchObject({ payload: { draft: { body: "Friday works." } } });
    // The stored card has the draft: the next script call sees it.
    const again = await signals.runScriptAction({ item, actionId: "send", script: "mail", edits: {}, input: null });
    expect(again.ok).toBe(true);
    expect(JSON.parse(signals.store.get("mail", "mail:M1")!.card!).payload.draft).toEqual({ body: "Friday works." });
  });

  it("fails the action when there's no owner or the wake can't be delivered", async () => {
    const lone = await stage(30_000, { rules: ACTION_RULES });
    await callback(lone.signals, lone.item.key);
    expect(lone.resolved).toEqual([[lone.item.key, false, "mail has no owner to write a draft.", "bot_main"]]);
    const gone = await stage(30_000, { rules: ACTION_RULES, owner: "thr_owner1", wake: async () => { throw new Error("Thread thr_owner1 is archived or deleted."); } });
    await callback(gone.signals, gone.item.key);
    expect(gone.resolved).toEqual([[gone.item.key, false, "Couldn't reach thr_owner1: Thread thr_owner1 is archived or deleted.", "bot_main"]]);
  });

  it("refuses a draft on a card in the older shape", async () => {
    const { signals, item } = await stage(30_000, { owner: "thr_owner1" });
    expect(await signals.attachDraft(item.key, { body: "x" }, async () => true)).toEqual({ ok: false, message: `${item.key} doesn't take a draft.` });
  });

  it("never touches a card while Send is running, and keeps the user's own text", async () => {
    const { signals, item, specs, resolved, live } = await stage(30_000, { rules: ACTION_RULES, owner: "thr_owner1" });
    const isOwner = async (owner: string) => owner === "thr_owner1";
    const published = specs.length;
    live.working = { actionId: "send", at: 1 };
    expect(await signals.attachDraft(item.key, { body: "Mid-send" }, isOwner)).toMatchObject({ ok: false });
    expect(specs).toHaveLength(published);
    expect(resolved).toEqual([]);
    expect(live.working).toEqual({ actionId: "send", at: 1 });

    live.working = { actionId: "draft", at: 2 };
    live.edits = { "draft.body": "My own words" };
    expect(await signals.attachDraft(item.key, { body: "Drafted" }, isOwner)).toEqual({ ok: false, message: "The user is writing their own reply on the card; your draft wasn't put in." });
    expect(specs).toHaveLength(published);
    expect(resolved).toEqual([[item.key, true, "Kept your text; the drafted reply wasn't put in.", "bot_main", true]]);
  });
});

describe("a turned-off source", () => {
  it("runs none of its scripts", async () => {
    const { call, signals } = await stage();
    await signals.setEnabled("mail", false);
    expect(await call()).toEqual({ ok: false, note: "mail is turned off in Signals.", outcome: null });
  });
});

describe("a brief card from a source", () => {
  // A source's daily brief: its rules pass kind and payload through, and Save as page is its own script.
  const BRIEF_RULES = `${READ_STDIN}
const { events } = await readInput();
process.stdout.write(JSON.stringify({ results: events.map((e) => ({ id: e.id, result: "card", card: { kind: "brief", title: "Morning brief", summary: "2 stories", payload: { lead: "Lead", sections: [{ label: "AI labs", accent: "violet", items: [{ title: "A model ships", summary: "It **wins**.", source: "Blog", links: [{ label: "Post", url: "https://example.com/post" }] }] }] }, actions: [{ id: "save_page", label: "Save as page", type: "script", script: "mail", outcome: "saved" }, "snooze"] } })) }));`;

  it("publishes kind brief with its payload, and its script gets the brief as page Markdown", async () => {
    const { specs, call, got, item } = await stage(30_000, { rules: BRIEF_RULES });
    expect(specs[0]).toMatchObject({ kind: "brief", title: "Morning brief", payload: { lead: "Lead", sections: [{ label: "AI labs", accent: "violet" }] } });
    const brief = feedItem("brief", { ...item, kind: "brief", payload: specs[0]!.payload as FeedItem["payload"] });
    expect(await call({ item: brief, actionId: "save_page", edits: {} })).toMatchObject({ ok: true });
    expect(got().input.item).toMatchObject({ kind: "brief", page: "**Lead**\n\n## AI labs\n\n### A model ships\n\nIt **wins**.\n\n*Blog* · [Post](https://example.com/post)\n" });
    // Other kinds get no page.
    expect(await call()).toMatchObject({ ok: true });
    expect(got().input.item).not.toHaveProperty("page");
  });
  it("doesn't close a brief as saved when its source has no script for Save as page", async () => {
    const NO_SCRIPT = BRIEF_RULES.replace(/actions: \[.*?"snooze"\]/, 'primary: { id: "save_page", label: "Save as page" }');
    expect(NO_SCRIPT).not.toContain("actions:");
    const { signals, specs, resolved, item } = await stage(30_000, { rules: NO_SCRIPT });
    expect(specs[0]).toMatchObject({ kind: "brief" });
    await signals.callback({ itemId: "fd_1", key: item.key, actionId: "save_page", edits: {} } as never, "bot_main");
    expect(resolved.at(-1)).toEqual([item.key, false, "This source has no action script to save the page.", "bot_main"]);
  });
});
