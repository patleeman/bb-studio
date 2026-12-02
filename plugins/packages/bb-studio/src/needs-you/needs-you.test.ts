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
import { readAsks, type AreaAsk, type AskSources } from "./asks";
import { askKey, NEEDS_YOU_CALLBACK, NEEDS_YOU_PUBLISHER, NeedsYouFeed, type NeedsYouAsk } from "./publisher";
import { linkedThread, NeedsYouPushes } from "./push";

const hosts: { harness: { lifecycle: { dispose(): Promise<void> } } }[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });

type Notify = { kind: string; threadId: string; conversationId: string; botId: string; feedItemId: string; title: string; body: string; projectId: string };

/** The real feed (store and service) on a fake host, the Needs you publisher on it, and the phone as the mobile plugin's notify. */
function setup() {
  const notified: Notify[] = [];
  const order: string[] = [];
  const told: { threadId: string; text: string }[] = [];
  const logs: string[] = [];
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
      threads: { get: async ({ threadId }: { threadId: string }) => ({ id: threadId, title: "A thread", projectId: "proj_1" }) },
    },
  } as never);
  hosts.push(host);
  const db = migratedSqlDb();
  const bots = { forThread: (id: string) => (id === "thr_main" ? { id: "bot_a" } : null), stored: (id?: string) => (!id || id === "bot_a" ? { id: "bot_a", threadId: "thr_main" } : null) } as unknown as Bots;
  const store = { get: (id: string) => (id.startsWith("thr_") ? { botId: "bot_a", kind: "conversation" } : null) } as unknown as BotThreads;
  const { feed, registerLocalPublisher } = setupFeed({ bb: host.bb, db, triggers: new TriggerEngine(db), getBots: () => bots, getThreadStore: () => store, runnerBot: () => null, sideThreadBot: () => null });
  const pushes = new NeedsYouPushes({
    projectOf: async () => "proj_1",
    notify: async (input) => { await host.bb.sdk.plugins.callRpc({ pluginId: "mobile", method: "notify", input } as never); },
    pushing: (conversationId) => order.push(`pushing:${conversationId}`),
    defaultProjectId: "proj_personal",
  });
  const ref = { type: "plugin" as const, id: NEEDS_YOU_PUBLISHER };

  let asks: NeedsYouAsk[] | null = [];
  let seeded = true;
  const cleared: { threadId: string; at: number }[] = [];
  const needsYou = new NeedsYouFeed({
    asks: async () => asks,
    publish: async (spec, botId) => {
      const target = botId ?? "bot_a";
      if (feed.store.isOff(target, ref)) return { status: "off" };
      return await feed.publishFromStudio(NEEDS_YOU_PUBLISHER, spec, NEEDS_YOU_CALLBACK, target, null);
    },
    push: (item, conversationId) => pushes.push(item, conversationId),
    open: () => feed.store.openOf(ref),
    resolve: (item, ok, note) => { feed.resolveFromPlugin(NEEDS_YOU_PUBLISHER, item.key, ok, note, item.botId); },
    clearFlag: (threadId, at) => { cleared.push({ threadId, at }); },
    tell: async (threadId, text) => { told.push({ threadId, text }); },
    seeded: async () => seeded,
    markSeeded: async () => { seeded = true; },
    log: (message) => logs.push(message),
  });
  registerLocalPublisher(NEEDS_YOU_PUBLISHER, { title: "Needs you", callback: async (method, input) => { if (method === NEEDS_YOU_CALLBACK) await needsYou.act(input, feed.store.get(input.itemId)); } });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const check = async () => { await needsYou.check(); await settle(); };
  return {
    feed, needsYou, notified, order, told, cleared, logs, check, settle, db,
    open: () => feed.store.openOf(ref),
    setAsks: (next: NeedsYouAsk[] | null) => { asks = next; },
    unseeded: () => { seeded = false; },
    isSeeded: () => seeded,
  };
}

const flag = (over: Partial<Extract<NeedsYouAsk, { kind: "flag" }>> = {}): NeedsYouAsk => ({
  kind: "flag", botId: "bot_a", threadId: "thr_conv", conversation: "Trip planning", reason: "Pick a hotel: A or B?", at: 1_000, pushTo: "thr_conv", ...over,
});
const area: NeedsYouAsk = { kind: "area", botId: "bot_a", threadId: "thr_lead", area: "Home", item: "Sign the lease", ref: "area_1:sign the lease", at: 3_000, pushTo: "thr_main" };

// What readAsks sees: Bot bot_a, Main thr_main (hidden), a visible conversation thr_conv, workers of it.
type Thread = { rec: Partial<BotThreadRecord> & { threadId: string }; fact?: Partial<ThreadFacts>; pending?: Interaction[] };
const question = (id: string, text: string): Interaction => ({ id, status: "pending", payload: { kind: "question", questions: [{ question: text }] } } as unknown as Interaction);
const approval = (id: string): Interaction => ({ id, status: "pending", payload: { kind: "approval", subject: { kind: "command", command: "git push origin main" }, availableDecisions: ["allow_once", "deny"] } } as unknown as Interaction);

function sources(threads: Thread[], over: Partial<AskSources> & { mutedIds?: string[]; areas?: AreaAsk[] | null } = {}): AskSources {
  const recs = threads.map(({ rec }) => ({ botId: "bot_a", kind: "conversation", isMain: false, title: null, archivedAt: null, ownerConversationId: null, needsYou: null, ...rec }) as BotThreadRecord);
  return {
    bots: () => [{ id: "bot_a", mainThreadId: "thr_main" }],
    threadsOf: () => recs,
    record: (id) => recs.find((rec) => rec.threadId === id) ?? null,
    facts: async () => new Map(threads.map(({ rec, fact }) => [rec.threadId, { id: rec.threadId, visibility: "visible", hasPendingInteraction: false, ...fact } as ThreadFacts])),
    pending: async (id) => threads.find(({ rec }) => rec.threadId === id)?.pending ?? [],
    muted: async (id) => (over.mutedIds ?? []).includes(id),
    areaAsks: () => ("areas" in over ? over.areas! : []),
    botOf: () => "bot_a",
    ...over,
  };
}

describe("blocker 1: BB's questions and approvals of hidden threads are asks of their own", () => {
  const MAIN = { rec: { threadId: "thr_main", isMain: true }, fact: { visibility: "hidden" } };
  const CONV = { rec: { threadId: "thr_conv", title: "Trip" }, fact: { visibility: "visible" } };

  it("pushes Main's own question and a hidden worker's, about their conversation; not a visible thread's ask or a worker's approval", async () => {
    const asks = await readAsks(sources([
      { ...MAIN, fact: { visibility: "hidden", hasPendingInteraction: true }, pending: [question("int_main", "Which vault?"), approval("int_main_ok")] },
      { ...CONV, fact: { visibility: "visible", hasPendingInteraction: true }, pending: [question("int_conv", "Book it?")] },
      { rec: { threadId: "thr_hidden_w", kind: "worker", title: "Deploy", ownerConversationId: "thr_conv" }, fact: { visibility: "hidden", hasPendingInteraction: true }, pending: [question("int_w", "Staging or prod?"), approval("int_w_ok")] },
      { rec: { threadId: "thr_shown_w", kind: "worker", title: "Docs", ownerConversationId: "thr_conv" }, fact: { visibility: "visible", hasPendingInteraction: true }, pending: [question("int_v", "Keep the old page?")] },
    ]));
    const pushTo = Object.fromEntries(asks!.filter((ask) => ask.kind === "ask").map((ask) => [(ask as { interactionId: string }).interactionId, ask.pushTo]));
    expect(pushTo).toEqual({ int_main: "thr_main", int_main_ok: "thr_main", int_conv: null, int_w: "thr_conv", int_w_ok: null, int_v: null });
    expect(asks!.find((ask) => ask.kind === "ask" && ask.interactionId === "int_w")).toMatchObject({ title: "Deploy", threadId: "thr_hidden_w", label: "Deploy: Staging or prod?" });
  });

  it("pushes a hidden worker's question about Main when its conversation is gone, and nothing when the thread is muted", async () => {
    const worker = { rec: { threadId: "thr_w", kind: "worker" as const, ownerConversationId: "thr_gone" }, fact: { visibility: "hidden", hasPendingInteraction: true }, pending: [question("int_1", "Go?")] };
    expect((await readAsks(sources([MAIN, worker])))!.map((ask) => ask.pushTo)).toEqual(["thr_main"]);
    expect((await readAsks(sources([MAIN, worker], { mutedIds: ["thr_w"] })))!.map((ask) => ask.pushTo)).toEqual([null]);
  });

  it("lists a flag Studio raised for a waiting thread once, as that thread's ask; the agent's flag pushes, the user's own mark doesn't", async () => {
    const asks = await readAsks(sources([
      { rec: { threadId: "thr_conv", needsYou: { reason: "Deploy is waiting on an answer", at: 5, source: "thr_hidden_w" } } },
      { rec: { threadId: "thr_b", needsYou: { reason: "Pick a hotel", at: 6, source: "bot" } } },
      { rec: { threadId: "thr_c", needsYou: { reason: "Look later", at: 7, source: "user" } } },
    ]));
    expect(asks!.map((ask) => [ask.kind, ask.threadId, ask.pushTo])).toEqual([["flag", "thr_b", "thr_b"], ["flag", "thr_c", null]]);
  });

  it("is unknown (null) when a thread's interactions can't be read", async () => {
    expect(await readAsks(sources([{ ...MAIN, fact: { visibility: "hidden", hasPendingInteraction: true } }], { pending: async () => { throw new Error("offline"); } }))).toBeNull();
  });

  it("publishes Main's question as one item and one push, and closes it when it is answered", async () => {
    const t = setup();
    const ask: NeedsYouAsk = { kind: "ask", botId: "bot_a", threadId: "thr_main", interactionId: "int_1", title: "Main", label: "Main: Which vault?", pushTo: "thr_main" };
    t.setAsks([ask]);
    await t.check();
    await t.check();
    expect(t.open()).toMatchObject([{ key: askKey(ask), priority: "high", summary: "Main: Which vault?", link: { href: "/threads/thr_main" } }]);
    expect(t.notified).toMatchObject([{ kind: "needs-you", conversationId: "thr_main", threadId: "thr_main", feedItemId: t.open()[0]!.id }]);
    t.setAsks([]);
    await t.check();
    expect(t.open()).toEqual([]);
    expect(t.notified).toHaveLength(1);
  });
});

describe("blocker 2: raising a flag again is the same ask", () => {
  it("keeps the first raise's time while the flag stays set; a new raise after it clears gets a new one", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "studio" });
    hosts.push({ harness });
    const db = bb.storage.database();
    bb.storage.migrate(db, MIGRATIONS);
    let now = 1_000;
    const store = new BotThreads({ db, sdk: bb.sdk, signals: () => ({}) as never, changed: () => {}, now: () => now });
    db.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, source, created_at, updated_at) VALUES ('thr_conv', 'bot_a', 'conversation', 'created', 1, 1)").run();
    store.setNeedsYou("thr_conv", "Pick a hotel", "bot");
    now = 5_000;
    store.setNeedsYou("thr_conv", "Pick a hotel: A or B, by noon", "user");
    expect(store.get("thr_conv")!.needsYou).toEqual({ reason: "Pick a hotel: A or B, by noon", at: 1_000, source: "user" });
    store.setNeedsYou("thr_conv", null);
    now = 9_000;
    store.setNeedsYou("thr_conv", "Pick again", "bot");
    expect(store.get("thr_conv")!.needsYou!.at).toBe(9_000);
  });

  it("updates the same item with the new reason and doesn't push again", async () => {
    const t = setup();
    t.setAsks([flag()]);
    await t.check();
    t.setAsks([flag({ reason: "Pick a hotel by noon" })]);
    await t.check();
    expect(t.open()).toMatchObject([{ summary: "Pick a hotel by noon" }]);
    expect(t.notified).toHaveLength(1);
    expect(t.feed.store.byKey("bot_a", { type: "plugin", id: NEEDS_YOU_PUBLISHER }, askKey(flag()))!.state).toBe("new");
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
    // Restart: the areas aren't read yet, so the whole read is unknown.
    t.setAsks(null);
    await t.check();
    expect(t.open()).toHaveLength(2);
    // The areas arrive: the same keys, updated in place, no push.
    t.setAsks([flag(), area]);
    await t.check();
    expect(t.open()).toHaveLength(2);
    expect(t.notified).toHaveLength(2);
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

describe("rule 4: only Needs you pushes", () => {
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

describe("rule 6: no double alert", () => {
  it("records the push about a conversation before it goes out", async () => {
    const t = setup();
    t.setAsks([flag()]);
    await t.check();
    expect(t.order).toEqual(["pushing:thr_conv", "notify:thr_conv"]);
  });
});

describe("the items", () => {
  it("make exactly one item and one push for a thread that needs the user, and close by themselves when it's answered; a new raise is a new item", async () => {
    const t = setup();
    t.setAsks([flag()]);
    await t.check();
    const [item] = t.open();
    expect(item).toMatchObject({ kind: "task", priority: "high", title: "Trip planning", summary: "Pick a hotel: A or B?", link: { href: "/threads/thr_conv" }, primary: { id: "handled" } });
    expect(t.notified).toEqual([{ kind: "needs-you", threadId: "thr_conv", conversationId: "thr_conv", botId: "bot_a", projectId: "proj_1", feedItemId: item!.id, title: "Trip planning", body: "Pick a hotel: A or B?" }]);
    t.setAsks([]);
    await t.check();
    expect(t.feed.store.get(item!.id)).toMatchObject({ state: "done", outcome: { ok: true, note: "Answered" } });
    t.setAsks([flag({ at: 5_000, reason: "Still need the hotel" })]);
    await t.check();
    expect(t.notified.map((push) => push.body)).toEqual(["Pick a hotel: A or B?", "Still need the hotel"]);
  });

  it("Handled clears the flag it was raised for, or tells the area's thread, and closes the item", async () => {
    const t = setup();
    t.setAsks([flag(), area]);
    await t.check();
    const [flagItem, areaItem] = [...t.open()].sort((a, b) => a.key.localeCompare(b.key)).reverse();
    await t.feed.act(flagItem!.id, "handled");
    await t.feed.act(areaItem!.id, "handled");
    expect(t.cleared).toEqual([{ threadId: "thr_conv", at: 1_000 }]);
    expect(t.told).toMatchObject([{ threadId: "thr_lead" }]);
    expect(t.told[0]!.text).toMatch(/^\[bb feed\] .*Sign the lease/);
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
