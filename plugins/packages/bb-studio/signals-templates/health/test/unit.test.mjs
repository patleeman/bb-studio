// The outage step, the cursor and the rules, without running any check.
import assert from "node:assert/strict";
import { test } from "node:test";
import { auditProblems } from "../lib/checks/service-health.mjs";
import { usageProblems } from "../lib/checks/heartbeat.mjs";
import { CURSOR_MAX, cursorOf, decide, parseCursor, problemKey, track } from "../lib/health.mjs";

const MIN = 60_000;

test("one down event per outage, nothing while it lasts, one recovery that clears it", () => {
  const a = track({}, [{ text: "api answered 503" }], 1000);
  assert.deepEqual(a.events.map((e) => e.kind), ["health.down"]);
  const id = a.events[0].id;
  const b = track(a.next, [{ text: "api answered 503" }], 1000 + MIN);
  assert.deepEqual(b.events, []);
  const c = track(b.next, [], 1000 + 11 * MIN);
  assert.equal(c.events.length, 1);
  assert.equal(c.events[0].kind, "health.recovered");
  assert.equal(c.events[0].id, `${id}.ok`);
  assert.deepEqual(c.events[0].data.clears, [id]);
  assert.match(c.events[0].summary, /^Recovered after 11 min: api answered 503/);
  assert.deepEqual(c.next, {});
  // The next outage is a new episode with a new id.
  const d = track(c.next, [{ text: "api answered 503" }], 1000 + 20 * MIN);
  assert.notEqual(d.events[0].id, id);
});

test("numbers are masked in the key; an explicit key wins; worse past the factor is a new event", () => {
  assert.equal(problemKey({ text: "spend $5.04 today" }), problemKey({ text: "spend $5.30 today" }));
  assert.equal(problemKey({ key: "url:x", text: "a" }), problemKey({ key: "url:x", text: "b" }));
  const a = track({}, [{ text: "writer spend $5 today" }], 0, { worseFactor: 1.4 });
  const b = track(a.next, [{ text: "writer spend $6 today" }], MIN, { worseFactor: 1.4 });
  assert.deepEqual(b.events, []);
  const c = track(b.next, [{ text: "writer spend $7.50 today" }], 2 * MIN, { worseFactor: 1.4 });
  assert.deepEqual(c.events.map((e) => e.kind), ["health.worse"]);
  assert.equal(c.events[0].id, `${a.events[0].id}.w1`);
  const d = track(c.next, [], 3 * MIN, { worseFactor: 1.4 });
  assert.deepEqual(d.events[0].data.clears, [a.events[0].id, `${a.events[0].id}.w1`]);
});

test("the cursor round-trips and stays under its limit", () => {
  const problems = Array.from({ length: 200 }, (_, i) => ({ key: `k${i}`, text: `problem ${"x".repeat(200)} ${i}` }));
  const { next } = track({}, problems, 0);
  const cursor = cursorOf(next);
  assert.ok(cursor.length <= CURSOR_MAX);
  assert.ok(Object.keys(parseCursor(cursor)).length > 10);
  assert.deepEqual(parseCursor("not json"), {});
  const small = track({}, [{ text: "one" }], 5).next;
  assert.deepEqual(parseCursor(cursorOf(small)), small);
});

test("rules: wake by default, a card with Recheck when asked, recovery resolves the outage", () => {
  const down = { kind: "health.down", id: "k@1", at: 1, summary: "api answered 503", data: { key: "k", since: 1, runbook: "Check the logs." } };
  const worse = { kind: "health.worse", id: "k@1.w1", at: 2, summary: "Worse: api", data: { key: "k", since: 1 } };
  const ok = { kind: "health.recovered", id: "k@1.ok", at: 3, summary: "Recovered", data: { clears: ["k@1", "k@1.w1"] } };
  const input = { source: "t", config: { name: "Site" }, events: [down, worse, ok, { kind: "other", id: "x", summary: "?" }] };
  const woke = decide(input, { priority: "urgent" }).results;
  assert.deepEqual(woke[0], { id: "k@1", result: "wake", priority: "urgent", note: "Down" });
  assert.equal(woke[1].note, "Worse");
  assert.deepEqual(woke[2], { id: "k@1.ok", result: "digest", resolves: ["k@1", "k@1.w1"], note: "Recovered" });
  assert.equal(woke[3].result, "drop");
  const carded = decide(input, { onDown: "card", link: { label: "Open site", href: "https://example.com/" }, onRecovered: "wake" }).results;
  assert.equal(carded[0].result, "card");
  assert.equal(carded[0].card.title, "Site: api answered 503");
  assert.equal(carded[0].card.action, "recheck");
  assert.deepEqual(carded[0].card.primary, { id: "recheck", label: "Recheck" });
  assert.deepEqual(carded[0].card.link, { label: "Open site", href: "https://example.com/" });
  assert.match(carded[0].card.payload.markdown, /Check the logs\./);
  assert.equal(carded[2].result, "wake");
});

test("usage: a failed check and a low 5-hour window are problems", () => {
  assert.deepEqual(usageProblems("Go", "5-hour: 80% left\nWeekly: 50% left", 20), []);
  assert.deepEqual(usageProblems("Go", "5-hour: 12% left\nWeekly: 50% left", 20), ["Go 5-hour window: only 12% left"]);
  assert.match(usageProblems("Go", "error: 401\nbad key", 20)[0], /^Go usage check failed: error: 401 bad key/);
});

test("audit freshness: paused, missing, stale and fresh jobs", () => {
  const now = Date.parse("2026-01-02T12:00:00Z");
  const text = [
    "== PAUSED",
    "== fresh", JSON.stringify({ ok: true, finishedAt: "2026-01-02T11:00:00Z" }),
    "== stale", JSON.stringify({ ok: true, finishedAt: "2026-01-02T00:00:00Z" }), JSON.stringify({ ok: false }),
    "== failing", JSON.stringify({ ok: false }),
    "== empty",
  ].join("\n");
  assert.deepEqual(auditProblems("jobs", text, { fresh: 3, stale: 3, failing: 3, empty: 3 }, now), [
    "jobs: jobs are paused (the PAUSED file is set)",
    "jobs: stale last succeeded 12h ago (expected within 3h)",
    "jobs: failing has no recent success",
    "jobs: empty has no audit log",
  ]);
});
