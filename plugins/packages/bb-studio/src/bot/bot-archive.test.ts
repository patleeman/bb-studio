import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BOT_ID, Bots } from "./bot";
import { PERSONAL_PROJECT_ID, ProjectLeads } from "../project-lead";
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
  const archiveThread = vi.fn(async ({ threadId }: { threadId: string }) => {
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
        archive: archiveThread as never,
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
  const { scheduler } = testScheduler(db, bb.sdk, clock);
  const leads = new ProjectLeads({
    db,
    sdk: bb.sdk,
    scheduler,
    changed: () => {},
    personalPrompt: () => botsRef.current!.prompt(),
    botPrompt: (key) => botsRef.current!.promptFor(key),
  });
  const changed = vi.fn();
  const onArchived = vi.fn();
  const onRemoved = vi.fn();
  const pauseRunners = vi.fn(async () => []);
  const pauseAutomations = vi.fn(async () => []);
  const bots = new Bots({
    db,
    sdk: bb.sdk,
    leads,
    changed,
    presenceChanged: () => {},
    onArchived,
    onRemoved,
    runners: { threads: () => new Set(), pauseAll: pauseRunners, restore: async () => true, delete: async () => ({ deleted: true }) },
    automations: { pauseAll: pauseAutomations, restore: async () => true, delete: async () => ({ deleted: true }), follow: async () => {} },
  });
  botsRef.current = bots;

  add({ id: "thr_primary" });
  add({ id: "thr_scout" });
  const primary = (await bots.create({ name: "Chief", avatar: "🧭", threadId: "thr_primary" })).bot!;
  const scout = (await bots.create({ name: "Scout", avatar: "🔎", threadId: "thr_scout" })).bot!;
  changed.mockClear();
  onArchived.mockClear();

  return { bots, db, primary, scout, add, stop, changed, onArchived, onRemoved, pauseRunners, pauseAutomations };
}

describe("Bots.archive and Bots.unarchive", () => {
  it("refuses unknown botId and refuses archiving the primary Bot", async () => {
    const { bots, primary } = await setup();
    await expect(bots.archive("bot_missing")).rejects.toThrow("Bot not found.");
    await expect(bots.archive(primary.id)).rejects.toThrow("You can't archive your primary Bot.");
    await expect(bots.archive(BOT_ID)).rejects.toThrow("You can't archive your primary Bot.");
    await expect(bots.unarchive("bot_missing")).rejects.toThrow("Bot not found.");
  });

  it("stops the Bot, sets archivedAt, excludes from default list(), keeps get() working, and notifies listeners", async () => {
    const { bots, primary, scout, add, stop, changed, onArchived, pauseRunners, pauseAutomations } = await setup();
    add({ id: "thr_scout_child", parentThreadId: "thr_scout", status: "active" });

    const archived = await bots.archive(scout.id);
    expect(archived.bot?.id).toBe(scout.id);
    expect(archived.bot?.state).toBe("stopped");
    expect(typeof archived.bot?.archivedAt).toBe("number");
    expect(stop).toHaveBeenCalledWith({ threadId: "thr_scout_child" });
    expect(pauseRunners).toHaveBeenCalledWith(scout.id, expect.any(Function));
    expect(pauseAutomations).toHaveBeenCalledWith(scout.id, expect.any(Function));
    expect(changed).toHaveBeenCalled();
    expect(onArchived).toHaveBeenCalledWith(scout.id, true);

    // Default list() excludes archived Bots; includeArchived includes them.
    expect(bots.list().map((each) => each.id)).toEqual([primary.id]);
    expect(bots.list({ includeArchived: true }).map((each) => each.id)).toEqual([primary.id, scout.id]);

    // get() still works for an archived Bot.
    const fetched = await bots.get(scout.id);
    expect(fetched.bot?.id).toBe(scout.id);
    expect(fetched.bot?.archivedAt).toBe(archived.bot?.archivedAt);

    // resume() refuses while archived.
    await expect(bots.resume(scout.id)).rejects.toThrow("Scout is archived. Restore it first.");
  });

  it("unarchives cleanly: clears archivedAt, keeps state stopped, and returns Bot to default list()", async () => {
    const { bots, primary, scout, changed, onArchived } = await setup();
    await bots.archive(scout.id);
    changed.mockClear();
    onArchived.mockClear();

    const restored = await bots.unarchive(scout.id);
    expect(restored.bot?.id).toBe(scout.id);
    expect(restored.bot?.archivedAt).toBeNull();
    expect(restored.bot?.state).toBe("stopped");
    expect(changed).toHaveBeenCalled();
    expect(onArchived).toHaveBeenCalledWith(scout.id, false);
    expect(bots.list().map((each) => each.id)).toEqual([primary.id, scout.id]);

    // Can resume once unarchived.
    const resumed = await bots.resume(scout.id);
    expect(resumed.bot?.state).toBe("active");
  });

  it("allows deleting an archived Bot via remove()", async () => {
    const { bots, primary, scout, onRemoved } = await setup();
    await bots.archive(scout.id);
    const removed = await bots.remove(scout.id);
    expect(removed.deleted).toBe(true);
    expect(removed.botId).toBe(scout.id);
    expect(onRemoved).toHaveBeenCalledWith(scout.id);
    expect(bots.list({ includeArchived: true }).map((each) => each.id)).toEqual([primary.id]);
    await expect(bots.get(scout.id)).rejects.toThrow(`No Bot "${scout.id}".`);
  });
});
