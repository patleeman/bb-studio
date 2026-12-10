import { getThread, upsertProjectExecutionDefaults } from "@bb/db";
import { threadSchema, type JsonValue } from "@bb/domain";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  setAutoRouterPluginRpc,
  setAutoRouterTimeoutMsForTest,
  type AutoRouterPluginRpc,
} from "../../src/services/threads/router-auto.fork.js";
import { getLastExecutionOptions } from "../../src/services/threads/thread-events.js";
import { registerTestHostRpcCapture } from "../helpers/commands.js";
import { installFakeGitWorktreeProvider } from "../helpers/environment-provider.js";
import { readJson } from "../helpers/json.js";
import {
  seedHostSession,
  seedPrimaryHost,
  seedProjectWithSource,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

afterEach(() => {
  setAutoRouterTimeoutMsForTest(null);
});

async function createThread(
  harness: TestAppHarness,
  projectId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return harness.app.request("/api/v1/threads", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId,
      origin: "app",
      environment: { type: "project-default" },
      input: [
        { type: "text", text: "Fix the failing unit test", mentions: [] },
      ],
      ...body,
    }),
  });
}

function seed(harness: TestAppHarness, id: string) {
  installFakeGitWorktreeProvider();
  const { host, session } = seedHostSession(harness.deps, { id });
  seedPrimaryHost(harness.deps, host.id);
  const { project } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    path: `/tmp/${id}`,
  });
  upsertProjectExecutionDefaults(harness.db, {
    projectId: project.id,
    providerId: "codex",
    model: "gpt-5.4",
    reasoningLevel: "medium",
    permissionMode: "accept-edits",
    serviceTier: "standard",
  });
  registerTestHostRpcCapture(harness, {
    hostId: host.id,
    sessionId: session.id,
  });
  return project;
}

function createFakeRouterRpc(handlers: {
  resolve?: (
    input: unknown,
    signal: AbortSignal | null,
  ) => Promise<unknown> | unknown;
  setThreadPinned?: (input: unknown) => Promise<unknown> | unknown;
}): {
  rpc: AutoRouterPluginRpc;
  calls: Array<{ method: string; input: unknown }>;
} {
  const calls: Array<{ method: string; input: unknown }> = [];
  const rpc: AutoRouterPluginRpc = {
    getRpcHandler(pluginId, method) {
      if (pluginId !== "studio") {
        return { outcome: "unknown-plugin" };
      }
      if (method === "router.resolve" && handlers.resolve) {
        return {
          outcome: "found",
          owner: { id: "studio" } as never,
          value: { method, handler: handlers.resolve } as never,
        };
      }
      if (method === "router.setThreadPinned" && handlers.setThreadPinned) {
        return {
          outcome: "found",
          owner: { id: "studio" } as never,
          value: { method, handler: handlers.setThreadPinned } as never,
        };
      }
      return { outcome: "not-found" };
    },
    async invokeRpcHandler(_owner, method, _handler, input, _caller, _user, signal) {
      calls.push({ method, input });
      try {
        if (method === "router.resolve" && handlers.resolve) {
          const result = await handlers.resolve(input, signal ?? null);
          return { ok: true, result: result as JsonValue };
        }
        if (method === "router.setThreadPinned" && handlers.setThreadPinned) {
          const result = await handlers.setThreadPinned(input);
          return { ok: true, result: result as JsonValue };
        }
        return {
          ok: false,
          error: { code: "not_found", message: `Unknown method ${method}` },
        };
      } catch (error) {
        return {
          ok: false,
          error: {
            code: "handler_error",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },
  };
  return { rpc, calls };
}

function resolvedResponse(providerId: string, model: string, role = "primary") {
  return {
    ok: true,
    role,
    candidate: {
      key: `${providerId}/${model}`,
      providerId,
      model,
      label: model,
      family: "anthropic",
      usagePercent: 12,
      capabilities: {
        permissionModes: ["auto", "accept-edits", "full"],
        fork: true,
        vision: true,
        web: true,
        tools: true,
        local: true,
      },
    },
    reason: "selected",
    skipped: [],
  };
}

describe("auto router spawn hook", () => {
  it("resolves providerId: auto via Studio router.resolve, forwards prompt and permissionMode, and records pinned: false", async () => {
    await withTestHarness(async (harness) => {
      const project = seed(harness, "host-router-auto-ok");
      const { rpc, calls } = createFakeRouterRpc({
        resolve: async () =>
          resolvedResponse("claude-code", "claude-sonnet-4-5", "primary"),
        setThreadPinned: async (input) => input,
      });
      setAutoRouterPluginRpc(harness.db, rpc);

      const response = await createThread(harness, project.id, {
        providerId: "auto",
        permissionMode: "accept-edits",
        executionInputSources: {
          providerId: "explicit",
          permissionMode: "explicit",
        },
        input: [
          {
            type: "text",
            text: "hidden context",
            mentions: [],
            visibility: "agent-only",
          },
          {
            type: "text",
            text: "Refactor the parser module",
            mentions: [],
          },
        ],
      });

      expect(
        response.status,
        JSON.stringify(await readJson(response.clone())),
      ).toBe(201);
      const thread = threadSchema.parse(await readJson(response));
      expect(thread.providerId).toBe("claude-code");
      expect(getThread(harness.db, thread.id)?.providerId).toBe("claude-code");
      expect(getLastExecutionOptions(harness.deps, thread.id)).toMatchObject({
        model: "claude-sonnet-4-5",
        permissionMode: "accept-edits",
      });

      expect(calls).toEqual([
        {
          method: "router.resolve",
          input: {
            caller: "composer:auto",
            prompt: "Refactor the parser module",
            requires: { permissionMode: "accept-edits" },
          },
        },
        {
          method: "router.setThreadPinned",
          input: {
            threadId: thread.id,
            pinned: false,
            role: "primary",
          },
        },
      ]);
    });
  });

  it("never widens an untouched accept-edits permissionMode on a cross-provider Auto route", async () => {
    await withTestHarness(async (harness) => {
      const project = seed(harness, "host-router-auto-perm");
      const { rpc } = createFakeRouterRpc({
        resolve: async () =>
          resolvedResponse("claude-code", "claude-sonnet-4-5", "primary"),
        setThreadPinned: async (input) => input,
      });
      setAutoRouterPluginRpc(harness.db, rpc);

      const response = await createThread(harness, project.id, {
        providerId: "auto",
        permissionMode: "accept-edits",
        executionInputSources: {
          providerId: "explicit",
        },
      });

      expect(
        response.status,
        JSON.stringify(await readJson(response.clone())),
      ).toBe(201);
      const thread = threadSchema.parse(await readJson(response));
      expect(thread.providerId).toBe("claude-code");
      expect(getLastExecutionOptions(harness.deps, thread.id)).toMatchObject({
        model: "claude-sonnet-4-5",
        permissionMode: "accept-edits",
      });
    });
  });

  it("clamps classification prompt length to 100,000 chars without truncating thread input", async () => {
    await withTestHarness(async (harness) => {
      const project = seed(harness, "host-router-auto-clamp");
      const { rpc, calls } = createFakeRouterRpc({
        resolve: async () =>
          resolvedResponse("claude-code", "claude-sonnet-4-5", "primary"),
        setThreadPinned: async (input) => input,
      });
      setAutoRouterPluginRpc(harness.db, rpc);

      const oversized = "a".repeat(120_000);
      const response = await createThread(harness, project.id, {
        providerId: "auto",
        input: [{ type: "text", text: oversized, mentions: [] }],
      });

      expect(
        response.status,
        JSON.stringify(await readJson(response.clone())),
      ).toBe(201);
      const resolveCall = calls.find(
        (call) => call.method === "router.resolve",
      );
      expect((resolveCall?.input as { prompt?: string }).prompt?.length).toBe(
        100_000,
      );
    });
  });

  it("falls back cleanly to BB default provider and model for unknown or unavailable resolved providers", async () => {
    await withTestHarness(async (harness) => {
      const project = seed(harness, "host-router-auto-bad-provider");

      const unknownProvider = createFakeRouterRpc({
        resolve: async () =>
          resolvedResponse("nonexistent-provider", "ghost-1", "primary"),
        setThreadPinned: vi.fn(),
      });
      setAutoRouterPluginRpc(harness.db, unknownProvider.rpc);
      const resUnknown = await createThread(harness, project.id, {
        providerId: "auto",
        executionInputSources: { providerId: "explicit" },
      });
      expect(
        resUnknown.status,
        JSON.stringify(await readJson(resUnknown.clone())),
      ).toBe(201);
      const threadUnknown = threadSchema.parse(await readJson(resUnknown));
      expect(threadUnknown.providerId).toBe("codex");
      expect(
        getLastExecutionOptions(harness.deps, threadUnknown.id),
      ).toMatchObject({ model: "gpt-5.4" });
      expect(
        unknownProvider.calls.some(
          (call) => call.method === "router.setThreadPinned",
        ),
      ).toBe(false);

      const claudeReg = harness.deps.providerRegistry.get("claude-code");
      expect(claudeReg).not.toBeNull();
      const origAvailable = claudeReg!.info.available;
      claudeReg!.info.available = false;
      try {
        const unavailableProvider = createFakeRouterRpc({
          resolve: async () =>
            resolvedResponse("claude-code", "claude-sonnet-4-5", "primary"),
          setThreadPinned: vi.fn(),
        });
        setAutoRouterPluginRpc(harness.db, unavailableProvider.rpc);
        const resUnavailable = await createThread(harness, project.id, {
          providerId: "auto",
          executionInputSources: { providerId: "explicit" },
        });
        expect(
          resUnavailable.status,
          JSON.stringify(await readJson(resUnavailable.clone())),
        ).toBe(201);
        const threadUnavailable = threadSchema.parse(
          await readJson(resUnavailable),
        );
        expect(threadUnavailable.providerId).toBe("codex");
        expect(
          getLastExecutionOptions(harness.deps, threadUnavailable.id),
        ).toMatchObject({ model: "gpt-5.4" });
        expect(
          unavailableProvider.calls.some(
            (call) => call.method === "router.setThreadPinned",
          ),
        ).toBe(false);
      } finally {
        claudeReg!.info.available = origAvailable;
      }
    });
  });

  it("falls back cleanly to BB default provider/model when Studio is not installed", async () => {
    await withTestHarness(async (harness) => {
      const project = seed(harness, "host-router-auto-no-studio");
      setAutoRouterPluginRpc(harness.db, null);

      const response = await createThread(harness, project.id, {
        providerId: "auto",
        executionInputSources: { providerId: "explicit" },
      });

      expect(
        response.status,
        JSON.stringify(await readJson(response.clone())),
      ).toBe(201);
      const thread = threadSchema.parse(await readJson(response));
      expect(thread.providerId).toBe("codex");
      expect(getLastExecutionOptions(harness.deps, thread.id)).toMatchObject({
        model: "gpt-5.4",
      });
    });
  });

  it("falls back cleanly when router.resolve returns no candidate, errors, or times out", async () => {
    await withTestHarness(async (harness) => {
      const project = seed(harness, "host-router-auto-fallbacks");

      const noCandidate = createFakeRouterRpc({
        resolve: async () => ({
          ok: false,
          role: "primary",
          candidate: null,
          reason: "no_eligible_candidate",
          skipped: [],
        }),
        setThreadPinned: vi.fn(),
      });
      setAutoRouterPluginRpc(harness.db, noCandidate.rpc);
      const res1 = await createThread(harness, project.id, {
        providerId: "auto",
      });
      expect(res1.status).toBe(201);
      const thread1 = threadSchema.parse(await readJson(res1));
      expect(thread1.providerId).toBe("codex");
      expect(getLastExecutionOptions(harness.deps, thread1.id)).toMatchObject({
        model: "gpt-5.4",
      });
      expect(
        noCandidate.calls.some(
          (call) => call.method === "router.setThreadPinned",
        ),
      ).toBe(false);

      const throwing = createFakeRouterRpc({
        resolve: async () => {
          throw new Error("router boom");
        },
      });
      setAutoRouterPluginRpc(harness.db, throwing.rpc);
      const res2 = await createThread(harness, project.id, {
        providerId: "auto",
      });
      expect(res2.status).toBe(201);
      const thread2 = threadSchema.parse(await readJson(res2));
      expect(thread2.providerId).toBe("codex");

      setAutoRouterTimeoutMsForTest(25);
      const hanging = createFakeRouterRpc({
        resolve: async () => new Promise(() => {}),
      });
      setAutoRouterPluginRpc(harness.db, hanging.rpc);
      const res3 = await createThread(harness, project.id, {
        providerId: "auto",
      });
      expect(res3.status).toBe(201);
      const thread3 = threadSchema.parse(await readJson(res3));
      expect(thread3.providerId).toBe("codex");
    });
  });

  it("bypasses router.resolve and does not unpin when an explicit provider/model is selected", async () => {
    await withTestHarness(async (harness) => {
      const project = seed(harness, "host-router-auto-explicit");
      const { rpc, calls } = createFakeRouterRpc({
        resolve: async () =>
          resolvedResponse("claude-code", "claude-sonnet-4-5", "primary"),
        setThreadPinned: async (input) => input,
      });
      setAutoRouterPluginRpc(harness.db, rpc);

      const response = await createThread(harness, project.id, {
        providerId: "codex",
        model: "gpt-5.4",
        executionInputSources: {
          providerId: "explicit",
          model: "explicit",
        },
      });

      expect(
        response.status,
        JSON.stringify(await readJson(response.clone())),
      ).toBe(201);
      const thread = threadSchema.parse(await readJson(response));
      expect(thread.providerId).toBe("codex");
      expect(getLastExecutionOptions(harness.deps, thread.id)).toMatchObject({
        model: "gpt-5.4",
      });
      expect(calls).toEqual([]);
    });
  });
});
