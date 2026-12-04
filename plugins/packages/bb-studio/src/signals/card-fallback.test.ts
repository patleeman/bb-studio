// A card is never lost to its primary: ranking never leads with Mark read (the feed refuses a
// flag-only primary), a ranked email card the feed refuses for that alone goes out once more
// Archive first, and a rule's update of an open email card keeps the primary it went out with.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FeedItem } from "../feed/contract";
import { validatePublish } from "../feed/validate";
import { migratedSqlDb } from "../test/migrated-db";
import { logsDir } from "./config";
import { SignalsService, type SignalsFeed } from "./service";
import { READ_STDIN, scratchRoot, source, until } from "./test/fixtures";

const services: SignalsService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map((s) => s.dispose())); });

const SOURCE = `import { readFileSync } from "node:fs";
const lines = readFileSync("events.jsonl", "utf8").split("\\n").filter((l) => l.trim());
const from = Number(process.env.SIGNALS_CURSOR || 0) || 0;
for (const line of lines.slice(from)) process.stdout.write(line + "\\n");
process.stdout.write(JSON.stringify({ cursor: String(lines.length) }) + "\\n");`;
// mail.new: an email card in data.actions' order (ranked with data.rank, a rule note data.note, data.expiresAt);
// t.task: a task card; t.update: drops, and updates data.target's card to an email card in data.actions' order.
const RULES = `${READ_STDIN}
const { events } = await readInput();
const email = (e, actions) => ({ kind: "email", title: e.summary, summary: e.summary, payload: { from: e.from, subject: e.summary, received: 1, body: "Your mail today" }, actions, ...(e.data.expiresAt ? { expiresAt: e.data.expiresAt } : {}) });
const task = (e) => ({ kind: "task", title: e.summary, summary: e.summary, payload: {}, actions: e.data.actions });
process.stdout.write(JSON.stringify({ results: events.map((e) =>
  e.kind === "t.update" ? { id: e.id, result: "drop", updates: [{ id: e.data.target, card: email({ ...e, from: e.from }, e.data.actions) }] }
  : { id: e.id, result: "card", card: e.kind === "mail.new" ? email(e, e.data.actions) : task(e), ...(e.data.rank ? { rank: e.data.rank } : {}), ...(e.data.note ? { note: e.data.note } : {}) }) }));`;

const DIGEST = { name: "Informed Delivery", address: "digest@post.example" };
const ACTIONS = ["archive", "forward", "snooze", "read", "wont_do"];
/** Forward under a label that only flags the item: the one rankable action the feed refuses first. */
const LOOK_FORWARD = ["archive", { id: "forward", label: "Look" }, "snooze", "read", "wont_do"];

function stage(history: string[] = []) {
  const root = scratchRoot();
  const dir = source(root, "s", { mode: "poll", command: ["source"], rules: "rules", owner: "thr_owner", interval: 30 }, { source: SOURCE, rules: RULES });
  writeFileSync(join(dir, "events.jsonl"), "");
  const add = (...events: Record<string, unknown>[]) => { for (const e of events) appendFileSync(join(dir, "events.jsonl"), JSON.stringify({ at: 1, ...e }) + "\n"); };
  const published: { key: string; actions: string[] }[] = [];
  const refused: string[] = [];
  const open = new Set<string>();
  const feed: SignalsFeed = {
    handled: async () => {},
    filters: () => [],
    // The feed's own publish-time check, as the real feed runs it.
    publish: async (spec) => {
      const key = String(spec.key);
      try {
        const checked = validatePublish(spec, Date.now());
        published.push({ key, actions: checked.resolved.actions.map((action) => action.id) });
        const before = open.has(key);
        open.add(key);
        return { status: before ? "updated" : "created" };
      } catch (error) {
        refused.push(key);
        throw error;
      }
    },
    resolve: () => {},
    read: () => {},
    snooze: () => {},
    openItems: () => [],
    item: (key) => (open.has(key) ? ({ key, state: "new", working: null, title: "t" } as unknown as FeedItem) : null),
    senderHistory: (_bot, key) => ({ address: key.address === DIGEST.address ? history : [], domain: [] }),
  };
  const signals = new SignalsService({
    db: migratedSqlDb(), root, feed,
    wake: async () => {}, defaultBot: () => "bot_main", changed: () => {}, warn: () => {},
    timing: { batchMs: 20, wakeBatchMs: 50, healthMs: 3_600_000, backoffBaseMs: 50, backoffMaxMs: 200, pollMs: 60 },
  });
  services.push(signals);
  const log = () => { const path = join(logsDir(root), "s.log"); return existsSync(path) ? readFileSync(path, "utf8") : ""; };
  const row = (id: string) => signals.store.get("s", id);
  const settled = (...ids: string[]) => until(() => ids.every((id) => row(id)?.status === "done" || row(id)?.status === "failed"), 8000, `${ids.join(", ")} handled`);
  const stored = (id: string) => (JSON.parse(row(id)!.card!) as { actions: (string | { id: string })[] }).actions.map((entry) => (typeof entry === "string" ? entry : entry.id));
  return { signals, add, published, refused, log, row, settled, stored };
}

describe("an email card's primary never costs the card", () => {
  it("a sender the user usually marks read still gets a card, Archive first, with Mark read as a secondary", async () => {
    const { signals, add, published, refused, row, settled } = stage(["read", "read", "already_read", "read", "archived"]);
    await signals.start();
    add({ kind: "mail.new", id: "m1", summary: "Your Daily Digest", from: DIGEST, data: { actions: ACTIONS, rank: "history" } });
    await settled("m1");
    expect(row("m1")).toMatchObject({ status: "done", note: expect.stringMatching(/^primary: archive /) });
    expect(refused).toEqual([]);
    expect(published).toEqual([{ key: "signals:s:m1", actions: ["archive", "forward", "snooze", "read", "wont_do"] }]);
  });

  it("a ranked card the feed refuses only for a flag-only primary goes out once more Archive first, keeping the rule's note", async () => {
    const { signals, add, published, refused, log, row, settled, stored } = stage(["forwarded", "forwarded", "forwarded"]);
    await signals.start();
    add({ kind: "mail.new", id: "m2", summary: "Your Daily Digest", from: DIGEST, data: { actions: LOOK_FORWARD, rank: "history", note: "daily digest" } });
    await settled("m2");
    expect(refused).toEqual(["signals:s:m2"]);
    expect(published).toEqual([{ key: "signals:s:m2", actions: ["archive", "forward", "snooze", "read", "wont_do"] }]);
    expect(row("m2")).toMatchObject({
      status: "done",
      note: "primary: forward (sender history 3/3); daily digest; the feed refused primary forward (it only flags the item), so archive leads",
    });
    // The stored template is the one that went out (a draft or an update starts from it).
    expect(stored("m2")[0]).toBe("archive");
    expect(log()).toMatch(/card m2: the feed refused primary forward \(it only flags the item\), published with archive first/);
  });

  it("retries only a ranked email card refused for its flag-only primary alone: anything else fails as before, with no fallback logged", async () => {
    const { signals, add, refused, log, row, settled } = stage(["forwarded", "forwarded", "forwarded"]);
    await signals.start();
    add(
      // A rule's own order, not ranked: the rule's mistake shows.
      { kind: "mail.new", id: "own", summary: "Rule order", from: DIGEST, data: { actions: ["read", "forward", "archive", "snooze", "wont_do"] } },
      // Ranked, but refused for another reason (expiresAt in the past), and for that and the flag-only primary together.
      { kind: "mail.new", id: "old", summary: "Expired", from: { name: "N", address: "n@north.example" }, data: { actions: ACTIONS, rank: "history", expiresAt: 1 } },
      { kind: "mail.new", id: "both", summary: "Both", from: DIGEST, data: { actions: LOOK_FORWARD, rank: "history", expiresAt: 1 } },
      // Ranked with nothing else to put first; and a task card.
      { kind: "mail.new", id: "lone", summary: "Only read", from: DIGEST, data: { actions: [{ id: "archive", label: "Done" }, "snooze"], rank: "history" } },
      { kind: "t.task", id: "t1", summary: "Look", data: { actions: [{ id: "review", label: "Review" }] } },
    );
    await settled("own", "old", "both", "lone", "t1");
    for (const id of ["own", "old", "both", "lone", "t1"]) expect(row(id), id).toMatchObject({ status: "failed", note: expect.stringMatching(/^Card: The feed refused this item/) });
    // Each refused once: no second publish.
    expect(refused).toEqual(["signals:s:own", "signals:s:old", "signals:s:both", "signals:s:lone", "signals:s:t1"]);
    expect(row("old")!.note).toMatch(/expiresAt is in the past/);
    expect(row("own")!.note).toMatch(/"Mark read" only flags the item/);
    expect(log()).not.toMatch(/the feed refused primary/);
  });

  it("a rule's update of an open email card never republishes a flag-only primary: it keeps the primary the card went out with", async () => {
    const { signals, add, published, refused, log, row, settled, stored } = stage(["forwarded", "forwarded", "forwarded"]);
    await signals.start();
    add({ kind: "mail.new", id: "m4", summary: "Your Daily Digest", from: DIGEST, data: { actions: ACTIONS, rank: "history" } });
    await settled("m4");
    expect(stored("m4")[0]).toBe("forward");
    // The update lists Mark read first: refused, then published with the card's ranked Forward first.
    add({ kind: "t.update", id: "u1", summary: "Your Daily Digest (updated)", from: DIGEST, data: { target: "m4", actions: ["read", "archive", "forward", "snooze", "wont_do"] } });
    await settled("u1");
    await until(() => published.length === 2, 8000, "the update out");
    expect(refused).toEqual(["signals:s:m4"]);
    expect(published[1]).toEqual({ key: "signals:s:m4", actions: ["forward", "read", "archive", "snooze", "wont_do"] });
    expect(stored("m4")).toEqual(["forward", "read", "archive", "snooze", "wont_do"]);
    expect(log()).toMatch(/card m4: the feed refused primary read \(it only flags the item\), published with forward first/);
    // An update refused for anything else too (expiresAt in the past) isn't retried and leaves the stored card as it was.
    add({ kind: "t.update", id: "u2", summary: "Expired update", from: DIGEST, data: { target: "m4", actions: ["read", "archive"], expiresAt: 1 } });
    await settled("u2");
    await until(() => refused.length === 2, 8000, "the bad update refused");
    expect(published).toHaveLength(2);
    expect(stored("m4")[0]).toBe("forward");
    expect(log()).toMatch(/update of m4 failed/);
    expect(row("m4")!.status).toBe("done");
  });
});
