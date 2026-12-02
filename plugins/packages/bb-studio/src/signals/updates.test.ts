// A rule's `updates`: changes to the open cards of earlier events of the same source (a mail
// archived elsewhere, a meeting moved), and cards.json, the list of those cards the source reads.
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FeedItem } from "../feed/contract";
import { migratedSqlDb } from "../test/migrated-db";
import { SignalsService, type SignalsFeed } from "./service";
import { READ_STDIN, scratchRoot, source, until } from "./test/fixtures";

const services: SignalsService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map((s) => s.dispose())); });

// A poll source printing events.jsonl after the cursor. Rules: t.card is a card; t.wake wakes with a
// note; t.update drops and passes data.updates through.
const SOURCE = `import { readFileSync } from "node:fs";
const lines = readFileSync("events.jsonl", "utf8").split("\\n").filter((l) => l.trim());
const from = Number(process.env.SIGNALS_CURSOR || 0) || 0;
for (const line of lines.slice(from)) process.stdout.write(line + "\\n");
process.stdout.write(JSON.stringify({ cursor: String(lines.length) }) + "\\n");`;
const RULES = `${READ_STDIN}
const { events } = await readInput();
const card = (e) => ({ kind: "event", title: e.summary, summary: e.summary, payload: { title: e.summary, start: e.data?.start ?? 1, end: e.data?.end ?? 2 }, primary: { id: "seen", label: "Seen" } });
process.stdout.write(JSON.stringify({ results: events.map((e) =>
  e.kind === "t.card" ? { id: e.id, result: "card", priority: e.data?.priority ?? "normal", card: card(e) }
  : e.kind === "t.wake" ? { id: e.id, result: "wake", priority: "urgent", note: "moved: update your item" }
  : { id: e.id, result: "drop", updates: (e.data?.updates ?? []).map((u) => u.card ? { ...u, card: card({ summary: u.card, data: u.data }) } : u) }) }));`;

interface FakeItem { key: string; state: string; unread: boolean; working: { actionId: string; at: number } | null; title: string; payload: Record<string, unknown>; closedAs: string | null; note: string | null }

function stage(config: Record<string, unknown> = {}) {
  const root = scratchRoot();
  const dir = source(root, "s", { mode: "poll", command: ["source"], rules: "rules", owner: "thr_owner", interval: 30, ...config }, { source: SOURCE, rules: RULES });
  // A second source, to check one source's updates never reach another's cards.
  const other = source(root, "o", { mode: "poll", command: ["source"], rules: "rules", interval: 30 }, { source: SOURCE, rules: RULES });
  for (const d of [dir, other]) writeFileSync(join(d, "events.jsonl"), "");
  const add = (d: string, ...events: Record<string, unknown>[]) => { for (const e of events) appendFileSync(join(d, "events.jsonl"), JSON.stringify({ at: 1, ...e }) + "\n"); };
  const items = new Map<string, FakeItem>();
  const handled: { id: string; text: string; who?: string }[] = [];
  const publishes: string[] = [];
  const wakes: string[] = [];
  const feed: SignalsFeed = {
    handled: async (entries) => { handled.push(...entries); },
    filters: () => [],
    publish: async (spec) => {
      const key = String(spec.key);
      publishes.push(key);
      const before = items.get(key);
      if (before && before.state !== "new" && before.state !== "snoozed") return { status: "closed" };
      items.set(key, { key, state: before?.state ?? "new", unread: true, working: before?.working ?? null, title: String(spec.title), payload: spec.payload as Record<string, unknown>, closedAs: null, note: null });
      return { status: before ? "updated" : "created" };
    },
    resolve: (key, ok, note, _bot, keepOpen, outcome) => {
      const item = items.get(key);
      if (item && ok && !keepOpen) Object.assign(item, { state: "done", closedAs: outcome ?? "done", note, working: null });
    },
    read: (key) => { const item = items.get(key); if (item) item.unread = false; },
    item: (key) => (items.get(key) as unknown as FeedItem | undefined) ?? null,
  };
  const signals = new SignalsService({
    db: migratedSqlDb(), root, feed,
    wake: async (_owner, text) => { wakes.push(text); },
    defaultBot: () => "bot_main", changed: () => {}, warn: () => {},
    timing: { batchMs: 20, wakeBatchMs: 50, healthMs: 3_600_000, backoffBaseMs: 50, backoffMaxMs: 200, pollMs: 60 },
  });
  services.push(signals);
  const cardsJson = () => JSON.parse(readFileSync(join(dir, "cards.json"), "utf8")) as { v: number; cards: Record<string, unknown>[] };
  return { signals, dir, other, add, items, handled, publishes, wakes, cardsJson, row: (id: string) => signals.store.get("s", id) };
}

describe("rule updates to earlier cards", () => {
  it("closes an open card with the outcome and note, adds a Handled row, marks one read, republishes one, and cards.json follows", async () => {
    const { signals, dir, add, items, handled, cardsJson, row } = stage();
    await signals.start();
    add(dir, { kind: "t.card", id: "a", summary: "Alpha", data: { secret: 1 } }, { kind: "t.card", id: "b", summary: "Beta" }, { kind: "t.card", id: "c", summary: "Gamma" });
    await until(() => items.size === 3, 8000, "three cards");
    await until(() => cardsJson().cards.length === 3, 8000, "cards.json lists them");
    expect(cardsJson().cards.find((c) => c.id === "a")).toMatchObject({ kind: "t.card", key: "signals:s:a", state: "open", unread: true, working: false, title: "Alpha", data: { secret: 1 } });
    expect(statSync(join(dir, "cards.json")).mode & 0o777).toBe(0o600);

    add(dir, { kind: "t.update", id: "u1", summary: "changes", data: { updates: [
      { id: "a", close: "archived", note: "in Elsewhere" },
      { id: "b", read: true },
      { id: "c", card: "Gamma moved", data: { start: 10, end: 20 } },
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

  it("a card held for quiet hours is ended before it goes out, or waits with its new template", async () => {
    const { signals, dir, add, publishes, row } = stage({ quietHours: { start: "00:00", end: "23:59", timezone: "UTC" } });
    await signals.start();
    add(dir, { kind: "t.card", id: "h1", summary: "One" }, { kind: "t.card", id: "h2", summary: "Two" });
    await until(() => row("h2")?.status === "held", 8000, "held");
    add(dir, { kind: "t.update", id: "u", summary: "changes", data: { updates: [{ id: "h1", close: "cancelled", note: "in Elsewhere" }, { id: "h2", card: "Two moved" }] } });
    await until(() => row("u")?.status === "done", 8000, "handled");
    expect(row("h1")).toMatchObject({ status: "done", note: "Cancelled in Elsewhere before it went out" });
    expect(row("h2")).toMatchObject({ status: "held" });
    expect(JSON.parse(row("h2")!.card!)).toMatchObject({ title: "Two moved" });
    expect(publishes.filter((key) => key.startsWith("signals:s:"))).toEqual([]);
  });

  it("a woken owner gets the rule's note with each event", async () => {
    const { signals, dir, add, wakes } = stage();
    await signals.start();
    add(dir, { kind: "t.wake", id: "w1", summary: "Moved" });
    await until(() => wakes.length === 1, 8000, "woken");
    expect(wakes[0]).toContain(`"note": "moved: update your item"`);
  });
});
