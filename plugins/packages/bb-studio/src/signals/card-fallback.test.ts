// A card is never lost to its primary: ranking never leads with Mark read (the feed refuses a
// flag-only primary), and an email card the feed refuses anyway goes out once more Archive first.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
// Each event's card: an email card in data.actions' order (ranked with data.rank), or a task card.
const RULES = `${READ_STDIN}
const { events } = await readInput();
const email = (e) => ({ kind: "email", title: e.summary, summary: e.summary, payload: { from: e.from, subject: e.summary, received: 1, body: "Your mail today" }, actions: e.data.actions });
const task = (e) => ({ kind: "task", title: e.summary, summary: e.summary, payload: {}, actions: e.data.actions });
process.stdout.write(JSON.stringify({ results: events.map((e) => ({ id: e.id, result: "card", card: e.kind === "mail.new" ? email(e) : task(e), ...(e.data.rank ? { rank: e.data.rank } : {}) })) }));`;

const DIGEST = { name: "Informed Delivery", address: "digest@post.example" };

function stage(history: string[] = []) {
  const root = scratchRoot();
  const dir = source(root, "s", { mode: "poll", command: ["source"], rules: "rules", owner: "thr_owner", interval: 30 }, { source: SOURCE, rules: RULES });
  writeFileSync(join(dir, "events.jsonl"), "");
  const add = (...events: Record<string, unknown>[]) => { for (const e of events) appendFileSync(join(dir, "events.jsonl"), JSON.stringify({ at: 1, ...e }) + "\n"); };
  const published: { key: string; actions: string[] }[] = [];
  const refused: string[] = [];
  const feed: SignalsFeed = {
    handled: async () => {},
    filters: () => [],
    // The feed's own publish-time check, as the real feed runs it.
    publish: async (spec) => {
      try {
        const checked = validatePublish(spec, Date.now());
        published.push({ key: String(spec.key), actions: checked.resolved.actions.map((action) => action.id) });
        return { status: "created" };
      } catch (error) {
        refused.push(String(spec.key));
        throw error;
      }
    },
    resolve: () => {},
    read: () => {},
    snooze: () => {},
    openItems: () => [],
    item: () => null,
    senderHistory: (_bot, key) => ({ address: key.address === DIGEST.address ? history : [], domain: [] }),
  };
  const signals = new SignalsService({
    db: migratedSqlDb(), root, feed,
    wake: async () => {}, defaultBot: () => "bot_main", changed: () => {}, warn: () => {},
    timing: { batchMs: 20, wakeBatchMs: 50, healthMs: 3_600_000, backoffBaseMs: 50, backoffMaxMs: 200, pollMs: 60 },
  });
  services.push(signals);
  const log = () => { const path = join(logsDir(root), "s.log"); return existsSync(path) ? readFileSync(path, "utf8") : ""; };
  return { signals, add, published, refused, log, row: (id: string) => signals.store.get("s", id) };
}

const ACTIONS = ["archive", "forward", "snooze", "read", "wont_do"];

describe("an email card's primary never costs the card", () => {
  it("a sender the user usually marks read still gets a card, Archive first, with Mark read as a secondary", async () => {
    const { signals, add, published, refused, row } = stage(["read", "read", "already_read", "read", "archived"]);
    await signals.start();
    add({ kind: "mail.new", id: "m1", summary: "Your Daily Digest", from: DIGEST, data: { actions: ACTIONS, rank: "history" } });
    await until(() => row("m1")?.status === "done" || row("m1")?.status === "failed", 8000, "the card");
    expect(row("m1")).toMatchObject({ status: "done", note: expect.stringMatching(/^primary: archive /) });
    expect(refused).toEqual([]);
    expect(published).toEqual([{ key: "signals:s:m1", actions: ["archive", "forward", "snooze", "read", "wont_do"] }]);
  });

  it("a card the feed refuses for its primary goes out once more Archive first, and the refusal is logged and noted", async () => {
    const { signals, add, published, refused, log, row } = stage();
    await signals.start();
    // A rule's own order (or any ranking the feed won't take): Mark read first.
    add({ kind: "mail.new", id: "m2", summary: "Your Daily Digest", from: DIGEST, data: { actions: ["read", "forward", "archive", "snooze", "wont_do"] } });
    await until(() => row("m2")?.status === "done" || row("m2")?.status === "failed", 8000, "the card");
    expect(refused).toEqual(["signals:s:m2"]);
    expect(published).toEqual([{ key: "signals:s:m2", actions: ["archive", "read", "forward", "snooze", "wont_do"] }]);
    expect(row("m2")).toMatchObject({ status: "done", note: "primary: archive (the feed refused the ranked primary); the feed refused read" });
    // The stored template is the one that went out (a draft or an update starts from it).
    expect((JSON.parse(row("m2")!.card!) as { actions: string[] }).actions[0]).toBe("archive");
    expect(log()).toMatch(/card m2: the feed refused primary read, published with archive first: The feed refused this item: A primary action like "Mark read" only flags the item/);
  });

  it("retries only once, and only when the default order differs: otherwise the event fails as before", async () => {
    const { signals, add, refused, row } = stage();
    await signals.start();
    // Nothing rankable to put first, and a task card isn't an email card: both fail with the feed's reason.
    add(
      { kind: "mail.new", id: "m3", summary: "Only read", from: DIGEST, data: { actions: ["read", "snooze"] } },
      { kind: "t.task", id: "t1", summary: "Look", data: { actions: [{ id: "review", label: "Review" }] } },
    );
    await until(() => row("m3")?.status === "failed" && row("t1")?.status === "failed", 8000, "both failed");
    expect(refused).toEqual(["signals:s:m3", "signals:s:t1"]);
    expect(row("m3")!.note).toMatch(/^Card: The feed refused this item: A primary action like "Mark read" only flags the item/);
    expect(row("t1")!.note).toMatch(/^Card: The feed refused this item/);
  });
});
