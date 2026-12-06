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
  setAutoRouterPluginRpc(null);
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
    async invokeRpcHandler(_owner, method, _handler, input, _caller, signal) {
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

describe("auto router spawn hook", () => {
  it("resolves providerId: auto via Studio router.resolve, forwards prompt and permissionMode, and records pinned: false", async () => {
    await withTestHarness(async (harness) => {
      const project = seed(harness, "host-router-auto-ok");
      const { rpc, calls } = createFakeRouterRpc({
        resolve: async () => ({
          ok: true,
          role: "coding",
          candidate: {
            key: "claude-code/claude-sonnet-4-5",
            providerId: "claude-code",
            model: "claude-sonnet-4-5",
            label: "Sonnet 4.5",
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
        }),
        setThreadPinned: async (input) => input,
      });
      setAutoRouterPluginRpc(rpc);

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
            role: "coding",
          },
        },
      ]);
    });
  });

  it("falls back cleanly to BB default provider/model when Studio is not installed", async () => {
    await withTestHarness(async (harness) => {
      const project = seed(harness, "host-router-auto-no-studio");
      setAutoRouterPluginRpc(null);

      const response = await createThread(harness, project.id, {
        providerId: "auto",
        executionInputSources: { providerId: "explicit" },
      });

      expect(
        response.status,
        JSON.stringify(await readJson(response.clone())),
      ).toBe(201);
      const thread = threadSchema.parse(await readJson(response));
      expect(thread.providerId).not.toBe("auto");
      expect(thread.providerId.length).toBeGreaterThan(0);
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
      setAutoRouterPluginRpc(noCandidate.rpc);
      const res1 = await createThread(harness, project.id, {
        providerId: "auto",
      });
      expect(res1.status).toBe(201);
      const thread1 = threadSchema.parse(await readJson(res1));
      expect(thread1.providerId).not.toBe("auto");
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
      setAutoRouterPluginRpc(throwing.rpc);
      const res2 = await createThread(harness, project.id, {
        providerId: "auto",
      });
      expect(res2.status).toBe(201);
      const thread2 = threadSchema.parse(await readJson(res2));
      expect(thread2.providerId).not.toBe("auto");

      setAutoRouterTimeoutMsForTest(25);
      const hanging = createFakeRouterRpc({
        resolve: async () => new Promise(() => {}),
      });
      setAutoRouterPluginRpc(hanging.rpc);
      const res3 = await createThread(harness, project.id, {
        providerId: "auto",
      });
      expect(res3.status).toBe(201);
      const thread3 = threadSchema.parse(await readJson(res3));
      expect(thread3.providerId).not.toBe("auto");
    });
  });

  it("bypasses router.resolve and does not unpin when an explicit provider/model is selected", async () => {
    await withTestHarness(async (harness) => {
      const project = seed(harness, "host-router-auto-explicit");
      const { rpc, calls } = createFakeRouterRpc({
        resolve: async () => ({
          ok: true,
          role: "primary",
          candidate: {
            key: "claude-code/claude-sonnet-4-5",
            providerId: "claude-code",
            model: "claude-sonnet-4-5",
            label: "Sonnet 4.5",
            family: "anthropic",
            usagePercent: 10,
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
        }),
        setThreadPinned: async (input) => input,
      });
      setAutoRouterPluginRpc(rpc);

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
