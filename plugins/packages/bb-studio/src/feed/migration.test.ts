// Upgrading from the shipped feed: a database built by the migrations that
// shipped (the feed's first release) gets the routing and close-callback
// schema from the new migration, with its items kept.
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS } from "../migrations";
import { FeedStore } from "./store";
import { validatePublish } from "./validate";
import { EXAMPLES } from "./test/items";

/** The migrations that shipped with the feed: their count and a hash of their text. Never edit them; add one. */
const SHIPPED_COUNT = 127;
const SHIPPED_SHA256 = "39a73d83703398d5eb51d541c9eb10d97e1716063686586e7d45900a7ffdff79";

const hosts: { harness: { lifecycle: { dispose(): Promise<void> } } }[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });

function storage() {
  const host = createFakePluginHost({ pluginId: "studio" });
  hosts.push(host);
  const db = new Database(":memory:");
  const migrate = (statements: string[]) => host.bb.storage.migrate(db as unknown as ReturnType<typeof host.bb.storage.database>, statements);
  return { db, migrate };
}

describe("feed migrations", () => {
  it("leaves the shipped migrations as they shipped", () => {
    const shipped = MIGRATIONS.slice(0, SHIPPED_COUNT);
    expect(createHash("sha256").update(JSON.stringify(shipped)).digest("hex")).toBe(SHIPPED_SHA256);
    expect(MIGRATIONS.length).toBeGreaterThan(SHIPPED_COUNT);
  });

  it("upgrades a database from the shipped feed, keeping its items, and running again changes nothing", () => {
    const { db, migrate } = storage();
    migrate(MIGRATIONS.slice(0, SHIPPED_COUNT));
    // An item as the shipped feed wrote it.
    db.prepare(`INSERT INTO feed_items (id, bot_id, publisher_type, publisher_id, publisher_title, key, kind, title, summary, reason, payload, primary_action, secondary,
        done_label, link, priority, state, snooze_until, expires_at, created_at, updated_at, edits)
      VALUES ('fd_old', 'bot_main', 'thread', 'thr_a', 'Inbox sweep', 'mail:1', 'email', 'Old item', 'Summary', NULL, ?, '{"id":"send","label":"Send"}', '[]',
        'Archive', NULL, 'normal', 'new', NULL, NULL, 1, 1, '{}')`).run(JSON.stringify(EXAMPLES.email.payload));
    expect(() => db.prepare("SELECT thread_id FROM feed_items").all()).toThrow(/no such column/);

    migrate(MIGRATIONS);
    const row = db.prepare("SELECT thread_id, notify_close, title FROM feed_items WHERE id = 'fd_old'").get();
    expect(row).toEqual({ thread_id: null, notify_close: 0, title: "Old item" });
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'feed_%'").all() as { name: string }[]).map((each) => each.name).sort();
    expect(tables).toEqual(["feed_automations", "feed_items", "feed_pending", "feed_publishers", "feed_route_threads"]);

    // The new code works on the upgraded rows.
    const store = new FeedStore(db, () => 2);
    expect(store.get("fd_old")).toMatchObject({ id: "fd_old", publisher: { type: "thread", id: "thr_a" }, state: "new" });
    expect(store.delivery("fd_old")).toEqual({ threadId: null, notifyClose: false });
    const updated = store.publish("bot_main", { type: "thread", id: "thr_a", title: "Inbox sweep" }, validatePublish({ key: "mail:1", ...EXAMPLES.email, notifyOnClose: true }, 2), { cap: 5, threadId: "thr_a" });
    expect(updated).toMatchObject({ status: "updated", item: { id: "fd_old" } });
    expect(store.delivery("fd_old")).toEqual({ threadId: "thr_a", notifyClose: true });
    store.addRouteThread("thr_run", { type: "automation", id: "aut_1" }, { botId: "bot_main" });
    store.setAutomationProject("aut_1", "prj_1");
    store.addPending({ type: "automation", id: "aut_1" }, "kept");
    expect(store.takePending({ type: "automation", id: "aut_1" })).toEqual(["kept"]);

    // A second run (the next startup) applies nothing and keeps the data.
    migrate(MIGRATIONS);
    expect(store.routeThread("thr_run")).toMatchObject({ type: "automation", id: "aut_1", botId: "bot_main" });
    expect(store.automationProject("aut_1")).toBe("prj_1");
  });

  it("the new migration's statements can run again on a database that already has them", () => {
    const { db, migrate } = storage();
    migrate(MIGRATIONS);
    // Its tables and indexes are IF NOT EXISTS; only its two column additions can't be, and the runner applies each migration once.
    const added = MIGRATIONS.slice(SHIPPED_COUNT).join("\n").split(";").map((sql) => sql.trim()).filter((sql) => sql && !/^ALTER TABLE/i.test(sql.replace(/^(--[^\n]*\n\s*)*/, "")));
    for (const sql of added) expect(() => db.exec(sql)).not.toThrow();
  });
});
