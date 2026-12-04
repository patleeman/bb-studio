import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness } from "@get-bb/plugin-sdk/provider-bridge/testing";
import { z } from "zod";
import { handleLine } from "./bridge.js";
import {
  FULL_ACCESS_SESSION_OPTIONS,
  stubFakeCodexAppServer,
} from "./fake-codex-app-server-harness.js";
import {
  CODEX_READ_ONLY_TOOLS_OFF_CONFIG,
  forkReadOnlyCodexConfig,
  forkReadOnlyMcpServersOffConfig,
} from "../ask-tools.fork.js";
import {
  buildCodexConfig,
  type CodexSessionOptions,
} from "../session-params.js";

const THREAD_ID = "thr_ask_tools_1";

const AUTO: CodexSessionOptions = {
  permissionMode: "auto",
  permissionScope: "workspace",
  approvalReviewer: "automatic",
  permissionEscalation: "ask",
};

const sessionConfig = (options: CodexSessionOptions) =>
  buildCodexConfig({
    threadId: "bb-thread-1",
    additionalWorkspaceWriteRoots: [],
    gitWritableRoots: [],
    options,
    supportsAgentsEnabled: true,
  });

describe("Codex's own tools in a read-only thread (BB Studio)", () => {
  it("turns off Codex apps, plugins, plugin install, goals and image generation for a read-only session only", () => {
    expect(CODEX_READ_ONLY_TOOLS_OFF_CONFIG).toEqual({
      "features.apps": false,
      "features.plugins": false,
      "features.tool_suggest": false,
      "features.goals": false,
      "features.image_generation": false,
    });
    expect(sessionConfig({ ...AUTO, readOnlySandbox: true })).toEqual({
      ...sessionConfig(AUTO),
      ...CODEX_READ_ONLY_TOOLS_OFF_CONFIG,
    });
    for (const key of Object.keys(CODEX_READ_ONLY_TOOLS_OFF_CONFIG)) {
      expect(sessionConfig(AUTO)).not.toHaveProperty([key]);
      expect(
        sessionConfig({ ...AUTO, readOnlySandbox: false }),
      ).not.toHaveProperty([key]);
    }
  });

  it("turns off each configured MCP server by name, and refuses a name it can't address", () => {
    expect(
      forkReadOnlyMcpServersOffConfig(["docs", "team:search", "a-b_c"]),
    ).toEqual({
      "mcp_servers.docs.enabled": false,
      "mcp_servers.team:search.enabled": false,
      "mcp_servers.a-b_c.enabled": false,
    });
    expect(forkReadOnlyMcpServersOffConfig([])).toEqual({});
    expect(() => forkReadOnlyMcpServersOffConfig(["docs.v2"])).toThrow(
      /can't start/,
    );
  });

  it("reads the servers from Codex for the thread's folder, and leaves other sessions alone", async () => {
    const calls: Array<{ method: string; params?: unknown }> = [];
    const request = async <TResult>(args: {
      method: string;
      params?: unknown;
      resultSchema: z.ZodType<TResult>;
    }) => {
      calls.push({ method: args.method, params: args.params });
      return args.resultSchema.parse({
        config: { mcp_servers: { docs: {}, github: {} } },
      });
    };
    await expect(
      forkReadOnlyCodexConfig(
        { request },
        "/work",
        { readOnlySandbox: true },
        { "features.apps": false },
      ),
    ).resolves.toEqual({
      "features.apps": false,
      "mcp_servers.docs.enabled": false,
      "mcp_servers.github.enabled": false,
    });
    expect(calls).toEqual([
      { method: "config/read", params: { cwd: "/work" } },
    ]);

    let untouchedCalls = 0;
    const untouched = async (): Promise<never> => {
      untouchedCalls += 1;
      throw new Error("not read");
    };
    const config = { model_reasoning_effort: "low" };
    for (const options of [undefined, {}, { readOnlySandbox: false }]) {
      await expect(
        forkReadOnlyCodexConfig(
          { request: untouched },
          "/work",
          options,
          config,
        ),
      ).resolves.toBe(config);
    }
    expect(untouchedCalls).toBe(0);
  });

  it("fails closed when Codex's servers can't be read", async () => {
    await expect(
      forkReadOnlyCodexConfig(
        {
          request: async () => {
            throw new Error("Configuration read unavailable");
          },
        },
        "/work",
        { readOnlySandbox: true },
        undefined,
      ),
    ).rejects.toThrow(/can't start.*Configuration read unavailable/);
  });
});

describe("the bridge starts a read-only thread without Codex's own tools", () => {
  let harness: ReturnType<typeof createBridgeJsonRpcTestHarness>;
  let workspaceDir: string;
  let requestLogPath: string;

  const startWith = (script: object) => {
    writeFileSync(
      join(workspaceDir, "script.json"),
      JSON.stringify({ requestLogPath, ...script }),
    );
    stubFakeCodexAppServer(join(workspaceDir, "script.json"));
  };

  const loggedStart = () =>
    readFileSync(requestLogPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            method: string;
            params: { config?: Record<string, unknown> };
          },
      )
      .find((entry) => entry.method === "thread/start");

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "bb-codex-ask-tools-"));
    requestLogPath = join(workspaceDir, "requests.jsonl");
    harness = createBridgeJsonRpcTestHarness(handleLine);
  });

  afterEach(async () => {
    harness.sendRequest(992_001, "thread/stop", {
      threadId: THREAD_ID,
      providerThreadId: "ask-tools-cleanup",
      intent: "release",
      activeTurnId: null,
    });
    await harness.waitForResponse(992_001).catch(() => undefined);
    harness.restore();
    vi.unstubAllEnvs();
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  it("sends the feature switches and every configured MCP server turned off", async () => {
    startWith({
      configRead: {
        config: { model: null, mcp_servers: { docs: { command: "docs-mcp" } } },
      },
    });
    harness.sendRequest(1, "thread/start", {
      threadId: THREAD_ID,
      cwd: workspaceDir,
      instructionMode: "append",
      options: {
        ...FULL_ACCESS_SESSION_OPTIONS,
        providerOptions: { readOnlySandbox: true },
      },
    });
    const started = await harness.waitForResponse(1);
    expect(started.error).toBeUndefined();
    expect(loggedStart()?.params.config).toMatchObject({
      ...CODEX_READ_ONLY_TOOLS_OFF_CONFIG,
      "mcp_servers.docs.enabled": false,
    });
  });

  it("sends none of them for a normal thread", async () => {
    startWith({
      configRead: {
        config: { model: null, mcp_servers: { docs: { command: "docs-mcp" } } },
      },
    });
    harness.sendRequest(1, "thread/start", {
      threadId: THREAD_ID,
      cwd: workspaceDir,
      instructionMode: "append",
      options: { ...FULL_ACCESS_SESSION_OPTIONS },
    });
    await harness.waitForResponse(1);
    const config = loggedStart()?.params.config ?? {};
    for (const key of [
      ...Object.keys(CODEX_READ_ONLY_TOOLS_OFF_CONFIG),
      "mcp_servers.docs.enabled",
    ]) {
      expect(config).not.toHaveProperty([key]);
    }
  });

  it("doesn't start a read-only thread when Codex's config can't be read", async () => {
    startWith({ configReadError: true });
    harness.sendRequest(1, "thread/start", {
      threadId: THREAD_ID,
      cwd: workspaceDir,
      instructionMode: "append",
      options: {
        ...FULL_ACCESS_SESSION_OPTIONS,
        providerOptions: { readOnlySandbox: true },
      },
    });
    const started = await harness.waitForResponse(1);
    expect(started.error).toBeDefined();
    expect(loggedStart()).toBeUndefined();
  });
});
