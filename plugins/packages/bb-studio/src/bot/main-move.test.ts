import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { migratedPluginDb } from "../test/migrated-db";
import { askGuard, INSTANT_CHAT } from "../test/ask-lock-fixture";
import { TaskStore } from "../tasks/store";
import { threadHolds } from "../thread-holds";
import { AGENT_REFUSAL, MainMoves, mainMigrateCli, mainMoveRpc, MOVES_KEY, type MainMoveDeps, type MoveRecord } from "./main-move";

const quiet = vi.hoisted(() => [] as string[]);
vi.mock("./finish", async (importOriginal) => {
  const real = await importOriginal<typeof import("./finish")>();
  return { ...real, archiveQuietly: async (threadId: string, archive: () => Promise<unknown>) => { quiet.push(threadId); return real.archiveQuietly(threadId, archive); } };
});

type Thread = ReturnType<typeof makeThreadResponse>;
const dispose: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const fn of dispose.splice(0)) await fn(); quiet.length = 0; });

function setup(extra: Partial<MainMoveDeps> = {}) {
  const threads = new Map<string, Thread>();
  const add = (fields: Partial<Thread> & { id: string }) => { const thread = makeThreadResponse({ projectId: "proj_personal", providerId: "codex", status: "idle", ...fields }); threads.set(thread.id, thread); return thread; };
  const environments: Record<string, { id: string; hostId: string }> = { env_mac: { id: "env_mac", hostId: "host_laptop" }, env_b: { id: "env_b", hostId: "host_b" }, env_srv: { id: "env_srv", hostId: "host_server" } };
  add({ id: "thr_main", title: "Jarvis", environmentId: "env_mac" });
  add({ id: "thr_conv", title: "Taxes", environmentId: "env_mac" });
  let count = 0;
  const heldDuringSpawn: boolean[] = [];
  const spawn = vi.fn(async (args: { projectId: string; title?: string; environment: { type: string; machine?: { hostId: string } }; input?: unknown[] }) => {
    heldDuringSpawn.push(threadHolds.isHeld("thr_main"));
    const id = `thr_new${++count}`;
    const env = `env_new${count}`;
    environments[env] = { id: env, hostId: args.environment.type === "provider" ? args.environment.machine!.hostId : args.environment.type === "reuse" ? "host_b" : "host_server" };
    return add({ id, projectId: args.projectId, title: args.title ?? null, environmentId: env, status: "idle" });
  });
  const get = vi.fn(async ({ threadId }: { threadId: string }) => { const t = threads.get(threadId); if (!t) throw Object.assign(new Error("Not found"), { status: 404 }); return t; });
  const archive = vi.fn(async ({ threadId }: { threadId: string }) => { threads.set(threadId, { ...threads.get(threadId)!, archivedAt: 5 }); return { ok: true }; });
  const unarchive = vi.fn(async ({ threadId }: { threadId: string }) => { threads.set(threadId, { ...threads.get(threadId)!, archivedAt: null }); return { ok: true }; });
  const send = vi.fn(async (_args: { threadId: string; input: { text: string }[] }) => ({}));
  // The old thread's events: what the handoff read, then what came after.
  const events: { seq: number; type: string; data?: unknown }[] = [{ seq: 10, type: "item/completed" }];
  const automations: { id: string; projectId: string; enabled: boolean; execution: Record<string, unknown> }[] = [
    { id: "a_main", projectId: "proj_personal", enabled: true, execution: { targetThreadId: "thr_main", prompt: "Check mail", environment: { type: "reuse", environmentId: "env_mac" } } },
    { id: "a_other", projectId: "proj_work", enabled: true, execution: { targetThreadId: "thr_other", prompt: "x" } },
  ];
  const pushSet = vi.fn();
  const callRpc = vi.fn(async ({ pluginId, method, input }: { pluginId: string; method: string; input: Record<string, unknown> }) => {
    const row = automations.find((a) => a.id === input.automationId);
    if (pluginId === "automations" && method === "automations_list") return automations.filter((a) => a.projectId === input.projectId);
    if (pluginId === "automations" && method === "automations_update") { row!.execution = input.execution as Record<string, unknown>; return row; }
    if (pluginId === "automations" && (method === "automations_pause" || method === "automations_resume")) { row!.enabled = method === "automations_resume"; return row; }
    if (method === "threadNotifications.list") return { threads: Object.fromEntries((input.threadIds as string[]).map((id) => [id, { own: id === "thr_main" ? "all" : "inherit" }])) };
    if (method === "threadNotifications.set") { pushSet(input); return { ok: true }; }
    return {};
  });
  const hosts = [{ id: "host_laptop", name: "laptop", status: "connected" }, { id: "host_b", name: "box-b", status: "connected" }, { id: "host_server", name: "srv", status: "connected" }];
  const { bb, harness } = createFakePluginHost({ pluginId: "studio", sdk: {
    threads: {
      get: get as never, spawn: spawn as never, archive: archive as never, unarchive: unarchive as never, send: send as never,
      defaultExecutionOptions: async () => ({ model: "gpt", reasoningLevel: "high", permissionMode: "full" }) as never,
      events: { list: (async (q: { order?: string; afterSeq?: string }) => q.order === "desc" ? events.slice(-1) : events.filter((e) => e.seq > Number(q.afterSeq ?? 0))) as never } as never,
    },
    environments: {
      get: (async ({ environmentId }: { environmentId: string }) => environments[environmentId] ?? (() => { throw new Error("no env"); })()) as never,
      listProviders: (async () => [{ id: "personal-workspace", acceptsEmptyInputs: true, availability: { status: "available" }, machineAvailability: {} }]) as never,
    },
    hosts: { list: async () => hosts as never },
    system: { config: (async () => ({ primaryHostId: "host_server" })) as never } as never,
    projects: { list: (async () => [{ id: "proj_personal" }, { id: "proj_work" }]) as never },
    plugins: { callRpc: callRpc as never },
  } });
  dispose.push(() => harness.lifecycle.dispose());
  const db = migratedPluginDb();
  dispose.push(() => { db.close(); });
  const bot = { id: "bot_main", name: "Jarvis", threadId: "thr_main" as string | null, primary: true };
  const kvStore = new Map<string, unknown>();
  const pointMain = vi.fn(async (_botId: string, threadId: string) => { bot.threadId = threadId; });
  const conversations: Record<string, { botId: string; kind: "conversation" | "worker"; isMain?: boolean }> = { thr_conv: { botId: "bot_main", kind: "conversation" }, thr_worker: { botId: "bot_main", kind: "worker" } };
  const recordConversation = vi.fn();
  const history = vi.fn(async (threadId: string, input: { title: string; detail: string }) => `# ${input.title}\n${input.detail}\nhistory of ${threadId}`);
  const repointOwner = vi.fn(async (from: string, to: string) => (from === "thr_main" || to === "thr_main" ? 1 : 0));
  const moves = new MainMoves({
    db: db as never, sdk: bb.sdk,
    kv: { get: async <T>(key: string) => structuredClone(kvStore.get(key)) as T | undefined, set: async (key, value) => { kvStore.set(key, structuredClone(value)); } },
    bot: (ref) => (!ref || ref === bot.id || ref.toLowerCase() === "jarvis" ? bot : null),
    pointMain, conversation: (id) => conversations[id] ?? null, recordConversation, history,
    signals: () => ({ repointOwner }), automationsOff: async () => false, changed: () => {},
    ...extra,
  });
  const records = () => (kvStore.get(MOVES_KEY) ?? []) as MoveRecord[];
  const idle = (id: string) => threads.set(id, { ...threads.get(id)!, status: "idle" });
  return { moves, threads, add, spawn, get, archive, unarchive, send, events, automations, callRpc, pushSet, db, bot, kvStore, records, pointMain, recordConversation, history, repointOwner, environments, heldDuringSpawn, idle };
}

it("moves Main to another machine: held while the handoff is built, Main pointed at the new thread, everything re-pointed, the old one archived quietly", async () => {
  const t = setup();
  const tasks = new TaskStore(t.db as never);
  t.db.prepare("INSERT INTO feed_route_threads (thread_id, publisher_type, publisher_id, bot_id, spawned, created_at) VALUES ('thr_main', 'thread', 'thr_main', 'bot_main', 0, 1)").run();
  t.db.prepare("INSERT INTO feed_publishers (bot_id, publisher_type, publisher_id) VALUES ('bot_main', 'thread', 'thr_main')").run();
  t.db.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, is_main, owner_conversation_id, source, created_at, updated_at) VALUES ('thr_w', 'bot_main', 'worker', 0, 'thr_main', 'agent', 1, 1)").run();
  const task = await seedTask(tasks);

  const result = await t.moves.migrate({ machine: "box-b" });

  expect(result.results).toEqual([expect.objectContaining({ kind: "main", oldThreadId: "thr_main", newThreadId: "thr_new1", status: "moved" })]);
  const spawned = t.spawn.mock.calls[0]![0] as unknown as Record<string, unknown>;
  expect(spawned).toMatchObject({ projectId: "proj_personal", title: "Jarvis", providerId: "codex", model: "gpt", environment: { type: "provider", environmentProviderId: "personal-workspace", machine: { type: "existing", hostId: "host_b" } }, pluginMetadata: { bot: "bot_main", handoffFrom: "thr_main" } });
  expect(JSON.stringify(spawned.input)).toContain("history of thr_main");
  // Another host than the server: the transcript path isn't there, so it says to read the old thread instead.
  expect(t.history.mock.calls[0]![1].detail).toContain("The transcript file named below is on the server");
  // The old thread was held while the handoff was read and the new thread started; not after.
  expect(t.heldDuringSpawn).toEqual([true]);
  expect(threadHolds.isHeld("thr_main")).toBe(false);
  expect(t.pointMain).toHaveBeenCalledWith("bot_main", "thr_new1", "thr_main");
  expect(t.pointMain.mock.invocationCallOrder[0]!).toBeLessThan(t.archive.mock.invocationCallOrder[0]!);
  expect(quiet).toEqual(["thr_main"]);
  expect(t.threads.get("thr_main")!.archivedAt).toBe(5);
  // BB automation: off during the move, then aimed at the new thread (and its environment) and on again.
  expect(t.callRpc.mock.calls.filter(([c]) => c.method === "automations_pause").map(([c]) => c.input.automationId)).toEqual(["a_main"]);
  expect(t.automations[0]).toMatchObject({ enabled: true, execution: { targetThreadId: "thr_new1", environment: { type: "reuse", environmentId: "env_new1" }, prompt: "Check mail" } });
  expect(t.automations[1]).toMatchObject({ enabled: true, execution: { targetThreadId: "thr_other" } });
  // Tasks through TaskStore: the record it reads, not only the index column.
  expect(tasks.find(task)).toMatchObject({ owner: "thread:thr_new1", conversation: "thr_new1" });
  expect(t.db.prepare("SELECT owner, conversation FROM tasks").get()).toEqual({ owner: "thread:thr_new1", conversation: "thr_new1" });
  expect(t.db.prepare("SELECT thread_id, publisher_id FROM feed_route_threads").all()).toEqual([{ thread_id: "thr_new1", publisher_id: "thr_new1" }]);
  expect(t.db.prepare("SELECT publisher_id FROM feed_publishers").all()).toEqual([{ publisher_id: "thr_new1" }]);
  expect(t.db.prepare("SELECT owner_conversation_id FROM bot_threads WHERE thread_id = 'thr_w'").get()).toEqual({ owner_conversation_id: "thr_new1" });
  expect(t.repointOwner).toHaveBeenCalledWith("thr_main", "thr_new1");
  expect(t.pushSet).toHaveBeenCalledWith({ threadId: "thr_new1", level: "all" });
  expect(t.db.prepare("SELECT old_thread_id, new_thread_id, project_id, lead, archived FROM project_thread_handoffs").all()).toEqual([{ old_thread_id: "thr_main", new_thread_id: "thr_new1", project_id: "proj_personal", lead: 1, archived: 1 }]);
  expect(t.records()).toEqual([expect.objectContaining({ phase: "moved", oldThreadId: "thr_main", newThreadId: "thr_new1", hostId: "host_b", target: "host:host_b", fromHostId: "host_laptop", handoffSeq: 10, paused: [], warnings: [] })]);
  expect(t.records()[0]!.repointed).toMatchObject({ automations: 1, tasks: 1, signals: 1, workers: 1, pushLevel: true });
});

it("won't move an Instant chat to a new thread, and moves nothing when one is named, until Ask hands it off", async () => {
  const { asks, refuseAsk } = askGuard("thr_conv");
  const t = setup({ refuseAsk });
  await expect(t.moves.migrate({ environmentId: "env_b", includeConversations: ["thr_conv"] })).rejects.toThrow(INSTANT_CHAT);
  expect(t.spawn).not.toHaveBeenCalled();
  expect(t.archive).not.toHaveBeenCalled();
  expect(t.records()).toEqual([]);
  // Its Main isn't one: as a Main, it's refused where it would move.
  asks.add("thr_main");
  await expect(t.moves.migrate({ environmentId: "env_b" })).rejects.toThrow(INSTANT_CHAT);
  expect(t.spawn).not.toHaveBeenCalled();
  // Handed off, they're ordinary threads.
  asks.clear();
  const result = await t.moves.migrate({ environmentId: "env_b", includeConversations: ["thr_conv"] });
  expect(result.results.map((each) => [each.oldThreadId, each.status])).toEqual([["thr_main", "moved"], ["thr_conv", "moved"]]);
});

/** A task owned by the old Main in its conversation, made the way Studio makes them. */
async function seedTask(tasks: TaskStore): Promise<string> {
  const { task: taskSchema } = await import("../tasks/contract");
  const now = Date.now();
  const task = taskSchema.parse({ id: "task_1", title: "Pay the bill", owner: "thread:thr_main", conversation: "thr_main", state: "todo", origin: "task", createdAt: now, updatedAt: now });
  tasks.write(task);
  return task.id;
}

it("is idempotent, and knows a Main already on the server without a record", async () => {
  const t = setup();
  await t.moves.migrate({ machine: "host_b" });
  expect((await t.moves.migrate({ machine: "box-b" })).results[0]).toMatchObject({ status: "already-there", oldThreadId: "thr_new1" });
  expect(t.spawn).toHaveBeenCalledTimes(1);
  const server = setup();
  server.threads.set("thr_main", { ...server.threads.get("thr_main")!, environmentId: "env_srv" });
  expect((await server.moves.migrate({ machine: "server" })).results[0]!.status).toBe("already-there");
  expect(server.spawn).not.toHaveBeenCalled();
});

it("refuses while Main is working, pending or provisioning, and lets it go", async () => {
  for (const status of ["active", "pending", "provisioning"] as const) {
    const t = setup();
    t.threads.set("thr_main", { ...t.threads.get("thr_main")!, status: status as Thread["status"] });
    await expect(t.moves.migrate({ machine: "box-b" })).rejects.toThrow(/is working/);
    expect(t.spawn).not.toHaveBeenCalled();
    expect(threadHolds.isHeld("thr_main")).toBe(false);
    expect(t.records()).toEqual([]);
  }
});

it("a failure before Main moved lets the old thread go and turns its automations back on; a rerun finishes without a second thread", async () => {
  const t = setup();
  t.pointMain.mockRejectedValueOnce(new Error("heartbeat failed"));
  await expect(t.moves.migrate({ machine: "box-b" })).rejects.toThrow("heartbeat failed");
  expect(threadHolds.isHeld("thr_main")).toBe(false);
  expect(t.automations[0]).toMatchObject({ enabled: true, execution: { targetThreadId: "thr_main" } });
  expect(t.records()[0]).toMatchObject({ phase: "spawned", newThreadId: "thr_new1", paused: [] });
  const result = await t.moves.migrate({ machine: "box-b" });
  expect(result.results[0]).toMatchObject({ status: "moved", newThreadId: "thr_new1" });
  expect(t.spawn).toHaveBeenCalledTimes(1);
  expect(t.bot.threadId).toBe("thr_new1");
  expect(t.automations[0]).toMatchObject({ enabled: true, execution: { targetThreadId: "thr_new1" } });
});

it("resumes after Main moved: the remaining phases run (no already-there, no second thread), for the server target too", async () => {
  for (const machine of ["box-b", "server"]) {
    const t = setup();
    t.archive.mockRejectedValueOnce(new Error("BB down"));
    await expect(t.moves.migrate({ machine })).rejects.toThrow("BB down");
    expect(t.bot.threadId).toBe("thr_new1");
    expect(t.records()[0]!.phase).toBe("repointed");
    expect(t.db.prepare("SELECT archived FROM project_thread_handoffs").get()).toEqual({ archived: 0 });
    const result = await t.moves.migrate({ machine });
    expect(result.results[0]).toMatchObject({ status: "moved", oldThreadId: "thr_main", newThreadId: "thr_new1" });
    expect(t.spawn).toHaveBeenCalledTimes(1);
    expect(t.threads.get("thr_main")!.archivedAt).toBe(5);
    expect(t.records()[0]!.phase).toBe("moved");
  }
});

it("a resume checks the target, the old thread and the new one", async () => {
  const t = setup();
  t.pointMain.mockRejectedValueOnce(new Error("stop"));
  await expect(t.moves.migrate({ machine: "box-b" })).rejects.toThrow("stop");
  await expect(t.moves.migrate({ machine: "server" })).rejects.toThrow(/stopped at "spawned". Run it again with that target/);
  t.threads.set("thr_main", { ...t.threads.get("thr_main")!, status: "active" });
  await expect(t.moves.migrate({ machine: "box-b" })).rejects.toThrow(/is working/);
  t.idle("thr_main");
  t.threads.set("thr_new1", { ...t.threads.get("thr_new1")!, archivedAt: 9 });
  await expect(t.moves.migrate({ machine: "box-b" })).rejects.toThrow(/new thread thr_new1 is gone or archived/);
  expect(t.pointMain).toHaveBeenCalledTimes(1);
  expect(t.spawn).toHaveBeenCalledTimes(1);
});

it("doesn't archive an old thread that got busy during the move; turns it got are passed on when it finishes", async () => {
  const t = setup();
  t.pointMain.mockImplementationOnce(async (_bot, threadId) => {
    t.bot.threadId = threadId;
    // The user typed into the old thread while the move ran.
    t.events.push({ seq: 11, type: "client/turn/requested" }, { seq: 12, type: "item/completed", data: { item: { type: "agentMessage", text: "Paid the bill." } } });
    t.threads.set("thr_main", { ...t.threads.get("thr_main")!, status: "active" });
  });
  await expect(t.moves.migrate({ machine: "box-b" })).rejects.toThrow(/old thread thr_main is working/);
  expect(t.archive).not.toHaveBeenCalled();
  expect(t.records()[0]!.phase).toBe("repointed");
  t.idle("thr_main");
  await t.moves.migrate({ machine: "box-b" });
  const catchUp = t.send.mock.calls.find(([c]) => c.threadId === "thr_new1")![0];
  expect(catchUp.input[0]!.text).toContain("got 1 more turn");
  expect(catchUp.input[0]!.text).toContain("Paid the bill.");
  expect(t.threads.get("thr_main")!.archivedAt).toBe(5);
});

it("a send of Studio's own while Main is held waits and goes to the new Main", async () => {
  const t = setup();
  let redirected: Promise<string> | null = null;
  t.spawn.mockImplementationOnce(async (args) => {
    redirected = threadHolds.redirect("thr_main");
    return t.add({ id: "thr_new1", projectId: args.projectId, title: args.title ?? null, environmentId: "env_b", status: "idle" });
  });
  await t.moves.migrate({ machine: "box-b" });
  expect(await redirected).toBe("thr_new1");
});

it("moves the conversations asked for, and refuses a thread that isn't the Bot's conversation", async () => {
  const t = setup();
  const result = await t.moves.migrate({ environmentId: "env_b", includeConversations: ["thr_conv"] });
  expect(result.results.map((each) => [each.kind, each.oldThreadId, each.newThreadId, each.status])).toEqual([["main", "thr_main", "thr_new1", "moved"], ["conversation", "thr_conv", "thr_new2", "moved"]]);
  expect(t.spawn.mock.calls[1]![0]).toMatchObject({ environment: { type: "reuse", environmentId: "env_b" }, pluginMetadata: { botConversation: "bot_main", continuedFrom: { threadId: "thr_conv" } } });
  expect(t.recordConversation).toHaveBeenCalledWith("thr_new2", "bot_main");
  // Quietly: no Finish unarchives it or summarizes it.
  expect(quiet).toEqual(["thr_main", "thr_conv"]);
  expect((await t.moves.migrate({ environmentId: "env_b", includeConversations: ["thr_conv"] })).results[1]!.status).toBe("already-moved");
  const other = setup();
  await expect(other.moves.migrate({ machine: "box-b", includeConversations: ["thr_worker"] })).rejects.toThrow(/isn't one of Jarvis's conversations/);
});

it("rolls back: Main back first, then the chain link, re-pointing undone, the new thread archived quietly", async () => {
  const t = setup();
  await t.moves.migrate({ machine: "box-b" });
  quiet.length = 0;
  const record = await t.moves.rollback({});
  expect(record.phase).toBe("rolled-back");
  expect(t.unarchive).toHaveBeenCalledWith({ threadId: "thr_main" });
  expect(t.pointMain).toHaveBeenLastCalledWith("bot_main", "thr_main", "thr_new1");
  expect(t.automations[0]!.execution).toMatchObject({ targetThreadId: "thr_main", environment: { type: "reuse", environmentId: "env_mac" } });
  expect(t.repointOwner).toHaveBeenLastCalledWith("thr_new1", "thr_main");
  expect(quiet).toEqual(["thr_new1"]);
  expect(t.db.prepare("SELECT COUNT(*) AS n FROM project_thread_handoffs").get()).toEqual({ n: 0 });
  await expect(t.moves.rollback({})).rejects.toThrow(/No move/);
});

it("rollback keeps the chain link when Main can't move back, refuses an older move and a deleted old thread", async () => {
  const t = setup();
  await t.moves.migrate({ machine: "box-b" });
  t.pointMain.mockRejectedValueOnce(new Error("no"));
  await expect(t.moves.rollback({})).rejects.toThrow("no");
  expect(t.db.prepare("SELECT COUNT(*) AS n FROM project_thread_handoffs").get()).toEqual({ n: 1 });
  t.bot.threadId = "thr_elsewhere";
  await expect(t.moves.rollback({})).rejects.toThrow(/moved again since/);
  t.bot.threadId = "thr_new1";
  t.threads.delete("thr_main");
  await expect(t.moves.rollback({})).rejects.toThrow(/was deleted/);
});

it("rolls back a move that stopped before Main moved", async () => {
  const t = setup();
  t.pointMain.mockRejectedValueOnce(new Error("stop"));
  await expect(t.moves.migrate({ machine: "box-b" })).rejects.toThrow("stop");
  const record = await t.moves.rollback({});
  expect(record.phase).toBe("rolled-back");
  expect(t.bot.threadId).toBe("thr_main");
  expect(t.threads.get("thr_new1")!.archivedAt).toBe(5);
  expect(t.automations[0]).toMatchObject({ enabled: true, execution: { targetThreadId: "thr_main" } });
});

it("a feed item whose key the new thread already has doesn't stop the rest of the re-pointing", async () => {
  const t = setup();
  const item = (id: string, publisher: string) => t.db.prepare(`INSERT INTO feed_items (id, bot_id, publisher_type, publisher_id, publisher_title, key, kind, title, summary, payload, primary_action, secondary, priority, state, created_at, updated_at, edits)
    VALUES (?, 'bot_main', 'thread', ?, 'x', 'k', 'info', 't', 's', '{}', '{}', '[]', 'normal', 'new', 1, 1, '[]')`).run(id, publisher);
  item("f_old", "thr_main");
  item("f_new", "thr_new1");
  t.db.prepare("INSERT INTO feed_route_threads (thread_id, publisher_type, publisher_id, bot_id, spawned, created_at) VALUES ('thr_main', 'thread', 'thr_main', 'bot_main', 0, 1)").run();
  await t.moves.migrate({ machine: "box-b" });
  expect(t.records()[0]!.warnings).toEqual([expect.stringContaining("Feed: 1 item published by the old thread kept its name")]);
  expect(t.db.prepare("SELECT thread_id FROM feed_route_threads").all()).toEqual([{ thread_id: "thr_new1" }]);
});

it("RPCs refuse other plugins", async () => {
  const t = setup();
  const rpc = mainMoveRpc(t.moves);
  const plugin = { experimental_caller: { kind: "plugin", pluginId: "other" } };
  await expect(async () => rpc.bot_main_migrate({ machine: "box-b" }, plugin)).rejects.toThrow(/Only the user/);
  await expect(async () => rpc.bot_main_migrate_rollback({}, plugin)).rejects.toThrow(/Only the user/);
  await expect(async () => rpc.bot_main_moves({}, plugin)).rejects.toThrow(/Only the user/);
  expect(t.spawn).not.toHaveBeenCalled();
  expect((await rpc.bot_main_migrate({ machine: "box-b" }, { experimental_caller: { kind: "client" } })).results[0]!.status).toBe("moved");
});

it("CLI: refuses an agent's thread; moves, reports status by Bot name and rolls back", async () => {
  const t = setup();
  expect(await mainMigrateCli(["box-b"], t.moves, "thr_agent")).toEqual({ exitCode: 1, stderr: `${AGENT_REFUSAL}\n` });
  expect((await mainMigrateCli(["rollback"], t.moves, "thr_agent")).exitCode).toBe(1);
  expect(t.spawn).not.toHaveBeenCalled();
  const moved = await mainMigrateCli(["box-b", "--bot", "jarvis"], t.moves);
  expect(moved.exitCode).toBe(0);
  expect(moved.stdout).toContain("Main thr_main → thr_new1 (moved, on box-b)");
  expect(moved.stdout).toMatch(/bbs? studio main-migrate rollback thr_main/);
  const status = await mainMigrateCli(["status", "--bot", "Jarvis", "--json"], t.moves);
  expect(JSON.parse(status.stdout!)[0]).toMatchObject({ phase: "moved", newThreadId: "thr_new1" });
  const back = await mainMigrateCli(["rollback", "thr_main"], t.moves);
  expect(back.stdout).toContain("thr_main is back as Main");
  expect((await mainMigrateCli([], t.moves)).exitCode).toBe(2);
  expect((await mainMigrateCli(["box-b", "--conversation"], t.moves)).exitCode).toBe(2);
});

it("rollback sends what waited on the new thread to the old one only once Main is back there", async () => {
  const t = setup();
  await t.moves.migrate({ machine: "box-b" });
  let waiting: Promise<string> | null = null;
  t.pointMain.mockImplementationOnce(async () => { waiting = threadHolds.redirect("thr_new1"); throw new Error("heartbeat failed"); });
  await expect(t.moves.rollback({})).rejects.toThrow("heartbeat failed");
  // Main is still the new thread: what waited stays there.
  expect(await waiting).toBe("thr_new1");
  expect(threadHolds.isHeld("thr_new1")).toBe(false);
  t.pointMain.mockImplementationOnce(async (_bot, threadId) => { waiting = threadHolds.redirect("thr_new1"); t.bot.threadId = threadId; });
  await t.moves.rollback({});
  expect(await waiting).toBe("thr_main");
});

it("an automation turned off before a failure part way through pausing is turned back on", async () => {
  const t = setup();
  t.automations.push({ id: "a_main2", projectId: "proj_personal", enabled: true, execution: { targetThreadId: "thr_main", prompt: "Second" } });
  const real = t.callRpc.getMockImplementation()!;
  t.callRpc.mockImplementation(async (call) => {
    if (call.method === "automations_pause" && call.input.automationId === "a_main2") throw new Error("automations plugin down");
    return real(call);
  });
  await expect(t.moves.migrate({ machine: "box-b" })).rejects.toThrow("automations plugin down");
  expect(t.callRpc.mock.calls.filter(([c]) => c.method === "automations_resume").map(([c]) => c.input.automationId)).toEqual(["a_main"]);
  expect(t.automations.map((a) => [a.id, a.enabled])).toEqual([["a_main", true], ["a_other", true], ["a_main2", true]]);
  expect(t.records()[0]).toMatchObject({ phase: "started", paused: [] });
  expect(t.spawn).not.toHaveBeenCalled();
});
