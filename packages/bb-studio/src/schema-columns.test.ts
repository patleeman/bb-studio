import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it } from "vitest";
import { MIGRATIONS } from "./migrations";
import { ensureColumns, ENSURED_COLUMNS } from "./schema-columns";

const dispose: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of dispose.splice(0)) await fn(); });

async function host() {
  const { bb, harness } = createFakePluginHost({ pluginId: "studio" });
  dispose.push(() => harness.lifecycle.dispose());
  return bb;
}
const columns = (db: { prepare(sql: string): { all(): unknown[] } }) => (db.prepare("PRAGMA table_info(bots)").all() as { name: string }[]).map((each) => each.name);

it("FM (migration): a database where another branch already used the next migration position still loads and gets the main_* columns", async () => {
  const bb = await host();
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  // A build from another branch (quiet-compact, r3-owner) appended its own migration at the next index.
  const other = MIGRATIONS.concat("CREATE TABLE quiet_compact_marker (id TEXT PRIMARY KEY);");
  bb.storage.migrate(db, other);
  // Back on this build: the migrations load (no index of ours collides), and the columns are added by checking.
  expect(() => bb.storage.migrate(db, MIGRATIONS)).not.toThrow();
  expect(columns(db)).not.toContain("main_model");
  expect(ensureColumns(db)).toEqual(["bots.main_provider_id", "bots.main_model", "bots.main_reasoning", "feed_items.close_reason", "feed_items.action_list", "feed_items.closed_as", "feed_items.anchor", "feed_items.ends_at", "feed_items.tags", "feed_items.filter_ids", "feed_items.unread", "feed_items.surfaced_at", "feed_items.owner_thread", "feed_items.digest_undone", "feed_items.digest_cleared", "signals_events.wake_card"]);
  expect(columns(db)).toEqual(expect.arrayContaining(["main_provider_id", "main_model", "main_reasoning"]));
  // Every start: nothing more to add, nothing thrown.
  expect(ensureColumns(db)).toEqual([]);
});

it("FM (migration): a database that already has the columns (an earlier build's migration) is left as it is", async () => {
  const bb = await host();
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  db.exec("ALTER TABLE bots ADD COLUMN main_provider_id TEXT; ALTER TABLE bots ADD COLUMN main_model TEXT;");
  expect(ensureColumns(db)).toEqual(["bots.main_reasoning", "feed_items.close_reason", "feed_items.action_list", "feed_items.closed_as", "feed_items.anchor", "feed_items.ends_at", "feed_items.tags", "feed_items.filter_ids", "feed_items.unread", "feed_items.surfaced_at", "feed_items.owner_thread", "feed_items.digest_undone", "feed_items.digest_cleared", "signals_events.wake_card"]);
});

it("leaves a table that isn't there yet alone", async () => {
  const bb = await host();
  const db = bb.storage.database();
  expect(ensureColumns(db)).toEqual([]);
});

it("the reason it can't be a migration: BB refuses a database whose index holds a different statement", async () => {
  const bb = await host();
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS.concat("CREATE TABLE quiet_compact_marker (id TEXT PRIMARY KEY);"));
  expect(() => bb.storage.migrate(db, MIGRATIONS.concat("ALTER TABLE bots ADD COLUMN main_model TEXT;"))).toThrow(/does not match the recorded statement/);
});

it("adds nothing to the old strands tables: they stay as they are, unread", async () => {
  const bb = await host();
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  expect(Object.keys(ENSURED_COLUMNS)).toEqual(["bots", "feed_items", "signals_events"]);
  expect(ensureColumns(db).filter((column) => column.startsWith("strand"))).toEqual([]);
});
