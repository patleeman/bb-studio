import { describe, expect, it, vi } from "vitest";
import { askModel, ModelUnavailableError, sessionTitlePrefix } from "./model-ask";

describe("askModel", () => {
  it("runs a hidden thread on the requested provider and discards it", async () => {
    const spawned: unknown[] = [];
    const deleted: unknown[] = [];
    const bb = {
      log: { warn: vi.fn() },
      sdk: {
        projects: { list: async () => [{ id: "proj_personal", kind: "personal" }] },
        providers: {
          list: async () => [{ id: "codex", available: true, reasoningLevels: [{ id: "low" }], capabilities: { permissionModes: ["auto"] } }],
        },
        threads: {
          spawn: async (input: unknown) => { spawned.push(input); return { id: "thr_tmp" }; },
          wait: async () => ({}),
          output: async () => ({ output: "Title" }),
          stop: async () => ({}),
          delete: async (input: unknown) => { deleted.push(input); },
        },
      },
    };
    const result = await askModel(
      bb as never,
      { caller: "talk", requestId: "one", hostId: "host", providerId: "codex", prompt: "Title this" },
      new AbortController().signal,
    );
    expect(result.text).toBe("Title");
    expect(spawned[0]).toMatchObject({ visibility: "hidden", title: `${sessionTitlePrefix}talk one`, providerId: "codex" });
    expect(deleted).toEqual([{ threadId: "thr_tmp", childThreadsConfirmed: false }]);
  });

  it("throws ModelUnavailableError when no provider is available", async () => {
    const bb = {
      log: { warn: vi.fn() },
      sdk: {
        providers: { list: async () => [] },
      },
    };
    await expect(
      askModel(bb as never, { caller: "talk", requestId: "one", hostId: "host", providerId: null, prompt: "Title this" }, new AbortController().signal),
    ).rejects.toBeInstanceOf(ModelUnavailableError);
  });
});
