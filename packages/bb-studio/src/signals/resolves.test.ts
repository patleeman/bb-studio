// `resolves` against deliveries in flight: a wake being sent, a held card being published. Clearing and
// delivery agree through the in-flight claims: a cleared row is never requeued or re-sent, its note says
// what happened, and a card cleared while it was being published is resolved as soon as it is out.
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { migratedSqlDb } from "../test/migrated-db";
import { SignalsService, type SignalsFeed } from "./service";
import { heldCard, READ_STDIN, scratchRoot, source, until } from "./test/fixtures";

const textCard = (title: string) => ({ kind: "text", title, summary: title, payload: { markdown: title }, primary: { id: "seen", label: "Seen" } });

const services: SignalsService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map((s) => s.dispose())); });

interface Deferred<T> { promise: Promise<T>; resolve(value: T): void; reject(error: Error): void }
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}

// A poll source printing events.jsonl after the cursor; rules: t.wake wakes (urgent), t.card is a card,
// t.clear drops and resolves data.clears.
const SOURCE = `import { readFileSync } from "node:fs";
const lines = readFileSync("events.jsonl", "utf8").split("\\n").filter((l) => l.trim());
const from = Number(process.env.SIGNALS_CURSOR || 0) || 0;
for (const line of lines.slice(from)) process.stdout.write(line + "\\n");
process.stdout.write(JSON.stringify({ cursor: String(lines.length) }) + "\\n");`;
const RULES = `${READ_STDIN}
const { events } = await readInput();
process.stdout.write(JSON.stringify({ results: events.map((e) =>
  e.kind === "t.wake" ? { id: e.id, result: "wake", priority: e.data?.priority ?? "urgent" }
  : e.kind === "t.card" ? { id: e.id, result: "card", card: { kind: "text", title: e.summary, summary: e.summary, payload: { markdown: e.summary }, primary: { id: "seen", label: "Seen" } } }
  : { id: e.id, result: "drop", resolves: e.data?.clears ?? [] }) }));`;

function stage(config: Record<string, unknown> = {}, clock?: { now: number }) {
  const root = scratchRoot();
  const dir = source(root, "s", { mode: "poll", command: ["source"], rules: "rules", owner: "thr_owner", interval: 30, ...config }, { source: SOURCE, rules: RULES });
  writeFileSync(join(dir, "events.jsonl"), "");
  const add = (...events: Record<string, unknown>[]) => { for (const e of events) appendFileSync(join(dir, "events.jsonl"), JSON.stringify({ at: 1, ...e }) + "\n"); };
  const wakes: { owner: string; text: string; done: Deferred<void> }[] = [];
  const publishes: { key: string; done: Deferred<{ status: "created" }> }[] = [];
  const resolved: { key: string; note: string | null }[] = [];
  const feed: SignalsFeed = {
    handled: async () => {},
    filters: () => [],
    publish: (spec) => {
      const key = String(spec.key);
      if (!key.startsWith("signals:s:")) return Promise.resolve({ status: "created" as const });
      const done = deferred<{ status: "created" }>();
      publishes.push({ key, done });
      return done.promise;
    },
    resolve: (key, _ok, note) => { resolved.push({ key, note }); },
    item: () => null,
  };
  const signals = new SignalsService({
    db: migratedSqlDb(), root, feed,
    wake: (owner, text) => { const done = deferred<void>(); wakes.push({ owner, text, done }); return done.promise; },
    defaultBot: () => "bot_main", changed: () => {}, warn: () => {},
    ...(clock ? { now: () => clock.now } : {}),
    timing: { batchMs: 20, wakeBatchMs: 50, healthMs: 3_600_000, backoffBaseMs: 50, backoffMaxMs: 200, pollMs: 60 },
  });
  services.push(signals);
  const row = (id: string) => signals.store.get("s", id);
  return { signals, add, wakes, publishes, resolved, row };
}

describe("resolves while a delivery is in flight", () => {
  it("a wake in flight that is cleared and then sent says so, and stays done", async () => {
    const { signals, add, wakes, row } = stage();
    await signals.start();
    add({ kind: "t.wake", id: "down", summary: "Down" });
    await until(() => wakes.length === 1, 8000, "wake sent");
    add({ kind: "t.clear", id: "ok", summary: "Up", data: { clears: ["down"] } });
    await until(() => row("ok")?.status === "done", 8000, "recovery handled");
    expect(row("down")).toMatchObject({ status: "queued" }); // still in flight: its row is left alone
    wakes[0]!.done.resolve();
    await until(() => row("down")?.status === "done", 8000, "wake finished");
    expect(row("down")!.note).toBe("Sent, then cleared");
  });

  it("a wake in flight that is cleared and then fails is never requeued", async () => {
    const { signals, add, wakes, row } = stage();
    await signals.start();
    add({ kind: "t.wake", id: "down", summary: "Down" });
    await until(() => wakes.length === 1, 8000, "wake sent");
    add({ kind: "t.clear", id: "ok", summary: "Up", data: { clears: ["down"] } });
    await until(() => row("ok")?.status === "done", 8000, "recovery handled");
    wakes[0]!.done.reject(new Error("thread gone"));
    await until(() => row("down")?.status !== "queued", 8000, "wake ended");
    expect(row("down")).toMatchObject({ status: "done", note: "Cleared before it went out", release_at: null });
    expect(signals.store.waiting()).toHaveLength(0);
  });

  it("a wake that fails without a clear is still retried", async () => {
    const { signals, add, wakes, row } = stage();
    await signals.start();
    add({ kind: "t.wake", id: "down", summary: "Down" });
    await until(() => wakes.length === 1, 8000, "wake sent");
    wakes[0]!.done.reject(new Error("thread gone"));
    await until(() => (row("down")?.release_at ?? 0) > Date.now() + 30_000, 8000, "requeued for the retry");
    expect(row("down")!.status).toBe("queued");
  });

  it("a multi-chunk wake skips rows cleared while an earlier chunk was in flight", async () => {
    const { signals, add, wakes, row } = stage({ maxEventsPerMinute: 100 });
    await signals.start();
    // 26 events in one batch: chunk 1 has 25, chunk 2 has the last one.
    add(...Array.from({ length: 26 }, (_, i) => ({ kind: "t.wake", id: `e${String(i).padStart(2, "0")}`, summary: `Down ${i}` })));
    await until(() => wakes.length === 1, 8000, "first chunk sent");
    expect(wakes[0]!.text).toContain("e24");
    expect(wakes[0]!.text).not.toContain("e25");
    add({ kind: "t.clear", id: "ok", summary: "Up", data: { clears: ["e25", "e00"] } });
    await until(() => row("ok")?.status === "done", 8000, "recovery handled");
    wakes[0]!.done.resolve();
    await until(() => row("e25")?.status === "done", 8000, "second chunk ended");
    await new Promise((done) => setTimeout(done, 200));
    expect(wakes).toHaveLength(1);
    expect(row("e25")!.note).toBe("Cleared before it went out");
    expect(row("e00")!.note).toBe("Sent, then cleared");
    expect(row("e01")).toMatchObject({ status: "done", note: null });
  });

  it("a held card (from before cards skipped quiet hours) cleared while it is being published is resolved once it is out", async () => {
    const clock = { now: Date.UTC(2026, 11, 1, 12, 0) };
    const { signals, add, publishes, resolved, row } = stage({ quietHours: { start: "00:00", end: "23:00", timezone: "UTC" } }, clock);
    await signals.start();
    heldCard(signals.store, "s", "down", textCard("Down"), Date.UTC(2026, 11, 1, 23, 0), clock.now);
    clock.now = Date.UTC(2026, 11, 1, 23, 1);
    const releasing = signals.releaseDue();
    await until(() => publishes.length === 1, 8000, "publishing");
    add({ kind: "t.clear", id: "ok", summary: "Up", data: { clears: ["down"] } });
    await until(() => row("ok")?.status === "done", 8000, "recovery handled");
    expect(resolved).toHaveLength(0); // nothing to resolve yet: the card isn't out
    publishes[0]!.done.resolve({ status: "created" });
    await releasing;
    expect(resolved).toEqual([{ key: "signals:s:down", note: "Cleared" }]);
    expect(row("down")).toMatchObject({ status: "done", note: "Published, then cleared" });
  });

  it("a held card cleared while an earlier one is publishing is never published", async () => {
    const clock = { now: Date.UTC(2026, 11, 1, 12, 0) };
    const { signals, add, publishes, resolved, row } = stage({ quietHours: { start: "00:00", end: "23:00", timezone: "UTC" } }, clock);
    await signals.start();
    for (const id of ["a", "b"]) heldCard(signals.store, "s", id, textCard(id.toUpperCase()), Date.UTC(2026, 11, 1, 23, 0), clock.now);
    clock.now = Date.UTC(2026, 11, 1, 23, 1);
    const releasing = signals.releaseDue();
    await until(() => publishes.length === 1, 8000, "publishing the first");
    add({ kind: "t.clear", id: "ok", summary: "Up", data: { clears: ["b"] } });
    await until(() => row("ok")?.status === "done", 8000, "recovery handled");
    expect(row("b")).toMatchObject({ status: "done", note: "Cleared before it went out" });
    publishes[0]!.done.resolve({ status: "created" });
    await releasing;
    expect(publishes.map((p) => p.key)).toEqual(["signals:s:a"]);
    expect(resolved).toHaveLength(0);
  });
});
