import { describe, expect, it, vi } from "vitest";
import { askLock, InstantChatLockedError, lockedAskMetadata } from "./lock";
import { ASK_METADATA_KEY, ASK_THREAD_METADATA, RUN_LOCK_METADATA_KEY } from "./service";

const notFound = () => Object.assign(new Error("Not found"), { status: 404 });

function guard(options: { rows?: string[]; metadata?: Record<string, unknown>; failing?: Record<string, Error>; list?: boolean; corrupt?: string[]; listFails?: boolean } = {}) {
  const rows = new Set(options.rows ?? []);
  const metadata = options.metadata ?? {};
  const getPluginMetadata = vi.fn(async ({ threadId }: { threadId: string }) => {
    if (options.failing?.[threadId]) throw options.failing[threadId];
    if (!(threadId in metadata)) throw notFound();
    return metadata[threadId];
  });
  // As BB Studio's server: unreadable metadata is left out of `threads` and named apart.
  const experimental_listPluginMetadata = vi.fn(async ({ threadIds }: { threadIds: string[] }) => {
    if (options.listFails) throw Object.assign(new Error("Server unavailable"), { status: 503 });
    const corrupt = threadIds.filter((id) => options.corrupt?.includes(id));
    return { threads: threadIds.filter((id) => id in metadata && !corrupt.includes(id)).map((threadId) => ({ threadId, metadata: metadata[threadId] })), ...(corrupt.length ? { experimental_corruptThreadIds: corrupt } : {}) };
  });
  const lock = askLock({ hidden: (id) => !!id && rows.has(id) }, () => ({ threads: { getPluginMetadata, ...(options.list ? { experimental_listPluginMetadata } : {}) } }));
  return { lock, rows, getPluginMetadata, experimental_listPluginMetadata };
}

describe("the Instant chat lock", () => {
  it("matches the metadata the ask service spawns with: its flag or the run lock", () => {
    expect(ASK_METADATA_KEY).toBe("studioAsk");
    expect(lockedAskMetadata(ASK_THREAD_METADATA)).toBe(true);
    expect(lockedAskMetadata({ [ASK_METADATA_KEY]: true })).toBe(true);
    expect(lockedAskMetadata({ [RUN_LOCK_METADATA_KEY]: true })).toBe(true);
    expect(lockedAskMetadata({ botConversation: true })).toBe(false);
    expect(lockedAskMetadata(null)).toBe(false);
  });

  it("locks a chat its row says isn't handed off, without reading BB", async () => {
    const { lock, getPluginMetadata } = guard({ rows: ["thr_ask"] });
    expect(await lock.locked("thr_ask")).toBe(true);
    expect(getPluginMetadata).not.toHaveBeenCalled();
  });

  it("locks a chat between its spawn and its row by its metadata, and nothing else", async () => {
    const { lock } = guard({ metadata: { thr_new: { [RUN_LOCK_METADATA_KEY]: true }, thr_flag: { [ASK_METADATA_KEY]: true }, thr_plain: { runner: "r1" }, thr_handed: { botConversation: true } } });
    expect(await lock.locked("thr_new")).toBe(true);
    expect(await lock.locked("thr_flag")).toBe(true);
    expect(await lock.locked("thr_plain")).toBe(false);
    expect(await lock.locked("thr_handed")).toBe(false);
  });

  it("counts a thread BB doesn't have as unlocked, and a read that fails as locked", async () => {
    const { lock } = guard({ failing: { thr_down: Object.assign(new Error("Server unavailable"), { status: 503 }) } });
    expect(await lock.locked("thr_gone")).toBe(false);
    expect(await lock.locked("thr_down")).toBe(true);
  });

  it("refuses with a plain message, and lets a chat through once it's handed off", async () => {
    const { lock, rows } = guard({ rows: ["thr_ask"] });
    const refused = await lock.refuse("thr_ask", "its model stays").catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(InstantChatLockedError);
    expect((refused as InstantChatLockedError).code).toBe("instant_chat_locked");
    expect((refused as Error).message).toBe("That's an Instant chat: its model stays. Hand it off to a thread first.");
    rows.delete("thr_ask");
    await expect(lock.refuse("thr_ask", "its model stays")).resolves.toBeUndefined();
  });

  it("finds the locked chats among many by rows and one metadata list per 200 threads", async () => {
    const metadata: Record<string, unknown> = {};
    const ids = Array.from({ length: 450 }, (_, i) => `thr_${i}`);
    for (const id of ids) metadata[id] = {};
    metadata.thr_7 = { [RUN_LOCK_METADATA_KEY]: true };
    metadata.thr_420 = { [ASK_METADATA_KEY]: true };
    const { lock, experimental_listPluginMetadata, getPluginMetadata } = guard({ rows: ["thr_3"], metadata, list: true });
    expect([...await lock.lockedOf([...ids, "thr_7"])].sort()).toEqual(["thr_3", "thr_420", "thr_7"]);
    expect(experimental_listPluginMetadata.mock.calls.map(([args]) => args.threadIds.length)).toEqual([200, 200, 49]);
    expect(getPluginMetadata).not.toHaveBeenCalled();
  });

  it("counts Studio metadata BB can't read as locked, as the server does, and a list that fails as locked", async () => {
    const { lock, getPluginMetadata } = guard({ list: true, metadata: { thr_bad: {}, thr_plain: { runner: "r1" } }, corrupt: ["thr_bad"] });
    expect(await lock.locked("thr_bad")).toBe(true);
    expect(await lock.locked("thr_plain")).toBe(false);
    expect(await lock.locked("thr_none")).toBe(false);
    expect([...await lock.lockedOf(["thr_plain", "thr_bad", "thr_none"])]).toEqual(["thr_bad"]);
    await expect(lock.refuse("thr_bad", "a Bot can't take it")).rejects.toThrow(InstantChatLockedError);
    // The single check reads the list too (a thread's own read can't tell unreadable metadata from none).
    expect(getPluginMetadata).not.toHaveBeenCalled();
    const down = guard({ list: true, listFails: true, metadata: { thr_plain: {} } });
    expect(await down.lock.locked("thr_plain")).toBe(true);
    expect([...await down.lock.lockedOf(["thr_a", "thr_b"])]).toEqual(["thr_a", "thr_b"]);
  });

  it("reads each thread when BB can't list metadata", async () => {
    const { lock, getPluginMetadata } = guard({ metadata: { thr_a: {}, thr_b: { [RUN_LOCK_METADATA_KEY]: true } } });
    expect([...await lock.lockedOf(["thr_a", "thr_b", "thr_gone"])]).toEqual(["thr_b"]);
    expect(getPluginMetadata).toHaveBeenCalledTimes(3);
  });
});
