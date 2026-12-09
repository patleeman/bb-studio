import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import { InstantChatLockedError, instantChatRefusal } from "../ask/lock";
import type { BotView } from "../contract";
import { chatgptDotInstructions } from "../server/agent-config";
import { ASK_READS, scopeTools, type ScopeKind } from "../tool-scope";
import { BOT_TELL_TOOLS, registerBotTellTools } from "./tell-tools";

type BotItem = NonNullable<BotView["bot"]>;
type RegisteredTool = {
  name: string;
  execute: (args: Record<string, unknown>, ctx: { threadId?: string }) => Promise<string>;
};

function makeBot(overrides: Partial<BotItem> & { id: string; name: string }): BotItem {
  return {
    avatar: "B",
    state: "active",
    threadId: `thr_${overrides.id}`,
    memoryPageId: null,
    shape: null,
    color: null,
    role: null,
    primary: false,
    kind: "studio",
    providerId: "claude-code",
    model: null,
    modelName: null,
    appearance: null,
    presence: null,
    defaultModel: null,
    inBb: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as BotItem;
}

function createHarness(options: {
  bots: BotItem[];
  callerBotId?: (threadId: string | undefined) => string | undefined;
  isAskCaller?: (threadId: string) => boolean | Promise<boolean>;
  lockedTargets?: Set<string>;
  sendImpl?: (args: unknown) => Promise<unknown>;
}) {
  const send = vi.fn(options.sendImpl ?? (async () => ({ ok: true })));
  const host = createFakePluginHost({
    pluginId: "studio",
    sdk: {
      threads: { send },
    },
  } as never);

  registerBotTellTools({
    bb: host.bb,
    bots: { list: (opts) => (opts?.includeArchived ? options.bots : options.bots.filter((each) => each.archivedAt == null)) },
    callerBotId: options.callerBotId ?? (() => undefined),
    isAskCaller: options.isAskCaller ?? (() => false),
    refuseAsk: async (threadId, what) => {
      if (options.lockedTargets?.has(threadId)) {
        throw new InstantChatLockedError(instantChatRefusal(what));
      }
    },
  });

  const registered = (
    host.harness.registrations as unknown as {
      agentTools: Map<string, RegisteredTool> | RegisteredTool[];
    }
  ).agentTools;
  const list = [...(registered instanceof Map ? registered.values() : registered)];
  const tool = (name: string) => {
    const found = list.find((each) => each.name === name);
    if (!found) throw new Error(`Tool ${name} not registered`);
    return found;
  };
  return { tool, send };
}

describe("bots_list and bot_tell", () => {
  it("lists all Bots with metadata, truncated role, and marks caller's own Bot", async () => {
    const longRole = `  ${"Research assistant ".repeat(20)}  `;
    const { tool } = createHarness({
      bots: [
        makeBot({
          id: "bot_chief",
          name: "Chief of Staff",
          avatar: "C",
          state: "active",
          kind: "studio",
          threadId: "thr_chief",
          role: "Coordinates daily work",
          primary: true,
        }),
        makeBot({
          id: "bot_dot",
          name: "Dot",
          avatar: "D",
          state: "paused",
          kind: "external",
          threadId: "thr_dot",
          role: longRole,
        }),
        makeBot({
          id: "bot_nomain",
          name: "Draft",
          avatar: "F",
          state: "stopped",
          kind: "studio",
          threadId: null,
        }),
      ],
      callerBotId: (threadId) => (threadId === "thr_chief" ? "bot_chief" : undefined),
    });

    const out = await tool("bots_list").execute({}, { threadId: "thr_chief" });
    const lines = out.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("C Chief of Staff (bot_chief) (you)");
    expect(lines[0]).toContain("state: active");
    expect(lines[0]).toContain("kind: local");
    expect(lines[0]).toContain("main: @thread:thr_chief");
    expect(lines[0]).toContain("role: Coordinates daily work");

    expect(lines[1]).toContain("D Dot (bot_dot)");
    expect(lines[1]).not.toContain("(you)");
    expect(lines[1]).toContain("state: paused");
    expect(lines[1]).toContain("kind: external");
    expect(lines[1]).toContain("main: @thread:thr_dot");
    expect(lines[1]).toContain("…");

    expect(lines[2]).toContain("F Draft (bot_nomain)");
    expect(lines[2]).toContain("state: stopped");
    expect(lines[2]).toContain("main: none");
  });

  it("handles an empty Bot list", async () => {
    const { tool } = createHarness({ bots: [] });
    expect(await tool("bots_list").execute({}, { threadId: "thr_any" })).toBe(
      "No Bots are configured in Studio.",
    );
  });

  it("sends a message by Bot ID, passing senderThreadId", async () => {
    const { tool, send } = createHarness({
      bots: [
        makeBot({ id: "bot_chief", name: "Chief", threadId: "thr_chief" }),
        makeBot({ id: "bot_dot", name: "Dot", threadId: "thr_dot" }),
      ],
    });

    const res = await tool("bot_tell").execute(
      { to: "bot_dot", message: "Please check the calendar." },
      { threadId: "thr_chief" },
    );

    expect(res).toBe("Sent message to Dot (@thread:thr_dot).");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      threadId: "thr_dot",
      mode: "auto",
      senderThreadId: "thr_chief",
      input: [{ type: "text", text: "Please check the calendar.", mentions: [] }],
    });
  });

  it("sends a message by case-insensitive Bot name", async () => {
    const { tool, send } = createHarness({
      bots: [makeBot({ id: "bot_dot", name: "Dot", threadId: "thr_dot" })],
    });

    const res = await tool("bot_tell").execute(
      { to: "  dOt  ", message: "Hello Dot" },
      { threadId: "thr_chief" },
    );

    expect(res).toBe("Sent message to Dot (@thread:thr_dot).");
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thr_dot",
        senderThreadId: "thr_chief",
      }),
    );
  });

  it("sends a message by raw thread ID and @thread: prefixed thread ID", async () => {
    const { tool, send } = createHarness({
      bots: [makeBot({ id: "bot_dot", name: "Dot", threadId: "thr_dot" })],
    });

    const r1 = await tool("bot_tell").execute(
      { to: "@thread:thr_dot", message: "First" },
      { threadId: "thr_chief" },
    );
    expect(r1).toBe("Sent message to Dot (@thread:thr_dot).");

    const r2 = await tool("bot_tell").execute(
      { to: "thr_worker_42", message: "Second" },
      { threadId: "thr_chief" },
    );
    expect(r2).toBe("Sent message to @thread:thr_worker_42.");
    expect(send).toHaveBeenLastCalledWith({
      threadId: "thr_worker_42",
      mode: "auto",
      senderThreadId: "thr_chief",
      input: [{ type: "text", text: "Second", mentions: [] }],
    });
  });

  it("refuses ambiguous Bot names, unknown targets, and Bots without a Main thread", async () => {
    const { tool, send } = createHarness({
      bots: [
        makeBot({ id: "bot_a", name: "Helper", threadId: "thr_a" }),
        makeBot({ id: "bot_b", name: "helper", threadId: "thr_b" }),
        makeBot({ id: "bot_nomain", name: "NoMain", threadId: null }),
      ],
    });

    const ambig = await tool("bot_tell").execute(
      { to: "Helper", message: "hi" },
      { threadId: "thr_caller" },
    );
    expect(ambig).toContain("Ambiguous Bot name");
    expect(ambig).toContain("bot_a");
    expect(ambig).toContain("bot_b");

    const missing = await tool("bot_tell").execute(
      { to: "Ghost", message: "hi" },
      { threadId: "thr_caller" },
    );
    expect(missing).toContain('No Bot found matching "Ghost"');

    const noMain = await tool("bot_tell").execute(
      { to: "NoMain", message: "hi" },
      { threadId: "thr_caller" },
    );
    expect(noMain).toContain("has no Main thread yet");

    expect(send).not.toHaveBeenCalled();
  });

  it("refuses sending to self", async () => {
    const { tool, send } = createHarness({
      bots: [makeBot({ id: "bot_chief", name: "Chief", threadId: "thr_chief" })],
    });

    const res = await tool("bot_tell").execute(
      { to: "Chief", message: "talking to myself" },
      { threadId: "thr_chief" },
    );
    expect(res).toContain("cannot send a message to your own thread");
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses sending to a locked Instant chat", async () => {
    const { tool, send } = createHarness({
      bots: [],
      lockedTargets: new Set(["thr_ask_locked"]),
    });

    const res = await tool("bot_tell").execute(
      { to: "thr_ask_locked", message: "hi" },
      { threadId: "thr_chief" },
    );
    expect(res).toContain("Instant chat");
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses sending when the caller is a read-only Ask/Instant chat", async () => {
    const { tool, send } = createHarness({
      bots: [makeBot({ id: "bot_dot", name: "Dot", threadId: "thr_dot" })],
      isAskCaller: (threadId) => threadId === "thr_ask_caller",
    });

    const res = await tool("bot_tell").execute(
      { to: "Dot", message: "hi" },
      { threadId: "thr_ask_caller" },
    );
    expect(res).toContain("read-only Instant chats");
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses sending to paused or stopped Bots by name, ID, or raw Main thread ID, while allowing active external Bots", async () => {
    const { tool, send } = createHarness({
      bots: [
        makeBot({ id: "bot_paused", name: "Snoozer", state: "paused", threadId: "thr_paused" }),
        makeBot({ id: "bot_stopped", name: "Retired", state: "stopped", threadId: "thr_stopped" }),
        makeBot({ id: "bot_ext", name: "Dot", state: "active", kind: "external", threadId: "thr_ext" }),
      ],
    });

    const rPausedByName = await tool("bot_tell").execute(
      { to: "Snoozer", message: "wake up" },
      { threadId: "thr_chief" },
    );
    expect(rPausedByName).toBe("Can't message Snoozer: it is paused.");

    const rStoppedById = await tool("bot_tell").execute(
      { to: "bot_stopped", message: "ping" },
      { threadId: "thr_chief" },
    );
    expect(rStoppedById).toBe("Can't message Retired: it is stopped.");

    const rPausedByThread = await tool("bot_tell").execute(
      { to: "thr_paused", message: "bypass attempt" },
      { threadId: "thr_chief" },
    );
    expect(rPausedByThread).toBe("Can't message Snoozer: it is paused.");

    const rStoppedByAtThread = await tool("bot_tell").execute(
      { to: "@thread:thr_stopped", message: "bypass attempt" },
      { threadId: "thr_chief" },
    );
    expect(rStoppedByAtThread).toBe("Can't message Retired: it is stopped.");
    expect(send).not.toHaveBeenCalled();

    const rActiveExt = await tool("bot_tell").execute(
      { to: "Dot", message: "hello external" },
      { threadId: "thr_chief" },
    );
    expect(rActiveExt).toBe("Sent message to Dot (@thread:thr_ext).");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("excludes archived Bots from bots_list and refuses messaging them via bot_tell", async () => {
    const { tool, send } = createHarness({
      bots: [
        makeBot({ id: "bot_chief", name: "Chief", threadId: "thr_chief", primary: true }),
        makeBot({ id: "bot_old", name: "OldBot", state: "stopped", threadId: "thr_old", archivedAt: 1700000000000 }),
      ],
    });

    const listed = await tool("bots_list").execute({}, { threadId: "thr_chief" });
    expect(listed).toContain("Chief (bot_chief)");
    expect(listed).not.toContain("OldBot");

    expect(await tool("bot_tell").execute({ to: "OldBot", message: "hello" }, { threadId: "thr_chief" }))
      .toBe("Can't message OldBot: it is archived.");
    expect(await tool("bot_tell").execute({ to: "bot_old", message: "hello" }, { threadId: "thr_chief" }))
      .toBe("Can't message OldBot: it is archived.");
    expect(await tool("bot_tell").execute({ to: "thr_old", message: "hello" }, { threadId: "thr_chief" }))
      .toBe("Can't message OldBot: it is archived.");
    expect(send).not.toHaveBeenCalled();
  });

  it("fails closed when caller threadId is missing", async () => {
    const { tool, send } = createHarness({
      bots: [makeBot({ id: "bot_dot", name: "Dot", threadId: "thr_dot" })],
    });

    const res = await tool("bot_tell").execute(
      { to: "Dot", message: "no caller" },
      {},
    );
    expect(res).toBe("Refused: missing caller thread context.");
    expect(send).not.toHaveBeenCalled();
  });
});

describe("bot-to-bot tool scoping and Dot instructions", () => {
  it("exposes bots_list and bot_tell on demand to main, conversation, lead, worker, runner; never to ask or classifier", () => {
    const full = ["pages_read", ...BOT_TELL_TOOLS];
    const allowedKinds: ScopeKind[] = ["main", "conversation", "lead", "worker", "runner"];
    for (const kind of allowedKinds) {
      const scope = scopeTools({
        kind,
        full,
        providerId: "acp-opencode",
        lean: false,
        deferSupported: false,
      });
      expect(scope.loaded, `${kind} should not eagerly load bot tell tools`).not.toContain("bots_list");
      expect(scope.loaded, `${kind} should not eagerly load bot tell tools`).not.toContain("bot_tell");
      expect(scope.onDemand, `${kind} should expose bots_list on demand`).toContain("bots_list");
      expect(scope.onDemand, `${kind} should expose bot_tell on demand`).toContain("bot_tell");
    }

    expect(ASK_READS).not.toContain("bot_tell");
    for (const denied of ["ask", "classifier"] as const) {
      const scope = scopeTools({
        kind: denied,
        full,
        providerId: "claude-code",
        lean: false,
        deferSupported: true,
      });
      const all = [...scope.loaded, ...scope.onDemand];
      expect(all, `${denied} must not receive bot_tell`).not.toContain("bot_tell");
      expect(all, `${denied} must not receive bots_list`).not.toContain("bots_list");
    }
  });

  it("mentions bots_list, bot_tell, and memex_* in chatgptDotInstructions", () => {
    const text = chatgptDotInstructions("Dot");
    expect(text).toContain("bots_list");
    expect(text).toContain("bot_tell");
    expect(text).toContain("memex_*");
  });
});
