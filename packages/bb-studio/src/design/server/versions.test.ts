// Every write to a screen keeps the version before; any version can be
// served, compared and restored as the newest one.
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { designHost } from "../test/host";
import { DesignStore, MAX_VERSIONS, MIGRATIONS } from "./store";

function memoryStore(now?: () => number) {
  const db = new Database(":memory:");
  for (const statement of MIGRATIONS) db.exec(statement);
  return { db, store: new DesignStore(db, now) };
}

describe("screen versions", () => {
  it("keeps every write as a version, numbered per screen, and who made it", () => {
    const { store } = memoryStore();
    const row = store.create({ name: "", by: "app" });
    store.writeScreen(row.id, { id: "1a", html: "<p>one</p>", caption: "First" }, "agent");
    store.writeScreen(row.id, { id: "1a", html: "<p>two</p>" }, "editor");
    store.writeScreen(row.id, { id: "1b", html: "<p>other</p>" }, "agent");
    expect(store.versions(row.id, "1a").map((each) => [each.version, each.created_by, each.caption])).toEqual([[2, "user", "First"], [1, "agent", "First"]]);
    expect(store.version(row.id, "1a", 1)!.html).toBe("<p>one</p>");
    expect(store.view(row.id)!.rounds[0]!.screens.map((screen) => [screen.id, screen.version])).toEqual([["1a", 2], ["1b", 1]]);
  });

  it("restores an old version as a new one, keeping the versions in between", () => {
    const { store } = memoryStore();
    const row = store.create({ name: "", by: "app" });
    store.writeScreen(row.id, { id: "1a", html: "<p>one</p>", viewport: "mobile" }, "agent");
    store.writeScreen(row.id, { id: "1a", html: "<p>two</p>", viewport: "desktop" }, "agent");
    expect(store.restoreVersion(row.id, "1a", 1, "editor")).toMatchObject({ version: 3 });
    expect(store.screen(row.id, "1a")).toMatchObject({ html: "<p>one</p>", viewport: "mobile" });
    expect(store.versions(row.id, "1a").map((each) => [each.version, each.note])).toEqual([[3, "Restored version 1"], [2, ""], [1, ""]]);
    expect(store.restoreVersion(row.id, "1a", 9, "editor")).toBeNull();
  });

  it("keeps the newest 30 versions per screen; numbers keep counting up, and restore and compare work on what's kept", () => {
    const { store } = memoryStore();
    const row = store.create({ name: "", by: "app" });
    expect(MAX_VERSIONS).toBe(30);
    for (let n = 1; n <= 35; n++) store.writeScreen(row.id, { id: "1a", html: `<p>${n}</p>` }, "agent");
    store.writeScreen(row.id, { id: "1b", html: "<p>other</p>" }, "agent");
    const kept = store.versions(row.id, "1a").map((each) => each.version);
    expect(kept).toHaveLength(30);
    expect([kept[0], kept.at(-1)]).toEqual([35, 6]);
    expect(store.version(row.id, "1a", 5)).toBeNull();
    expect(store.version(row.id, "1a", 6)!.html).toBe("<p>6</p>");
    expect(store.restoreVersion(row.id, "1a", 5, "editor")).toBeNull();
    expect(store.restoreVersion(row.id, "1a", 6, "editor")).toMatchObject({ version: 36 });
    expect(store.versions(row.id, "1a").map((each) => each.version)).toEqual(Array.from({ length: 30 }, (_, index) => 36 - index));
    expect(store.screen(row.id, "1a")!.html).toBe("<p>6</p>");
    // Another screen's versions are its own.
    expect(store.versions(row.id, "1b").map((each) => each.version)).toEqual([1]);
  });

  it("drops a deleted screen's versions; a copy starts its screens at version 1", () => {
    const { store } = memoryStore();
    const row = store.create({ name: "", by: "app" });
    store.writeScreen(row.id, { id: "1a", html: "<p>one</p>" }, "agent");
    store.writeScreen(row.id, { id: "1a", html: "<p>two</p>" }, "agent");
    const copy = store.copy(row.id, { name: "Copy", projectId: null, by: "app" });
    expect(store.versions(copy.id, "1a").map((each) => each.version)).toEqual([1]);
    expect(store.version(copy.id, "1a", 1)!.html).toBe("<p>two</p>");
    store.deleteScreen(row.id, "1a", "editor");
    expect(store.versions(row.id, "1a")).toEqual([]);
  });

  it("makes each screen that exists before the migration its version 1", async () => {
    const { MIGRATIONS: STUDIO } = await import("../../migrations");
    const last = STUDIO.find((sql) => sql?.includes("design_screen_versions"))!;
    expect(last).toContain("design_screen_versions");
    expect(MIGRATIONS.at(-1)).toBe(last);
    const db = new Database(":memory:");
    for (const statement of MIGRATIONS.slice(0, -1)) db.exec(statement);
    db.exec("INSERT INTO designs (id, name, created_at, updated_at) VALUES ('d1', 'One', 1, 5)");
    db.exec("INSERT INTO design_screens (design_id, id, round, html, created_at, updated_at) VALUES ('d1', '1a', 1, '<p>old</p>', 1, 5)");
    db.exec(last);
    expect(db.prepare("SELECT screen_id, version, html, created_at, created_by FROM design_screen_versions").all()).toEqual([{ screen_id: "1a", version: 1, html: "<p>old</p>", created_at: 5, created_by: "" }]);
    const store = new DesignStore(db);
    store.writeScreen("d1", { id: "1a", html: "<p>new</p>" }, "agent");
    expect(store.versions("d1", "1a").map((each) => each.version)).toEqual([2, 1]);
  });
});

describe("versions over RPC, HTTP and agent tools", () => {
  it("lists versions, serves each one, and restores one as the newest", async () => {
    const { bb, harness } = designHost();
    try {
      const store = new DesignStore(bb.storage.database());
      const row = store.create({ name: "Inbox", by: "app" });
      await harness.behavior.callAgentTool("design_write_screen", { designId: row.id, screenId: "1a", html: "<p>first</p>" }, { threadId: "thr_design" });
      const edited = await harness.behavior.callAgentTool("design_edit_screen", { designId: row.id, screenId: "1a", find: "first", replace: "second" }) as string;
      expect(edited).toContain("now version 2, the one before kept");
      await harness.behavior.callRpc("designs.editText", { designId: row.id, screenId: "1a", before: "second", after: "third" });
      const { versions } = await harness.behavior.callRpc("designs.screenVersions", { designId: row.id, screenId: "1a" }) as { versions: Array<{ version: number; by: string; url: string }> };
      expect(versions.map((each) => [each.version, each.by])).toEqual([[3, "user"], [2, "agent"], [1, "agent"]]);
      const old = await harness.behavior.fetchHttp("GET", versions[2]!.url.replace("/api/v1/plugins/studio/http", ""));
      expect(await old.text()).toContain("<p>first</p>");
      expect((await harness.behavior.fetchHttp("GET", `/designs/screen?design=${row.id}&screen=1a&version=9`)).status).toBe(404);

      expect(await harness.behavior.callRpc("designs.restoreVersion", { designId: row.id, screenId: "1a", version: 1 })).toEqual({ ok: true, version: 4 });
      expect(store.screen(row.id, "1a")!.html).toBe("<p>first</p>");
      const replaced = await harness.behavior.callAgentTool("design_write_screen", { designId: row.id, screenId: "1a", html: "<p>fifth</p>" }) as string;
      expect(replaced).toContain("as version 5 (the one before is kept");
    } finally { await harness.lifecycle.dispose(); }
  });
});
