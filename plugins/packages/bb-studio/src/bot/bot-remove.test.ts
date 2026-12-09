import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BOT_ID, Bots } from "./bot";
import { BOT_RUN_PREFIX, PERSONAL_PROJECT_ID, ProjectLeads } from "../project-lead";
import { ProfileStore, defaultProfiles } from "../ask/profiles";
import { migratedPluginDb } from "../test/migrated-db";
import { testScheduler } from "../test/scheduler-fixture";

const dispose: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of dispose.splice(0)) await fn(); });

type Thread = ReturnType<typeof makeThreadResponse>;

async function setup() {
  const threads = new Map<string, Thread>();
  let count = 0;
  const add = (fields: Partial<Thread> & { id: string }) => {
    const thread = makeThreadResponse({ projectId: PERSONAL_PROJECT_ID, providerId: "codex", updatedAt: 1000 + ++count, ...fields });
    threads.set(thread.id, thread);
    return thread;
  };
  const spawn = vi.fn(async (args: { projectId: string; title?: string; providerId?: string }) =>
    add({ id: `thr_${count + 1}`, projectId: args.projectId, title: args.title ?? null, providerId: args.providerId ?? "codex" }));
  const get = vi.fn(async ({ threadId }: { threadId: string }) => {
    const thread = threads.get(threadId);
    if (!thread) throw Object.assign(new Error("Not found"), { status: 404 });
    return thread;
  });
  const list = vi.fn(async (args: { sourceThreadId?: string; parentThreadId?: string; includeHidden?: boolean } = {}) =>
    [...threads.values()].filter((thread) =>
      (args.includeHidden || thread.visibility !== "hidden") &&
      (!args.sourceThreadId || thread.sourceThreadId === args.sourceThreadId) &&
      (!args.parentThreadId || thread.parentThreadId === args.parentThreadId)));
  const stop = vi.fn(async ({ threadId }: { threadId: string }) => {
    const existing = threads.get(threadId);
    if (existing) threads.set(threadId, { ...existing, status: "idle" });
    return {};
  });
  const archive = vi.fn(async ({ threadId }: { threadId: string }) => {
    const existing = threads.get(threadId);
    if (!existing) throw Object.assign(new Error("Not found"), { status: 404 });
    if (existing.archivedAt) throw new Error("Thread is already archived");
    threads.set(threadId, { ...existing, archivedAt: Date.now() });
    return { ok: true };
  });
  const callRpc = vi.fn(async ({ method }: { method: string }) => (method === "automations_list" ? [] : {}));

  const { bb, harness } = createFakePluginHost({
    pluginId: "studio",
    sdk: {
      threads: {
        spawn: spawn as never,
        get: get as never,
        list: list as never,
        stop: stop as never,
        archive: archive as never,
        delete: vi.fn(async () => ({})) as never,
        update: vi.fn(async () => ({})) as never,
        output: async () => ({ output: "" }),
        interactions: { list: (async () => []) as never } as never,
        events: { list: (async () => []) as never } as never,
        defaultExecutionOptions: (async () => ({ model: "gpt-5", reasoningLevel: "high", permissionMode: "accept-edits" })) as never,
      },
      plugins: { callRpc: callRpc as never, list: async () => ({ plugins: [] }), experimental_discoverRpc: async () => [] },
      providers: {
        list: (async () => [{ id: "codex", capabilities: { permissionModes: ["accept-edits", "auto", "full"] } }]) as never,
        models: (async () => ({ models: [{ id: "gpt-5", model: "gpt-5", isDefault: true }] })) as never,
      },
      projects: { defaultExecutionOptions: (async () => null) as never } as never,
    },
  });
  dispose.push(() => harness.lifecycle.dispose());

  const mem = migratedPluginDb();
  const db = mem as unknown as ReturnType<typeof bb.storage.database>;
  bb.storage.database = () => db;
  dispose.push(async () => { mem.close(); });

  const botsRef = { current: null as Bots | null };
  const clock = { now: Date.now() };
  const { engine, scheduler } = testScheduler(db, bb.sdk, clock);
  const leads = new ProjectLeads({
    db,
    sdk: bb.sdk,
    scheduler,
    changed: () => {},
    personalPrompt: () => botsRef.current!.prompt(),
    botPrompt: (key) => botsRef.current!.promptFor(key),
  });
  const changed = vi.fn();
  const onRemoved = vi.fn();
  const pauseRunners = vi.fn(async () => []);
  const deleteRunner = vi.fn(async () => ({ deleted: true, kept: false }));
  const pauseAutomations = vi.fn(async () => []);
  const deleteAutomation = vi.fn(async () => ({ deleted: true }));
  const warn = vi.fn();
  const bots = new Bots({
    db,
    sdk: bb.sdk,
    leads,
    changed,
    presenceChanged: () => {},
    onRemoved,
    warn,
    runners: { threads: () => new Set(), pauseAll: pauseRunners, restore: async () => true, delete: deleteRunner },
    automations: { pauseAll: pauseAutomations, restore: async () => true, delete: deleteAutomation, follow: async () => {} },
  });
  botsRef.current = bots;

  return { db, bots, leads, engine, scheduler, threads, add, stop, archive, changed, onRemoved, warn, pauseRunners, deleteRunner, pauseAutomations, deleteAutomation };
}

describe("Bots.remove", () => {
  it("refuses deleting the primary Bot", async () => {
    const x = await setup();
    await x.bots.create({ name: "Chief", avatar: "🤖" });
    await expect(x.bots.remove(BOT_ID)).rejects.toThrow("You can't delete your primary Bot.");
    expect(x.bots.list().map((b) => b.id)).toEqual([BOT_ID]);
  });

  it("refuses an unknown botId", async () => {
    const x = await setup();
    await x.bots.create({ name: "Chief", avatar: "🤖" });
    await expect(x.bots.remove("bot_missing")).rejects.toThrow("Bot not found.");
  });

  it("stops, archives threads (tolerating 404 and already-archived), cleans DB rows, preserves user content, and notifies", async () => {
    const x = await setup();
    await x.bots.create({ name: "Chief", avatar: "🤖" });
    const secondary = (await x.bots.create({ name: "Bufo", avatar: "🐸" })).bot!;
    const botId = secondary.id;
    const mainThreadId = secondary.threadId!;

    // Spawned running thread owned by Bufo (should be stopped).
    x.add({ id: "thr_worker_running", parentThreadId: mainThreadId, status: "active" });
    // Additional tracked threads in bot_threads: one active, one already archived, one missing (404).
    x.add({ id: "thr_conv_active", status: "idle" });
    x.add({ id: "thr_conv_archived", status: "idle", archivedAt: 1234 });
    // Hidden runner thread (should also be archived).
    x.add({ id: "thr_runner_1", status: "idle", visibility: "hidden" });

    const now = Date.now();
    x.db.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, is_main, title, source, created_at, updated_at) VALUES (?, ?, 'conversation', 1, 'Main', 'test', ?, ?)").run(mainThreadId, botId, now, now);
    x.db.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, is_main, title, source, created_at, updated_at) VALUES ('thr_conv_active', ?, 'conversation', 0, 'Active', 'test', ?, ?)").run(botId, now, now);
    x.db.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, is_main, title, source, created_at, updated_at) VALUES ('thr_conv_archived', ?, 'conversation', 0, 'Archived', 'test', ?, ?)").run(botId, now, now);
    x.db.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, is_main, title, source, created_at, updated_at) VALUES ('thr_conv_missing', ?, 'conversation', 0, 'Missing', 'test', ?, ?)").run(botId, now, now);

    // Operational rows belonging to Bufo.
    x.db.prepare("INSERT INTO bot_runners (id, bot_id, name, job, thread_id, project_id, cadence, time, state, created_at, updated_at) VALUES ('run_1', ?, 'Watcher', 'Watch', 'thr_runner_1', 'proj_personal', 'daily', '09:00', 'active', ?, ?)").run(botId, now, now);
    x.db.prepare("INSERT INTO bot_automations (id, bot_id, kind, name, instruction, schedule_json, project_id, state, created_at, updated_at) VALUES ('aut_1', ?, 'checkin', 'Check', 'Check', '{}', 'proj_personal', 'active', ?, ?)").run(botId, now, now);
    x.db.prepare("INSERT INTO bot_skills (bot_id, name, description, body, created_at, updated_at) VALUES (?, 'bufo-skill', 'desc', 'body', ?, ?)").run(botId, now, now);
    x.db.prepare("INSERT INTO bot_deleted (thread_id, bot_id, title, deleted_at, purge_at, was_archived, archived_ids, workers) VALUES ('thr_del', ?, 'Old', ?, ?, 0, '[]', 0)").run(botId, now, now + 1000);
    x.db.prepare("INSERT INTO bot_hidden_threads (thread_id, bot_id, reason, hidden_at) VALUES ('thr_hid', ?, 'chain', ?)").run(botId, now);
    x.db.prepare("INSERT INTO bot_threads_state (key, value) VALUES ('focus', ?)").run(botId);
    x.db.prepare("INSERT INTO project_runs (project_id, enabled, cadence, time) VALUES (?, 1, 'daily', '09:00')").run(`${BOT_RUN_PREFIX}${botId}`);
    const hbTrigger = x.engine.upsert({ owner: "heartbeat", ownerId: `${BOT_RUN_PREFIX}${botId}`, spec: { kind: "interval", everyMs: 60_000 } });
    const runTrigger = x.engine.upsert({ owner: "runner", ownerId: "run_1", spec: { kind: "interval", everyMs: 60_000 } });
    const autoTrigger = x.engine.upsert({ owner: "automation", ownerId: "aut_1", spec: { kind: "interval", everyMs: 60_000 } });
    x.db.prepare("INSERT INTO trigger_runs (trigger_id, status, reason, started_at) VALUES (?, 'ok', 'schedule', ?)").run(hbTrigger.id, now);
    x.db.prepare("INSERT INTO trigger_runs (trigger_id, status, reason, started_at) VALUES (?, 'ok', 'schedule', ?)").run(runTrigger.id, now);
    x.db.prepare("INSERT INTO trigger_runs (trigger_id, status, reason, started_at) VALUES (?, 'ok', 'schedule', ?)").run(autoTrigger.id, now);

    // Dynamically ensured feed tables (feed_handled, feed_ask_defaults).
    x.db.prepare("INSERT INTO feed_handled (id, bot_id, publisher_type, publisher_id, publisher_title, entry_id, text, who, at, undo) VALUES ('fh_1', ?, 'thread', 't1', 'T1', 'e1', 'Done', 'Bufo', ?, 0)").run(botId, now);
    x.db.prepare("INSERT INTO feed_ask_defaults (bot_id, scope, thread_id, updated_at) VALUES (?, 'default', 't1', ?)").run(botId, now);

    // Append-only audit rows (triggers forbid DELETE; remove must not crash on these).
    x.db.prepare("INSERT INTO bot_profile_changes (bot_id, actor_bot_id, field, old_value, new_value, at) VALUES (?, ?, 'name', 'Old', 'Bufo', ?)").run(botId, botId, now);
    x.db.prepare("INSERT INTO bot_maintenance_runs (bot_id, at, result) VALUES (?, ?, '{}')").run(botId, now);

    // User content referencing Bufo (must be preserved with nullable bot_id set to NULL).
    x.db.prepare("INSERT INTO pages (id, title, created_at, updated_at, refresh_bot_id) VALUES ('pg_user', 'Notes', ?, ?, ?)").run(now, now, botId);
    x.db.prepare("INSERT INTO studio_themes (id, name, json, creator_bot_id, created_at, updated_at) VALUES ('thm_1', 'Frog', '{}', ?, ?, ?)").run(botId, now, now);

    x.changed.mockClear();
    const result = await x.bots.remove(botId);

    expect(result).toEqual({ deleted: true, botId, archivedThreads: 3 });
    expect(x.stop).toHaveBeenCalledWith({ threadId: "thr_worker_running" });
    expect(x.pauseRunners).toHaveBeenCalledWith(botId, expect.any(Function));
    expect(x.pauseAutomations).toHaveBeenCalledWith(botId, expect.any(Function));
    expect(x.deleteRunner).toHaveBeenCalledWith("run_1", botId);
    expect(x.deleteAutomation).toHaveBeenCalledWith("aut_1", botId);
    expect(x.threads.get(mainThreadId)?.archivedAt).toBeTruthy();
    expect(x.threads.get("thr_conv_active")?.archivedAt).toBeTruthy();
    expect(x.threads.get("thr_runner_1")?.archivedAt).toBeTruthy();

    // Bot removed from bots.list() and stored().
    expect(x.bots.list().map((b) => b.id)).toEqual([BOT_ID]);
    expect(x.bots.stored(botId)).toBeNull();

    // Operational rows cleaned up.
    expect(x.db.prepare("SELECT COUNT(*) AS n FROM bot_threads WHERE bot_id = ?").get(botId)).toEqual({ n: 0 });
    expect(x.db.prepare("SELECT COUNT(*) AS n FROM bot_runners WHERE bot_id = ?").get(botId)).toEqual({ n: 0 });
    expect(x.db.prepare("SELECT COUNT(*) AS n FROM bot_automations WHERE bot_id = ?").get(botId)).toEqual({ n: 0 });
    expect(x.db.prepare("SELECT COUNT(*) AS n FROM bot_skills WHERE bot_id = ?").get(botId)).toEqual({ n: 0 });
    expect(x.db.prepare("SELECT COUNT(*) AS n FROM bot_deleted WHERE bot_id = ?").get(botId)).toEqual({ n: 0 });
    expect(x.db.prepare("SELECT COUNT(*) AS n FROM bot_hidden_threads WHERE bot_id = ?").get(botId)).toEqual({ n: 0 });
    expect(x.db.prepare("SELECT COUNT(*) AS n FROM project_runs WHERE project_id = ?").get(`${BOT_RUN_PREFIX}${botId}`)).toEqual({ n: 0 });
    expect(x.db.prepare("SELECT COUNT(*) AS n FROM triggers WHERE owner_id IN (?, 'run_1', 'aut_1')").get(`${BOT_RUN_PREFIX}${botId}`)).toEqual({ n: 0 });
    expect(x.db.prepare("SELECT COUNT(*) AS n FROM trigger_runs WHERE trigger_id IN (?, ?, ?)").get(hbTrigger.id, runTrigger.id, autoTrigger.id)).toEqual({ n: 0 });
    expect(x.db.prepare("SELECT COUNT(*) AS n FROM feed_handled WHERE bot_id = ?").get(botId)).toEqual({ n: 0 });
    expect(x.db.prepare("SELECT COUNT(*) AS n FROM feed_ask_defaults WHERE bot_id = ?").get(botId)).toEqual({ n: 0 });
    expect(x.db.prepare("SELECT * FROM bot_threads_state WHERE key = 'focus'").get()).toBeUndefined();

    // User content preserved with bot references cleared.
    expect(x.db.prepare("SELECT id, title, refresh_bot_id FROM pages WHERE id = 'pg_user'").get()).toEqual({ id: "pg_user", title: "Notes", refresh_bot_id: null });
    expect(x.db.prepare("SELECT id, name, creator_bot_id FROM studio_themes WHERE id = 'thm_1'").get()).toEqual({ id: "thm_1", name: "Frog", creator_bot_id: null });

    // Callbacks fired.
    expect(x.onRemoved).toHaveBeenCalledWith(botId);
    expect(x.changed).toHaveBeenCalled();
  });

  it("still completes deletion if runner/automation delete or warn throws", async () => {
    const x = await setup();
    await x.bots.create({ name: "Chief", avatar: "🤖" });
    const secondary = (await x.bots.create({ name: "Bufo", avatar: "🐸" })).bot!;
    const botId = secondary.id;
    const now = Date.now();
    x.db.prepare("INSERT INTO bot_runners (id, bot_id, name, job, project_id, cadence, time, state, created_at, updated_at) VALUES ('run_err', ?, 'Watcher', 'Watch', 'proj_personal', 'daily', '09:00', 'active', ?, ?)").run(botId, now, now);
    x.db.prepare("INSERT INTO bot_automations (id, bot_id, kind, name, instruction, schedule_json, project_id, state, created_at, updated_at) VALUES ('aut_err', ?, 'checkin', 'Check', 'Check', '{}', 'proj_personal', 'active', ?, ?)").run(botId, now, now);
    x.deleteRunner.mockRejectedValueOnce(new Error("runner boom"));
    x.deleteAutomation.mockRejectedValueOnce(new Error("auto boom"));
    x.warn.mockImplementation(() => { throw new Error("log boom"); });

    const result = await x.bots.remove(botId);
    expect(result.deleted).toBe(true);
    expect(x.bots.stored(botId)).toBeNull();
    expect(x.db.prepare("SELECT COUNT(*) AS n FROM bot_runners WHERE bot_id = ?").get(botId)).toEqual({ n: 0 });
    expect(x.db.prepare("SELECT COUNT(*) AS n FROM bot_automations WHERE bot_id = ?").get(botId)).toEqual({ n: 0 });
  });

  it("ProfileStore.clearBot resets profiles referencing a deleted Bot to primary", async () => {
    const storeMap = new Map<string, unknown>();
    const profiles = new ProfileStore({
      get: async <T,>(key: string) => storeMap.get(key) as T | undefined,
      set: async (key: string, value: unknown) => { storeMap.set(key, value); },
    });
    const base = defaultProfiles();
    await profiles.set({
      ...base,
      profiles: base.profiles.map((p) => p.id === "work" ? { ...p, bot: "bot_bufo" } : p),
    });
    expect(await profiles.clearBot("bot_other")).toBe(false);
    expect(await profiles.clearBot("bot_bufo")).toBe(true);
    const updated = await profiles.get();
    expect(updated.profiles.find((p) => p.id === "work")?.bot).toBe("primary");
  });
});
