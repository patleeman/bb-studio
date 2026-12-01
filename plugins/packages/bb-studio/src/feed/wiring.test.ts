import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { Bots } from "../bot/bot";
import type { BotThreads } from "../bot/threads";
import { setupFeed } from "../server/feed-wiring";
import { migratedSqlDb } from "../test/migrated-db";
import { TriggerEngine } from "../triggers/engine";
import { feedClientContract, type FeedItem } from "./contract";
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

describe("scheduled publishers, wired", () => {
  /** BB as the feed sees it: threads (some archived), an automation that starts a thread per run, and a runner. */
  function scheduled() {
    const threads: Record<string, { title: string; titleFallback?: string; projectId?: string; archivedAt?: number | null }> = {
      thr_run1: { title: "Comms", titleFallback: "[bb automation due:aut_comms]", projectId: "prj_1" },
      thr_run2: { title: "Comms", titleFallback: "[bb automation due:aut_comms]", projectId: "prj_1" },
      thr_r1: { title: "Digest · Runner" },
    };
    const runs: { threadId: string }[] = [{ threadId: "thr_run1" }];
    const sent: { threadId: string; text: string }[] = [];
    const spawned: { prompt: string; projectId: string }[] = [];
    const runner = { thread: "thr_r1" };
    const host = createFakePluginHost({
      pluginId: "studio",
      sdk: {
        plugins: {
          list: async () => ({ plugins: [] }),
          callRpc: async ({ method }: { method: string }) => {
            if (method === "automations_runs") return { runs: [...runs].reverse() };
            if (method === "automations_get") return { name: "Comms", execution: { mode: "agent", prompt: "Sweep the inbox.", targetThreadId: null, environment: { type: "project-default" } } };
            throw new Error(`unexpected ${method}`);
          },
        },
        threads: {
          get: async ({ threadId }: { threadId: string }) => {
            const thread = threads[threadId];
            if (!thread) throw Object.assign(new Error("Thread not found"), { status: 404 });
            return { id: threadId, archivedAt: null, deletedAt: null, ...thread };
          },
          send: async ({ threadId, input }: { threadId: string; input: { text: string }[] }) => { sent.push({ threadId, text: input[0]!.text }); },
          spawn: async (args: { prompt: string; projectId: string }) => {
            spawned.push(args);
            threads.thr_spawned = { title: "Comms", titleFallback: args.prompt, projectId: args.projectId };
            return { id: "thr_spawned" };
          },
        },
      },
    } as never);
    hosts.push(host);
    const db = migratedSqlDb();
    const bots = { forThread: () => null, stored: (id?: string) => (!id || id === "bot_main" ? { id: "bot_main" } : null) } as unknown as Bots;
    const { feed } = setupFeed({
      bb: host.bb, db, triggers: new TriggerEngine(db),
      getBots: () => bots, getThreadStore: () => ({ get: () => ({ botId: "bot_main" }) }) as unknown as BotThreads,
      runnerBot: () => null, sideThreadBot: () => null,
      runners: {
        forThread: (threadId: string | null | undefined) => (threadId === runner.thread ? { id: "run_digest", name: "Digest" } : null),
        byId: (id: string) => (id === "run_digest" ? { id, name: "Digest", botId: "bot_main", threadId: runner.thread } : null),
        liveThread: async () => runner.thread,
      } as never,
    });
    return { feed, threads, runs, sent, spawned, runner };
  }

  it("an automation's item reaches its newest open run thread, not the archived one that published it", async () => {
    const env = scheduled();
    const { item } = await env.feed.publishFromThread("thr_run1", email) as { item: FeedItem };
    expect(item.publisher).toEqual({ type: "automation", id: "aut_comms", title: "Comms" });
    env.threads.thr_run1!.archivedAt = 1;
    env.runs.push({ threadId: "thr_run2" });
    await env.feed.act(item.id, "send");
    expect(env.sent.map((each) => each.threadId)).toEqual(["thr_run2"]);
    expect((await env.feed.resolveFromThread("thr_run2", { id: item.id }, true, null)).state).toBe("done");
  });

  it("an automation with no open run thread gets one started for the message", async () => {
    const env = scheduled();
    const { item } = await env.feed.publishFromThread("thr_run1", email) as { item: FeedItem };
    env.threads.thr_run1!.archivedAt = 1;
    await env.feed.act(item.id, "send");
    expect(env.spawned).toHaveLength(1);
    expect(env.spawned[0]!.prompt.startsWith("[bb automation due:aut_comms]")).toBe(true);
    expect(env.spawned[0]!.projectId).toBe("prj_1");
    expect(env.sent[0]!.threadId).toBe("thr_spawned");
  });

  it("a runner's item reaches the runner's thread now", async () => {
    const env = scheduled();
    const { item } = await env.feed.publishFromThread("thr_r1", { ...email, key: "r" }) as { item: FeedItem };
    expect(item.publisher).toMatchObject({ type: "runner", id: "run_digest", title: "Digest" });
    env.runner.thread = "thr_r2";
    env.threads.thr_r2 = { title: "Digest · Runner" };
    await env.feed.act(item.id, "send");
    expect(env.sent.map((each) => each.threadId)).toEqual(["thr_r2"]);
  });

  it("an archived ordinary thread gets no message: the item says the publisher is gone", async () => {
    const env = scheduled();
    env.threads.thr_plain = { title: "Inbox sweep", archivedAt: 1 };
    const { item } = await env.feed.publishFromThread("thr_plain", { ...email, key: "x" }) as { item: FeedItem };
    expect((await env.feed.act(item.id, "send")).outcome).toMatchObject({ ok: false, gone: true });
    expect(env.sent).toHaveLength(0);
  });
});
