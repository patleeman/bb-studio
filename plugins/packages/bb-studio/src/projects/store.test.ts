import { describe, expect, it } from "vitest";
import { migratedSqlDb } from "../test/migrated-db";
import { StudioProjectStore } from "./store";

describe("StudioProjectStore", () => {
  it("supports many-to-many threads, multi-repo links, auto-attaching docs, worklog, and trailing turnContext", async () => {
    const db = migratedSqlDb();
    let now = 1_000_000;
    const store = new StudioProjectStore({
      db,
      now: () => (now += 1000),
      resolveThreads: (ids) =>
        new Map(
          ids.map((id) => [
            id,
            {
              threadId: id,
              title: id === "thr_1" ? "Prefix cache audit" : "Other",
              botId: "bot_main",
              botName: "Chief of Staff",
              status: id === "thr_1" ? "running" : "idle",
              unread: id === "thr_2",
              updatedAt: now,
              latest: "Auditing KV cache",
            },
          ]),
        ),
      resolveItem: (key) => ({
        itemKey: key,
        pluginId: "pages",
        itemId: key.split(":")[1] ?? key,
        title: "Architecture Spec",
        kind: "page",
        updatedAt: now,
      }),
      botName: (id) => (id === "bot_main" ? "Chief of Staff" : null),
    });

    const p1 = store.create({ name: "BB Studio", icon: "🚀", brief: "Core desktop + iOS app" });
    const p2 = store.create({ name: "Red5", icon: "🖥️", statusSummary: "llmgw live on 4000" });

    // Many-to-many: one thread attached to both projects
    store.attachThread(p1.id, "thr_1");
    store.attachThread(p2.id, "thr_1");
    store.attachThread(p1.id, "thr_2");
    expect(store.projectsForThread("thr_1").map((p) => p.name)).toEqual(["BB Studio", "Red5"]);

    // Multi-repo links
    store.attachRepo(p2.id, "proj_llmgw", "llmgw", "/data/src/llmgw");
    store.attachRepo(p2.id, "proj_studio", "bb-studio", "/data/src/bb-studio");

    // Auto-attach docs created in thr_1 to both attached projects
    expect(store.autoAttachItemFromThread("thr_1", "pages:pg_spec")).toBe(2);

    // Log work + update status
    store.logWork({
      projectId: p1.id,
      threadId: "thr_1",
      botId: "bot_main",
      summary: "Fixed all 10 KV prefix-cache breaks",
      statusSummary: "Prefix-cache audit complete; ready for v1.0.48.",
    });

    const detail = await store.detailView(p1.id);
    expect(detail?.runningCount).toBe(1);
    expect(detail?.unreadCount).toBe(1);
    expect(detail?.items).toHaveLength(1);
    expect(detail?.items[0]?.title).toBe("Architecture Spec");
    expect(detail?.worklog[0]?.summary).toBe("Fixed all 10 KV prefix-cache breaks");

    const ctx = store.turnContextForThread("thr_1");
    expect(ctx).toContain('Project "BB Studio"');
    expect(ctx).toContain('Project "Red5"');
    expect(ctx).toContain("llmgw (proj_llmgw @ /data/src/llmgw)");
    expect(ctx).toContain("Fixed all 10 KV prefix-cache breaks");
  });

  it("deletes a Studio Project cleanly without throwing", async () => {
    const db = migratedSqlDb();
    const store = new StudioProjectStore({ db });
    const created = store.create({ name: "Temporary" });
    store.attachThread(created.id, "thr_1");
    store.delete(created.id);
    expect(store.getRow(created.id)).toBeNull();
    expect(store.projectsForThread("thr_1")).toEqual([]);
  });

  it("supports unified project notes (tasks are notes with status), pinning, linking, and excludes archived threads from active counts", async () => {
    const db = migratedSqlDb();
    let now = 2_000_000;
    const store = new StudioProjectStore({
      db,
      now: () => (now += 1000),
      resolveThreads: (ids) =>
        new Map(
          ids.map((id) => [
            id,
            {
              threadId: id,
              title: id,
              botId: "bot_main",
              botName: "Chief of Staff",
              status: "idle" as const,
              archived: id === "thr_old",
              unread: false,
              updatedAt: now,
              latest: "Done",
            },
          ]),
        ),
    });

    const p = store.create({ name: "Red5" });
    store.attachThread(p.id, "thr_live");
    store.attachThread(p.id, "thr_old");

    const n1 = store.createNote({ projectId: p.id, title: "Order 240V PDU", isTask: true, linkedThreadId: "thr_live" });
    const n2 = store.createNote({ projectId: p.id, title: "Tail latency observation", body: "Check p99 on GPU 0", pinned: true });
    expect(store.listNotes(p.id).map((n) => n.id)).toEqual([n2.id, n1.id]);

    const updated = store.updateNote(n1.id, { done: true });
    expect(updated.done).toBe(true);
    const converted = store.updateNote(n1.id, { isTask: false });
    expect(converted.isTask).toBe(false);
    expect(converted.done).toBe(false);

    const detail = await store.detailView(p.id);
    expect(detail?.threadCount).toBe(1);
    expect(detail?.threads).toHaveLength(2);
    expect(detail?.threads.find((t) => t.threadId === "thr_old")?.archived).toBe(true);
    expect(detail?.notes).toHaveLength(2);

    const ctx = store.turnContextForThread("thr_live");
    expect(ctx).toContain("Tail latency observation");

    store.deleteNote(n2.id);
    expect(store.listNotes(p.id)).toHaveLength(1);
  });

  it("cascades delete across all project child tables and clears bot_automations.studio_project_id", () => {
    const db = migratedSqlDb();
    let now = 3_000_000;
    const store = new StudioProjectStore({ db, now: () => (now += 1000) });
    const p = store.create({ name: "Cascade Test" });
    store.attachThread(p.id, "thr_1");
    store.attachItem(p.id, "pages:pg_1");
    store.attachRepo(p.id, "bb_proj_1", "repo-1", "/code/repo-1");
    store.logWork({ projectId: p.id, summary: "Initial work", threadId: "thr_1" });
    store.createNote({ projectId: p.id, title: "A note" });
    db.prepare(
      `INSERT INTO bot_automations (id, bot_id, kind, name, instruction, target, schedule_json, state, project_id, bb_ids, studio_project_id, seen_until, created_at, updated_at)
       VALUES ('aut_1', 'bot_a', 'checkin', 'Daily', 'Check', 'main', '{"type":"cron","cron":"0 9 * * *"}', 'active', 'proj_personal', '[]', ?, 0, 1, 1)`,
    ).run(p.id);

    store.delete(p.id);

    expect(store.getRow(p.id)).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS c FROM studio_project_threads WHERE project_id = ?").get(p.id)).toEqual({ c: 0 });
    expect(db.prepare("SELECT COUNT(*) AS c FROM studio_project_items WHERE project_id = ?").get(p.id)).toEqual({ c: 0 });
    expect(db.prepare("SELECT COUNT(*) AS c FROM studio_project_repos WHERE project_id = ?").get(p.id)).toEqual({ c: 0 });
    expect(db.prepare("SELECT COUNT(*) AS c FROM studio_project_worklog WHERE project_id = ?").get(p.id)).toEqual({ c: 0 });
    expect(db.prepare("SELECT COUNT(*) AS c FROM studio_project_notes WHERE project_id = ?").get(p.id)).toEqual({ c: 0 });
    expect(db.prepare("SELECT studio_project_id FROM bot_automations WHERE id = 'aut_1'").get()).toEqual({ studio_project_id: null });
  });

  it("proxies project-owned automations to the new Bot when defaultBotId changes", () => {
    const db = migratedSqlDb();
    let now = 4_000_000;
    const store = new StudioProjectStore({ db, now: () => (now += 1000) });
    db.prepare("INSERT INTO bots (id, name, avatar, state, thread_id, created_at, updated_at) VALUES ('bot_a', 'Alpha', '🤖', 'active', 'thr_main_a', 1, 1)").run();
    db.prepare("INSERT INTO bots (id, name, avatar, state, thread_id, created_at, updated_at) VALUES ('bot_b', 'Beta', '🦾', 'active', 'thr_main_b', 1, 1)").run();

    const p = store.create({ name: "Ops", defaultBotId: "bot_a" });
    // Automation 1: target = 'main'
    db.prepare(
      `INSERT INTO bot_automations (id, bot_id, kind, name, instruction, target, target_thread_id, schedule_json, state, project_id, bb_ids, studio_project_id, seen_until, created_at, updated_at)
       VALUES ('aut_main', 'bot_a', 'checkin', 'Main check', 'Do it', 'main', 'thr_main_a', '{"type":"cron","cron":"0 9 * * *"}', 'active', 'proj_personal', '[]', ?, 0, 1, 1)`,
    ).run(p.id);
    // Automation 2: explicit target_thread_id equal to previous bot's main thread
    db.prepare(
      `INSERT INTO bot_automations (id, bot_id, kind, name, instruction, target, target_thread_id, schedule_json, state, project_id, bb_ids, studio_project_id, seen_until, created_at, updated_at)
       VALUES ('aut_prev_main', 'bot_a', 'checkin', 'Prev main', 'Do it', 'thr_main_a', 'thr_main_a', '{"type":"cron","cron":"0 10 * * *"}', 'active', 'proj_personal', '[]', ?, 0, 1, 1)`,
    ).run(p.id);
    // Automation 3: explicit non-main conversation thread (keeps its target_thread_id, only bot_id updates)
    db.prepare(
      `INSERT INTO bot_automations (id, bot_id, kind, name, instruction, target, target_thread_id, schedule_json, state, project_id, bb_ids, studio_project_id, seen_until, created_at, updated_at)
       VALUES ('aut_conv', 'bot_a', 'checkin', 'Conv check', 'Do it', 'thr_conv_1', 'thr_conv_1', '{"type":"cron","cron":"0 11 * * *"}', 'active', 'proj_personal', '[]', ?, 0, 1, 1)`,
    ).run(p.id);

    store.update(p.id, { defaultBotId: "bot_b" });

    expect(db.prepare("SELECT bot_id, target_thread_id FROM bot_automations WHERE id = 'aut_main'").get()).toEqual({
      bot_id: "bot_b",
      target_thread_id: "thr_main_b",
    });
    expect(db.prepare("SELECT bot_id, target_thread_id FROM bot_automations WHERE id = 'aut_prev_main'").get()).toEqual({
      bot_id: "bot_b",
      target_thread_id: "thr_main_b",
    });
    expect(db.prepare("SELECT bot_id, target_thread_id FROM bot_automations WHERE id = 'aut_conv'").get()).toEqual({
      bot_id: "bot_b",
      target_thread_id: "thr_conv_1",
    });
  });

  it("updateStatusSummary updates status_summary without bumping updated_at", () => {
    const db = migratedSqlDb();
    let now = 5_000_000;
    const store = new StudioProjectStore({ db, now: () => (now += 1000) });
    const p = store.create({ name: "Silent Status" });
    const originalUpdatedAt = p.updated_at;

    now += 60_000;
    store.updateStatusSummary(p.id, "All green in prod.");

    const after = store.getRow(p.id)!;
    expect(after.status_summary).toBe("All green in prod.");
    expect(after.updated_at).toBe(originalUpdatedAt);
  });

  it("listViews batches counts, threads, and groupIds across multiple projects", async () => {
    const db = migratedSqlDb();
    let now = 6_000_000;
    const store = new StudioProjectStore({
      db,
      now: () => (now += 1000),
      resolveThreads: (ids) =>
        new Map(
          ids.map((id) => [
            id,
            {
              threadId: id,
              title: `Title ${id}`,
              botId: "bot_main",
              botName: "Bot",
              status: id === "thr_need" ? ("needs-you" as const) : ("idle" as const),
              unread: false,
              updatedAt: now,
              latest: null,
            },
          ]),
        ),
    });

    const p1 = store.create({ name: "Alpha" });
    const p2 = store.create({ name: "Beta" });
    store.attachThread(p1.id, "thr_idle");
    store.attachThread(p2.id, "thr_need");
    store.attachItem(p1.id, "pages:pg_1");
    store.attachItem(p1.id, "councils:cnc_1");
    store.attachRepo(p1.id, "bb_1", "repo-a");
    store.attachRepo(p1.id, "bb_2", "repo-b");

    const { projects } = await store.listViews(false);
    // Beta has a needs-you thread so it sorts before Alpha.
    expect(projects.map((p) => p.id)).toEqual([p2.id, p1.id]);
    const alpha = projects.find((p) => p.id === p1.id)!;
    expect(alpha.itemCount).toBe(2);
    expect(alpha.repoCount).toBe(2);
    expect(alpha.groupIds).toEqual(["cnc_1"]);
    expect(alpha.threadCount).toBe(1);
    const beta = projects.find((p) => p.id === p2.id)!;
    expect(beta.needsYouCount).toBe(1);
    expect(beta.itemCount).toBe(0);
    expect(beta.repoCount).toBe(0);
    expect(beta.groupIds).toEqual([]);
  });
});
