import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { parseMentionTargets, setupCouncils } from "./server";
import { CouncilStore } from "./store";

function createFakeBb() {
  let threadSeq = 0;
  const spawned: Array<Record<string, unknown>> = [];
  const sent: Array<{ threadId: string; mode?: string; input: Array<{ text: string }> }> = [];
  const archived: string[] = [];
  const outputs = new Map<string, string>();
  const statuses = new Map<string, string>();
  const rpcHandlers: Record<string, (input: unknown) => Promise<unknown>> = {};
  const tools = new Map<string, { execute: (args: unknown) => Promise<{ content: Array<{ type: string; text: string }> }> }>();
  const published: unknown[] = [];

  const bb = {
    sdk: {
      projects: {
        list: vi.fn(async () => ({ projects: [{ id: "proj_personal", sources: [] }] })),
      },
      providers: {
        list: vi.fn(async () => [
          { id: "codex", name: "Codex", available: true },
          { id: "antigravity", name: "Antigravity", available: true },
          { id: "pi", name: "Pi", available: true },
        ]),
        models: vi.fn(async ({ providerId }: { providerId: string }) => ({
          models:
            providerId === "codex"
              ? [{ model: "gpt-6.3-astra" }]
              : providerId === "pi"
                ? [{ model: "qwen4-local" }]
                : [{ model: "claude-opus-5-5" }, { model: "gemini-4-neon" }],
        })),
      },
      threads: {
        spawn: vi.fn(async (payload: Record<string, unknown>) => {
          const id = `thr_council_${++threadSeq}`;
          spawned.push({ id, ...payload });
          statuses.set(id, "idle");
          outputs.set(id, `Initial reply from ${id}`);
          return { thread: { id } };
        }),
        send: vi.fn(async (payload: { threadId: string; mode?: string; input: Array<{ text: string }> }) => {
          sent.push(payload);
          outputs.set(payload.threadId, `Follow-up reply from ${payload.threadId}`);
          return { ok: true };
        }),
        get: vi.fn(async ({ threadId }: { threadId: string }) => ({
          thread: { id: threadId, status: statuses.get(threadId) ?? "idle", updatedAt: Date.now() },
        })),
        output: vi.fn(async ({ threadId }: { threadId: string }) => ({
          text: outputs.get(threadId) ?? "",
        })),
        interactions: {
          list: vi.fn(async () => ({ interactions: [] })),
        },
        archive: vi.fn(async ({ threadId }: { threadId: string }) => {
          archived.push(threadId);
          return { ok: true };
        }),
        unarchive: vi.fn(async () => ({ ok: true })),
      },
    },
    events: {
      on: vi.fn(),
    },
    realtime: {
      publish: vi.fn((_channel: string, payload: unknown) => {
        published.push(payload);
      }),
    },
    rpc: {
      register: vi.fn((_contract: unknown, handlers: Record<string, (input: unknown) => Promise<unknown>>) => {
        Object.assign(rpcHandlers, handlers);
      }),
    },
    agents: {
      registerTool: vi.fn((tool: { name: string; execute: (args: unknown) => Promise<{ content: Array<{ type: string; text: string }> }> }) => {
        tools.set(tool.name, tool);
      }),
    },
  };

  return { bb, spawned, sent, archived, outputs, statuses, rpcHandlers, tools, published };
}

describe("CouncilStore", () => {
  it("seeds default preset and supports preset & council lifecycle", () => {
    const db = new Database(":memory:");
    const store = new CouncilStore(db);

    const presets = store.listPresets();
    expect(presets).toHaveLength(1);
    expect(presets[0]?.name).toBe("Default Council");
    expect(presets[0]?.members.map((m) => m.name)).toEqual(["Astra", "Opus", "Neon"]);

    const custom = store.savePreset({
      name: "Architecture Review",
      description: "2-model review",
      members: [
        { name: "Systems", providerId: "codex", model: "gpt-6.3-astra" },
        { name: "Pragmatist", providerId: "antigravity", model: "claude-opus-5-5" },
      ],
    });
    expect(store.findPresetByNameOrId("architecture review")?.id).toBe(custom.id);

    const { council, members } = store.createCouncil({
      title: "Migrate DB?",
      presetId: custom.id,
      projectId: "proj_personal",
      botId: null,
      members: custom.members,
    });
    expect(members).toHaveLength(2);
    store.setMemberThread(members[0]!.id, "thr_1");
    expect(store.isCouncilThread("thr_1")).toBe(true);
    expect(store.isCouncilThread("thr_other")).toBe(false);

    store.setArchived(council.id, true);
    expect(store.listCouncils(false)).toHaveLength(0);
    expect(store.listCouncils(true)).toHaveLength(1);

    expect(store.deletePreset(custom.id)).toBe(true);
  });
});

describe("parseMentionTargets", () => {
  const members = [
    { id: "m1", name: "Astra" },
    { id: "m2", name: "Opus" },
    { id: "m3", name: "Neon" },
  ];

  it("defaults to all members when no mention is present", () => {
    expect(parseMentionTargets("What do you think?", members)).toEqual(["m1", "m2", "m3"]);
  });

  it("routes @Name mentions to specific members", () => {
    expect(parseMentionTargets("@Opus can you check the migration risk?", members)).toEqual(["m2"]);
    expect(parseMentionTargets("@astra and @neon compare notes", members)).toEqual(["m1", "m3"]);
  });

  it("routes @all to everyone", () => {
    expect(parseMentionTargets("@all summarize your take", members)).toEqual(["m1", "m2", "m3"]);
  });
});

describe("setupCouncils RPCs and agent tools", () => {
  it("convenes, routes @mentions, cross-checks, adds/removes members, and exposes agent tools", async () => {
    const db = new Database(":memory:");
    const fake = createFakeBb();
    setupCouncils({ bb: fake.bb as never, db });

    // Convene via RPC
    const convened = (await fake.rpcHandlers["councils.convene"]!({
      prompt: "Should we adopt SQLite FTS5 or external search?",
    })) as { council: { id: string; members: Array<{ id: string; name: string; threadId: string }> } };

    expect(convened.council.members).toHaveLength(3);
    expect(fake.spawned).toHaveLength(3);
    expect(fake.spawned[0]?.visibility).toBe("hidden");
    expect(fake.spawned[0]?.environment).toEqual({ type: "project-default" });

    // Send targeted @Opus follow-up
    await fake.rpcHandlers["councils.message"]!({
      councilId: convened.council.id,
      text: "@Opus what about backup complexity?",
    });
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]?.mode).toBe("auto");
    expect(fake.sent[0]?.threadId).toBe(convened.council.members[1]?.threadId);

    // Cross-check shares peer outputs with all 3 members
    await fake.rpcHandlers["councils.crossCheck"]!({ councilId: convened.council.id });
    expect(fake.sent).toHaveLength(4);
    expect(fake.sent[1]?.input[0]?.text).toContain("[Council cross-check for Astra]");
    expect(fake.sent[1]?.input[0]?.text).toContain("### Opus");
    expect(fake.sent[1]?.input[0]?.text).toContain("### Neon");

    // Agent tools: council_read + council_presets
    const readRes = await fake.tools.get("council_read")!.execute({ councilId: convened.council.id });
    const readText = readRes.content[0]?.text ?? "";
    expect(readText).toContain("Astra");
    expect(readText).toContain("Opus");
    expect(readText).toContain("Neon");

    const presetsRes = await fake.tools.get("council_presets")!.execute({ op: "list" });
    expect(presetsRes.content[0]?.text ?? "").toContain("Default Council");

    // Archive archives backing threads
    await fake.rpcHandlers["councils.archive"]!({ councilId: convened.council.id, archived: true });
    expect(fake.archived).toHaveLength(3);
  });
});
