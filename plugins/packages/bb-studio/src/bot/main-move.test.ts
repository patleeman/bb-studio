import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { migratedPluginDb } from "../test/migrated-db";
import { MainMoves, mainMigrateCli, MOVES_KEY, type MainMoveDeps, type MoveRecord } from "./main-move";

type Thread = ReturnType<typeof makeThreadResponse>;
const dispose: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const fn of dispose.splice(0)) await fn(); });

function setup(extra: Partial<MainMoveDeps> = {}) {
  const threads = new Map<string, Thread>();
  const add = (fields: Partial<Thread> & { id: string }) => { const thread = makeThreadResponse({ projectId: "proj_personal", providerId: "codex", status: "idle", ...fields }); threads.set(thread.id, thread); return thread; };
  const environments: Record<string, { id: string; hostId: string }> = { env_mac: { id: "env_mac", hostId: "host_mac" }, env_b: { id: "env_b", hostId: "host_b" } };
  add({ id: "thr_main", title: "Jarvis", environmentId: "env_mac" });
  add({ id: "thr_conv", title: "Taxes", environmentId: "env_mac" });
  let count = 0;
  const spawn = vi.fn(async (args: { projectId: string; title?: string; environment: { type: string; machine?: { hostId: string } }; input?: unknown[] }) => {
    const id = `thr_new${++count}`;
    const env = `env_new${count}`;
    environments[env] = { id: env, hostId: args.environment.type === "provider" ? args.environment.machine!.hostId : args.environment.type === "reuse" ? "host_b" : "host_server" };
    return add({ id, projectId: args.projectId, title: args.title ?? null, environmentId: env, status: "active" });
  });
  const get = vi.fn(async ({ threadId }: { threadId: string }) => { const t = threads.get(threadId); if (!t) throw Object.assign(new Error("Not found"), { status: 404 }); return t; });
  const archive = vi.fn(async ({ threadId }: { threadId: string }) => { threads.set(threadId, { ...threads.get(threadId)!, archivedAt: 5 }); return { ok: true }; });
  const unarchive = vi.fn(async ({ threadId }: { threadId: string }) => { threads.set(threadId, { ...threads.get(threadId)!, archivedAt: null }); return { ok: true }; });
  const automations: { id: string; projectId: string; execution: Record<string, unknown> }[] = [
    { id: "a_main", projectId: "proj_personal", execution: { targetThreadId: "thr_main", prompt: "Check mail", environment: { type: "reuse", environmentId: "env_mac" } } },
    { id: "a_other", projectId: "proj_work", execution: { targetThreadId: "thr_other", prompt: "x" } },
  ];
  const pushSet = vi.fn();
  const callRpc = vi.fn(async ({ pluginId, method, input }: { pluginId: string; method: string; input: Record<string, unknown> }) => {
    if (pluginId === "automations" && method === "automations_list") return automations.filter((a) => a.projectId === input.projectId);
    if (pluginId === "automations" && method === "automations_update") { const row = automations.find((a) => a.id === input.automationId)!; row.execution = input.execution as Record<string, unknown>; return row; }
    if (method === "threadNotifications.list") return { threads: Object.fromEntries((input.threadIds as string[]).map((id) => [id, { own: id === "thr_main" ? "all" : "inherit" }])) };
    if (method === "threadNotifications.set") { pushSet(input); return { ok: true }; }
    return {};
  });
  const hosts = [{ id: "host_mac", name: "laptop", status: "connected" }, { id: "host_b", name: "box-b", status: "connected" }];
  const { bb, harness } = createFakePluginHost({ pluginId: "studio", sdk: {
    threads: { get: get as never, spawn: spawn as never, archive: archive as never, unarchive: unarchive as never, defaultExecutionOptions: async () => ({ model: "gpt", reasoningLevel: "high", permissionMode: "full" }) as never },
    environments: {
      get: (async ({ environmentId }: { environmentId: string }) => environments[environmentId] ?? (() => { throw new Error("no env"); })()) as never,
      listProviders: (async () => [{ id: "personal-workspace", acceptsEmptyInputs: true, availability: { status: "available" }, machineAvailability: {} }]) as never,
    },
    hosts: { list: async () => hosts as never },
    projects: { list: (async () => [{ id: "proj_personal" }, { id: "proj_work" }]) as never },
    plugins: { callRpc: callRpc as never },
  } });
  dispose.push(() => harness.lifecycle.dispose());
  const db = migratedPluginDb();
  dispose.push(() => { db.close(); });
  const signals = mkdtempSync(join(tmpdir(), "main-move-"));
  dispose.push(() => rmSync(signals, { recursive: true, force: true }));
  mkdirSync(join(signals, "sources", "mail"), { recursive: true });
  writeFileSync(join(signals, "sources", "mail", "source.json"), JSON.stringify({ mode: "poll", command: ["true"], owner: "thr_main" }));
  const bot = { id: "bot_main", name: "Jarvis", threadId: "thr_main" as string | null, primary: true };
  const kvStore = new Map<string, unknown>();
  const pointMain = vi.fn(async (_botId: string, threadId: string) => { bot.threadId = threadId; });
  const conversations: Record<string, { botId: string; kind: "conversation" | "worker"; isMain?: boolean }> = { thr_conv: { botId: "bot_main", kind: "conversation" }, thr_worker: { botId: "bot_main", kind: "worker" } };
  const recordConversation = vi.fn();
  const history = vi.fn(async (threadId: string, input: { title: string }) => `# ${input.title}\nhistory of ${threadId}`);
  const moves = new MainMoves({
    db: db as never, sdk: bb.sdk,
    kv: { get: async <T>(key: string) => kvStore.get(key) as T | undefined, set: async (key, value) => { kvStore.set(key, structuredClone(value)); } },
    bot: (ref) => (!ref || ref === bot.id || ref.toLowerCase() === "jarvis" ? bot : null),
    pointMain, conversation: (id) => conversations[id] ?? null, recordConversation, history,
    signalsRoot: () => signals, automationsOff: async () => false, changed: () => {},
    ...extra,
  });
  return { moves, threads, add, spawn, archive, unarchive, automations, callRpc, pushSet, db, signals, bot, kvStore, pointMain, recordConversation, history, environments };
}

it("moves Main to another machine: a new thread there with the handoff, Main pointed at it, everything re-pointed, the old one archived", async () => {
  const t = setup();
  t.db.prepare("INSERT INTO tasks (id, record, owner, state, origin, created_at, updated_at) VALUES ('t1', '{}', 'thread:thr_main', 'open', 'agent', 1, 1)").run();
  t.db.prepare("INSERT INTO feed_route_threads (thread_id, publisher_type, publisher_id, bot_id, spawned, created_at) VALUES ('thr_main', 'thread', 'thr_main', 'bot_main', 0, 1)").run();
  t.db.prepare("INSERT INTO feed_publishers (bot_id, publisher_type, publisher_id) VALUES ('bot_main', 'thread', 'thr_main')").run();
  const result = await t.moves.migrate({ machine: "box-b" });

  expect(result.results).toHaveLength(1);
  const [moved] = result.results;
  expect(moved).toMatchObject({ kind: "main", oldThreadId: "thr_main", newThreadId: "thr_new1", status: "moved" });
  const spawned = t.spawn.mock.calls[0]![0] as unknown as Record<string, unknown>;
  expect(spawned).toMatchObject({ projectId: "proj_personal", title: "Jarvis", providerId: "codex", model: "gpt", environment: { type: "provider", environmentProviderId: "personal-workspace", machine: { type: "existing", hostId: "host_b" } }, pluginMetadata: { bot: "bot_main", handoffFrom: "thr_main" } });
  expect(JSON.stringify(spawned.input)).toContain("history of thr_main");
  expect(t.history.mock.calls[0]![1].title).toBe("Jarvis's Main moved to box-b");
  expect(t.pointMain).toHaveBeenCalledWith("bot_main", "thr_new1", "thr_main");
  // Main moved before the old one was archived (the heal on archive sees a thread that isn't Main).
  expect(t.pointMain.mock.invocationCallOrder[0]!).toBeLessThan(t.archive.mock.invocationCallOrder[0]!);
  expect(t.threads.get("thr_main")!.archivedAt).toBe(5);
  expect(t.automations[0]!.execution).toMatchObject({ targetThreadId: "thr_new1", environment: { type: "reuse", environmentId: "env_new1" }, prompt: "Check mail" });
  expect(t.automations[1]!.execution.targetThreadId).toBe("thr_other");
  expect((t.db.prepare("SELECT owner FROM tasks WHERE id = 't1'").get() as { owner: string }).owner).toBe("thread:thr_new1");
  expect(t.db.prepare("SELECT thread_id, publisher_id FROM feed_route_threads").all()).toEqual([{ thread_id: "thr_new1", publisher_id: "thr_new1" }]);
  expect(t.db.prepare("SELECT publisher_id FROM feed_publishers").all()).toEqual([{ publisher_id: "thr_new1" }]);
  expect(JSON.parse(readFileSync(join(t.signals, "sources", "mail", "source.json"), "utf8")).owner).toBe("thr_new1");
  expect(t.pushSet).toHaveBeenCalledWith({ threadId: "thr_new1", level: "all" });
  expect(t.db.prepare("SELECT old_thread_id, new_thread_id, project_id, lead, archived FROM project_thread_handoffs").all()).toEqual([{ old_thread_id: "thr_main", new_thread_id: "thr_new1", project_id: "proj_personal", lead: 1, archived: 1 }]);
  const records = t.kvStore.get(MOVES_KEY) as MoveRecord[];
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({ state: "moved", oldThreadId: "thr_main", newThreadId: "thr_new1", hostId: "host_b", target: "host:host_b", fromHostId: "host_mac", warnings: [] });
  expect(records[0]!.repointed).toMatchObject({ automations: 1, tasks: 1, signals: 1, pushLevel: true });
});

it("is idempotent: a second run finds Main already on that machine and starts nothing", async () => {
  const t = setup();
  await t.moves.migrate({ machine: "host_b" });
  const again = await t.moves.migrate({ machine: "box-b" });
  expect(again.results[0]).toMatchObject({ status: "already-there", oldThreadId: "thr_new1" });
  expect(t.spawn).toHaveBeenCalledTimes(1);
  // To the server's own workspace: no host id up front, so the record says it was made there.
  const server = setup();
  await server.moves.migrate({ machine: "server" });
  server.threads.set("thr_new1", { ...server.threads.get("thr_new1")!, status: "idle" });
  expect((await server.moves.migrate({ machine: null })).results[0]!.status).toBe("already-there");
  expect(server.spawn).toHaveBeenCalledTimes(1);
  expect(server.spawn.mock.calls[0]![0].environment).toEqual({ type: "project-default" });
});

it("does nothing for a Main already on the target machine", async () => {
  const t = setup();
  const result = await t.moves.migrate({ machine: "laptop" });
  expect(result.results[0]!.status).toBe("already-there");
  expect(t.spawn).not.toHaveBeenCalled();
  expect(t.archive).not.toHaveBeenCalled();
});

it("refuses while Main is working", async () => {
  const t = setup();
  t.threads.set("thr_main", { ...t.threads.get("thr_main")!, status: "active" });
  await expect(t.moves.migrate({ machine: "box-b" })).rejects.toThrow(/Main is working/);
  expect(t.spawn).not.toHaveBeenCalled();
  expect(t.kvStore.get(MOVES_KEY)).toBeUndefined();
});

it("resumes a move that stopped after the new thread started, without a second thread", async () => {
  const t = setup();
  t.pointMain.mockRejectedValueOnce(new Error("heartbeat failed"));
  await expect(t.moves.migrate({ machine: "box-b" })).rejects.toThrow("heartbeat failed");
  expect(t.threads.get("thr_main")!.archivedAt ?? null).toBeNull();
  const result = await t.moves.migrate({ machine: "box-b" });
  expect(result.results[0]).toMatchObject({ status: "moved", newThreadId: "thr_new1" });
  expect(t.spawn).toHaveBeenCalledTimes(1);
  expect(t.bot.threadId).toBe("thr_new1");
});

it("moves the conversations asked for, and refuses a thread that isn't the Bot's conversation", async () => {
  const t = setup();
  const result = await t.moves.migrate({ environmentId: "env_b", includeConversations: ["thr_conv"] });
  expect(result.results.map((each) => [each.kind, each.oldThreadId, each.newThreadId, each.status])).toEqual([["main", "thr_main", "thr_new1", "moved"], ["conversation", "thr_conv", "thr_new2", "moved"]]);
  expect(t.spawn.mock.calls[1]![0]).toMatchObject({ environment: { type: "reuse", environmentId: "env_b" }, pluginMetadata: { botConversation: "bot_main", continuedFrom: { threadId: "thr_conv" } } });
  expect(t.recordConversation).toHaveBeenCalledWith("thr_new2", "bot_main");
  expect(t.threads.get("thr_conv")!.archivedAt).toBe(5);
  const other = setup();
  await expect(other.moves.migrate({ machine: "box-b", includeConversations: ["thr_worker"] })).rejects.toThrow(/isn't one of Jarvis's conversations/);
});

it("rolls back: the old Main is unarchived and Main again, re-pointing undone, the new thread archived", async () => {
  const t = setup();
  await t.moves.migrate({ machine: "box-b" });
  t.threads.set("thr_new1", { ...t.threads.get("thr_new1")!, status: "idle" });
  const record = await t.moves.rollback({});
  expect(record.state).toBe("rolled-back");
  expect(t.unarchive).toHaveBeenCalledWith({ threadId: "thr_main" });
  expect(t.pointMain).toHaveBeenLastCalledWith("bot_main", "thr_main", "thr_new1");
  expect(t.automations[0]!.execution).toMatchObject({ targetThreadId: "thr_main", environment: { type: "reuse", environmentId: "env_mac" } });
  expect(JSON.parse(readFileSync(join(t.signals, "sources", "mail", "source.json"), "utf8")).owner).toBe("thr_main");
  expect(t.threads.get("thr_new1")!.archivedAt).toBe(5);
  expect(t.db.prepare("SELECT COUNT(*) AS n FROM project_thread_handoffs").get()).toEqual({ n: 0 });
  await expect(t.moves.rollback({})).rejects.toThrow(/No move/);
});

it("CLI: moves, reports status and rolls back", async () => {
  const t = setup();
  const moved = await mainMigrateCli(["box-b", "--bot", "jarvis"], t.moves);
  expect(moved.exitCode).toBe(0);
  expect(moved.stdout).toContain("Main thr_main → thr_new1 (moved, on box-b)");
  expect(moved.stdout).toMatch(/bbs? studio main-migrate rollback thr_main/);
  const status = await mainMigrateCli(["status", "--json"], t.moves);
  expect(JSON.parse(status.stdout!)[0]).toMatchObject({ state: "moved", newThreadId: "thr_new1" });
  t.threads.set("thr_new1", { ...t.threads.get("thr_new1")!, status: "idle" });
  const back = await mainMigrateCli(["rollback", "thr_main"], t.moves);
  expect(back.stdout).toContain("thr_main is back as Main");
  expect((await mainMigrateCli([], t.moves)).exitCode).toBe(2);
  expect((await mainMigrateCli(["box-b", "--conversation"], t.moves)).exitCode).toBe(2);
});
