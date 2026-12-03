// A rule's `updates`: changes to the open cards of earlier events of the same source (a mail
// archived elsewhere, a meeting moved), and cards.json, the list of those cards the source reads.
import { appendFileSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FeedItem } from "../feed/contract";
import { migratedSqlDb } from "../test/migrated-db";
import { SignalsService, type SignalsFeed } from "./service";
import { heldCard, READ_STDIN, scratchRoot, source, until } from "./test/fixtures";

const eventCard = (title: string) => ({ kind: "event", title, summary: title, payload: { title, start: 1, end: 2, body: "the body" }, primary: { id: "seen", label: "Seen" } });

const services: SignalsService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map((s) => s.dispose())); });

interface Deferred<T> { promise: Promise<T>; resolve(value: T): void }
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((a) => { resolve = a; });
  return { promise, resolve };
}

// A poll source printing events.jsonl after the cursor. Rules: t.card is a card (its ref from
// data.ref); t.wake wakes with a note; t.update drops and passes data.updates through.
const SOURCE = `import { readFileSync } from "node:fs";
const lines = readFileSync("events.jsonl", "utf8").split("\\n").filter((l) => l.trim());
const from = Number(process.env.SIGNALS_CURSOR || 0) || 0;
for (const line of lines.slice(from)) process.stdout.write(line + "\\n");
process.stdout.write(JSON.stringify({ cursor: String(lines.length) }) + "\\n");`;
const RULES = `${READ_STDIN}
const { events } = await readInput();
const card = (e) => ({ kind: "event", title: e.summary, summary: e.summary, payload: { title: e.summary, start: e.data?.start ?? 1, end: e.data?.end ?? 2, body: "the body" }, primary: { id: "seen", label: "Seen" }, ...(e.data?.ref ? { ref: e.data.ref } : {}) });
process.stdout.write(JSON.stringify({ results: events.map((e) =>
  e.kind === "t.card" ? { id: e.id, result: "card", priority: e.data?.priority ?? "normal", card: card(e), ...(e.data?.wake ? { wake: { note: "draft one" } } : {}) }
  : e.kind === "t.wake" ? { id: e.id, result: "wake", priority: "urgent", note: "moved: update your item" }
  : { id: e.id, result: "drop", updates: (e.data?.updates ?? []).map((u) => u.card ? { ...u, card: card({ summary: u.card, data: u.data }) } : u) }) }));`;

interface FakeItem { key: string; state: string; priority?: string; snoozeUntil?: number; unread: boolean; working: { actionId: string; at: number } | null; title: string; payload: Record<string, unknown>; closedAs: string | null; note: string | null }

function stage(config: Record<string, unknown> = {}, opts: { clock?: { now: number }; gated?: Set<string> } = {}) {
  const root = scratchRoot();
  const dir = source(root, "s", { mode: "poll", command: ["source"], rules: "rules", owner: "thr_owner", interval: 30, ...config }, { source: SOURCE, rules: RULES });
  // A second source, to check one source's updates never reach another's cards.
  const other = source(root, "o", { mode: "poll", command: ["source"], rules: "rules", interval: 30 }, { source: SOURCE, rules: RULES });
  for (const d of [dir, other]) writeFileSync(join(d, "events.jsonl"), "");
  const add = (d: string, ...events: Record<string, unknown>[]) => { for (const e of events) appendFileSync(join(d, "events.jsonl"), JSON.stringify({ at: 1, ...e }) + "\n"); };
  const items = new Map<string, FakeItem>();
  const handled: { id: string; text: string; who?: string }[] = [];
  const publishes: string[] = [];
  const gates: { key: string; done: Deferred<void> }[] = [];
  const wakes: string[] = [];
  const feed: SignalsFeed = {
    handled: async (entries) => { handled.push(...entries); },
    filters: () => [],
    publish: async (spec) => {
      const key = String(spec.key);
      publishes.push(key);
      if (opts.gated?.has(key)) { const done = deferred<void>(); gates.push({ key, done }); await done.promise; }
      const before = items.get(key);
      if (before && before.state !== "new" && before.state !== "snoozed") return { status: "closed" };
      items.set(key, { key, state: before?.state ?? "new", priority: String(spec.priority), unread: true, working: before?.working ?? null, title: String(spec.title), payload: spec.payload as Record<string, unknown>, closedAs: null, note: null });
      return { status: before ? "updated" : "created" };
    },
    resolve: (key, ok, note, _bot, keepOpen, outcome) => {
      const item = items.get(key);
      if (item && ok && !keepOpen) Object.assign(item, { state: "done", closedAs: outcome ?? "done", note, working: null });
    },
    read: (key) => { const item = items.get(key); if (item) item.unread = false; },
    snooze: (key, _bot, until) => { const item = items.get(key); if (item) Object.assign(item, { state: "snoozed", snoozeUntil: until }); },
    openItems: (prefix, _bot, limit) => [...items.values()].reverse().filter((i) => (i.state === "new" || i.state === "snoozed") && i.key.startsWith(prefix)).slice(0, limit) as unknown as FeedItem[],
    item: (key) => (items.get(key) as unknown as FeedItem | undefined) ?? null,
  };
  const signals = new SignalsService({
    db: migratedSqlDb(), root, feed,
    wake: async (_owner, text) => { wakes.push(text); },
    defaultBot: () => "bot_main", changed: () => {}, warn: () => {},
    ...(opts.clock ? { now: () => opts.clock!.now } : {}),
    timing: { batchMs: 20, wakeBatchMs: 50, healthMs: 3_600_000, backoffBaseMs: 50, backoffMaxMs: 200, pollMs: 60 },
  });
  services.push(signals);
  const cardsJson = () => JSON.parse(readFileSync(join(dir, "cards.json"), "utf8")) as { v: number; cards: Record<string, unknown>[] };
  return { signals, dir, other, add, items, handled, publishes, gates, wakes, cardsJson, row: (id: string) => signals.store.get("s", id) };
}

describe("rule updates to earlier cards", () => {
  it("closes an open card with the outcome and note, adds a Handled row, marks one read, republishes one, and cards.json follows", async () => {
    const { signals, dir, add, items, handled, cardsJson, row } = stage();
    await signals.start();
    add(dir, { kind: "t.card", id: "a", summary: "Alpha", data: { secret: 1, ref: { mailId: "M1" } } }, { kind: "t.card", id: "b", summary: "Beta" }, { kind: "t.card", id: "c", summary: "Gamma", data: { ref: { at: 1 } } });
    await until(() => items.size === 3, 8000, "three cards");
    await until(() => cardsJson().cards.length === 3, 8000, "cards.json lists them");
    // Only what the source needs: ids, state and the card's ref; no title, payload, body or event data.
    const a = cardsJson().cards.find((c) => c.id === "a")!;
    expect(a).toEqual({ id: "a", kind: "t.card", key: "signals:s:a", state: "open", unread: true, working: false, at: 1, ref: { mailId: "M1" } });
    expect(JSON.stringify(cardsJson())).not.toMatch(/the body|secret|Alpha/);
    // The ref stays out of the card the feed gets.
    expect(items.get("signals:s:a")!.payload).not.toHaveProperty("ref");
    expect(statSync(join(dir, "cards.json")).mode & 0o777).toBe(0o600);

    add(dir, { kind: "t.update", id: "u1", summary: "changes", data: { updates: [
      { id: "a", close: "archived", note: "in Elsewhere" },
      { id: "b", read: true },
      { id: "c", card: "Gamma moved", data: { start: 10, end: 20, ref: { at: 10 } } },
    ] } });
    await until(() => row("u1")?.status === "done", 8000, "updates applied");
    expect(items.get("signals:s:a")).toMatchObject({ state: "done", closedAs: "archived", note: "in Elsewhere" });
    expect(handled).toEqual([expect.objectContaining({ text: "Archived in Elsewhere: Alpha", who: "s" })]);
    expect(items.get("signals:s:b")).toMatchObject({ state: "new", unread: false });
    expect(items.get("signals:s:c")).toMatchObject({ state: "new", title: "Gamma moved", payload: { start: 10, end: 20 } });
    // The stored template is the new one (what the card's buttons act on).
    expect(JSON.parse(row("c")!.card!)).toMatchObject({ title: "Gamma moved" });
    expect(cardsJson().cards.map((c) => c.id).sort()).toEqual(["b", "c"]);
    expect(cardsJson().cards.find((c) => c.id === "b")).toMatchObject({ unread: false });
    expect(cardsJson().cards.find((c) => c.id === "c")).toMatchObject({ ref: { at: 10 } }); // the new card's ref
    // The closed one is listed under `closed`, with how and as what it closed, and its ref.
    await until(() => (cardsJson() as { closed?: Record<string, unknown>[] }).closed?.length === 1, 8000, "closed listed");
    expect((cardsJson() as { closed?: Record<string, unknown>[] }).closed).toEqual([{ id: "a", kind: "t.card", key: "signals:s:a", how: "done", outcome: "archived", at: 1, ref: { mailId: "M1" } }]);
  });

  it("a card update with a priority changes the card's priority, and later updates keep it (a meeting raised as it starts)", async () => {
    const { signals, dir, add, items, row } = stage();
    await signals.start();
    add(dir, { kind: "t.card", id: "m", summary: "Meeting" });
    await until(() => items.size === 1, 8000, "card");
    expect(items.get("signals:s:m")!.priority).toBe("normal");
    add(dir, { kind: "t.update", id: "u1", summary: "raise", data: { updates: [{ id: "m", card: "Meeting soon", priority: "urgent" }] } });
    await until(() => row("u1")?.status === "done", 8000, "raised");
    expect(items.get("signals:s:m")).toMatchObject({ title: "Meeting soon", priority: "high" });
    expect(row("m")!.priority).toBe("urgent");
    add(dir, { kind: "t.update", id: "u2", summary: "edit", data: { updates: [{ id: "m", card: "Meeting soon, new room" }] } });
    await until(() => row("u2")?.status === "done", 8000, "edited");
    expect(items.get("signals:s:m")).toMatchObject({ title: "Meeting soon, new room", priority: "high" });
    // A priority needs a card: the whole result is refused, and the default applies.
    add(dir, { kind: "t.update", id: "u3", summary: "bad", data: { updates: [{ id: "m", read: true, priority: "normal" }] } });
    await until(() => row("u3")?.status === "done" || row("u3")?.status === "queued", 8000, "ruled");
    expect(row("u3")!.result).not.toBe("drop");
    expect(items.get("signals:s:m")).toMatchObject({ priority: "high", unread: true });
  });

  it("snoozes an open card until the given time, and leaves it listed as snoozed", async () => {
    const { signals, dir, add, items, cardsJson, row } = stage();
    await signals.start();
    add(dir, { kind: "t.card", id: "z", summary: "Later" });
    await until(() => items.size === 1, 8000, "card");
    const until_ = Date.now() + 3_600_000;
    add(dir, { kind: "t.update", id: "u", summary: "snoozed", data: { updates: [{ id: "z", snooze: until_ }] } });
    await until(() => row("u")?.status === "done", 8000, "handled");
    expect(items.get("signals:s:z")).toMatchObject({ state: "snoozed", snoozeUntil: until_ });
    await until(() => cardsJson().cards[0]?.state === "snoozed", 8000, "listed as snoozed");
  });

  it("lists an old open card after many newer cards closed: open cards come first, before any limit", async () => {
    const { signals, dir, add, items, cardsJson, row } = stage({ maxEventsPerMinute: 1000 });
    await signals.start();
    add(dir, { kind: "t.card", id: "old", summary: "Old" });
    await until(() => items.size === 1, 8000, "old card");
    add(dir, ...Array.from({ length: 250 }, (_, i) => ({ kind: "t.card", id: `n${i}`, summary: `New ${i}` })));
    await until(() => items.size === 251, 20_000, "newer cards");
    for (const item of items.values()) if (item.key !== "signals:s:old") item.state = "done";
    add(dir, { kind: "t.update", id: "u", summary: "nothing", data: { updates: [] } });
    await until(() => row("u")?.status === "done", 8000, "batch");
    await until(() => cardsJson().cards.length === 1, 8000, "cards.json rewritten");
    expect(cardsJson().cards.map((c) => c.id)).toEqual(["old"]);
  }, 30_000);

  it("rewrites cards.json when the file is gone, even if the cards didn't change", async () => {
    const { signals, dir, add, items, cardsJson, row } = stage();
    await signals.start();
    add(dir, { kind: "t.card", id: "a", summary: "Alpha" });
    await until(() => items.size === 1, 8000, "card");
    await until(() => existsSync(join(dir, "cards.json")) && cardsJson().cards.length === 1, 8000, "listed");
    rmSync(join(dir, "cards.json"));
    add(dir, { kind: "t.update", id: "u", summary: "nothing", data: { updates: [] } });
    await until(() => row("u")?.status === "done", 8000, "batch");
    await until(() => existsSync(join(dir, "cards.json")), 8000, "written again");
    expect(cardsJson().cards.map((c) => c.id)).toEqual(["a"]);
  });

  it("a close that comes while the card is being published keeps its outcome and note once the card is out", async () => {
    const clock = { now: Date.UTC(2026, 11, 1, 12, 0) };
    const { signals, dir, add, items, handled, gates, row } = stage({ quietHours: { start: "00:00", end: "23:00", timezone: "UTC" } }, { clock, gated: new Set(["signals:s:p"]) });
    await signals.start();
    // A card held before cards skipped quiet hours: its release publishes it outside the source's queue.
    heldCard(signals.store, "s", "p", eventCard("Pending"), Date.UTC(2026, 11, 1, 23, 0), clock.now);
    clock.now = Date.UTC(2026, 11, 1, 23, 1);
    const releasing = signals.releaseDue();
    await until(() => gates.length === 1, 8000, "publishing");
    add(dir, { kind: "t.update", id: "u", summary: "changes", data: { updates: [{ id: "p", close: "archived", note: "in Elsewhere" }] } });
    await until(() => row("u")?.status === "done", 8000, "update handled");
    expect(items.has("signals:s:p")).toBe(false); // not out yet
    gates[0]!.done.resolve();
    await releasing;
    expect(items.get("signals:s:p")).toMatchObject({ state: "done", closedAs: "archived", note: "in Elsewhere" });
    expect(handled).toEqual([expect.objectContaining({ text: "Archived in Elsewhere: Pending" })]);
    expect(row("p")).toMatchObject({ status: "done", note: "Published, then archived in Elsewhere" });
  });

  it("leaves alone a card the user is acting on, a closed card, an event that was no card, and other sources' cards", async () => {
    const { signals, dir, other, add, items, handled } = stage();
    await signals.start();
    add(dir, { kind: "t.card", id: "busy", summary: "Busy" }, { kind: "t.card", id: "gone", summary: "Gone" }, { kind: "t.wake", id: "w", summary: "Wake" });
    add(other, { kind: "t.card", id: "theirs", summary: "Theirs" });
    await until(() => items.size === 3, 8000, "cards");
    items.get("signals:s:busy")!.working = { actionId: "archive", at: 1 };
    Object.assign(items.get("signals:s:gone")!, { state: "done", closedAs: "sent" });
    add(dir, { kind: "t.update", id: "u", summary: "changes", data: { updates: [
      { id: "busy", close: "archived" }, { id: "gone", close: "archived" }, { id: "w", close: "archived" }, { id: "theirs", close: "archived" },
    ] } });
    await until(() => signals.store.get("s", "u")?.status === "done", 8000, "handled");
    expect(items.get("signals:s:busy")).toMatchObject({ state: "new", closedAs: null });
    expect(items.get("signals:s:gone")).toMatchObject({ state: "done", closedAs: "sent" });
    expect(items.get("signals:o:theirs")).toMatchObject({ state: "new" });
    expect(handled).toEqual([]);
  });

  it("a card held for quiet hours (from before cards skipped them) is ended before it goes out, or waits with its new template", async () => {
    const { signals, dir, add, publishes, row } = stage({ quietHours: { start: "00:00", end: "23:59", timezone: "UTC" } });
    await signals.start();
    const later = Date.now() + 3_600_000;
    heldCard(signals.store, "s", "h1", eventCard("One"), later, Date.now());
    heldCard(signals.store, "s", "h2", eventCard("Two"), later, Date.now());
    add(dir, { kind: "t.update", id: "u", summary: "changes", data: { updates: [{ id: "h1", close: "cancelled", note: "in Elsewhere" }, { id: "h2", card: "Two moved" }] } });
    await until(() => row("u")?.status === "done", 8000, "handled");
    expect(row("h1")).toMatchObject({ status: "done", note: "Cancelled in Elsewhere before it went out" });
    expect(row("h2")).toMatchObject({ status: "held" });
    expect(JSON.parse(row("h2")!.card!)).toMatchObject({ title: "Two moved" });
    expect(publishes.filter((key) => key.startsWith("signals:s:"))).toEqual([]);
  });

  it("a close stops the card's own wake while it waits for quiet hours; the card was out at once", async () => {
    const { signals, dir, add, items, wakes, row } = stage({ quietHours: { start: "00:00", end: "23:59", timezone: "UTC" } });
    await signals.start();
    add(dir, { kind: "t.card", id: "m", summary: "Mail", data: { wake: true } });
    await until(() => items.has("signals:s:m"), 8000, "the card, in quiet hours");
    expect(row("signals-wake:m")).toMatchObject({ result: "wake", status: "held", owner: "thr_owner", note: "draft one" });
    add(dir, { kind: "t.update", id: "u", summary: "changes", data: { updates: [{ id: "m", close: "archived", note: "in Elsewhere" }] } });
    await until(() => row("u")?.status === "done", 8000, "update handled");
    expect(items.get("signals:s:m")).toMatchObject({ state: "done", closedAs: "archived" });
    expect(row("signals-wake:m")).toMatchObject({ status: "done", note: "Archived in Elsewhere before the wake went out" });
    await signals.releaseDue();
    expect(wakes).toEqual([]);
  });

  it("a woken owner gets the rule's note with each event", async () => {
    const { signals, dir, add, wakes } = stage();
    await signals.start();
    add(dir, { kind: "t.wake", id: "w1", summary: "Moved" });
    await until(() => wakes.length === 1, 8000, "woken");
    expect(wakes[0]).toContain(`"note": "moved: update your item"`);
  });
});
