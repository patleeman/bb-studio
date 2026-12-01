import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { Bots } from "../bot/bot";
import type { BotThreads } from "../bot/threads";
import { setupFeed } from "../server/feed-wiring";
import { migratedSqlDb } from "../test/migrated-db";
import { TriggerEngine } from "../triggers/engine";
import { feedClientContract } from "./contract";
import { EXAMPLES } from "./test/items";

const hosts: { harness: { lifecycle: { dispose(): Promise<void> } } }[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });

function setup(threads: Record<string, string> = {}) {
  const host = createFakePluginHost({ pluginId: "studio", sdk: { plugins: { list: async () => ({ plugins: [{ id: "deliveries", name: "Deliveries" }] }) }, threads: { get: async () => ({ title: "Inbox sweep" }) } } } as never);
  hosts.push(host);
  const db = migratedSqlDb();
  const bots = { forThread: (id: string) => (id === "thr_main" ? { id: "bot_main" } : null), stored: (id?: string) => (!id || id === "bot_main" || id === "bot_b" ? { id: id ?? "bot_main" } : null) } as unknown as Bots;
  const store = { get: (id: string) => (threads[id] ? { botId: threads[id] } : null) } as unknown as BotThreads;
  const { feed } = setupFeed({
    bb: host.bb, db, triggers: new TriggerEngine(db),
    getBots: () => bots, getThreadStore: () => store,
    runnerBot: (id) => (id === "thr_runner" ? "bot_b" : null),
    sideThreadBot: (id) => (id === "thr_side" ? "bot_b" : null),
  });
  return { host, feed, call: host.harness.behavior.callRpc.bind(host.harness.behavior) };
}

const email = { key: "mail:1", ...EXAMPLES.email };

describe("feed RPCs", () => {
  it("refuses every client method to another plugin", async () => {
    const { call } = setup();
    const evil = { experimental_caller: { kind: "plugin" as const, pluginId: "evil" } };
    const inputs: Record<string, unknown> = {
      "feed.overview": {}, "feed.count": {}, "feed.item.get": { id: "fd_x" }, "feed.act": { id: "fd_x", actionId: "send" }, "feed.edit": { id: "fd_x", edits: {} },
      "feed.snooze": { id: "fd_x", until: Date.now() + 60_000 }, "feed.done": { id: "fd_x" }, "feed.dismiss": { id: "fd_x" }, "feed.reopen": { id: "fd_x" },
      "feed.feedback": { id: "fd_x", value: "down" },
    };
    expect(Object.keys(inputs).sort()).toEqual(Object.keys(feedClientContract).sort());
    for (const [method, input] of Object.entries(inputs)) await expect(call(method, input, evil), method).rejects.toThrow(/Only the user's clients/);
    await expect(call("feed.overview", {})).resolves.toMatchObject({ botId: "bot_main", items: [] });
  });

  it("takes feed.publish only from a plugin, as that plugin", async () => {
    const { call } = setup();
    await expect(call("feed.publish", { item: email, callback: "x.act" })).rejects.toThrow(/for plugins/);
    const published = await call("feed.publish", { item: email, callback: "deliveries.act" }, { experimental_caller: { kind: "plugin", pluginId: "deliveries" } }) as { item: { publisher: unknown } };
    expect(published.item.publisher).toEqual({ type: "plugin", id: "deliveries", title: "Deliveries" });
    await expect(call("feed.count", {})).resolves.toEqual({ botId: "bot_main", count: 1 });
  });
});

describe("a thread's Bot", () => {
  it("publishes to its own Bot: Main, a conversation or worker, a runner, a side thread", async () => {
    const { feed } = setup({ thr_worker: "bot_b" });
    expect((await feed.publishFromThread("thr_main", email)).botId).toBe("bot_main");
    expect((await feed.publishFromThread("thr_worker", { ...email, key: "w" })).botId).toBe("bot_b");
    expect((await feed.publishFromThread("thr_runner", { ...email, key: "r" })).botId).toBe("bot_b");
    expect((await feed.publishFromThread("thr_side", { ...email, key: "s" })).botId).toBe("bot_b");
  });

  it("refuses a thread with no Bot, even with a primary Bot", async () => {
    const { feed } = setup();
    await expect(feed.publishFromThread("thr_project", email)).rejects.toThrow(/no Bot/);
  });

  it("updates an item in its own feed even when the thread's Bot changes", async () => {
    const threads: Record<string, string> = { thr_worker: "bot_b" };
    const { feed } = setup(threads);
    const { item } = await feed.publishFromThread("thr_worker", email) as { item: { id: string } };
    threads.thr_worker = "bot_main";
    const updated = await feed.updateFromThread("thr_worker", { id: item.id }, { title: "New title" });
    expect(updated).toMatchObject({ id: item.id, botId: "bot_b", title: "New title" });
    expect(feed.overview("bot_main").items).toHaveLength(0);
  });
});
