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

  it("promotes legacy tags with tagged items into Studio Projects cleanly", async () => {
    const db = migratedSqlDb();
    db.prepare("INSERT INTO tags (id, name, color, created_at) VALUES (?, ?, ?, ?)").run("tag_1", "MemeVault", "#f59e0b", 100);
    db.prepare("INSERT INTO item_tags (plugin_id, item_id, tag_id, created_at) VALUES (?, ?, ?, ?)").run("pages", "pg_mv", "tag_1", 100);
    const store = new StudioProjectStore({ db });
    expect(store.importableTagCount()).toBe(1);
    const res = store.importFromTags();
    expect(res).toEqual({ created: 1, linkedItems: 1 });
    expect(store.importableTagCount()).toBe(0);
    const detail = await store.detailView("memevault");
    expect(detail?.name).toBe("MemeVault");
    expect(detail?.items.map((i) => i.itemKey)).toEqual(["pages:pg_mv"]);
  });
});
