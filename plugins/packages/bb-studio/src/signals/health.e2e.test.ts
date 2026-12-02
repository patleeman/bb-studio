// The health templates through the real Signals core: an outage becomes one card (or one wake),
// repeats stay quiet, the card's Recheck fails while it's down, and the recovery resolves the card.
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FeedService } from "../feed/service";
import { FeedStore } from "../feed/store";
import { ownerWaker } from "../server/signals-wiring";
import { migratedSqlDb } from "../test/migrated-db";
import { TriggerEngine } from "../triggers/engine";
import { SIGNALS_CALLBACK, SignalsService } from "./service";
import { scratchRoot, until } from "./test/fixtures";

const PLUGIN = "studio-signals";
const TEMPLATES = join(__dirname, "..", "..", "signals-templates", "health");

const services: SignalsService[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.dispose()));
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
});

async function site(): Promise<{ base: string; set(status: number): void }> {
  let status = 200;
  const s = createServer((_req, res) => { res.writeHead(status); res.end(); });
  servers.push(s);
  await new Promise<void>((done) => s.listen(0, "127.0.0.1", done));
  return { base: `http://127.0.0.1:${(s.address() as { port: number }).port}`, set: (next) => { status = next; } };
}

function stage(root: string) {
  const db = migratedSqlDb();
  const feedStore = new FeedStore(db);
  const sent: { threadId: string; text: string }[] = [];
  let signals: SignalsService | null = null;
  const feed = new FeedService({
    store: feedStore, triggers: new TriggerEngine(db),
    botForThread: () => null, defaultBot: () => "bot_main", botExists: (id) => id === "bot_main",
    threadTitle: () => "t", pluginTitle: (id) => (id === PLUGIN ? "Signals" : id),
    sendToThread: async () => {},
    callPlugin: async (_pluginId, _method, input) => { void signals!.callback(input, "bot_main"); },
    changed: () => {},
  });
  signals = new SignalsService({
    db, root,
    feed: {
      publish: async (spec, botId, capGroup) => {
        const result = await feed.publishFromStudio(PLUGIN, spec, SIGNALS_CALLBACK, botId ?? undefined, capGroup);
        return result.status === "capped" ? { status: "capped" } : { status: result.status, item: result.item };
      },
      resolve: (key, ok, note, botId) => { feed.resolveFromPlugin(PLUGIN, key, ok, note, botId ?? undefined); },
      item: (key, botId) => feedStore.byKey(botId ?? "bot_main", { type: "plugin", id: PLUGIN }, key),
      handled: async (entries, botId) => { await feed.handledFromPlugin(PLUGIN, entries, null, botId); },
      filters: (parts) => feed.filtersFromStudio(PLUGIN, parts),
    },
    wake: ownerWaker({ runners: { byId: () => null, liveThread: async () => null }, threadGone: async () => false, send: async (threadId, text) => { sent.push({ threadId, text }); } }),
    defaultBot: () => "bot_main", changed: () => {}, warn: () => {},
    timing: { batchMs: 30, wakeBatchMs: 100, healthMs: 3_600_000, backoffBaseMs: 50, backoffMaxMs: 200, pollMs: 200 },
  });
  services.push(signals);
  return { signals, feed, feedStore, sent, open: () => feedStore.openOf({ type: "plugin", id: PLUGIN }).filter((item) => item.key?.startsWith("signals:site:")) };
}

function installUptime(root: string, base: string, settings: Record<string, unknown>) {
  const file = join(root, "settings.in.json");
  writeFileSync(file, JSON.stringify({ urls: [{ url: `${base}/`, status: 200 }], offlineProbe: null, tries: 1, timeoutSeconds: 2, ...settings }));
  execFileSync(join(TEMPLATES, "install"), ["--signals", root, "--template", "uptime", "--id", "site", "--owner", "thr_owner", "--name", "Site", "--settings", file]);
}

describe("health templates through Signals", () => {
  it("an outage is one card; Recheck fails while down; the recovery resolves the card", async () => {
    const web = await site();
    const root = scratchRoot();
    installUptime(root, web.base, { onDown: "card", priority: "normal" });
    const { signals, feed, feedStore, open } = stage(root);
    await signals.start();
    await until(() => existsSync(join(root, "sources", "site", "cursor.json")), 8000, "first healthy run");

    web.set(503);
    await until(() => open().length === 1, 8000, "alert card");
    const card = open()[0]!;
    expect(card.title).toBe(`Site: ${web.base}/ answered 503`);
    expect(card.primary).toMatchObject({ id: "recheck", label: "Recheck" });
    // More runs while it's down: still one card and one down event; each run is logged as checked (dropped).
    const checked = () => signals.overview(200).events.filter((e) => e.kind === "health.checked");
    const runs = checked().length;
    await new Promise((done) => setTimeout(done, 700));
    expect(open()).toHaveLength(1);
    expect(signals.overview(200).events.filter((e) => e.kind === "health.down")).toHaveLength(1);
    expect(checked().length).toBeGreaterThan(runs);
    // The newest run may still be waiting for its rule; wait until it has a result.
    await until(() => checked()[0]?.result != null, 8000, "the newest check's ruling");
    expect(checked()[0]).toMatchObject({ result: "drop", summary: `1 open: ${web.base}/ answered 503` });
    // Recheck while down: the card stays open with the reason.
    await feed.act(card.id, "recheck");
    await until(() => feedStore.get(card.id)?.outcome != null, 8000, "recheck outcome");
    expect(feedStore.get(card.id)?.state).not.toBe("done");
    expect(feedStore.get(card.id)).toMatchObject({ outcome: { ok: false, note: `Still failing: ${web.base}/ answered 503` } });

    web.set(200);
    await until(() => open().length === 0, 8000, "card resolved on recovery");
    expect(feedStore.get(card.id)?.state).toBe("done");
    const recovered = signals.overview(50).events.find((e) => e.kind === "health.recovered");
    expect(recovered).toMatchObject({ result: "digest", status: "done" });
    expect(feedStore.get(card.id)?.outcome).toMatchObject({ ok: true, note: "Cleared" });
  }, 30_000);

  it("wake mode: one urgent wake per outage to the owner thread", async () => {
    const web = await site();
    const root = scratchRoot();
    installUptime(root, web.base, { onDown: "wake", priority: "urgent", onRecovered: "drop" });
    const { signals, sent } = stage(root);
    await signals.start();
    web.set(502);
    await until(() => sent.length === 1, 8000, "woken");
    expect(sent[0]!.threadId).toBe("thr_owner");
    expect(sent[0]!.text).toContain("answered 502");
    await new Promise((done) => setTimeout(done, 700));
    expect(sent).toHaveLength(1);
    web.set(200);
    await until(() => signals.overview(50).events.some((e) => e.kind === "health.recovered"), 8000, "recovered");
    expect(sent).toHaveLength(1);
  }, 30_000);

  it("a recovery inside the wake batch window cancels the waiting wake", async () => {
    const root = scratchRoot();
    const web = await site();
    installUptime(root, web.base, { onDown: "wake", priority: "normal", onRecovered: "drop" });
    const { signals, sent } = stage(root);
    // A long batch window, so the recovery lands while the outage's wake still waits.
    (signals as unknown as { wakeBatchMs: number }).wakeBatchMs = 5000;
    await signals.start();
    web.set(500);
    await until(() => signals.overview(50).events.some((e) => e.kind === "health.down"), 8000, "down");
    web.set(200);
    await until(() => signals.overview(50).events.some((e) => e.kind === "health.recovered" && e.status === "done"), 8000, "recovered");
    const down = signals.overview(50).events.find((e) => e.kind === "health.down")!;
    expect(down).toMatchObject({ status: "done", note: "Cleared before it went out" });
    expect(sent).toHaveLength(0);
  }, 30_000);
});
