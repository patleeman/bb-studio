import { beforeEach, describe, expect, it } from "vitest";
import { migratedSqlDb } from "../test/migrated-db";
import { TriggerEngine } from "../triggers/engine";
import { FEED_PUBLISHER_CAP, feedRpcContract, type FeedCallbackInput, type FeedPublishSpec } from "./contract";
import { FEED_ACTION_MARKER, FEED_FEEDBACK_MARKER, FEED_OFF_MARKER, FEED_SYSTEM, FEED_TRIGGER_OWNER, FeedError, FeedService } from "./service";
import { FeedStore } from "./store";
import { FeedValidationError, validatePublish } from "./validate";
import { EXAMPLES } from "./test/items";

const T0 = Date.UTC(2026, 11, 1, 15, 0);
const HOUR = 3_600_000;

const email = (overrides: Partial<FeedPublishSpec> = {}): FeedPublishSpec => ({
  key: "mail:1",
  kind: "email",
  title: "Reply to Dana about the venue",
  summary: "Dana asks whether Thursday still works; a reply is drafted.",
  reason: "You replied to her last 3 messages",
  payload: {
    from: { name: "Dana Example", address: "dana@example.com" },
    subject: "Venue for Thursday",
    received: T0 - HOUR,
    body: "Does Thursday still work for the venue walkthrough?",
    draft: { body: "Thursday works. See you at 10." },
  },
  primary: { id: "send", label: "Send" },
  secondary: [{ id: "open-mail", label: "Open in Mail", href: "https://mail.example.com/t/1" }],
  doneLabel: "Archive",
  ...overrides,
});

function setup() {
  const db = migratedSqlDb();
  const clock = { now: T0 };
  const now = () => clock.now;
  const engine = new TriggerEngine(db, { now });
  const store = new FeedStore(db, now);
  const sent: { threadId: string; text: string }[] = [];
  const calls: { pluginId: string; method: string; input: FeedCallbackInput }[] = [];
  const changes: { botId: string; itemIds: string[] }[] = [];
  let failSend: Error | null = null;
  const feed = new FeedService({
    store, triggers: engine, now,
    botForThread: (threadId) => (threadId.startsWith("thr_") ? "bot_main" : null),
    defaultBot: () => "bot_main",
    botExists: (botId) => botId === "bot_main",
    threadTitle: () => "Inbox sweep",
    pluginTitle: (id) => (id === "deliveries" ? "Deliveries" : id),
    sendToThread: async (threadId, text) => { if (failSend) throw failSend; sent.push({ threadId, text }); },
    callPlugin: async (pluginId, method, input) => { calls.push({ pluginId, method, input }); },
    changed: (botId, itemIds) => changes.push({ botId, itemIds }),
    startOfDay: () => T0 - 15 * HOUR,
  });
  return { db, clock, engine, store, feed, sent, calls, changes, failSend: (error: Error | null) => { failSend = error; } };
}

describe("validatePublish", () => {
  it("accepts a ready email", () => {
    expect(validatePublish(email(), T0).kind).toBe("email");
  });

  it("refuses a flag-only item", () => {
    const flag = email({ kind: "text", payload: { markdown: "Dana wrote." }, primary: { id: "open", label: "Open" }, secondary: [] });
    expect(() => validatePublish(flag, T0)).toThrow(/only flags the item/);
  });

  it("refuses a payload that doesn't match the kind", () => {
    const error = (() => { try { validatePublish(email({ payload: { subject: "Hi" } }), T0); } catch (caught) { return caught; } })();
    expect(error).toBeInstanceOf(FeedValidationError);
    expect((error as FeedValidationError).problems.join(" ")).toMatch(/payload\.from/);
  });

  it("refuses a send without a draft, a link as primary, and reserved ids", () => {
    const noDraft = email({ payload: { ...email().payload, draft: undefined } });
    expect(() => validatePublish(noDraft, T0)).toThrow(/draft\.body/);
    expect(() => validatePublish(email({ primary: { id: "go", label: "Go", href: "https://example.com" } }), T0)).toThrow(/not a link/);
    expect(() => validatePublish(email({ secondary: [{ id: "snooze", label: "Later" }] }), T0)).toThrow(/frame action/);
  });

  it("checks a decision's recommendation and past expiry", () => {
    const decision = email({
      kind: "decision", primary: { id: "answer", label: "Answer" }, secondary: [],
      payload: { question: "Which venue?", options: [{ id: "a", label: "Hall" }, { id: "b", label: "Loft" }], recommended: "c" },
    });
    expect(() => validatePublish(decision, T0)).toThrow(/recommended/);
    expect(() => validatePublish(email({ expiresAt: T0 - 1 }), T0)).toThrow(/past/);
  });

  it("accepts the shared example of every kind", () => {
    for (const [kind, example] of Object.entries(EXAMPLES)) expect(() => validatePublish({ key: "k", ...example }, T0), kind).not.toThrow();
  });

  it("accepts one example of every kind", () => {
    const examples: Partial<FeedPublishSpec>[] = [
      { kind: "event", primary: { id: "prep", label: "Open prep" }, payload: { title: "1:1", start: T0, end: T0 + HOUR, notes: "Ask about Q1" } },
      { kind: "invite", primary: { id: "accept", label: "Accept" }, payload: { title: "Design review", start: T0, end: T0 + HOUR, organizer: { name: "Sam" }, conflict: { title: "Gym", start: T0, end: T0 + HOUR } } },
      { kind: "task", primary: { id: "complete", label: "Complete" }, payload: { text: "Renew passport", due: T0 + 24 * HOUR } },
      { kind: "waiting", primary: { id: "nudge", label: "Send nudge" }, payload: { who: { name: "Ari" }, what: "The signed lease", since: T0 - 72 * HOUR, draft: { body: "Any news on the lease?" } } },
      { kind: "digest", primary: { id: "keep", label: "Keep all" }, payload: { entries: [{ id: "e1", text: "Archived 12 newsletters", undoable: true }] } },
      { kind: "github_pr", primary: { id: "reply", label: "Reply" }, payload: { repo: "acme/app", number: 482, title: "Move cache", comment: { author: "theo", body: "Why move it?" }, draft: { body: "To share it." } } },
      { kind: "diff", primary: { id: "apply", label: "Apply" }, payload: { target: { label: "Ticket 12" }, changes: [{ field: "Status", before: "Open", after: "Done" }] } },
      { kind: "suggested_schedule", primary: { id: "schedule", label: "Schedule it" }, payload: { pattern: "You ask for the metrics every Monday", schedule: "Mondays at 9:00", prompt: "Post the weekly metrics" } },
      { kind: "decision", primary: { id: "answer", label: "Answer" }, payload: { question: "Which?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] } },
      { kind: "text", primary: { id: "approve", label: "Approve" }, payload: { markdown: "Approve the refund of **$40**?" } },
      { kind: "custom", primary: { id: "redirect", label: "Leave with a neighbor" }, payload: { card: { type: "html", html: "<b>Arrives Thu</b>" } } },
    ];
    for (const example of examples) expect(() => validatePublish(email({ secondary: [], ...example }), T0), example.kind).not.toThrow();
  });
});

describe("FeedService", () => {
  let env: ReturnType<typeof setup>;
  beforeEach(() => { env = setup(); });

  it("publishes, dedupes by key and updates in place", async () => {
    const first = await env.feed.publishFromThread("thr_a", email());
    expect(first.status).toBe("created");
    const again = await env.feed.publishFromThread("thr_a", email({ title: "Reply to Dana (updated)" }));
    expect(again.status).toBe("updated");
    if (again.status !== "updated") throw new Error();
    expect(again.item.id).toBe(first.status === "created" ? first.item.id : "");
    expect(env.feed.overview().items.map((item) => item.title)).toEqual(["Reply to Dana (updated)"]);
    expect(env.changes.at(-1)).toEqual({ botId: "bot_main", itemIds: [again.item.id] });
  });

  it("caps open items per publisher", async () => {
    for (let n = 0; n < FEED_PUBLISHER_CAP; n++) expect((await env.feed.publishFromThread("thr_a", email({ key: `k${n}` }))).status).toBe("created");
    expect((await env.feed.publishFromThread("thr_a", email({ key: "one-more" }))).status).toBe("capped");
    // Another publisher has its own cap.
    expect((await env.feed.publishFromThread("thr_b", email({ key: "one-more" }))).status).toBe("created");
  });

  it("leaves an item the user closed closed", async () => {
    const { item } = await env.feed.publishFromThread("thr_a", email()) as { item: { id: string } };
    env.feed.done(item.id);
    expect((await env.feed.publishFromThread("thr_a", email())).status).toBe("closed");
  });

  it("routes an action to the publishing thread with the edits, then resolves", async () => {
    const { item } = await env.feed.publishFromThread("thr_a", email()) as { item: { id: string } };
    env.feed.edit(item.id, { "draft.body": "Thursday works." });
    const working = await env.feed.act(item.id, "send", { "draft.subject": "Re: Venue" });
    expect(working.working?.actionId).toBe("send");
    expect(env.sent).toHaveLength(1);
    const [marker, ...rest] = env.sent[0]!.text.split("\n");
    expect(env.sent[0]!.threadId).toBe("thr_a");
    expect(marker!.startsWith(FEED_ACTION_MARKER)).toBe(true);
    expect(JSON.parse(marker!.slice(FEED_ACTION_MARKER.length))).toMatchObject({
      itemId: item.id, actionId: "send", edits: { "draft.body": "Thursday works.", "draft.subject": "Re: Venue" },
    });
    expect(rest.join("\n")).toMatch(/feed_resolve/);
    const resolved = env.feed.resolveFromThread("thr_a", { id: item.id }, true, null);
    expect(resolved.state).toBe("done");
    expect(resolved.working).toBeNull();
    expect(env.feed.overview().doneToday).toBe(1);
  });

  it("only lets a thread resolve its own items", async () => {
    const { item } = await env.feed.publishFromThread("thr_a", email()) as { item: { id: string } };
    expect(() => env.feed.resolveFromThread("thr_b", { id: item.id }, true, null)).toThrow(FeedError);
  });

  it("keeps a failed action open with the reason", async () => {
    const { item } = await env.feed.publishFromThread("thr_a", email()) as { item: { id: string } };
    await env.feed.act(item.id, "send");
    const failed = env.feed.resolveFromThread("thr_a", { key: "mail:1" }, false, "Mail refused the address");
    expect(failed.state).toBe("new");
    expect(failed.outcome).toMatchObject({ ok: false, note: "Mail refused the address" });
  });

  it("fails the item when the publisher can't be reached", async () => {
    const { item } = await env.feed.publishFromThread("thr_a", email()) as { item: { id: string } };
    env.failSend(new Error("thread archived"));
    const result = await env.feed.act(item.id, "send");
    expect(result.working).toBeNull();
    expect(result.outcome?.note).toMatch(/thread archived/);
  });

  it("refuses link actions and unknown actions", async () => {
    const { item } = await env.feed.publishFromThread("thr_a", email()) as { item: { id: string } };
    await expect(env.feed.act(item.id, "open-mail")).rejects.toThrow(/link/);
    await expect(env.feed.act(item.id, "nope")).rejects.toThrow(/no action/);
  });

  it("routes a plugin publisher's action to its callback", async () => {
    const custom = email({ key: "delivery:1", kind: "custom", primary: { id: "redirect", label: "Leave with a neighbor" }, secondary: [], payload: { card: { type: "html", html: "<p>Thu</p>" } } });
    const published = await env.feed.publishFromPlugin("deliveries", custom, "deliveries.feed.act");
    expect(published.status).toBe("created");
    if (published.status !== "created") throw new Error();
    expect(published.item.publisher).toEqual({ type: "plugin", id: "deliveries", title: "Deliveries" });
    await env.feed.act(published.item.id, "redirect");
    expect(env.calls).toEqual([{ pluginId: "deliveries", method: "deliveries.feed.act", input: { itemId: published.item.id, key: "delivery:1", actionId: "redirect", edits: {} } }]);
    expect(env.feed.resolveFromPlugin("deliveries", "delivery:1", true, null)?.state).toBe("done");
  });

  it("snoozes until the trigger fires, and Undo reopens", async () => {
    const { item } = await env.feed.publishFromThread("thr_a", email()) as { item: { id: string } };
    env.feed.snooze(item.id, T0 + 2 * HOUR);
    expect(env.engine.get(FEED_TRIGGER_OWNER, item.id)?.nextAt).toBe(T0 + 2 * HOUR);
    expect(env.feed.overview().items).toHaveLength(0);
    expect(env.feed.overview().snoozed.map((entry) => entry.id)).toEqual([item.id]);
    env.clock.now = T0 + HOUR;
    await env.engine.tick();
    expect(env.store.get(item.id)?.state).toBe("snoozed");
    env.clock.now = T0 + 2 * HOUR + 1;
    await env.engine.tick();
    expect(env.store.get(item.id)?.state).toBe("new");
    expect(env.store.get(item.id)?.snoozeUntil).toBeNull();

    env.feed.snooze(item.id, T0 + 5 * HOUR);
    env.feed.reopen(item.id);
    expect(env.store.get(item.id)?.state).toBe("new");
    expect(env.engine.get(FEED_TRIGGER_OWNER, item.id)).toBeNull();
  });

  it("refuses a snooze in the past", async () => {
    const { item } = await env.feed.publishFromThread("thr_a", email()) as { item: { id: string } };
    expect(() => env.feed.snooze(item.id, T0 - 1)).toThrow(/future/);
  });

  it("expires items past their time", async () => {
    const { item } = await env.feed.publishFromThread("thr_a", email({ expiresAt: T0 + HOUR })) as { item: { id: string } };
    env.clock.now = T0 + HOUR;
    expect(env.feed.overview().items).toHaveLength(0);
    expect(env.store.get(item.id)?.state).toBe("expired");
    // An expired key opens again when published again.
    expect((await env.feed.publishFromThread("thr_a", email({ expiresAt: T0 + 3 * HOUR }))).status).toBe("reopened");
  });

  it("puts a publisher on probation after 3 👎 in a row; a 👍 brings it back", async () => {
    const ids: string[] = [];
    for (let n = 0; n < 4; n++) ids.push(((await env.feed.publishFromThread("thr_a", email({ key: `k${n}` }))) as { item: { id: string } }).item.id);
    await env.feed.publishFromThread("thr_b", email({ key: "other" }));
    expect((await env.feed.feedback(ids[0]!, "down", "kind")).probation).toBe(false);
    expect((await env.feed.feedback(ids[1]!, "down")).probation).toBe(false);
    expect((await env.feed.feedback(ids[2]!, "down")).probation).toBe(true);
    const held = env.feed.overview();
    expect(held.items.map((item) => item.key)).toEqual(["other"]);
    expect(held.held).toHaveLength(1);
    expect(held.held[0]!.publisher.id).toBe("thr_a");
    expect(held.held[0]!.items).toHaveLength(4);
    expect((await env.feed.feedback(ids[3]!, "up")).probation).toBe(false);
    expect(env.feed.overview().held).toHaveLength(0);
  });

  it("two acted-on items in a row end probation; Done without acting is no signal", async () => {
    const ids: string[] = [];
    for (let n = 0; n < 5; n++) ids.push(((await env.feed.publishFromThread("thr_a", email({ key: `k${n}` }))) as { item: { id: string } }).item.id);
    for (const id of ids.slice(0, 3)) env.feed.feedback(id, "down");
    env.feed.done(ids[0]!);
    expect(env.store.onProbation("bot_main", { type: "thread", id: "thr_a" })).toBe(true);
    await env.feed.act(ids[3]!, "send");
    expect(env.store.onProbation("bot_main", { type: "thread", id: "thr_a" })).toBe(true);
    await env.feed.act(ids[4]!, "send");
    expect(env.store.onProbation("bot_main", { type: "thread", id: "thr_a" })).toBe(false);
  });

  it("an action between 👎 breaks the streak", async () => {
    const ids: string[] = [];
    for (let n = 0; n < 4; n++) ids.push(((await env.feed.publishFromThread("thr_a", email({ key: `k${n}` }))) as { item: { id: string } }).item.id);
    env.feed.feedback(ids[0]!, "down");
    env.feed.feedback(ids[1]!, "down");
    await env.feed.act(ids[2]!, "send");
    expect((await env.feed.feedback(ids[3]!, "down")).probation).toBe(false);
  });

  it("orders high priority first, then newest", async () => {
    await env.feed.publishFromThread("thr_a", email({ key: "old" }));
    env.clock.now += 1000;
    await env.feed.publishFromThread("thr_a", email({ key: "new" }));
    await env.feed.publishFromThread("thr_a", email({ key: "urgent", priority: "high" }));
    expect(env.feed.overview().items.map((item) => item.key)).toEqual(["urgent", "new", "old"]);
  });
});

describe("feed contract", () => {
  it("names every RPC the plan lists", () => {
    expect(Object.keys(feedRpcContract).sort()).toEqual([
      "feed.act", "feed.dismiss", "feed.done", "feed.edit", "feed.feedback", "feed.item.get",
      "feed.overview", "feed.publish", "feed.reopen", "feed.resolve", "feed.snooze",
    ]);
  });
});

describe("the studio skill's feed section", () => {
  it("has examples the feed accepts", async () => {
    const { readFileSync } = await import("node:fs");
    const skill = readFileSync(new URL("../../skills/studio/SKILL.md", import.meta.url), "utf8");
    const section = skill.slice(skill.indexOf("## Publishing to the feed"), skill.indexOf("## Conversations and workers"));
    const examples = [...section.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => JSON.parse(match[1]!));
    expect(examples.length).toBeGreaterThanOrEqual(4);
    for (const example of examples) expect(() => validatePublish(example, 1_700_000_000_000), example.key).not.toThrow();
    expect(section).toContain("[bb feed action]");
    for (const kind of Object.keys(EXAMPLES)) expect(section).toContain(`| \`${kind}\` |`);
  });
});

describe("feed tools in sessions", () => {
  it("loads feed_publish, feed_update and feed_resolve for Main, conversations, workers and runners", async () => {
    const { scopeTools } = await import("../tool-scope");
    const full = ["pages_read", "feed_publish", "feed_update", "feed_resolve", "design_rename"];
    for (const kind of ["main", "conversation", "worker", "runner"] as const) {
      const scope = scopeTools({ kind, full, providerId: "codex", lean: false, deferSupported: true });
      expect(scope.loaded, kind).toEqual(expect.arrayContaining(["feed_publish", "feed_update", "feed_resolve"]));
    }
    expect(scopeTools({ kind: "classifier", full, providerId: "codex", lean: false, deferSupported: true }).loaded).toEqual([]);
  });
});

describe("👎 goes back to the publisher", () => {
  it("tells the thread once, with the reason and probation", async () => {
    const env = setup();
    const ids: string[] = [];
    for (let n = 0; n < 4; n++) ids.push(((await env.feed.publishFromThread("thr_a", email({ key: `k${n}` }))) as { item: { id: string } }).item.id);
    await env.feed.feedback(ids[0]!, "down", "draft", "Too formal");
    expect(env.sent).toHaveLength(1);
    const [line, text] = env.sent[0]!.text.split("\n");
    expect(env.sent[0]!.threadId).toBe("thr_a");
    expect(line!.startsWith(FEED_FEEDBACK_MARKER)).toBe(true);
    expect(JSON.parse(line!.slice(FEED_FEEDBACK_MARKER.length))).toMatchObject({ itemId: ids[0], value: "down", reason: "draft", note: "Too formal" });
    expect(text).toContain("wrong draft: Too formal");
    // The same 👎 again, a 👍, or clearing it sends nothing.
    await env.feed.feedback(ids[0]!, "down", "draft");
    await env.feed.feedback(ids[1]!, "up");
    await env.feed.feedback(ids[1]!, null);
    expect(env.sent).toHaveLength(1);
    // The 👍 broke the streak: three more 👎 put it on probation, and the third message says so.
    await env.feed.feedback(ids[1]!, "down");
    await env.feed.feedback(ids[2]!, "down", "often");
    expect(env.sent.at(-1)!.text).not.toContain("You're on probation");
    await env.feed.feedback(ids[3]!, "down");
    expect(env.sent.at(-1)!.text).toContain("You're on probation");
  });

  it("calls a plugin publisher's callback with the feedback", async () => {
    const env = setup();
    const custom = email({ key: "delivery:1", kind: "custom", primary: { id: "redirect", label: "Leave with a neighbor" }, secondary: [], payload: { card: { type: "html", html: "<p>Thu</p>" } } });
    const { item } = await env.feed.publishFromPlugin("deliveries", custom, "deliveries.feed.act") as { item: { id: string } };
    await env.feed.feedback(item.id, "down", "time");
    expect(env.calls).toEqual([{ pluginId: "deliveries", method: "deliveries.feed.act", input: { itemId: item.id, key: "delivery:1", actionId: "feedback", edits: {}, feedback: { value: "down", reason: "time", note: null, probation: false } } }]);
  });

  it("keeps the 👎 when the publisher can't be told", async () => {
    const env = setup();
    const { item } = await env.feed.publishFromThread("thr_a", email()) as { item: { id: string } };
    env.failSend(new Error("thread archived"));
    expect((await env.feed.feedback(item.id, "down")).item.feedback).toBe("down");
  });
});

describe("after a week on probation", () => {
  const DAY = 86_400_000;
  async function onProbation() {
    const env = setup();
    const ids: string[] = [];
    for (let n = 0; n < 4; n++) ids.push(((await env.feed.publishFromThread("thr_a", email({ key: `k${n}` }))) as { item: { id: string } }).item.id);
    for (const id of ids.slice(0, 3)) await env.feed.feedback(id, "down");
    return { env, ids };
  }
  const question = (env: ReturnType<typeof setup>) => env.feed.overview().items.find((item) => item.publisher.id === FEED_SYSTEM.id);

  it("asks once, with Keep and Turn off", async () => {
    const { env } = await onProbation();
    env.clock.now += 6 * DAY;
    env.feed.sweep();
    expect(question(env)).toBeUndefined();
    env.clock.now += DAY;
    env.feed.sweep();
    const asked = question(env)!;
    expect(asked).toMatchObject({ kind: "decision", key: "probation:thread:thr_a", title: "Turn off Inbox sweep?" });
    expect((asked.payload as { options: { id: string }[] }).options.map((option) => option.id)).toEqual(["keep", "off"]);
    await env.feed.act(asked.id, "answer", { choice: "keep" });
    expect(env.store.get(asked.id)?.state).toBe("done");
    env.clock.now += 30 * DAY;
    env.feed.sweep();
    expect(question(env)).toBeUndefined();
    expect(env.store.isOff("bot_main", { type: "thread", id: "thr_a" })).toBe(false);
  });

  it("Turn off dismisses its items, tells it, and refuses its publishes", async () => {
    const { env, ids } = await onProbation();
    env.clock.now += 8 * DAY;
    env.feed.sweep();
    const sentBefore = env.sent.length;
    await env.feed.act(question(env)!.id, "answer", { choice: "off" });
    expect(env.store.get(ids[3]!)?.state).toBe("dismissed");
    expect(env.feed.overview().held).toHaveLength(0);
    expect(env.sent.slice(sentBefore).map((message) => message.text)).toEqual([expect.stringContaining(FEED_OFF_MARKER)]);
    await expect(env.feed.publishFromThread("thr_a", email({ key: "new" }))).rejects.toThrow(/turned off/);
    expect((await env.feed.publishFromThread("thr_b", email({ key: "new" }))).status).toBe("created");
  });
});
