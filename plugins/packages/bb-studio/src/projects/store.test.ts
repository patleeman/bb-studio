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
});
