import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { parseMentionTargets, setupCouncils } from "./server";
import { CouncilStore } from "./store";
import { renderMarkdownHtml, sanitizeHtml } from "./ui/markdown";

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
        list: vi.fn(async () => [{ id: "proj_personal", kind: "personal", sources: [] }]),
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
          id: threadId,
          status: statuses.get(threadId) ?? "idle",
          updatedAt: Date.now(),
        })),
        output: vi.fn(async ({ threadId }: { threadId: string }) => ({
          output: outputs.get(threadId) ?? "",
        })),
        interactions: {
          list: vi.fn(async () => []),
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

  it("returns empty array when explicitTargets do not match any member (no silent broadcast)", () => {
    expect(parseMentionTargets("Check this", members, ["Oups"])).toEqual([]);
    expect(parseMentionTargets("@Opus check this", members, ["NonExistent"])).toEqual([]);
    expect(parseMentionTargets("Check this", members, ["   "])).toEqual([]);
    expect(parseMentionTargets("Check this", members, ["all"])).toEqual(["m1", "m2", "m3"]);
    expect(parseMentionTargets("Check this", members, ["@Astra"])).toEqual(["m1"]);
  });
});

describe("renderMarkdownHtml XSS sanitization", () => {
  it("neutralizes img onerror, javascript/data/vbscript links, iframe, script, and svg payloads", () => {
    const imgSlashMd = renderMarkdownHtml("<img src=x/onerror=alert(1)>");
    expect(imgSlashMd).not.toMatch(/<img/iu);

    const imgSlashRaw = sanitizeHtml("<img src=x/onerror=alert(1)>");
    expect(imgSlashRaw).not.toMatch(/<img|onerror|alert\(/iu);

    const imgQuotedMd = renderMarkdownHtml('<img src="x" onerror="alert(1)">');
    expect(imgQuotedMd).not.toMatch(/<img|onerror|alert\(/iu);

    const mdJsLink = renderMarkdownHtml("[click](javascript:alert(1))");
    expect(mdJsLink).not.toMatch(/javascript:/iu);
    expect(mdJsLink).toContain("click");

    const rawJsLink = renderMarkdownHtml('<a href="javascript:alert(1)" onclick="alert(2)">click</a>');
    expect(rawJsLink).not.toMatch(/javascript:/iu);
    expect(rawJsLink).not.toMatch(/onclick/iu);
    expect(rawJsLink).toContain("<a>click</a>");

    const entityJsLink = renderMarkdownHtml('<a href="&#106;avascript:alert(1)">encoded</a>');
    expect(entityJsLink).not.toMatch(/href=/iu);
    expect(entityJsLink).toContain("encoded");

    const dataLink = renderMarkdownHtml('<a href="data:text/html,<script>alert(1)</script>">data</a>');
    expect(dataLink).not.toMatch(/href=/iu);
    expect(dataLink).not.toMatch(/<script/iu);

    const vbLink = renderMarkdownHtml('<a href="vbscript:msgbox(1)">vb</a>');
    expect(vbLink).not.toMatch(/href=/iu);

    const iframePayload = renderMarkdownHtml('<iframe src="https://evil.example">hidden</iframe><p>safe</p>');
    expect(iframePayload).not.toMatch(/<iframe/iu);
    expect(iframePayload).not.toContain("hidden");
    expect(iframePayload).toContain("<p>safe</p>");

    const scriptAndSvg = renderMarkdownHtml(
      '<script>alert(1)</script><svg onload=alert(1)><circle/></svg><style>body{display:none}</style><p>ok</p>',
    );
    expect(scriptAndSvg).not.toMatch(/<script|<svg|<style|onload|alert\(/iu);
    expect(scriptAndSvg).toContain("<p>ok</p>");
  });

  it("renders normal markdown and safe links cleanly", () => {
    const html = renderMarkdownHtml(
      [
        "## Summary",
        "",
        "- **Bold** and *italic* with `inline`",
        "- [Docs](https://example.com/docs)",
        "- [Email](mailto:test@example.com)",
        "- [Section](#details)",
        "",
        "```ts",
        "const x = 1;",
        "```",
      ].join("\n"),
    );
    expect(html).toContain("<h2>Summary</h2>");
    expect(html).toContain("<strong>Bold</strong>");
    expect(html).toContain("<em>italic</em>");
    expect(html).toContain('<a href="https://example.com/docs">Docs</a>');
    expect(html).toContain('<a href="mailto:test@example.com">Email</a>');
    expect(html).toContain('<a href="#details">Section</a>');
    expect(html).toContain('<code class="language-ts">');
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

  it("removes phantom member when addMember spawn fails", async () => {
    const db = new Database(":memory:");
    const fake = createFakeBb();
    const { store } = setupCouncils({ bb: fake.bb as never, db });

    const convened = (await fake.rpcHandlers["councils.convene"]!({
      prompt: "Initial question",
    })) as { council: { id: string; members: Array<{ id: string }> } };
    expect(store.listMembers(convened.council.id)).toHaveLength(3);

    fake.bb.sdk.threads.spawn.mockRejectedValueOnce(new Error("provider unavailable"));
    await expect(
      fake.rpcHandlers["councils.memberAdd"]!({
        councilId: convened.council.id,
        member: { name: "Phantom", providerId: "codex", model: "gpt-6.3-astra" },
      }),
    ).rejects.toThrow("provider unavailable");

    const membersAfter = store.listMembers(convened.council.id);
    expect(membersAfter).toHaveLength(3);
    expect(membersAfter.every((m) => m.thread_id !== null)).toBe(true);
  });

  it("waits for all sibling spawns and archives every created thread when convene fails", async () => {
    const db = new Database(":memory:");
    const fake = createFakeBb();
    const { store } = setupCouncils({ bb: fake.bb as never, db });

    let callCount = 0;
    fake.bb.sdk.threads.spawn.mockImplementation(async () => {
      const idx = ++callCount;
      if (idx === 1) {
        return { thread: { id: "thr_fast_ok" } };
      }
      if (idx === 2) {
        throw new Error("spawn failed for member 2");
      }
      // Slow sibling that finishes after member 2 rejects
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { thread: { id: "thr_slow_ok" } };
    });

    await expect(
      fake.rpcHandlers["councils.convene"]!({
        prompt: "Will cleanup wait for slow sibling?",
      }),
    ).rejects.toThrow("spawn failed for member 2");

    expect(store.listCouncils(false)).toHaveLength(0);
    expect(fake.archived).toContain("thr_fast_ok");
    expect(fake.archived).toContain("thr_slow_ok");
  });

  it("marks stale running syntheses as error on startup and allows re-synthesis", async () => {
    const db = new Database(":memory:");
    const fake1 = createFakeBb();
    const { store: store1 } = setupCouncils({ bb: fake1.bb as never, db });

    const convened = (await fake1.rpcHandlers["councils.convene"]!({
      prompt: "Check restart recovery",
    })) as { council: { id: string } };

    const stale = store1.createSynthesis({
      councilId: convened.council.id,
      roundKey: "round_before_restart",
      threadId: "thr_synth_old",
    });
    expect(stale.status).toBe("running");

    // Simulate server restart by calling setupCouncils on the same DB
    const fake2 = createFakeBb();
    for (const [tid, out] of fake1.outputs.entries()) {
      fake2.outputs.set(tid, out);
    }
    const { store: store2 } = setupCouncils({ bb: fake2.bb as never, db });
    const recovered = store2.listSyntheses(convened.council.id);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.status).toBe("error");
    expect(recovered[0]?.content).toBe("Interrupted by server restart");

    // Manual/auto synthesis can now run again
    const detail = (await fake2.rpcHandlers["councils.synthesize"]!({
      councilId: convened.council.id,
      force: true,
    })) as { council: { syntheses: Array<{ status: string }> } };
    expect(detail.council.syntheses.length).toBeGreaterThanOrEqual(2);
    expect(detail.council.syntheses.at(-1)?.status).toBe("running");
  });

  it("rejects message when explicit targets have a typo instead of broadcasting", async () => {
    const db = new Database(":memory:");
    const fake = createFakeBb();
    setupCouncils({ bb: fake.bb as never, db });

    const convened = (await fake.rpcHandlers["councils.convene"]!({
      prompt: "Target test",
    })) as { council: { id: string } };

    await expect(
      fake.rpcHandlers["councils.message"]!({
        councilId: convened.council.id,
        text: "Follow up",
        targets: ["Oups"],
      }),
    ).rejects.toThrow("No council members matched the target.");
    expect(fake.sent).toHaveLength(0);
  });

  it("handles all presets deleted without undefined error", async () => {
    const db = new Database(":memory:");
    const fake = createFakeBb();
    const { store } = setupCouncils({ bb: fake.bb as never, db });

    for (const preset of store.listPresets()) {
      store.deletePreset(preset.id);
    }
    expect(store.defaultPreset()).toBeUndefined();

    await expect(
      fake.rpcHandlers["councils.convene"]!({
        prompt: "No presets left",
      }),
    ).rejects.toThrow("No council presets exist; save one first.");
  });
});
