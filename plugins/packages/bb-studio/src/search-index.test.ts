import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIGRATIONS } from "./migrations";
import { SearchIndex, excerpt, tokens } from "./search-index";
import { StudioHub, type HubItem, type HubSdk } from "./hub";

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

const item = (id: string, title: string, updatedAt = 1): HubItem => ({
  pluginId: "pages", id, kind: "page", title, updatedAt, createdAt: 1, projectId: "one", href: `/pages/${id}`,
  icon: null, parentId: null, updatedBy: null, preview: null, facts: [], badge: null, thumbnailUrl: null, archived: false,
});

describe("Studio search index", () => {
  it("tokenizes punctuation and excerpts match ranges", () => {
    expect(tokens("  Café—offline.sync! ")).toEqual(["café", "offline", "sync"]);
    expect(tokens("!!!")).toEqual([]);
    // The whole query as one piece; a query word only where a word starts, never inside another word.
    expect(excerpt("Ship offline sync this week", ["offline", "sync"])).toEqual({ text: "Ship offline sync this week", ranges: [{ start: 5, end: 17 }] });
    expect(excerpt("Sync the offline resync", ["sync", "offline"], "sync offline")).toEqual({ text: "Sync the offline resync", ranges: [{ start: 0, end: 4 }, { start: 9, end: 16 }] });
  });

  it("ranks title matches, filters, and applies incremental changes", async () => {
    const db = new Database(":memory:");
    for (const sql of MIGRATIONS.filter(Boolean)) db.exec(sql);
    let items = [item("a", "Offline sync", 2), item("b", "Notes", 3)];
    const content: Record<string, string> = { a: "The launch plan", b: "Discuss offline sync tomorrow" };
    const hub = {
    inventoryChanges: async () => new Set<string>(),
      overview: async () => ({ providers: [{ pluginId: "pages", state: "ready" }], items, truncated: new Set() }),
      providers: async () => [{ pluginId: "pages", state: "ready" }],
      call: async (_pluginId: string, method: string, input: { id: string; ids: string[] }) => method === "studio_get" ? { items: items.filter((entry) => input.ids.includes(entry.id)) } : ({ content: content[input.id] }),
      itemsResult: async (_pluginId: string, ids: string[]) => ({ status: "ready", complete: true, items: items.filter((entry) => ids.includes(entry.id)) }),
    } as unknown as StudioHub;
    const index = new SearchIndex(db, hub);
    await index.ensure();
    expect(index.search("offline sync").map((hit) => hit.ref.id)).toEqual(["a", "b"]);
    expect(index.search("offline", { projectId: "other" })).toEqual([]);
    items = [item("b", "Notes", 3), item("c", "Roadmap", 4)];
    content.c = "Ship offline sync next";
    await index.changed("pages", ["c"], ["a"]);
    expect(index.search("offline sync").map((hit) => hit.ref.id)).toEqual(["c", "b"]);
    content.b = "Only shipping notes remain";
    await index.changed("pages", ["b"]);
    expect(index.search("offline sync").map((hit) => hit.ref.id)).toEqual(["c"]);
    expect(index.recent(12, { skip: ["pages:page"] })).toEqual([]);
    expect(index.recent(12, { skip: ["talk:page"] }).map((hit) => hit.ref.id)).toEqual(["c", "b"]);
    db.close();
  });
});

function fixture() {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS.filter(Boolean)) db.exec(sql);
  const state = { items: [item("a", "First")], online: true, truncated: false, failRead: false };
  const hub = {
    inventoryChanges: async () => new Set<string>(),
    providers: async () => [{ pluginId: "pages", state: state.online ? "ready" : "offline" }],
    overview: async () => ({ providers: await hub.providers(), items: state.online ? [...state.items] : [], truncated: new Set(state.truncated ? ["pages"] : []) }),
    call: async (_pluginId: string, method: string, input: { id: string; ids: string[] }) => {
      if (!state.online || (method === "studio_read" && state.failRead)) throw new Error("Unavailable");
      return method === "studio_get" ? { items: state.items.filter((entry) => input.ids.includes(entry.id)) } : { content: "searchable body" };
    },
    itemsResult: async (_pluginId: string, ids: string[]) => state.online ? { status: "ready", complete: true, items: state.items.filter((entry) => ids.includes(entry.id)) } : { status: "unavailable", error: "Offline" },
  };
  return { db, state, hub, index: new SearchIndex(db, hub as unknown as StudioHub) };
}

it.each(["ensure", "rebuild"] as const)("replays edits, creations and deletions during initial %s", async (start) => {
  const { db, state, hub, index } = fixture();
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const reading = new Promise<void>((resolve) => { started = resolve; });
  const original = hub.call;
  let first = true;
  hub.call = async (...args) => {
    if (args[1] === "studio_read" && first) { first = false; started(); await waiting; }
    return original(...args);
  };
  state.items.push(item("b", "Before edit"));
  const building = index[start]();
  await reading;
  state.items = [item("b", "After edit"), item("c", "Created during indexing")];
  const changed = index.changed("pages", ["b", "c"], ["a"]);
  release();
  await Promise.all([building, changed]);
  expect(index.search("First")).toEqual([]);
  expect(index.search("After").map((hit) => hit.ref.id)).toEqual(["b"]);
  expect(index.search("Created").map((hit) => hit.ref.id)).toEqual(["c"]);
  db.close();
});

it("preserves unavailable providers and reconciles them after recovery", async () => {
  const { db, state, index } = fixture();
  await index.ensure();
  state.online = false;
  await index.changed("talk");
  expect(index.search("searchable").map((hit) => hit.ref.id)).toEqual(["a"]);
  await index.changed("pages", ["a"]);
  expect(index.search("searchable").map((hit) => hit.ref.id)).toEqual(["a"]);
  state.items = [item("b", "Recovered")];
  state.online = true;
  await vi.advanceTimersByTimeAsync(5_000);
  await index.ensure();
  expect(index.search("searchable").map((hit) => hit.ref.id)).toEqual(["b"]);
  db.close();
});

it("keeps unlisted rows from truncated providers until a complete reconciliation", async () => {
  const { db, state, index } = fixture();
  state.items.push(item("b", "Second"));
  await index.ensure();
  state.items = [item("b", "Second")];
  state.truncated = true;
  await index.rebuild();
  expect(index.search("First").map((hit) => hit.ref.id)).toEqual(["a"]);
  state.truncated = false;
  await vi.advanceTimersByTimeAsync(5_000);
  await index.ensure();
  expect(index.search("First")).toEqual([]);
  db.close();
});

it("preserves indexed text on failed reads and retries without another change event", async () => {
  const { db, state, index } = fixture();
  await index.ensure();
  state.failRead = true;
  state.items = [item("a", "New title")];
  await index.changed("pages", ["a"]);
  expect(index.search("searchable").map((hit) => hit.ref.id)).toEqual(["a"]);
  expect(index.status()).toMatchObject({ state: "stale", pendingProviders: ["pages"], unavailableProviders: [] });
  state.failRead = false;
  await vi.advanceTimersByTimeAsync(5_000);
  await index.ensure();
  expect(index.search("New title").map((hit) => hit.ref.id)).toEqual(["a"]);
  db.close();
});

it("recovers only pending providers in the background, coalesces queries, and cancels retries on disposal", async () => {
  const { db, state, hub } = fixture();
  state.online = false;
  const recovered = vi.fn();
  const index = new SearchIndex(db, hub as unknown as StudioHub, recovered);
  await index.ensure();
  const original = hub.overview;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const overview = vi.fn(async (_only?: ReadonlySet<string>) => { await gate; return original(); });
  hub.overview = overview;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(overview).toHaveBeenCalledOnce();
  expect([...overview.mock.calls[0]![0]!]).toEqual(["pages"]);
  // Even a provider that never answers cannot stall initialized search reads.
  await Promise.all([index.ensure(), index.ensure(), index.ensure()]);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(overview).toHaveBeenCalledOnce();
  release();
  await index.dispose();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(overview).toHaveBeenCalledOnce();
  expect(recovered).not.toHaveBeenCalled();
  db.close();
});

it("keeps undiscovered providers through discovery failure, retries once due, and removes successful uninstalls", async () => {
  vi.useFakeTimers();
  const db = new Database(":memory:");
  try {
    for (const sql of MIGRATIONS.filter(Boolean)) db.exec(sql);
    let failDiscovery = false;
    let installed = true;
    let pageTitle = "Original";
    let customTitle = "Extension";
    const discover = vi.fn(async () => {
      if (failDiscovery) throw new Error("Discovery temporarily unavailable");
      return installed ? [{ pluginId: "custom" }] : [];
    });
    const answer = (pluginId: string, method: string) => method === "studio_describe"
      ? { pluginId, version: 2, panel: null, kinds: [] }
      : method === "studio_read" ? { content: "" } : { items: [{ ...item("a", pluginId === "pages" ? pageTitle : customTitle), pluginId }] };
    const sdk: HubSdk = { plugins: {
      list: async () => ({ plugins: (installed ? ["custom"] : []).map((id) => ({ id, name: id, enabled: true, status: "running", statusDetail: null, version: "1" })) }),
      experimental_discoverRpc: discover,
      callRpc: async ({ pluginId, method, outputSchema }) => outputSchema.parse(answer(pluginId, method)),
    } };
    const handlers = Object.fromEntries(["studio_describe", "studio_list", "studio_read"].map((method) => [method, () => answer("pages", method)]));
    const builtins = [{ pluginId: "pages", name: "Pages", handlers: handlers as never }];
    await new SearchIndex(db, new StudioHub(sdk, builtins)).ensure();
    failDiscovery = true;
    pageTitle = "Updated built-in";
    // A fresh hub has no in-memory provider history, only the saved index.
    const restarted = new SearchIndex(db, new StudioHub(sdk, builtins));
    try {
      await restarted.ensure();
      // Stale-while-revalidate serves persisted rows immediately before background reconcile settles.
      expect(restarted.search("Extension").map((hit) => hit.ref.pluginId)).toEqual(["custom"]);
      await vi.advanceTimersByTimeAsync(0);
      expect(restarted.search("Updated").map((hit) => hit.ref.pluginId)).toEqual(["pages"]);
      const attempted = discover.mock.calls.length;
      await restarted.ensure();
      await restarted.ensure();
      expect(discover).toHaveBeenCalledTimes(attempted);
      await vi.advanceTimersByTimeAsync(5_000);
      await Promise.all([restarted.ensure(), restarted.ensure(), restarted.ensure()]);
      expect(discover).toHaveBeenCalledTimes(attempted + 1);
      failDiscovery = false;
      customTitle = "Recovered extension";
      await vi.advanceTimersByTimeAsync(5_000);
      await restarted.ensure();
      expect(restarted.search("Recovered").map((hit) => hit.ref.pluginId)).toEqual(["custom"]);
      installed = false;
      await restarted.rebuild();
      expect(restarted.search("Recovered")).toEqual([]);
    } finally {
      await restarted.dispose();
    }
  } finally {
    db.close();
    vi.useRealTimers();
  }
});

it("reports partial, unavailable, recovering and current snapshots without clearing saved results", async () => {
  const { db, state, hub, index } = fixture();
  expect(index.status().state).toBe("initializing");
  await index.ensure();
  expect(index.status()).toMatchObject({ state: "current", pendingProviders: [], unavailableProviders: [] });
  state.truncated = true;
  await index.rebuild();
  expect(index.status()).toMatchObject({ state: "stale", pendingProviders: ["pages"], unavailableProviders: [] });
  state.online = false;
  await index.changed("pages", ["a"]);
  expect(index.status()).toMatchObject({ state: "stale", unavailableProviders: ["pages"] });
  const revision = index.status().revision;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const original = hub.overview;
  const overview = vi.fn(async () => { await gate; return original(); });
  hub.overview = overview;
  index.retry(); index.retry(); index.retry();
  await vi.advanceTimersByTimeAsync(0);
  expect(index.status().state).toBe("recovering");
  expect(overview).toHaveBeenCalledOnce();
  expect(index.search("searchable")).toHaveLength(1);
  state.online = true; state.truncated = false;
  release();
  await vi.advanceTimersByTimeAsync(1);
  expect(index.status()).toMatchObject({ state: "current", pendingProviders: [], unavailableProviders: [] });
  expect(index.status().revision).toBeGreaterThan(revision);
  await index.dispose(); db.close();
});

it("detects plugin disable and re-enable from inventory without a content-change event or whole-suite reads", async () => {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS.filter(Boolean)) db.exec(sql);
  let enabled = true;
  let inventoryFails = false;
  const list = vi.fn(async () => {
    if (inventoryFails) throw new Error("Inventory unavailable");
    return { plugins: ["pages", "talk"].map(id => ({ id, name: id, enabled: id !== "pages" || enabled, status: "running", statusDetail: null, version: "1" })) };
  });
  const read = vi.fn(async ({ pluginId, method, outputSchema }: Parameters<HubSdk["plugins"]["callRpc"]>[0]) => outputSchema.parse(method === "studio_describe"
    ? { pluginId, version: 2, panel: null, kinds: [] }
    : method === "studio_read" ? { content: "" } : { items: [{ ...item("a", `Lifecycle ${pluginId}`), pluginId }] }));
  const sdk: HubSdk = { plugins: { list, experimental_discoverRpc: async () => [{ pluginId: "pages" }, { pluginId: "talk" }], callRpc: read as HubSdk["plugins"]["callRpc"] } };
  const index = new SearchIndex(db, new StudioHub(sdk));
  try {
    await index.ensure(); await vi.advanceTimersByTimeAsync(0);
    const talkReads = () => read.mock.calls.filter(([args]) => args.pluginId === "talk").length;
    const before = talkReads();
    enabled = false;
    await vi.advanceTimersByTimeAsync(3_000);
    for (let i = 0; i < 20; i++) index.status();
    // Interactive results remain immediately available during the check.
    expect(index.search("Lifecycle")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(index.search("pages")).toEqual([]);
    expect(index.search("talk")).toHaveLength(1);
    expect(talkReads()).toBe(before);
    const checks = list.mock.calls.length;
    await Promise.all(Array.from({ length: 20 }, () => index.ensure()));
    expect(list).toHaveBeenCalledTimes(checks);
    enabled = true;
    await vi.advanceTimersByTimeAsync(3_000); index.status(); await vi.advanceTimersByTimeAsync(0);
    expect(index.search("pages")).toHaveLength(1);
    expect(talkReads()).toBe(before);
    inventoryFails = true;
    await vi.advanceTimersByTimeAsync(3_000); index.status(); await vi.advanceTimersByTimeAsync(0);
    expect(index.search("Lifecycle")).toHaveLength(2);
    expect(index.status()).toMatchObject({ state: "stale", discoveryIncomplete: true });
  } finally { await index.dispose(); db.close(); }
});

it.each(["provider", "full"])("repairs unexpected %s reconciliation failures automatically", async (scope) => {
  const { db, hub, index, state } = fixture();
  await index.ensure();
  const original = hub.overview;
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  hub.overview = async () => { throw new Error("offline"); };
  await expect(scope === "full" ? index.rebuild() : index.changed("pages")).rejects.toThrow("offline");
  expect(index.status().state).toBe("stale");
  expect(scope === "full" ? index.status().discoveryIncomplete : index.status().pendingProviders.includes("pages")).toBe(true);
  expect(warning).toHaveBeenCalledTimes(1);
  expect(index.search("First")).toHaveLength(1);
  hub.overview = original;
  state.items = [item("b", "Repaired")];
  await vi.advanceTimersByTimeAsync(5_000);
  expect(index.search("Repaired")).toHaveLength(1);
  expect(index.status().state).toBe("current");
  await index.dispose();
  warning.mockRestore();
  db.close();
});

it("intersects eligible collection items before limiting content matches", async () => {
  const { db, state, index } = fixture();
  try {
    state.items = Array.from({ length: 150 }, (_, i) => item(`unrelated-${i}`, "Other", 1000 + i));
    state.items.push({ ...item("scoped", "Scoped", 1), projectId: "two" });
    await index.ensure();
    // Eligibility includes project, kind, tags and every other collection filter.
    expect(index.search("searchable", { keys: ["pages:scoped"], limit: 100 }).map(hit => hit.ref.id)).toEqual(["scoped"]);
    expect(index.search("searchable", { keys: [], limit: 100 })).toEqual([]);
  } finally { index.dispose(); db.close(); }
});

it("serves persisted rows immediately on startup (stale-while-revalidate) and skips unchanged studio_read calls", async () => {
  const { db, state, hub, index } = fixture();
  state.items = [item("a", "First", 10), item("b", "Second", 20)];
  await index.ensure();
  await index.dispose();

  let releaseOverview!: () => void;
  const overviewGate = new Promise<void>((resolve) => { releaseOverview = resolve; });
  const originalOverview = hub.overview;
  const overviewSpy = vi.fn(async () => { await overviewGate; return originalOverview(); });
  const originalCall = hub.call;
  const readCalls: string[] = [];
  hub.overview = overviewSpy;
  hub.call = async (pluginId, method, input) => {
    if (method === "studio_read") readCalls.push(input.id);
    return originalCall(pluginId, method, input);
  };

  // Only item "b" changed; item "a" has the same updatedAt & title.
  state.items = [item("a", "First", 10), item("b", "Second updated", 25)];
  const recovered = vi.fn();
  const restarted = new SearchIndex(db, hub as unknown as StudioHub, recovered);
  try {
    // Multiple concurrent ensure() calls return immediately without waiting for overviewGate.
    await Promise.all([restarted.ensure(), restarted.ensure(), restarted.ensure()]);
    expect(overviewSpy).toHaveBeenCalledTimes(1);
    expect(restarted.search("First").map((hit) => hit.ref.id)).toEqual(["a"]);
    expect(restarted.recent(10).map((hit) => hit.ref.id)).toEqual(["b", "a"]);
    expect(restarted.status().state).toBe("recovering");

    releaseOverview();
    await vi.advanceTimersByTimeAsync(0);
    expect(readCalls).toEqual(["b"]);
    expect(restarted.search("Second updated").map((hit) => hit.ref.id)).toEqual(["b"]);
    expect(restarted.status().state).toBe("current");
    expect(recovered).toHaveBeenCalledTimes(1);
  } finally {
    await restarted.dispose();
    db.close();
  }
});
