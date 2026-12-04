import { afterEach, describe, expect, it } from "vitest";
import { patchThreadPluginMetadata } from "@bb/db";
import type { JsonValue } from "@bb/domain";
import type { PluginAgentToolContribution } from "../../src/services/plugins/plugin-service.js";
import { setPluginAgentContributions } from "../../src/services/plugins/plugin-agent-contributions.js";
import { runThreadPluginToolCall } from "../../src/services/plugins/thread-tool-call.js";
import {
  forkForeignToolScope,
  forkToolCallOutOfScope,
} from "../../src/services/threads/foreign-tool-allowlist.fork.js";
import {
  resolveServerPlacedRuntimeConfig,
  resolveThreadRuntimeCommandConfig,
} from "../../src/services/threads/thread-runtime-config.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
} from "../helpers/seed.js";
import type { TestAppHarness } from "../helpers/test-app.js";
import { withTestHarness } from "../helpers/test-app.js";

const tool = (pluginId: string, name: string): PluginAgentToolContribution => ({
  pluginId,
  tool: { name, description: `${name} tool`, inputSchema: { type: "object" } },
  instructions: `Use ${name} well.`,
});

const ALL_TOOLS = [
  tool("studio", "pages_read"),
  tool("studio", "studio_list_items"),
  tool("memex", "memex_search"),
  tool("memex", "memex_link_save"),
  tool("real-browser", "browser_click"),
  tool("real-browser", "browser_snapshot"),
];

function stubTools(
  perThread: (threadId: string) => PluginAgentToolContribution[],
) {
  setPluginAgentContributions({
    listSkillRootContributions: () => [],
    listAgentTools: () => ALL_TOOLS,
    listInstructionContributions: () => [],
    findAgentTool: (name) => {
      const found = ALL_TOOLS.find((each) => each.tool.name === name);
      return found
        ? { pluginId: found.pluginId, record: { name } as never }
        : undefined;
    },
    invokeAgentTool: async () => ({
      success: true,
      contentItems: [{ type: "inputText", text: "ran" }],
    }),
    resolveMention: async () => ({ ok: false, error: "unused" }),
    resolveAgentConfiguration: async (args) => ({
      tools: perThread(args.context.thread.id),
      selectedSkillIdsByPlugin: new Map(),
      dynamicInstructions: [],
    }),
  });
}

function seed(harness: TestAppHarness) {
  const hostId = "host-allowlist";
  seedHostSession(harness.deps, { id: hostId });
  const { project } = seedProjectWithSource(harness.deps, {
    hostId,
    path: "/tmp/allowlist-project",
  });
  const environment = seedEnvironment(harness.deps, {
    hostId,
    projectId: project.id,
    path: "/tmp/allowlist-project",
    environmentProviderId: "project-checkout",
  });
  const thread = (originPluginId: string | null, allowlist?: JsonValue) => {
    const made = seedThread(harness.deps, {
      projectId: project.id,
      environmentId: environment.id,
      originPluginId,
    });
    if (originPluginId !== null && allowlist !== undefined) {
      patchThreadPluginMetadata(harness.deps.db, {
        threadId: made.id,
        pluginId: originPluginId,
        set: { experimental_foreignToolAllowlist: allowlist },
        remove: [],
      });
    }
    return made;
  };
  const runtime = (made: ReturnType<typeof thread>) =>
    resolveThreadRuntimeCommandConfig(harness.deps, {
      thread: made,
      model: "test-model",
      environment: {
        hostId: environment.hostId,
        id: environment.id,
        path: environment.path,
        status: environment.status,
      },
    });
  return { thread, runtime };
}

const names = (config: { dynamicTools: Array<{ name: string }> }) =>
  config.dynamicTools.map((each) => each.name);

afterEach(() => setPluginAgentContributions(undefined));

describe("a thread's foreign tool allowlist (BB Studio)", () => {
  it("offers the starting plugin's own tools and only the listed tools of other plugins, without BB's own", async () => {
    await withTestHarness(async (harness) => {
      const { thread, runtime } = seed(harness);
      stubTools(() => ALL_TOOLS);
      const ask = thread("studio", ["memex_search", "browser_snapshot"]);
      const config = await runtime(ask);
      expect(names(config)).toEqual([
        "pages_read",
        "studio_list_items",
        "memex_search",
        "browser_snapshot",
      ]);
      expect(config.instructions).toContain("Use memex_search well.");
      expect(config.instructions).not.toContain("Use browser_click well.");
      expect(config.instructions).not.toContain("Use memex_link_save well.");
      expect(config.instructions).not.toContain("update_environment_directory");
    });
  });

  it("leaves a thread without the key unchanged, from any plugin or none", async () => {
    await withTestHarness(async (harness) => {
      const { thread, runtime } = seed(harness);
      stubTools(() => ALL_TOOLS);
      const everything = [
        "update_environment_directory",
        ...ALL_TOOLS.map((each) => each.tool.name),
      ];
      for (const made of [thread(null), thread("studio")]) {
        expect(names(await runtime(made))).toEqual(everything);
      }
      const other = thread("automations");
      patchThreadPluginMetadata(harness.deps.db, {
        threadId: other.id,
        pluginId: "studio",
        set: { experimental_foreignToolAllowlist: [] },
        remove: [],
      });
      expect(names(await runtime(other))).toEqual(everything);
    });
  });

  it("never adds a tool: a listed tool the thread wouldn't get stays out", async () => {
    await withTestHarness(async (harness) => {
      const { thread, runtime } = seed(harness);
      const ask = thread("studio", [
        "memex_search",
        "memex_link_save",
        "update_environment_directory_x",
        "not_registered",
      ]);
      stubTools((threadId) =>
        threadId === ask.id
          ? ALL_TOOLS.filter((each) => each.tool.name !== "memex_link_save")
          : ALL_TOOLS,
      );
      expect(names(await runtime(ask))).toEqual([
        "pages_read",
        "studio_list_items",
        "memex_search",
      ]);
    });
  });

  it("lists BB's own tool only when named, and a list that isn't one keeps only the starting plugin's tools", async () => {
    await withTestHarness(async (harness) => {
      const { thread, runtime } = seed(harness);
      stubTools(() => ALL_TOOLS);
      expect(
        names(
          await runtime(thread("studio", ["update_environment_directory"])),
        ),
      ).toEqual([
        "update_environment_directory",
        "pages_read",
        "studio_list_items",
      ]);
      expect(names(await runtime(thread("studio", "memex_search")))).toEqual([
        "pages_read",
        "studio_list_items",
      ]);
      expect(
        names(await runtime(thread("studio", [42, "memex_search"]))),
      ).toEqual(["pages_read", "studio_list_items", "memex_search"]);
    });
  });

  it("scopes a server-placed thread's tools the same way", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seed(harness);
      stubTools(() => ALL_TOOLS);
      const ask = thread("studio", ["memex_search"]);
      const config = await resolveServerPlacedRuntimeConfig(harness.deps, {
        thread: ask,
        model: "test-model",
      });
      expect(names(config)).toEqual([
        "pages_read",
        "studio_list_items",
        "memex_search",
      ]);
      expect(config.instructions).not.toContain("browser_click");
    });
  });

  it("refuses a call by name to a tool out of scope, and leaves other threads' calls alone", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seed(harness);
      stubTools(() => ALL_TOOLS);
      const ask = thread("studio", ["memex_search"]);
      const plain = thread(null);
      const call = (made: ReturnType<typeof thread>, name: string) =>
        runThreadPluginToolCall(harness.deps as never, {
          arguments: {},
          callId: `call-${name}`,
          roundTrip: new AbortController().signal,
          thread: made,
          tool: name,
        });
      expect(call(ask, "browser_click")).toBeNull();
      expect(call(ask, "memex_link_save")).toBeNull();
      expect(
        forkToolCallOutOfScope(harness.deps.db, ask.id, {
          name: "memex_search",
          pluginId: "memex",
        }),
      ).toBe(false);
      expect(
        forkToolCallOutOfScope(harness.deps.db, ask.id, {
          name: "pages_read",
          pluginId: "studio",
        }),
      ).toBe(false);
      expect(
        forkToolCallOutOfScope(harness.deps.db, ask.id, {
          name: "update_environment_directory",
          pluginId: null,
        }),
      ).toBe(true);
      for (const name of [
        "browser_click",
        "memex_link_save",
        "update_environment_directory",
      ]) {
        expect(
          forkToolCallOutOfScope(harness.deps.db, plain.id, {
            name,
            pluginId: name.startsWith("update") ? null : "x",
          }),
        ).toBe(false);
      }
      expect(forkForeignToolScope(harness.deps.db, plain.id)).toBeNull();
      expect(forkForeignToolScope(harness.deps.db, "thr_missing")).toBeNull();
    });
  });
});
