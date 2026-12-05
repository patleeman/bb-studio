import {
  getThread,
  insertThreadPluginMetadata,
  threadPluginMetadata,
} from "@bb/db";
import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerProviderMoveDb } from "../../src/services/threads/provider-move-state.fork.js";
import { currentThreadModel } from "../../src/services/threads/thread-provider-move.fork.js";
import {
  RUN_LOCK_METADATA_KEY,
  RUN_LOCK_OWNER_ONLY_CODE,
  THREAD_RUN_SETTINGS_LOCKED_CODE,
  threadRunLockOwner,
} from "../../src/services/threads/thread-run-lock.fork.js";
import { forkPluginHooks } from "../../src/services/threads/turn-classifiers.fork.js";
import { registerTurnContextProvider } from "../../src/services/threads/turn-context.fork.js";
import {
  EMPTY_WORKSPACE_AGENT_CONTEXT,
  registerHostRpcResponder,
  type HostRpcHandlerResult,
} from "../helpers/host-rpc.js";
import { readJson } from "../helpers/json.js";
import { textInput } from "../helpers/prompt-input.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedQueuedMessage,
  seedThread,
  seedThreadRuntimeState,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

// BB Studio's thread-run-lock seam (thread-run-lock.fork.ts): a plugin's
// experimental_lockedRunSettings keeps everyone else from changing how the
// thread runs; the plugin lifts it by removing the key.

const OWNER = "studio";
const OTHER = "other-plugin";
const TOKENS: Record<string, string> = {
  [OWNER]: "tok-owner",
  [OTHER]: "tok-other",
};
const TARGET = "acp-grok";
const TARGET_MODEL = "gpt-5.3-codex";
const ASK_FLAGS = {
  studioAsk: true,
  experimental_sandbox: "read-only",
  experimental_computerUse: false,
  experimental_foreignToolAllowlist: ["memex_search"],
  [RUN_LOCK_METADATA_KEY]: true,
};
const disposers: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dispose of disposers.splice(0)) dispose();
  registerProviderMoveDb(null);
});

function catalogModel(model: string) {
  return {
    id: model,
    model,
    displayName: model,
    description: "",
    reasoningDiscovery: "known" as const,
    supportedReasoningEfforts: [
      { reasoningEffort: "low" as const, description: "" },
      { reasoningEffort: "high" as const, description: "" },
    ],
    defaultReasoningEffort: "high" as const,
    isDefault: true,
  };
}

/** Plugin callers by token, as the plugin service resolves them. */
function fakePluginCallers(harness: TestAppHarness) {
  vi.spyOn(harness.pluginService, "resolveRpcCaller").mockImplementation(
    (token) => {
      if (token === undefined) return { ok: true, caller: { kind: "client" } };
      const pluginId = Object.keys(TOKENS).find((id) => TOKENS[id] === token);
      return pluginId === undefined
        ? { ok: false }
        : { ok: true, caller: { kind: "plugin", pluginId } };
    },
  );
}

/** A hidden Codex thread on "auto"; with `locked`, the ask flags and the lock in the owner's metadata. */
function seedLockFixture(harness: TestAppHarness, locked = true) {
  registerProviderMoveDb(harness.db);
  fakePluginCallers(harness);
  disposers.push(
    registerTurnContextProvider(
      "handoff",
      ({ providerMove }) => (providerMove ? "HISTORY" : null),
      { providerMove: true },
    ),
  );
  const { host, session } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: project.id,
  });
  const thread = seedThread(harness.deps, {
    environmentId: environment.id,
    projectId: project.id,
    providerId: "codex",
    originPluginId: OWNER,
    visibility: "hidden",
  });
  seedThreadRuntimeState(harness.deps, {
    environmentId: environment.id,
    providerThreadId: "provider-thread",
    threadId: thread.id,
    permissionMode: "auto",
    model: "gpt-ask",
    reasoningLevel: "low",
    serviceTier: "default",
  });
  if (locked) {
    insertThreadPluginMetadata(harness.db, {
      threadId: thread.id,
      pluginId: OWNER,
      metadata: ASK_FLAGS,
    });
  }
  registerHostRpcResponder(harness, {
    hostId: host.id,
    sessionId: session.id,
    handle: async ({ command }): Promise<HostRpcHandlerResult> => {
      switch (command.type) {
        case "provider.list_models":
          return {
            ok: true,
            result: {
              models: [
                catalogModel(
                  command.providerId === TARGET ? TARGET_MODEL : "gpt-ask",
                ),
              ],
              selectedOnlyModels: [],
            },
          };
        case "thread.stop":
          return { ok: true, result: { providerCheckpointId: null } };
        case "host.read_workspace_agent_context":
          return { ok: true, result: EMPTY_WORKSPACE_AGENT_CONTEXT };
        default:
          throw new Error(`Unexpected command: ${command.type}`);
      }
    },
  });
  return { environment, project, thread };
}

async function call(
  harness: TestAppHarness,
  method: string,
  path: string,
  body: unknown,
  as?: string,
) {
  const response = await harness.app.request(`/api/v1${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(as === undefined ? {} : { "x-bb-plugin-caller": TOKENS[as]! }),
    },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    body: (await readJson(response)) as Record<string, unknown>,
  };
}

function expectLocked(
  result: { status: number; body: Record<string, unknown> },
  change: string,
) {
  expect(result).toMatchObject({ status: 409 });
  expect(result.body).toMatchObject({
    code: THREAD_RUN_SETTINGS_LOCKED_CODE,
    details: { lockedBy: OWNER, change },
  });
  expect(String(result.body.message)).toMatch(
    /^This chat's settings are locked, so .+\.$/,
  );
}

function expectNotLocked(result: {
  status: number;
  body: Record<string, unknown>;
}) {
  expect(result.body.code).not.toBe(THREAD_RUN_SETTINGS_LOCKED_CODE);
  expect(result.body.code).not.toBe(RUN_LOCK_OWNER_ONLY_CODE);
}

/** The owner lifts its lock: what Studio's hand-off does once the move is done. */
async function unlock(harness: TestAppHarness, threadId: string) {
  const result = await call(
    harness,
    "PATCH",
    `/threads/${threadId}/plugin-metadata`,
    {
      pluginId: OWNER,
      remove: Object.keys(ASK_FLAGS),
    },
    OWNER,
  );
  expect(result.status).toBe(200);
  expect(lockOwner(harness, threadId)).toBeNull();
}

function lockOwner(harness: TestAppHarness, threadId: string) {
  return threadRunLockOwner(harness.db, getThread(harness.db, threadId)!);
}

const moveBody = { providerId: TARGET, model: TARGET_MODEL, dryRun: true };
const ownerMove = { ...moveBody, asRunLockOwner: true };

describe("thread-run-lock: provider moves", () => {
  it("refuses a move over HTTP from the app, the CLI, another plugin, and the owner unless it says it is the owner", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedLockFixture(harness);
      expect(lockOwner(harness, thread.id)).toBe(OWNER);
      const path = `/threads/${thread.id}/move-provider`;
      expectLocked(await call(harness, "POST", path, moveBody), "provider");
      const cli = await harness.app.request(`/api/v1${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bb-cli": "1" },
        body: JSON.stringify({ ...moveBody, dryRun: false }),
      });
      expect(cli.status).toBe(409);
      expectLocked(
        await call(harness, "POST", path, ownerMove, OTHER),
        "provider",
      );
      expectLocked(await call(harness, "POST", path, ownerMove), "provider");
      // The owner's other move paths (a bulk move) don't say it, and are refused too.
      expectLocked(
        await call(harness, "POST", path, moveBody, OWNER),
        "provider",
      );
      expect(getThread(harness.db, thread.id)?.providerId).toBe("codex");

      const owner = await call(harness, "POST", path, ownerMove, OWNER);
      expect(owner).toMatchObject({
        status: 200,
        body: { status: "would-move" },
      });
    });
  });

  it("refuses the in-process move hook for another plugin, and for the owner without asRunLockOwner; the hand-off's move goes through", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedLockFixture(harness);
      const hooksOf = (pluginId: string) =>
        forkPluginHooks({
          pluginId,
          assertLive: () => {},
          disposeHooks: [],
          db: harness.db,
        });
      const request = {
        providerId: TARGET,
        model: TARGET_MODEL,
        permissionMode: "full" as const,
      };
      expect(
        await hooksOf(OTHER).experimental_moveThreadProvider(thread.id, {
          ...request,
          asRunLockOwner: true,
        }),
      ).toMatchObject({
        ok: false,
        httpStatus: 409,
        code: THREAD_RUN_SETTINGS_LOCKED_CODE,
      });
      expect(
        await hooksOf(OWNER).experimental_moveThreadProvider(
          thread.id,
          request,
        ),
      ).toMatchObject({
        ok: false,
        httpStatus: 409,
        code: THREAD_RUN_SETTINGS_LOCKED_CODE,
      });
      expect(getThread(harness.db, thread.id)?.providerId).toBe("codex");

      const owner = await hooksOf(OWNER).experimental_moveThreadProvider(
        thread.id,
        { ...request, asRunLockOwner: true },
      );
      expect(owner).toEqual(
        expect.objectContaining({ ok: true, status: "moved" }),
      );
      expect(getThread(harness.db, thread.id)?.providerId).toBe(TARGET);
    });
  });

  it("moves once the owner lifts the lock, and on a thread nobody locked", async () => {
    for (const locked of [true, false]) {
      await withTestHarness(async (harness) => {
        const { thread } = seedLockFixture(harness, locked);
        if (locked) await unlock(harness, thread.id);
        const moved = await call(
          harness,
          "POST",
          `/threads/${thread.id}/move-provider`,
          moveBody,
        );
        expect(moved).toMatchObject({
          status: 200,
          body: { status: "would-move" },
        });
      });
    }
  });
});

describe("thread-run-lock: PATCH /threads/:id", () => {
  it("refuses, from anyone, the owner too: another model or reasoning, session options, un-hiding, a parent, parent notifications", async () => {
    await withTestHarness(async (harness) => {
      const { project, environment, thread } = seedLockFixture(harness);
      const parent = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
      });
      const path = `/threads/${thread.id}`;
      for (const as of [undefined, OTHER, OWNER]) {
        expectLocked(
          await call(harness, "PATCH", path, { visibility: "visible" }, as),
          "visibility",
        );
        expectLocked(
          await call(harness, "PATCH", path, { model: "gpt-other" }, as),
          "model",
        );
        expectLocked(
          await call(harness, "PATCH", path, { reasoningLevel: "high" }, as),
          "reasoningLevel",
        );
        expectLocked(
          await call(harness, "PATCH", path, { parentThreadId: parent.id }, as),
          "parentThreadId",
        );
        expectLocked(
          await call(
            harness,
            "PATCH",
            path,
            { parentNotifications: "off" },
            as,
          ),
          "parentNotifications",
        );
      }
      expectLocked(
        await call(harness, "PATCH", path, { model: null }),
        "model",
      );
      expectLocked(
        await call(harness, "PATCH", path, {
          sessionOptions: { daybreak: "daybreakBlue" },
        }),
        "sessionOptions",
      );
      expect(getThread(harness.db, thread.id)).toMatchObject({
        visibility: "hidden",
        parentThreadId: null,
      });

      // What it already is, and the title, still go through.
      expect(
        (await call(harness, "PATCH", path, { title: "Renamed" })).status,
      ).toBe(200);
      expect(
        (
          await call(harness, "PATCH", path, {
            visibility: "hidden",
            reasoningLevel: "low",
            model: "gpt-ask",
          })
        ).status,
      ).toBe(200);
    });
  });

  it("changes them after the hand-off and on a thread nobody locked", async () => {
    for (const locked of [true, false]) {
      await withTestHarness(async (harness) => {
        const { thread } = seedLockFixture(harness, locked);
        if (locked) await unlock(harness, thread.id);
        const shown = await call(harness, "PATCH", `/threads/${thread.id}`, {
          visibility: "visible",
          parentNotifications: "off",
        });
        expect(shown.status).toBe(200);
        expect(getThread(harness.db, thread.id)?.visibility).toBe("visible");
        expectNotLocked(
          await call(harness, "PATCH", `/threads/${thread.id}`, {
            reasoningLevel: "high",
          }),
        );
      });
    }
  });
});

describe("thread-run-lock: turns", () => {
  it("refuses, from anyone, a send, edit, queued message or queued edit on another model, reasoning or tier, or above the thread's permission", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedLockFixture(harness);
      expect(currentThreadModel(harness.deps, thread)).toBe("gpt-ask");
      const input = textInput("hello");
      const send = `/threads/${thread.id}/send`;
      for (const as of [undefined, OTHER, OWNER]) {
        expectLocked(
          await call(
            harness,
            "POST",
            send,
            { input, mode: "auto", permissionMode: "full" },
            as,
          ),
          "permissionMode",
        );
      }
      expectLocked(
        await call(harness, "POST", send, {
          input,
          mode: "auto",
          model: "gpt-other",
        }),
        "model",
      );
      expectLocked(
        await call(harness, "POST", send, {
          input,
          mode: "auto",
          reasoningLevel: "high",
        }),
        "reasoningLevel",
      );
      expectLocked(
        await call(harness, "POST", send, {
          input,
          mode: "auto",
          serviceTier: "priority",
        }),
        "serviceTier",
      );
      expectLocked(
        await call(harness, "POST", `/threads/${thread.id}/edit-message`, {
          input,
          operationId: "op-1",
          permissionMode: "full",
        }),
        "permissionMode",
      );
      expectLocked(
        await call(harness, "POST", `/threads/${thread.id}/edit-message`, {
          input,
          operationId: "op-2",
          reasoningLevel: "high",
        }),
        "reasoningLevel",
      );
      const queue = `/threads/${thread.id}/queued-messages`;
      expectLocked(
        await call(harness, "POST", queue, { input, permissionMode: "full" }),
        "permissionMode",
      );
      expectLocked(
        await call(harness, "POST", queue, { input, reasoningLevel: "high" }),
        "reasoningLevel",
      );
      expectLocked(
        await call(harness, "POST", queue, { input, serviceTier: "priority" }),
        "serviceTier",
      );
      const queued = seedQueuedMessage(harness.deps, {
        threadId: thread.id,
        content: input,
        model: "gpt-ask",
        reasoningLevel: "low",
        permissionMode: "auto",
      });
      const edit = `/threads/${thread.id}/queued-messages/${queued.id}`;
      expectLocked(
        await call(harness, "PATCH", edit, {
          expectedUpdatedAt: queued.updatedAt,
          permissionMode: "full",
        }),
        "permissionMode",
      );
      expectLocked(
        await call(harness, "PATCH", edit, {
          expectedUpdatedAt: queued.updatedAt,
          model: "gpt-other",
        }),
        "model",
      );
      expectLocked(
        await call(harness, "PATCH", edit, {
          expectedUpdatedAt: queued.updatedAt,
          reasoningLevel: "high",
        }),
        "reasoningLevel",
      );
      expectLocked(
        await call(harness, "PATCH", edit, {
          expectedUpdatedAt: queued.updatedAt,
          serviceTier: "priority",
        }),
        "serviceTier",
      );

      // The thread's own settings, or a narrower mode, make a normal turn.
      const same = await call(harness, "POST", queue, {
        input,
        model: "gpt-ask",
        reasoningLevel: "low",
        serviceTier: "default",
        permissionMode: "auto",
      });
      expect(same.status).toBe(201);
      expect(
        (
          await call(harness, "POST", queue, {
            input,
            permissionMode: "accept-edits",
          })
        ).status,
      ).toBe(201);
      expectNotLocked(
        await call(harness, "POST", send, {
          input,
          mode: "auto",
          permissionMode: "auto",
        }),
      );
    });
  });

  it("takes other settings after the hand-off and on a thread nobody locked", async () => {
    for (const locked of [true, false]) {
      await withTestHarness(async (harness) => {
        const { thread } = seedLockFixture(harness, locked);
        if (locked) await unlock(harness, thread.id);
        const queued = await call(
          harness,
          "POST",
          `/threads/${thread.id}/queued-messages`,
          {
            input: textInput("after"),
            permissionMode: "full",
            model: "gpt-other",
            reasoningLevel: "high",
            serviceTier: "priority",
          },
        );
        expectNotLocked(queued);
        expectNotLocked(
          await call(harness, "POST", `/threads/${thread.id}/send`, {
            input: textInput("after"),
            mode: "auto",
            permissionMode: "full",
          }),
        );
      });
    }
  });
});

describe("thread-run-lock: forks", () => {
  it("refuses forking a locked thread, from anyone, by fork or by create with a source", async () => {
    await withTestHarness(async (harness) => {
      const { project, thread } = seedLockFixture(harness);
      for (const as of [undefined, OTHER, OWNER]) {
        expectLocked(
          await call(
            harness,
            "POST",
            "/threads/fork",
            { sourceThreadId: thread.id },
            as,
          ),
          "fork",
        );
      }
      expectLocked(
        await call(harness, "POST", "/threads", {
          projectId: project.id,
          origin: "app",
          input: textInput("copy"),
          environment: { type: "project-default" },
          sourceThreadId: thread.id,
        }),
        "fork",
      );
    });
  });

  it("lets the fork through to core after the hand-off and on a thread nobody locked", async () => {
    for (const locked of [true, false]) {
      await withTestHarness(async (harness) => {
        const { thread } = seedLockFixture(harness, locked);
        if (locked) await unlock(harness, thread.id);
        expectNotLocked(
          await call(harness, "POST", "/threads/fork", {
            sourceThreadId: thread.id,
          }),
        );
      });
    }
  });
});

describe("thread-run-lock: plugin metadata", () => {
  it("keeps the owner's flags to the owner", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedLockFixture(harness);
      const path = `/threads/${thread.id}/plugin-metadata`;
      expectLocked(
        await call(harness, "PATCH", path, {
          pluginId: OWNER,
          remove: ["experimental_sandbox"],
        }),
        "pluginMetadata",
      );
      expectLocked(
        await call(
          harness,
          "PATCH",
          path,
          { pluginId: OWNER, set: { experimental_computerUse: true } },
          OTHER,
        ),
        "pluginMetadata",
      );
      for (const as of [undefined, OTHER]) {
        const lift = await call(
          harness,
          "PATCH",
          path,
          { pluginId: OWNER, remove: [RUN_LOCK_METADATA_KEY] },
          as,
        );
        expect(lift).toMatchObject({
          status: 403,
          body: { code: RUN_LOCK_OWNER_ONLY_CODE },
        });
      }
      expect(lockOwner(harness, thread.id)).toBe(OWNER);

      // Another plugin's own metadata is its own business; the owner changes its flags.
      expect(
        (
          await call(
            harness,
            "PATCH",
            path,
            { pluginId: OTHER, set: { note: 1 } },
            OTHER,
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await call(
            harness,
            "PATCH",
            path,
            { pluginId: OWNER, set: { botConversation: "bot" } },
            OWNER,
          )
        ).status,
      ).toBe(200);
      await unlock(harness, thread.id);
      expect(
        (
          await call(harness, "PATCH", path, {
            pluginId: OWNER,
            set: { experimental_computerUse: true },
          })
        ).status,
      ).toBe(200);
    });
  });

  it("lets only the thread's origin plugin set the lock, in its own metadata", async () => {
    await withTestHarness(async (harness) => {
      const { project, thread } = seedLockFixture(harness, false);
      const path = `/threads/${thread.id}/plugin-metadata`;
      for (const [as, pluginId] of [
        [undefined, OWNER],
        [OTHER, OWNER],
        [OTHER, OTHER],
        [undefined, OTHER],
      ] as const) {
        const result = await call(
          harness,
          "PATCH",
          path,
          { pluginId, set: { [RUN_LOCK_METADATA_KEY]: true } },
          as,
        );
        expect(result).toMatchObject({
          status: 403,
          body: { code: RUN_LOCK_OWNER_ONLY_CODE },
        });
      }
      for (const as of [undefined, OTHER]) {
        const created = await call(
          harness,
          "POST",
          "/threads",
          {
            projectId: project.id,
            origin: "plugin",
            originPluginId: OWNER,
            pluginMetadata: { [RUN_LOCK_METADATA_KEY]: true },
            input: textInput("spoof"),
            environment: { type: "project-default" },
          },
          as,
        );
        expect(created).toMatchObject({
          status: 403,
          body: { code: RUN_LOCK_OWNER_ONLY_CODE },
        });
      }
      expect(lockOwner(harness, thread.id)).toBeNull();

      expect(
        (
          await call(
            harness,
            "PATCH",
            path,
            { pluginId: OWNER, set: { [RUN_LOCK_METADATA_KEY]: true } },
            OWNER,
          )
        ).status,
      ).toBe(200);
      expect(lockOwner(harness, thread.id)).toBe(OWNER);
    });
  });

  it("ignores the key in another plugin's metadata: it locks nothing, and can't block the owner", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedLockFixture(harness);
      insertThreadPluginMetadata(harness.db, {
        threadId: thread.id,
        pluginId: OTHER,
        metadata: { [RUN_LOCK_METADATA_KEY]: true },
      });
      expect(lockOwner(harness, thread.id)).toBe(OWNER);
      const owner = await call(
        harness,
        "POST",
        `/threads/${thread.id}/move-provider`,
        ownerMove,
        OWNER,
      );
      expect(owner).toMatchObject({
        status: 200,
        body: { status: "would-move" },
      });
      await unlock(harness, thread.id);
      expect(lockOwner(harness, thread.id)).toBeNull();
      expect(
        (
          await call(harness, "PATCH", `/threads/${thread.id}`, {
            visibility: "visible",
          })
        ).status,
      ).toBe(200);
    });
  });
});

describe("thread-run-lock: corrupt metadata", () => {
  function corrupt(
    harness: TestAppHarness,
    threadId: string,
    pluginId: string,
  ) {
    harness.db
      .update(threadPluginMetadata)
      .set({ metadataJson: "not json" })
      .where(
        and(
          eq(threadPluginMetadata.threadId, threadId),
          eq(threadPluginMetadata.pluginId, pluginId),
        ),
      )
      .run();
  }

  it("keeps the thread locked when the owner's metadata can't be read, lists it as corrupt, and unlocks once the owner writes it again", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedLockFixture(harness);
      corrupt(harness, thread.id, OWNER);
      expect(lockOwner(harness, thread.id)).toBe(OWNER);
      expectLocked(
        await call(harness, "PATCH", `/threads/${thread.id}`, {
          visibility: "visible",
        }),
        "visibility",
      );
      expectLocked(
        await call(
          harness,
          "POST",
          `/threads/${thread.id}/move-provider`,
          moveBody,
        ),
        "provider",
      );
      expectLocked(
        await call(harness, "POST", "/threads/fork", {
          sourceThreadId: thread.id,
        }),
        "fork",
      );
      // Another plugin can't write over the owner's metadata to clear it.
      expectLocked(
        await call(
          harness,
          "PATCH",
          `/threads/${thread.id}/plugin-metadata`,
          { pluginId: OWNER, set: { a: 1 } },
          OTHER,
        ),
        "pluginMetadata",
      );
      // The list tells the owner which threads it can't read.
      const listed = await call(
        harness,
        "POST",
        "/threads/plugin-metadata",
        { pluginId: OWNER, threadIds: [thread.id] },
        OWNER,
      );
      expect(listed).toMatchObject({
        status: 200,
        body: { threads: [], experimental_corruptThreadIds: [thread.id] },
      });
      // The owner's write replaces it: unlocked (no key in what it wrote).
      await unlock(harness, thread.id);
      const relisted = await call(
        harness,
        "POST",
        "/threads/plugin-metadata",
        { pluginId: OWNER, threadIds: [thread.id] },
        OWNER,
      );
      expect(relisted.body).not.toHaveProperty("experimental_corruptThreadIds");
      expect(
        (
          await call(harness, "PATCH", `/threads/${thread.id}`, {
            visibility: "visible",
          })
        ).status,
      ).toBe(200);
    });
  });

  it("locks nothing for another plugin's corrupt metadata, or on a thread whose origin plugin has none", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedLockFixture(harness, false);
      insertThreadPluginMetadata(harness.db, {
        threadId: thread.id,
        pluginId: OTHER,
        metadata: { a: 1 },
      });
      corrupt(harness, thread.id, OTHER);
      expect(lockOwner(harness, thread.id)).toBeNull();
      expect(
        (
          await call(harness, "PATCH", `/threads/${thread.id}`, {
            visibility: "visible",
          })
        ).status,
      ).toBe(200);
    });
  });
});
