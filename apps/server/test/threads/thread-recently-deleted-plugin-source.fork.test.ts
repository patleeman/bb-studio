import { PLUGIN_RPC_CALLER_HEADER } from "../../src/services/plugins/plugin-rpc-caller.js";
import type { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import type { ResolvePluginRpcCaller } from "../../src/services/threads/thread-run-lock.fork.js";
import {
  keepDeletedThread,
  planThreadDeletes,
  registerForkRecentlyDeletedRoutes,
  registerRecoverableThreadDelete,
} from "../../src/services/threads/thread-recently-deleted.fork.js";

// A plugin's own deletes (retention, clean-ups) never reach a provider.
const resolveRpcCaller = ((token: string | undefined) =>
  token === "retention-token"
    ? { ok: true, caller: { kind: "plugin", pluginId: "storage-retention" } }
    : { ok: false }) as unknown as ResolvePluginRpcCaller;
registerForkRecentlyDeletedRoutes(
  { post: () => {} } as unknown as Hono,
  {} as never,
  { resolveRpcCaller },
);

const asked: string[] = [];
let dispose = () => {};
afterEach(() => {
  dispose();
  asked.length = 0;
});

const context = (headers: Record<string, string>) => ({
  req: { header: (name: string) => headers[name] },
});

describe("a plugin's deletes", () => {
  it("are deleted for good without asking the provider", async () => {
    dispose = registerRecoverableThreadDelete("studio", {
      plan: ({ threadIds }) =>
        threadIds.map((threadId) => ({ threadId, keepDays: 30 })),
      delete: ({ threadId }) => {
        asked.push(threadId);
        return { keepDays: 30, purgeAt: 1 };
      },
      restore: () => true,
    });
    const plugin = context({ [PLUGIN_RPC_CALLER_HEADER]: "retention-token" });

    expect(await keepDeletedThread("thr_1", { context: plugin })).toBeNull();
    // permanent: false still never deletes for good: refused.
    await expect(
      keepDeletedThread("thr_1", { context: plugin, permanent: false }),
    ).rejects.toMatchObject({
      body: { code: "recoverable_delete_failed" },
    });
    expect(asked).toEqual([]);
    expect(
      await planThreadDeletes(["thr_1"], {
        kind: "plugin",
        pluginId: "storage-retention",
      }),
    ).toEqual([{ threadId: "thr_1", keepDays: null }]);

    // The person's delete still goes to the provider.
    expect(await keepDeletedThread("thr_1", { context: context({}) })).toEqual({
      keepDays: 30,
      purgeAt: 1,
    });
    expect(asked).toEqual(["thr_1"]);
  });
});
