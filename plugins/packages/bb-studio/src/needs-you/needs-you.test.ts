import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { Bots } from "../bot/bot";
import type { BotThreads } from "../bot/threads";
import { linkedThread } from "../feed/push";
import { EXAMPLES } from "../feed/test/items";
import { setupFeed } from "../server/feed-wiring";
import { migratedSqlDb } from "../test/migrated-db";
import { TriggerEngine } from "../triggers/engine";
import { askKey, NEEDS_YOU_CALLBACK, NEEDS_YOU_PUBLISHER, NeedsYouFeed, type NeedsYouAsk } from "./publisher";

const hosts: { harness: { lifecycle: { dispose(): Promise<void> } } }[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });

type Notify = { kind: string; threadId: string; conversationId: string; botId: string; feedItemId: string; title: string; body: string; projectId: string };

/** The real feed (store, service, push) on a fake host; the phone is the mobile plugin's notify. */
function setup() {
  const notified: Notify[] = [];
  const told: { threadId: string; text: string }[] = [];
  const host = createFakePluginHost({
    pluginId: "studio",
    sdk: {
      plugins: {
        list: async () => ({ plugins: [] }),
        callRpc: async ({ pluginId, method, input }: { pluginId: string; method: string; input: Notify }) => {
          if (pluginId === "mobile" && method === "notify") notified.push(input);
          return { ok: true, sent: 1 };
        },
      },
      threads: { get: async ({ threadId }: { threadId: string }) => ({ id: threadId, title: "A thread", projectId: "proj_1" }) },
    },
  } as never);
  hosts.push(host);
  const db = migratedSqlDb();
  // Bot bot_a: Main thr_main and conversation thr_conv; thr_worker is a worker of thr_conv.
  const records: Record<string, { botId: string; kind: "conversation" | "worker"; threadId: string; archivedAt: null; ownerConversationId: string | null }> = {
    thr_main: { botId: "bot_a", kind: "conversation", threadId: "thr_main", archivedAt: null, ownerConversationId: null },
    thr_conv: { botId: "bot_a", kind: "conversation", threadId: "thr_conv", archivedAt: null, ownerConversationId: null },
    thr_worker: { botId: "bot_a", kind: "worker", threadId: "thr_worker", archivedAt: null, ownerConversationId: "thr_conv" },
  };
  const bots = {
    forThread: (id: string) => (id === "thr_main" ? { id: "bot_a" } : null),
    stored: (id?: string) => (!id || id === "bot_a" ? { id: "bot_a", threadId: "thr_main" } : null),
  } as unknown as Bots;
  const store = { get: (id: string) => records[id] ?? null } as unknown as BotThreads;
  const pushedAt: string[] = [];
  const { feed, registerLocalPublisher } = setupFeed({
    bb: host.bb, db, triggers: new TriggerEngine(db), getBots: () => bots, getThreadStore: () => store,
    runnerBot: () => null, sideThreadBot: () => null, pushed: (botId) => pushedAt.push(botId),
  });

  let asks: NeedsYouAsk[] | null = [];
  let seeded = true;
  const cleared: { threadId: string; at: number }[] = [];
  const needsYou = new NeedsYouFeed({
    asks: async () => asks,
    publish: async (spec, botId, quiet) => (await feed.publishFromStudio(NEEDS_YOU_PUBLISHER, spec, NEEDS_YOU_CALLBACK, botId ?? undefined, null, quiet)).status,
    open: () => feed.store.openOf({ type: "plugin", id: NEEDS_YOU_PUBLISHER }),
    resolve: (item, ok, note) => { feed.resolveFromPlugin(NEEDS_YOU_PUBLISHER, item.key, ok, note, item.botId); },
    clearFlag: (threadId, at) => { cleared.push({ threadId, at }); },
    tell: async (threadId, text) => { told.push({ threadId, text }); },
    seeded: async () => seeded,
    markSeeded: async () => { seeded = true; },
  });
  registerLocalPublisher(NEEDS_YOU_PUBLISHER, { title: "Needs you", callback: async (method, input) => { if (method === NEEDS_YOU_CALLBACK) await needsYou.act(input, feed.store.get(input.itemId)); } });
  const open = () => feed.store.openOf({ type: "plugin", id: NEEDS_YOU_PUBLISHER });
  // pushNew runs the push without awaiting it: let it land.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    feed, needsYou, notified, told, cleared, pushedAt, open, settle,
    setAsks: (next: NeedsYouAsk[] | null) => { asks = next; },
    unseeded: () => { seeded = false; },
    isSeeded: () => seeded,
  };
}

const flag = (over: Partial<Extract<NeedsYouAsk, { kind: "flag" }>> = {}): NeedsYouAsk => ({
  kind: "flag", botId: "bot_a", threadId: "thr_conv", conversation: "Trip planning", reason: "Pick a hotel: A or B?", at: 1_000, push: true, ...over,
});

describe("a conversation that needs the user", () => {
  it("makes exactly one Feed item and one push, and the item closes itself when the user answers", async () => {
    const t = setup();
    t.setAsks([flag()]);
    await t.needsYou.check();
    await t.settle();
    const [item] = t.open();
    expect(t.open()).toHaveLength(1);
    expect(item).toMatchObject({ kind: "task", priority: "high", title: "Trip planning", summary: "Pick a hotel: A or B?", link: { href: "/threads/thr_conv" }, primary: { id: "handled" } });
    expect(t.notified).toEqual([{
      kind: "needs-you", threadId: "thr_conv", conversationId: "thr_conv", botId: "bot_a", projectId: "proj_1",
      feedItemId: item!.id, title: "Trip planning", body: "Pick a hotel: A or B?",
    }]);
    expect(t.pushedAt).toEqual(["bot_a"]);

    // Checked again (an event, the timer): the same item, no second push.
    await t.needsYou.check();
    await t.settle();
    expect(t.open()).toHaveLength(1);
    expect(t.notified).toHaveLength(1);

    // The user replied, so the flag is gone: the item resolves by itself, without a push.
    t.setAsks([]);
    await t.needsYou.check();
    await t.settle();
    expect(t.open()).toHaveLength(0);
    expect(t.feed.store.get(item!.id)).toMatchObject({ state: "done", outcome: { ok: true, note: "Answered" } });
    expect(t.notified).toHaveLength(1);

    // Raised again later: a new item and one new push.
    t.setAsks([flag({ at: 5_000, reason: "Still need the hotel" })]);
    await t.needsYou.check();
    await t.settle();
    expect(t.open()).toHaveLength(1);
    expect(t.notified).toHaveLength(2);
    expect(t.notified[1]!.body).toBe("Still need the hotel");
  });

  it("lists an ask the phone already hears of, without pushing it", async () => {
    const t = setup();
    t.setAsks([flag({ push: false })]);
    await t.needsYou.check();
    await t.settle();
    expect(t.open()).toMatchObject([{ priority: "normal" }]);
    expect(t.notified).toEqual([]);
  });

  it("publishes what is open at the switch without pushing it, then pushes what comes after", async () => {
    const t = setup();
    t.unseeded();
    t.setAsks([flag()]);
    await t.needsYou.check();
    await t.settle();
    expect(t.open()).toHaveLength(1);
    expect(t.notified).toEqual([]);
    expect(t.isSeeded()).toBe(true);
    t.setAsks([flag(), flag({ threadId: "thr_main", conversation: "Main", at: 2_000 })]);
    await t.needsYou.check();
    await t.settle();
    expect(t.notified.map((push) => push.conversationId)).toEqual(["thr_main"]);
  });

  it("resolves nothing when the asks couldn't be read", async () => {
    const t = setup();
    t.setAsks([flag()]);
    await t.needsYou.check();
    t.setAsks(null);
    await t.needsYou.check();
    expect(t.open()).toHaveLength(1);
  });

  it("Handled clears the flag it was raised for and closes the item", async () => {
    const t = setup();
    t.setAsks([flag()]);
    await t.needsYou.check();
    const [item] = t.open();
    await t.feed.act(item!.id, "handled");
    expect(t.cleared).toEqual([{ threadId: "thr_conv", at: 1_000 }]);
    expect(t.feed.store.get(item!.id)).toMatchObject({ state: "done", outcome: { ok: true, note: "Handled" } });
    // The flag still reads as open until it clears: the closed key doesn't come back.
    await t.needsYou.check();
    expect(t.open()).toHaveLength(0);
  });
});

describe("an area item that needs the user", () => {
  const area: NeedsYouAsk = { kind: "area", botId: "bot_a", threadId: "thr_lead", area: "Home", item: "Sign the lease", ref: "area_1:sign the lease", at: 3_000 };

  it("pushes once, about the Bot's Main when its thread isn't a conversation, and Handled tells the area's thread", async () => {
    const t = setup();
    t.setAsks([area]);
    await t.needsYou.check();
    await t.settle();
    const [item] = t.open();
    expect(item).toMatchObject({ title: "Home", summary: "Sign the lease", priority: "high", link: { href: "/threads/thr_lead" } });
    expect(t.notified).toMatchObject([{ conversationId: "thr_main", feedItemId: item!.id }]);
    expect(askKey(area)).toMatch(/^area:[0-9a-f]{16}:3000$/);
    await t.feed.act(item!.id, "handled");
    expect(t.told).toHaveLength(1);
    expect(t.told[0]).toMatchObject({ threadId: "thr_lead" });
    expect(t.told[0]!.text).toContain("Sign the lease");
    expect(t.feed.store.get(item!.id)).toMatchObject({ state: "done" });
  });
});

describe("the Feed's push", () => {
  it("pushes a new high item once, about its conversation (a worker's: the one that started it); an update or a normal item doesn't", async () => {
    const t = setup();
    await t.feed.publishFromThread("thr_worker", { key: "ask:1", ...EXAMPLES.decision, priority: "high" });
    await t.settle();
    expect(t.notified).toMatchObject([{ kind: "needs-you", conversationId: "thr_conv", threadId: "thr_conv", botId: "bot_a" }]);
    await t.feed.publishFromThread("thr_worker", { key: "ask:1", ...EXAMPLES.decision, title: "Changed", priority: "high" });
    await t.feed.publishFromThread("thr_worker", { key: "ask:2", ...EXAMPLES.decision });
    await t.settle();
    expect(t.notified).toHaveLength(1);
  });

  it("reads the thread an app link names", () => {
    expect(linkedThread("/threads/thr_a%20b?x=1")).toBe("thr_a b");
    expect(linkedThread("/pages/pg_1")).toBeNull();
    expect(linkedThread("https://example.com/threads/thr_a")).toBeNull();
    expect(linkedThread(undefined)).toBeNull();
  });
});
