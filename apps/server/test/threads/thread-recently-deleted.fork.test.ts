import { getThread } from "@bb/db";
import type { ExperimentalRecoverableThreadDelete } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { registerBeforeThreadDelete } from "../../src/services/threads/thread-delete-hooks.fork.js";
import { registerRecoverableThreadDelete } from "../../src/services/threads/thread-recently-deleted.fork.js";
import { seedThread, seedThreadFixture } from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

const disposers: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
});

function seedIdleThread(harness: TestAppHarness) {
  const { project, environment } = seedThreadFixture(harness);
  return seedThread(harness.deps, {
    projectId: project.id,
    environmentId: environment.id,
    status: "idle",
  });
}

function requestDelete(
  harness: TestAppHarness,
  threadId: string,
  body: Record<string, unknown> = { childThreadsConfirmed: false },
) {
  return harness.app.request(`/api/v1/threads/${threadId}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function post(harness: TestAppHarness, path: string, body?: unknown) {
  return harness.app.request(`/api/v1${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const PURGE_AT = 1_900_000_000_000;

function keeper(
  overrides: Partial<ExperimentalRecoverableThreadDelete> = {},
): ExperimentalRecoverableThreadDelete & { kept: string[] } {
  const kept: string[] = [];
  return {
    kept,
    plan: ({ threadIds }) =>
      threadIds.map((threadId) => ({ threadId, keepDays: 30 })),
    delete: ({ threadId }) => {
      kept.push(threadId);
      return { keepDays: 30, purgeAt: PURGE_AT };
    },
    restore: ({ threadId }) => kept.includes(threadId),
    ...overrides,
  };
}

function provide(provider: ExperimentalRecoverableThreadDelete) {
  disposers.push(registerRecoverableThreadDelete("studio", provider));
}

describe("recoverable thread delete", () => {
  it("lets a provider keep the thread instead of deleting it", async () => {
    await withTestHarness(async (harness) => {
      const thread = seedIdleThread(harness);
      const provider = keeper();
      provide(provider);
      const exported: string[] = [];
      disposers.push(
        registerBeforeThreadDelete("exporter", ({ threadId }) => {
          exported.push(threadId);
        }),
      );

      const response = await requestDelete(harness, thread.id);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ok: true,
        progress: "complete",
        recentlyDeleted: { keepDays: 30, purgeAt: PURGE_AT },
      });
      expect(provider.kept).toEqual([thread.id]);
      expect(getThread(harness.db, thread.id)?.deletedAt).toBeNull();
      // Only a real delete exports.
      expect(exported).toEqual([]);
    });
  });

  it("deletes for good, skipping the provider, when the request says permanent", async () => {
    await withTestHarness(async (harness) => {
      const thread = seedIdleThread(harness);
      const provider = keeper();
      provide(provider);

      const response = await requestDelete(harness, thread.id, {
        childThreadsConfirmed: false,
        permanent: true,
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ok: true,
        progress: "complete",
      });
      expect(provider.kept).toEqual([]);
      expect(getThread(harness.db, thread.id)?.deletedAt).not.toBeNull();
    });
  });

  it("deletes for good, as before, with no provider", async () => {
    await withTestHarness(async (harness) => {
      const thread = seedIdleThread(harness);

      const response = await requestDelete(harness, thread.id);

      expect(response.status).toBe(200);
      expect(getThread(harness.db, thread.id)?.deletedAt).not.toBeNull();
    });
  });

  it("deletes for good when the provider doesn't keep that thread", async () => {
    await withTestHarness(async (harness) => {
      const thread = seedIdleThread(harness);
      provide(keeper({ delete: () => null }));

      const response = await requestDelete(harness, thread.id);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ok: true,
        progress: "complete",
      });
      expect(getThread(harness.db, thread.id)?.deletedAt).not.toBeNull();
    });
  });

  it("refuses, deleting nothing, when keeping fails; permanent then deletes", async () => {
    await withTestHarness(async (harness) => {
      const thread = seedIdleThread(harness);
      provide(
        keeper({
          delete: () => {
            throw new Error("It's still working.");
          },
        }),
      );

      const refused = await requestDelete(harness, thread.id);

      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({
        code: "recoverable_delete_failed",
        message:
          "It couldn't be moved to Recently deleted: It's still working.",
      });
      expect(getThread(harness.db, thread.id)?.deletedAt).toBeNull();

      const permanent = await requestDelete(harness, thread.id, {
        childThreadsConfirmed: false,
        permanent: true,
      });
      expect(permanent.status).toBe(200);
      expect(getThread(harness.db, thread.id)?.deletedAt).not.toBeNull();
    });
  });

  it("tells the provider who asked", async () => {
    await withTestHarness(async (harness) => {
      const thread = seedIdleThread(harness);
      const sources: unknown[] = [];
      provide(
        keeper({
          delete: ({ source }) => {
            sources.push(source);
            return null;
          },
        }),
      );

      await requestDelete(harness, thread.id);

      expect(sources).toHaveLength(1);
      expect(sources[0]).toHaveProperty("kind");
    });
  });

  it("plans: what each delete would keep, nothing without a provider", async () => {
    await withTestHarness(async (harness) => {
      const a = seedIdleThread(harness);
      const b = seedIdleThread(harness);

      const bare = await post(harness, "/fork/threads/delete-plan", {
        threadIds: [a.id],
      });
      expect(await bare.json()).toEqual({
        threads: [{ threadId: a.id, keepDays: null }],
      });

      provide(
        keeper({
          plan: ({ threadIds }) =>
            threadIds.map((threadId) => ({
              threadId,
              keepDays: threadId === a.id ? 30 : null,
            })),
        }),
      );
      const planned = await post(harness, "/fork/threads/delete-plan", {
        threadIds: [a.id, b.id],
      });
      expect(await planned.json()).toEqual({
        threads: [
          { threadId: a.id, keepDays: 30 },
          { threadId: b.id, keepDays: null },
        ],
      });
    });
  });

  it("plans nothing kept when the provider fails", async () => {
    await withTestHarness(async (harness) => {
      const a = seedIdleThread(harness);
      provide(
        keeper({
          plan: () => {
            throw new Error("down");
          },
        }),
      );
      const planned = await post(harness, "/fork/threads/delete-plan", {
        threadIds: [a.id],
      });
      expect(await planned.json()).toEqual({
        threads: [{ threadId: a.id, keepDays: null }],
      });
    });
  });

  it("restores a kept thread through its provider", async () => {
    await withTestHarness(async (harness) => {
      const thread = seedIdleThread(harness);
      const restored: string[] = [];
      provide(
        keeper({
          restore: ({ threadId }) => {
            restored.push(threadId);
            return true;
          },
        }),
      );

      const response = await post(
        harness,
        `/fork/threads/${thread.id}/restore-deleted`,
      );

      expect(response.status).toBe(200);
      expect(restored).toEqual([thread.id]);
    });
  });

  it("answers 404 for a restore nothing keeps, 409 when the provider fails", async () => {
    await withTestHarness(async (harness) => {
      const thread = seedIdleThread(harness);

      const none = await post(
        harness,
        `/fork/threads/${thread.id}/restore-deleted`,
      );
      expect(none.status).toBe(404);

      provide(keeper({ restore: () => false }));
      const notKept = await post(
        harness,
        `/fork/threads/${thread.id}/restore-deleted`,
      );
      expect(notKept.status).toBe(404);

      disposers.splice(0).forEach((dispose) => dispose());
      provide(
        keeper({
          restore: () => {
            throw new Error("BB didn't bring all of it back.");
          },
        }),
      );
      const failed = await post(
        harness,
        `/fork/threads/${thread.id}/restore-deleted`,
      );
      expect(failed.status).toBe(409);
      expect(await failed.json()).toMatchObject({
        message: "BB didn't bring all of it back.",
      });
    });
  });

  it("never deletes for good a delete that promised Recently deleted (permanent: false)", async () => {
    await withTestHarness(async (harness) => {
      const thread = seedIdleThread(harness);

      // Studio unloaded between the confirm and the delete.
      const none = await requestDelete(harness, thread.id, {
        childThreadsConfirmed: false,
        permanent: false,
      });
      expect(none.status).toBe(409);
      expect(await none.json()).toMatchObject({
        code: "recoverable_delete_failed",
      });
      expect(getThread(harness.db, thread.id)?.deletedAt).toBeNull();

      // A provider that doesn't keep it: also refused.
      provide(keeper({ delete: () => null }));
      const notKept = await requestDelete(harness, thread.id, {
        childThreadsConfirmed: false,
        permanent: false,
      });
      expect(notKept.status).toBe(409);
      expect(getThread(harness.db, thread.id)?.deletedAt).toBeNull();
    });
  });

  it("refuses an answer that isn't a kept delete, deleting nothing", async () => {
    await withTestHarness(async (harness) => {
      const thread = seedIdleThread(harness);
      provide(keeper({ delete: () => ({ keepDays: "30" }) as never }));
      const response = await requestDelete(harness, thread.id);
      expect(response.status).toBe(409);
      expect(getThread(harness.db, thread.id)?.deletedAt).toBeNull();
    });
  });

  it("plans only real day counts", async () => {
    await withTestHarness(async (harness) => {
      const a = seedIdleThread(harness);
      provide(
        keeper({
          plan: ({ threadIds }) =>
            threadIds.map((threadId) => ({ threadId, keepDays: Number.NaN })),
        }),
      );
      const planned = await post(harness, "/fork/threads/delete-plan", {
        threadIds: [a.id],
      });
      expect(await planned.json()).toEqual({
        threads: [{ threadId: a.id, keepDays: null }],
      });
    });
  });

  it("lets only BB Studio's plugin keep deleted threads", () => {
    expect(() =>
      registerRecoverableThreadDelete("someone-else", keeper()),
    ).toThrow(/BB Studio's/);
  });
});
