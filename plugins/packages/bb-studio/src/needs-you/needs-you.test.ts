import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { Bots } from "../bot/bot";
import { BotThreads, type BotThreadRecord, type ThreadFacts } from "../bot/threads";
import { EXAMPLES } from "../feed/test/items";
import { MIGRATIONS } from "../migrations";
import { setupFeed } from "../server/feed-wiring";
import { migratedSqlDb } from "../test/migrated-db";
import { TriggerEngine } from "../triggers/engine";
import type { Interaction } from "../worker-approvals";
import { readAsks, type AreaAsk, type AskRead, type AskSources, type NeedsYouMark } from "./asks";
import { askKey, NEEDS_YOU_CALLBACK, NEEDS_YOU_PUBLISHER, NeedsYouFeed, type NeedsYouAsk } from "./publisher";
import { linkedThread, NeedsYouPushes } from "./push";
import { MainPushes, turnRequest } from "../main-push";

const hosts: { harness: { lifecycle: { dispose(): Promise<void> } } }[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });

type Notify = { kind: string; threadId: string; conversationId: string; botId: string; feedItemId: string; title: string; body: string; projectId: string; coalesceKey: string; quietsReply: boolean };

/** The real feed (store and service) on a fake host, the Needs you publisher on it, and the phone as the mobile plugin's notify. */
function setup() {
  const notified: Notify[] = [];
  const order: string[] = [];
  const told: { threadId: string; text: string }[] = [];
  const logs: string[] = [];
  const sends: Record<string, unknown>[] = [];
  const host = createFakePluginHost({
    pluginId: "studio",
    sdk: {
      plugins: {
        list: async () => ({ plugins: [] }),
        callRpc: async ({ pluginId, method, input }: { pluginId: string; method: string; input: Notify }) => {
          if (pluginId === "mobile" && method === "notify") { order.push(`notify:${input.conversationId}`); notified.push(input); }
          return { ok: true, sent: 1 };
        },
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) => ({ id: threadId, title: "A thread", projectId: "proj_1" }),
        // BB answers a send with the sequence of the request it made of it.
        send: async (input: Record<string, unknown>) => { sends.push(input); return { ok: true, delivery: "sent", messageSequence: 100 + sends.length }; },
      },
    },
  } as never);
  hosts.push(host);
  const db = migratedSqlDb();
  const bots = { list: () => [{ id: "bot_a", threadId: "thr_main" }], forThread: (id: string) => (id === "thr_main" ? { id: "bot_a" } : null), stored: (id?: string) => (!id || id === "bot_a" ? { id: "bot_a", threadId: "thr_main" } : null) } as unknown as Bots;
  const store = { get: (id: string) => (id.startsWith("thr_") ? { botId: "bot_a", kind: "conversation" } : null) } as unknown as BotThreads;
  const { feed, registerLocalPublisher } = setupFeed({ bb: host.bb, db, triggers: new TriggerEngine(db), getBots: () => bots, getThreadStore: () => store, runnerBot: () => null, sideThreadBot: () => null });
  const pushes = new NeedsYouPushes({
    projectOf: async () => "proj_1",
    notify: async (input) => { await host.bb.sdk.plugins.callRpc({ pluginId: "mobile", method: "notify", input } as never); },
    pushing: (conversationId) => order.push(`pushing:${conversationId}`),
    needsYouCount: () => feed.needsYouTotal(),
    defaultProjectId: "proj_personal",
  });
  const ref = { type: "plugin" as const, id: NEEDS_YOU_PUBLISHER };

  let asks: NeedsYouAsk[] | null = [];
  // Which threads the read could check (null: every thread asked about), and keys kept as still pending.
  let checkedOnly: string[] | null = null;
  let keep: string[] = [];
  let seeded = true;
  const cleared: { threadId: string; source: string; at: number }[] = [];
  const openThreads: string[][] = [];
  const needsYou = new NeedsYouFeed({
    asks: async (open) => {
      openThreads.push(open.map((each) => each.threadId));
      if (!asks) return null;
      const checked = new Set(checkedOnly ?? [...open.map((each) => each.threadId), ...asks.map((ask) => ask.threadId)]);
      return { asks, checked, keep: new Set(keep) };
    },
    publish: async (spec, botId) => {
      const target = botId ?? "bot_a";
      if (feed.store.isOff(target, ref)) return { status: "off" };
      return await feed.publishFromStudio(NEEDS_YOU_PUBLISHER, spec, NEEDS_YOU_CALLBACK, target, null);
    },
    push: (item, conversationId, quietsReply) => pushes.push(item, conversationId, quietsReply),
    open: () => feed.store.openOf(ref),
    resolve: (item, ok, note) => { feed.resolveFromPlugin(NEEDS_YOU_PUBLISHER, item.key, ok, note, item.botId); },
    clearFlag: (threadId, source, at) => { cleared.push({ threadId, source, at }); },
    tell: async (threadId, text) => { told.push({ threadId, text }); },
    seeded: async () => seeded,
    markSeeded: async () => { seeded = true; },
    log: (message) => logs.push(message),
  });
  registerLocalPublisher(NEEDS_YOU_PUBLISHER, { title: "Needs you", callback: async (method, input) => { if (method === NEEDS_YOU_CALLBACK) await needsYou.act(input, feed.store.get(input.itemId)); } });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const check = async () => { await needsYou.check(); await settle(); };
  return {
    feed, needsYou, notified, order, told, cleared, logs, check, settle, db, openThreads, sends,
    setChecked: (threads: string[] | null) => { checkedOnly = threads; },
    setKeep: (keys: string[]) => { keep = keys; },
    open: () => feed.store.openOf(ref),
    setAsks: (next: NeedsYouAsk[] | null) => { asks = next; },
    unseeded: () => { seeded = false; },
    isSeeded: () => seeded,
  };
}

const flag = (over: Partial<Extract<NeedsYouAsk, { kind: "flag" }>> = {}): NeedsYouAsk => ({
  kind: "flag", botId: "bot_a", threadId: "thr_conv", source: "bot", conversation: "Trip planning", reason: "Pick a hotel: A or B?", at: 1_000, pushTo: "thr_conv", ...over,
});
const area: NeedsYouAsk = { kind: "area", botId: "bot_a", threadId: "thr_lead", area: "Home", item: "Sign the lease", ref: "area_1:sign the lease", at: 3_000, pushTo: "thr_main" };

// What readAsks sees: Bot bot_a, Main thr_main (hidden), a visible conversation thr_conv, workers of it,
// and threads the Bot owns that aren't listed (a runner), known to BB only.
type Thread = { rec: Partial<BotThreadRecord> & { threadId: string }; fact?: Partial<ThreadFacts>; pending?: Interaction[] };
type Unlisted = { threadId: string; fact?: Partial<ThreadFacts>; pending?: Interaction[] };
const question = (id: string, text: string): Interaction => ({ id, status: "pending", payload: { kind: "question", questions: [{ question: text }] } } as unknown as Interaction);
const approval = (id: string): Interaction => ({ id, status: "pending", payload: { kind: "approval", subject: { kind: "command", command: "git push origin main" }, availableDecisions: ["allow_once", "deny"] } } as unknown as Interaction);

function sources(threads: Thread[], over: Partial<AskSources> & { mutedIds?: string[]; areas?: AreaAsk[] | null; markRows?: NeedsYouMark[]; unlisted?: Unlisted[] } = {}): AskSources {
  const recs = threads.map(({ rec }) => ({ botId: "bot_a", kind: "conversation", isMain: false, title: null, archivedAt: null, ownerConversationId: null, needsYou: null, ...rec }) as BotThreadRecord);
  const known = [...threads.map(({ rec, fact, pending }) => ({ threadId: rec.threadId, fact, pending })), ...(over.unlisted ?? [])];
  return {
    bots: () => [{ id: "bot_a", mainThreadId: "thr_main" }],
    threadsOf: () => recs,
    record: (id) => recs.find((rec) => rec.threadId === id) ?? null,
    marks: () => over.markRows ?? [],
    facts: async (ids) => new Map(known.filter((each) => ids.includes(each.threadId)).map(({ threadId, fact }) => [threadId, { id: threadId, visibility: "visible", hasPendingInteraction: false, ...fact } as ThreadFacts])),
    pending: async (id) => known.find((each) => each.threadId === id)?.pending ?? [],
    muted: async (id) => (over.mutedIds ?? []).includes(id),
    areaAsks: () => ("areas" in over ? over.areas! : []),
    botOf: () => "bot_a",
    ...over,
  };
}
const pushTargets = (read: AskRead | null) => Object.fromEntries(read!.asks.filter((ask) => ask.kind === "ask").map((ask) => [(ask as { interactionId: string }).interactionId, ask.pushTo]));

describe("BB's questions and approvals are asks of their own", () => {
  const MAIN = { rec: { threadId: "thr_main", isMain: true }, fact: { visibility: "hidden" } };
  const CONV = { rec: { threadId: "thr_conv", title: "Trip" }, fact: { visibility: "visible" } };

  it("pushes Main's own question and a hidden worker's, about their conversation; not a visible thread's ask or a worker's approval", async () => {
    const read = await readAsks(sources([
      { ...MAIN, fact: { visibility: "hidden", hasPendingInteraction: true }, pending: [question("int_main", "Which vault?"), approval("int_main_ok")] },
      { ...CONV, fact: { visibility: "visible", hasPendingInteraction: true }, pending: [question("int_conv", "Book it?")] },
      { rec: { threadId: "thr_hidden_w", kind: "worker", title: "Deploy", ownerConversationId: "thr_conv" }, fact: { visibility: "hidden", hasPendingInteraction: true }, pending: [question("int_w", "Staging or prod?"), approval("int_w_ok")] },
      { rec: { threadId: "thr_shown_w", kind: "worker", title: "Docs", ownerConversationId: "thr_conv" }, fact: { visibility: "visible", hasPendingInteraction: true }, pending: [question("int_v", "Keep the old page?")] },
    ]));
    expect(pushTargets(read)).toEqual({ int_main: "thr_main", int_main_ok: "thr_main", int_conv: null, int_w: "thr_conv", int_w_ok: null, int_v: null });
    expect(read!.asks.find((ask) => ask.kind === "ask" && ask.interactionId === "int_w")).toMatchObject({ title: "Deploy", threadId: "thr_hidden_w", label: "Deploy: Staging or prod?" });
  });

  it("pushes a hidden runner's approval (a thread the Bot owns that isn't listed), raised on Main, once", async () => {
    const read = await readAsks(sources([MAIN], {
      markRows: [{ threadId: "thr_main", source: "thr_runner", reason: "Approve: git push origin main", at: 5 }],
      unlisted: [{ threadId: "thr_runner", fact: { visibility: "hidden", hasPendingInteraction: true, title: "Backup · Runner" }, pending: [approval("int_r")] }],
    }));
    expect(read!.asks).toMatchObject([{ kind: "ask", threadId: "thr_runner", interactionId: "int_r", title: "Backup · Runner", pushTo: "thr_main" }]);
    const t = setup();
    t.setAsks(read!.asks);
    await t.check();
    await t.check();
    expect([t.open().length, t.notified.length]).toEqual([1, 1]);
    // The badge is the Needs-you count across the Bots, the new item counted.
    expect(t.notified[0]).toMatchObject({ conversationId: "thr_main", coalesceKey: `needs-you:${t.open()[0]!.id}`, quietsReply: false, badge: 1 });
  });

  it("pushes a hidden worker's question about Main when its conversation is gone, and nothing when the thread is muted", async () => {
    const worker = { rec: { threadId: "thr_w", kind: "worker" as const, ownerConversationId: "thr_gone" }, fact: { visibility: "hidden", hasPendingInteraction: true }, pending: [question("int_1", "Go?")] };
    expect(pushTargets(await readAsks(sources([MAIN, worker])))).toEqual({ int_1: "thr_main" });
    expect(pushTargets(await readAsks(sources([MAIN, worker], { mutedIds: ["thr_w"] })))).toEqual({ int_1: null });
  });

  it("lists a mark a listed worker raised once, as the worker's ask; the agent's mark pushes, the user's own doesn't", async () => {
    const read = await readAsks(sources([
      CONV, { rec: { threadId: "thr_b" } }, { rec: { threadId: "thr_c" } },
      { rec: { threadId: "thr_w", kind: "worker", ownerConversationId: "thr_conv" }, fact: { visibility: "visible" } },
    ], { markRows: [
      { threadId: "thr_conv", source: "thr_w", reason: "Deploy is waiting on an answer", at: 5 },
      { threadId: "thr_b", source: "bot", reason: "Pick a hotel", at: 6 },
      { threadId: "thr_c", source: "user", reason: "Look later", at: 7 },
    ] }));
    expect(read!.asks.map((ask) => [ask.kind, ask.threadId, ask.pushTo])).toEqual([["flag", "thr_b", "thr_b"], ["flag", "thr_c", null]]);
  });
});

describe("blocker 4: a failed read is unknown", () => {
  const MAIN = { rec: { threadId: "thr_main", isMain: true }, fact: { visibility: "hidden", hasPendingInteraction: true }, pending: [question("int_1", "Go?")] };

  it("is null when BB's facts or a thread's interactions can't be read", async () => {
    expect(await readAsks(sources([MAIN], { facts: async () => { throw new Error("offline"); } }))).toBeNull();
    expect(await readAsks(sources([MAIN], { pending: async () => { throw new Error("offline"); } }))).toBeNull();
  });

  it("reads the thread of an open ask item too: still pending keeps it, gone from BB or answered checks it", async () => {
    const pending = await readAsks(sources([], { unlisted: [{ threadId: "thr_r", fact: { hasPendingInteraction: true }, pending: [question("int_9", "Go?")] }] }), [{ threadId: "thr_r", botId: "bot_a" }]);
    expect([...pending!.keep, ...pending!.checked]).toEqual(["ask:thr_r:int_9", "thr_r"]);
    expect(pending!.asks).toEqual([]);
    const gone = await readAsks(sources([]), [{ threadId: "thr_r", botId: "bot_a" }]);
    expect([[...gone!.keep], [...gone!.checked]]).toEqual([[], ["thr_r"]]);
  });

  it("closes an ask item only once its thread was read and the interaction is gone", async () => {
    const t = setup();
    const ask: NeedsYouAsk = { kind: "ask", botId: "bot_a", threadId: "thr_r", interactionId: "int_9", title: "Runner", label: "Go?", pushTo: "thr_main" };
    t.setAsks([ask]);
    await t.check();
    // Not read this time (nothing names it, its read didn't happen): it stays.
    t.setAsks([]);
    t.setChecked([]);
    await t.check();
    expect(t.open()).toHaveLength(1);
    // Read, still pending: kept as it is.
    t.setChecked(null);
    t.setKeep([askKey(ask)]);
    await t.check();
    expect(t.open()).toHaveLength(1);
    expect(t.openThreads.at(-1)).toEqual(["thr_r"]);
    // Read, and gone: it closes.
    t.setKeep([]);
    await t.check();
    expect(t.open()).toEqual([]);
    expect(t.notified).toHaveLength(1);
  });
});

describe("blocker 5: each raiser keeps its own mark", () => {
  function store(userRepliesAt: number[] = []) {
    const { bb, harness } = createFakePluginHost({ pluginId: "studio", sdk: { threads: { timeline: async () => ({ rows: userRepliesAt.map((createdAt) => ({ kind: "conversation", role: "user", createdAt })) }) } } as never });
    hosts.push({ harness });
    const db = bb.storage.database();
    bb.storage.migrate(db, MIGRATIONS);
    const clock = { now: 1_000 };
    const threads = new BotThreads({ db, sdk: bb.sdk, signals: () => ({}) as never, changed: () => {}, now: () => clock.now });
    db.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, source, created_at, updated_at) VALUES ('thr_conv', 'bot_a', 'conversation', 'created', 1, 1)").run();
    return { threads, clock };
  }
  const marks = (threads: BotThreads) => threads.needsYouFlags().map(({ source, reason, at }) => [source, reason, at]);

  it("keeps the first raise's time while a mark stays set; a new raise after it clears gets a new one", () => {
    const { threads, clock } = store();
    threads.setNeedsYou("thr_conv", "Pick a hotel", "bot");
    clock.now = 5_000;
    threads.setNeedsYou("thr_conv", "Pick a hotel: A or B, by noon", "bot");
    expect(marks(threads)).toEqual([["bot", "Pick a hotel: A or B, by noon", 1_000]]);
    threads.setNeedsYou("thr_conv", null, "bot");
    clock.now = 9_000;
    threads.setNeedsYou("thr_conv", "Pick again", "bot");
    expect(marks(threads)).toEqual([["bot", "Pick again", 9_000]]);
  });

  it("a worker's raise doesn't take over the agent's, and its clearing leaves the agent's; the sidebar shows the newest", () => {
    const { threads, clock } = store();
    threads.setNeedsYou("thr_conv", "Pick a hotel", "bot");
    clock.now = 2_000;
    threads.setNeedsYou("thr_conv", "Deploy is waiting on an answer", "thr_w");
    expect(marks(threads)).toEqual([["bot", "Pick a hotel", 1_000], ["thr_w", "Deploy is waiting on an answer", 2_000]]);
    expect(threads.get("thr_conv")!.needsYou).toEqual({ reason: "Deploy is waiting on an answer", at: 2_000, source: "thr_w" });
    threads.clearNeedsYouFrom("thr_w");
    expect(marks(threads)).toEqual([["bot", "Pick a hotel", 1_000]]);
    expect(threads.get("thr_conv")!.needsYou).toEqual({ reason: "Pick a hotel", at: 1_000, source: "bot" });
    // The user's clear (or their reply) takes the agent's and their own marks, not a waiting thread's.
    threads.setNeedsYou("thr_conv", "Again", "thr_w");
    threads.setNeedsYou("thr_conv", null);
    expect(marks(threads).map(([source]) => source)).toEqual(["thr_w"]);
  });

  it("a reply clears the agent's and the user's marks when it came after them, whatever a waiting thread raised later", async () => {
    const { threads, clock } = store([3_000]);
    threads.setNeedsYou("thr_conv", "Pick a hotel", "bot");
    clock.now = 5_000;
    threads.setNeedsYou("thr_conv", "Deploy is waiting on an answer", "thr_w");
    expect(await threads.repliedSince("thr_conv")).toBe(true);
    expect(marks(threads).map(([source]) => source)).toEqual(["thr_w"]);
    // Raised again after the reply: it stays.
    clock.now = 6_000;
    threads.setNeedsYou("thr_conv", "Pick again", "bot");
    expect(await threads.repliedSince("thr_conv")).toBe(false);
    expect(marks(threads).map(([source]) => source)).toEqual(["thr_w", "bot"]);
  });

  it("after the user's own mark, the agent's raise is an ask of its own and pushes once", async () => {
    const { threads, clock } = store();
    threads.setNeedsYou("thr_conv", "Look at this later", "user");
    clock.now = 3_000;
    threads.setNeedsYou("thr_conv", "Pick a hotel", "bot");
    const read = await readAsks(sources([{ rec: { threadId: "thr_conv" } }], { markRows: threads.needsYouFlags() }));
    const t = setup();
    t.setAsks(read!.asks);
    await t.check();
    expect(t.open().map((item) => [item.key, item.priority])).toEqual(expect.arrayContaining([["flag:thr_conv:user:1000", "normal"], ["flag:thr_conv:bot:3000", "high"]]));
    expect(t.notified).toHaveLength(1);
    expect(t.notified[0]).toMatchObject({ quietsReply: true, body: "Pick a hotel" });
  });
});

describe("blocker 2: raising a mark again is the same ask", () => {
  it("updates the same item with the new reason and doesn't push again", async () => {
    const t = setup();
    t.setAsks([flag()]);
    await t.check();
    t.setAsks([flag({ reason: "Pick a hotel by noon" })]);
    await t.check();
    expect(t.open()).toMatchObject([{ summary: "Pick a hotel by noon" }]);
    expect(t.notified).toHaveLength(1);
  });
});

describe("blocker 3: an unknown read changes nothing", () => {
  it("reads null while the areas can't be read", async () => {
    expect(await readAsks(sources([], { areas: null }))).toBeNull();
  });

  it("after a restart with the areas loading slowly: no item closes, nothing pushes again; then the same items stay", async () => {
    const t = setup();
    t.setAsks([flag(), area]);
    await t.check();
    expect(t.notified).toHaveLength(2);
    t.setAsks(null);
    await t.check();
    expect(t.open()).toHaveLength(2);
    t.setAsks([flag(), area]);
    await t.check();
    expect([t.open().length, t.notified.length]).toEqual([2, 2]);
  });

  it("publishes what is open at the switch without pushing it, then pushes what comes after", async () => {
    const t = setup();
    t.unseeded();
    t.setAsks([flag()]);
    await t.check();
    expect([t.open().length, t.notified.length, t.isSeeded()]).toEqual([1, 0, true]);
    t.setAsks([flag(), flag({ threadId: "thr_main", conversation: "Main", at: 2_000, pushTo: "thr_main" })]);
    await t.check();
    expect(t.notified.map((push) => push.conversationId)).toEqual(["thr_main"]);
  });
});

describe("only Needs you pushes", () => {
  it("never pushes another feed item, whatever its priority: an agent's or Signals'", async () => {
    const t = setup();
    await t.feed.publishFromThread("thr_conv", { key: "ask:1", ...EXAMPLES.decision, priority: "high" });
    await t.feed.publishFromStudio("signals", { key: "cal.soon:1", ...EXAMPLES.event, priority: "high" }, "signals.act", "bot_a", null);
    await t.settle();
    expect(t.notified).toEqual([]);
  });

  it("lists an ask the phone hears of otherwise without a push", async () => {
    const t = setup();
    t.setAsks([flag({ pushTo: null })]);
    await t.check();
    expect(t.open()).toMatchObject([{ priority: "normal" }]);
    expect(t.notified).toEqual([]);
  });
});

describe("no double alert, no lost reply", () => {
  it("the agent's mark records its push before it goes out and quiets only the running turn's reply; a BB ask's push quiets nothing", async () => {
    const t = setup();
    t.setAsks([flag(), { kind: "ask", botId: "bot_a", threadId: "thr_main", interactionId: "int_1", title: "Main", label: "Which vault?", pushTo: "thr_main" }]);
    await t.check();
    expect(t.order).toEqual(["pushing:thr_conv", "notify:thr_conv", "notify:thr_main"]);
    expect(t.notified.map((push) => [push.conversationId, push.quietsReply])).toEqual([["thr_conv", true], ["thr_main", false]]);
    // Its own collapse key: the relay keeps it out of the conversation's reply window.
    expect(t.notified.every((push) => push.coalesceKey === `needs-you:${push.feedItemId}`)).toBe(true);
  });
});

describe("the items", () => {
  it("make exactly one item and one push for a thread that needs the user, and close by themselves when it's answered; a new raise is a new item", async () => {
    const t = setup();
    t.setAsks([flag()]);
    await t.check();
    const [item] = t.open();
    expect(item).toMatchObject({ key: "flag:thr_conv:bot:1000", kind: "task", priority: "high", title: "Trip planning", summary: "Pick a hotel: A or B?", link: { href: "/threads/thr_conv" }, primary: { id: "handled" } });
    expect(t.notified).toMatchObject([{ kind: "needs-you", threadId: "thr_conv", conversationId: "thr_conv", botId: "bot_a", projectId: "proj_1", feedItemId: item!.id, title: "Trip planning", body: "Pick a hotel: A or B?" }]);
    t.setAsks([]);
    await t.check();
    expect(t.feed.store.get(item!.id)).toMatchObject({ state: "done", outcome: { ok: true, note: "Answered" } });
    t.setAsks([flag({ at: 5_000, reason: "Still need the hotel" })]);
    await t.check();
    expect(t.notified.map((push) => push.body)).toEqual(["Pick a hotel: A or B?", "Still need the hotel"]);
  });

  it("Handled clears the mark it was raised for, or tells the area's thread, and closes the item", async () => {
    const t = setup();
    t.setAsks([flag(), area]);
    await t.check();
    for (const item of t.open()) await t.feed.act(item.id, "handled");
    await t.settle();
    expect(t.cleared).toEqual([{ threadId: "thr_conv", source: "bot", at: 1_000 }]);
    expect(t.told).toMatchObject([{ threadId: "thr_lead" }]);
    expect(t.told[0]!.text).toMatch(/^\[bb feed\] .*Sign the lease/);
    expect(t.open()).toEqual([]);
  });

  it("each item has one finish: Handled, which an older client's Done runs too", async () => {
    const t = setup();
    t.setAsks([flag(), area]);
    await t.check();
    const [first, second] = t.open();
    // Answer opens the thread; Handled is the finish (E, the swipe, an older client's Done).
    expect(first!.actions.map((action) => [action.id, action.type])).toEqual([["answer", "link"], ["handled", "close"], ["snooze", "snooze"], ["wont_do", "close"]]);
    expect(first).toMatchObject({ finish: "handled", swipe: ["handled"], primary: { id: "handled", label: "Handled" }, doneLabel: "Handled" });
    for (const item of [first!, second!]) t.feed.done(item.id);
    await t.settle();
    expect(t.cleared).toEqual([{ threadId: "thr_conv", source: "bot", at: 1_000 }]);
    expect(t.told).toHaveLength(1);
    expect(t.told[0]!.text).toMatch(/^\[bb feed\] The user marked this open item of Home handled: "Sign the lease"/);
    // Done stays Done (no resolve on a closed item), and the cleared ask doesn't come back.
    expect([t.feed.store.get(first!.id)!.state, t.feed.store.get(second!.id)!.state]).toEqual(["done", "done"]);
    t.setAsks([]);
    await t.check();
    expect(t.open()).toEqual([]);
  });

  it("an item saved before actions reads its agent Handled as the Handled close, so a tap closes it at once", async () => {
    const t = setup();
    t.setAsks([flag()]);
    await t.check();
    const [item] = t.open();
    // As the older Needs you saved it: Handled for the publisher to do, then Done.
    t.db.prepare("UPDATE feed_items SET action_list = NULL, primary_action = ?, secondary = '[]', done_label = NULL WHERE id = ?").run(JSON.stringify({ id: "handled", label: "Handled" }), item!.id);
    const old = t.feed.store.get(item!.id)!;
    expect(old.actions.map((action) => [action.id, action.type, action.outcome])).toEqual([["handled", "close", "handled"], ["snooze", "snooze", undefined], ["wont_do", "close", "wont_do"]]);
    expect(old).toMatchObject({ finish: "handled", swipe: ["handled"] });
    await t.feed.act(item!.id, "handled");
    await t.settle();
    expect(t.feed.store.get(item!.id)).toMatchObject({ state: "done", closedAs: "handled", working: null });
    expect(t.cleared).toEqual([{ threadId: "thr_conv", source: "bot", at: 1_000 }]);
  });

  it("Won't do clears the mark, tells the agent that raised it and the area's thread, with the reason as data, and the key stays closed", async () => {
    const t = setup();
    t.setAsks([flag(), flag({ source: "user", at: 2_000 }), area]);
    await t.check();
    // In a fixed order: items published in the same millisecond list in any order.
    const items = t.open().sort((a, b) => a.key.localeCompare(b.key));
    expect(items.map((item) => item.key.split(":")[0])).toEqual(["area", "flag", "flag"]);
    for (const item of items) t.feed.wontDo(item.id, "Booked it myself");
    await t.settle();
    expect(t.cleared).toEqual([{ threadId: "thr_conv", source: "bot", at: 1_000 }, { threadId: "thr_conv", source: "user", at: 2_000 }]);
    // The user's own mark is only cleared; the area and the agent's mark hear it.
    expect(t.told.map((each) => each.threadId)).toEqual(["thr_lead", "thr_conv"]);
    expect(t.told[0]!.text).toMatch(/won't do this open item of Home: "Sign the lease"/);
    expect(t.told[1]!.text).toMatch(/won't do .*"Pick a hotel: A or B\?".*don't raise it again/);
    for (const each of t.told) {
      expect(each.text.split("\n")[0]).not.toContain("Booked it myself");
      expect(each.text).toContain('```json feed-reason\n{\n  "reason": "Booked it myself"\n}\n```');
    }
    expect(items.map((item) => t.feed.store.get(item.id)!.state)).toEqual(["wont_do", "wont_do", "wont_do"]);
    // Still raised (a stale read): publishing the same keys leaves them closed.
    await t.check();
    expect(t.open()).toEqual([]);
  });

  it("skips quietly when the user turned Needs you off", async () => {
    const t = setup();
    t.db.prepare("INSERT INTO feed_publishers (bot_id, publisher_type, publisher_id, off_at) VALUES ('bot_a', 'plugin', ?, 1)").run(NEEDS_YOU_PUBLISHER);
    t.setAsks([flag()]);
    await t.check();
    expect([t.open().length, t.notified.length, t.logs]).toEqual([0, 0, []]);
  });

  it("read the thread an app link names", () => {
    expect(linkedThread("/threads/thr_a%20b?x=1")).toBe("thr_a b");
    expect(linkedThread("/pages/pg_1")).toBeNull();
  });
});

describe("a reply typed into a Feed item", () => {
  // A client/turn/requested row as BB stores it (no pluginSubmission field), for Studio's own Feed send.
  const stored = (seq: number, text: string) => ({
    seq, createdAt: Date.now() - 1_000, type: "client/turn/requested",
    data: { direction: "outbound", requestId: `creq_${seq}`, source: "tell", initiator: "user", senderThreadId: null, systemMessageKind: "unlabeled", input: [{ type: "text", text, mentions: [] }] },
  });

  it("is recorded by Studio when the user typed words of their own, and its answer pushes; an untyped action and look-alike text don't", async () => {
    const t = setup();
    const item = async (spec: unknown) => { const result = await t.feed.publishFromThread("thr_main", spec); if (!("item" in result)) throw new Error("capped"); return result.item; };
    const decision = await item({ ...EXAMPLES.decision, key: "d:1" });
    const email = await item({ ...EXAMPLES.email, key: "e:1" });
    await t.feed.act(decision.id, "answer");
    await t.feed.act(email.id, "send", { "draft.body": "Hi Ines, yes to all three, and see you Friday." });
    // Sequences BB gave the two requests: 101 (the plain Answer) and 102 (the typed reply).
    expect([t.feed.store.isReply("thr_main", 101), t.feed.store.isReply("thr_main", 102)]).toEqual([false, true]);
    expect(t.sends.every((send) => !("pluginSubmission" in send))).toBe(true);

    const replyPush = async (row: ReturnType<typeof stored>) => {
      const sent: unknown[] = [];
      const pushes = new MainPushes({
        mainOf: () => ({ botId: "bot_a", name: "Dot" }),
        thread: async (id) => ({ id, visibility: "hidden", lastReadAt: 1, latestAttentionAt: 5 }),
        lastRequest: async () => turnRequest([row]),
        allowed: async () => true,
        notify: async (input) => { sent.push(input); },
        feedReply: (threadId, sequence) => t.feed.store.isReply(threadId, sequence),
        defaultProjectId: "proj_personal",
      });
      await pushes.send("thr_main", { botId: "bot_a", name: "Dot" }, "Booked the Hilton.");
      pushes.dispose();
      return sent.length;
    };
    const actionText = (id: string) => `[bb feed action] {"itemId":"${id}","actionId":"send"}\nThe user chose an action.\n\`\`\`json feed-edits\n{ "draft.body": "Hi" }\n\`\`\``;
    expect(await replyPush(stored(102, actionText(email.id)))).toBe(1);
    expect(await replyPush(stored(101, actionText(decision.id)))).toBe(0);
    // Text that looks like a typed Feed reply, with no record from Studio (an outside message, say): no push.
    expect(await replyPush(stored(150, actionText("fd_fake")))).toBe(0);
  });
});
