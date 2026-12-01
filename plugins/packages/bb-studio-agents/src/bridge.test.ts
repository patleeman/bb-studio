import { expect, it, vi } from "vitest";
import { experimental_defineProviderBridge } from "@get-bb/plugin-sdk/provider-bridge";
import { createProviderBridge } from "./bridge.js";
import { prepareOpenClaw } from "./openclaw.js";

function fixture(agents = async () => []) {
  const forwarded: Record<string, any>[] = [];
  const replies: Record<string, any>[] = [];
  const dispose = vi.fn(async () => {});
  const launch = vi.fn((thread: string, model: unknown) => ({ command: "fake-openclaw", displayName: "OpenClaw", args: [thread, String(model)], env: {} }));
  const client = { agents, dispose, launch };
  const bridge = createProviderBridge({
    acp: experimental_defineProviderBridge({ handleLine: line => forwarded.push(JSON.parse(line)) }),
    prepare: (async () => client) as typeof prepareOpenClaw,
    write: line => replies.push(JSON.parse(line)),
  });
  const start = { jsonrpc: "2.0", id: 1, method: "thread/start", params: { threadId: "thread-1", cwd: "/tmp", dynamicTools: [{ name: "local-tool" }], options: { model: "openclaw/main", providerOptions: { provider: "openclaw", baseUrl: "ws://127.0.0.1:1234", tokenEnv: "TEST_TOKEN", enabled: true } } } };
  return { forwarded, replies, dispose, launch, bridge, start };
}
it("delegates to the SDK ACP bridge without unsupported local MCP servers or LLM model selection", async () => {
  const f = fixture();
  f.bridge.handleLine(JSON.stringify(f.start));
  await expect.poll(() => f.forwarded.length).toBe(1);
  expect(f.forwarded[0]!.params.dynamicTools).toEqual([]);
  expect(f.forwarded[0]!.params.options.model).toBeUndefined();
  expect(f.launch).toHaveBeenCalledWith("thread-1", "openclaw/main");
  f.bridge.handleLine(JSON.stringify({ id: 2, method: "turn/start", params: { threadId: "thread-1", options: { model: "openclaw/other" } } }));
  await expect.poll(() => f.replies.length).toBe(1);
  expect(f.replies[0]!.error.message).toContain("different OpenClaw Gateway agent");
  expect(f.forwarded).toHaveLength(1);
  f.bridge.onClose?.();
});
it("does not launch a session after stop arrives during preflight", async () => {
  let resolveProbe!: (value: []) => void;
  const probe = new Promise<[]> (resolve => { resolveProbe = resolve; });
  const f = fixture(() => probe);
  f.bridge.handleLine(JSON.stringify(f.start));
  await new Promise(resolve => setTimeout(resolve, 0));
  f.bridge.handleLine(JSON.stringify({ id: 2, method: "thread/stop", params: { threadId: "thread-1", intent: "interrupt" } }));
  resolveProbe([]);
  await expect.poll(() => f.replies.length).toBe(1);
  expect(f.replies[0]!.error.message).toContain("cancelled");
  expect(f.forwarded.map(m => m.method)).toEqual(["thread/stop"]);
  expect(f.dispose).toHaveBeenCalled();
  f.bridge.onClose?.();
});
it("routes Hermes approval responses and thread commands to Hermes even while OpenClaw and Grok are active", async () => {
  const acpLines: Record<string, any>[] = [];
  const hermesLines: Record<string, any>[] = [];
  const grokLines: Record<string, any>[] = [];
  const dispose = vi.fn(async () => {});
  const client = {
    agents: async () => [],
    dispose,
    launch: (thread: string, model: unknown) => ({ command: "fake-openclaw", displayName: "OpenClaw", args: [thread, String(model)], env: {} }),
  };
  const bridge = createProviderBridge({
    acp: experimental_defineProviderBridge({ handleLine: line => acpLines.push(JSON.parse(line)) }),
    hermes: experimental_defineProviderBridge({ handleLine: line => hermesLines.push(JSON.parse(line)) }),
    grok: experimental_defineProviderBridge({ handleLine: line => grokLines.push(JSON.parse(line)) }),
    prepare: (async () => client) as typeof prepareOpenClaw,
  });
  bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "thread/start", params: { threadId: "hermes-thread", cwd: "/tmp", options: { providerOptions: { baseUrl: "http://127.0.0.1:9999", tokenEnv: "HERMES_TOKEN", enabled: true } } } }));
  bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "thread/start", params: { threadId: "openclaw-thread", cwd: "/tmp", options: { model: "openclaw/main", providerOptions: { provider: "openclaw", baseUrl: "ws://127.0.0.1:1234", tokenEnv: "TEST_TOKEN", enabled: true } } } }));
  await expect.poll(() => acpLines.length).toBe(1);
  bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "thread/start", params: { threadId: "grok-thread", cwd: "/tmp", options: { providerOptions: { provider: "grok", baseUrl: "https://api.x.ai/v1", tokenEnv: "XAI_API_KEY", enabled: true } } } }));
  await expect.poll(() => grokLines.length).toBe(1);

  // Approval response has no method and no params.threadId; must still route to Hermes.
  bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: "hermes-approval-abc", result: { decision: "allow_once" } }));
  // Thread stop for Hermes has no providerOptions; must still route to Hermes.
  bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "thread/stop", params: { threadId: "hermes-thread", intent: "interrupt" } }));
  await expect.poll(() => hermesLines.length).toBe(3);
  expect(hermesLines[1]).toEqual({ jsonrpc: "2.0", id: "hermes-approval-abc", result: { decision: "allow_once" } });
  expect(hermesLines[2]!.method).toBe("thread/stop");
  expect(acpLines).toHaveLength(1);
  expect(grokLines).toHaveLength(1);
  bridge.onClose?.();
});
it("disposes OpenClaw launch credentials and clears thread state on thread/discard", async () => {
  const f = fixture();
  f.bridge.handleLine(JSON.stringify(f.start));
  await expect.poll(() => f.forwarded.length).toBe(1);
  expect(f.dispose).not.toHaveBeenCalled();

  f.bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "thread/discard", params: { threadId: "thread-1" } }));
  await expect.poll(() => f.dispose.mock.calls.length).toBe(1);
  expect(f.forwarded.map(m => m.method)).toEqual(["thread/start", "thread/discard"]);

  // Starting the same threadId again with a different OpenClaw agent works because selectedModels was cleared.
  const restart = { ...f.start, id: 3, params: { ...f.start.params, options: { ...f.start.params.options, model: "openclaw/other" } } };
  f.bridge.handleLine(JSON.stringify(restart));
  await expect.poll(() => f.forwarded.length).toBe(3);
  expect(f.launch).toHaveBeenLastCalledWith("thread-1", "openclaw/other");
  expect(f.replies).toEqual([]);
  f.bridge.onClose?.();
});
