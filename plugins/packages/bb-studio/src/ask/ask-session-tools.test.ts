// An ask's session, as Studio's configure() sets it up on a booted plugin:
// a Bot conversation's tools (but file edits and a conversation's own), the
// user's items loaded, and everything else reachable on demand.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import plugin from "../../server";
import { ASK_METADATA_KEY } from "./service";

type Host = ReturnType<typeof createFakePluginHost>;
let host: Host;

beforeAll(async () => {
  const thread = (threadId: string) => ({ id: threadId, projectId: "proj_personal", environmentId: "env", providerId: "codex", model: "gpt-6-luna", title: null, status: "idle", parentThreadId: null, sourceThreadId: null, createdAt: 1, updatedAt: 1, archivedAt: null });
  host = createFakePluginHost({ pluginId: "studio", sdk: { threads: { list: async () => [], get: async ({ threadId }: { threadId: string }) => thread(threadId), defaultExecutionOptions: async () => ({ providerId: "codex", model: "gpt-6-luna" }), updatePluginMetadata: async () => ({}), getPluginMetadata: async () => ({}), experimental_listPluginMetadata: async () => ({ threads: [] }), setVisibility: async () => ({}), update: async () => ({}), interactions: { list: async () => [] }, messages: { list: async () => [] }, search: async () => ({ active: { results: [] }, archived: { results: [] } }) }, projects: { list: async () => [] } } } as never);
  await plugin(host.bb);
  // The ask's row, before anything reads the store (it reads its ids once), and the user's Bot.
  const db = host.bb.storage.database() as unknown as { prepare(sql: string): { run(...args: unknown[]): unknown } };
  db.prepare("INSERT INTO asks (thread_id, title, question, tier, provider_id, model, context_thread_id, context_title, origin, created_at, updated_at) VALUES (?, ?, ?, 'fast', 'codex', 'gpt-6-luna', NULL, NULL, 'field', 1, 1)")
    .run("thr_ask_tools", "My schedules", "Which schedules does my Bot have?");
  await (host.harness as unknown as { callRpc(method: string, input: unknown): Promise<unknown> }).callRpc("bot_set_thread", { threadId: "thr_bot_main" });
});
afterAll(() => host.harness.lifecycle.dispose());

const context = (threadId: string, providerId: string, pluginMetadata: Record<string, unknown>) => ({
  pluginMetadata,
  thread: { id: threadId, title: "18 oz in grams", parentThreadId: null, sourceThreadId: null },
  project: { id: "proj_personal", kind: "personal", name: "Personal", gitRemoteUrl: null },
  environment: { id: "env_1", name: null, path: null, branchName: null, workspaceProvisionType: null },
  host: { id: "host_1", name: "host" },
  provider: { id: providerId, model: "gpt-6-luna", capabilities: { supportsNativeUserQuestion: false } },
  origin: { kind: null, pluginId: null },
});

describe("an ask's session tools", () => {
  it("runs as a regular BB thread with normal Studio tools and skills", async () => {
    const configure = host.harness.registrations.agentConfigurationProvider as unknown as (ctx: unknown) => {
      tools: (string | { name: string })[];
      skills: string[];
      instructions: string;
    };
    const resolved = configure(context("thr_ask_tools", "codex", { [ASK_METADATA_KEY]: true }));
    const offered = resolved.tools.map((tool) => (typeof tool === "string" ? tool : tool.name));
    expect(offered).toEqual(expect.arrayContaining(["pages_read", "studio_tool_search", "studio_tool_call"]));
    expect(resolved.skills).toContain("studio");
    const search = async (query: string) => JSON.stringify(await host.harness.callAgentTool("studio_tool_search", { query }, { threadId: "thr_ask_tools" } as never));
    expect(await search("history")).toMatch(/bot_info/);
    expect(await search("workbench")).toMatch(/workbench/);
  });

  it("acts as the user's Bot for the Bot's own tools: schedules, skills, history and profile", async () => {
    const call = async (id: string, args: Record<string, unknown>) => JSON.stringify(await host.harness.callAgentTool("studio_tool_call", { id, args }, { threadId: "thr_ask_tools" } as never));
    for (const [id, args] of [["schedule", { op: "list" }], ["bot_skill", { op: "list" }], ["bot_info", { view: "history", query: "launch" }], ["bot_info", { view: "profile" }]] as const) {
      const reply = await call(id, args);
      expect(reply, `${id} ${JSON.stringify(args)}`).not.toMatch(/Only the user's Bot|no Bot|isError\":true/);
    }
  });
});
