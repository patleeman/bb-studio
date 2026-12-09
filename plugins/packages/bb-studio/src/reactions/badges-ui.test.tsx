// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MESSAGE_REACTIONS_CHANNEL, type MessageReactionBadge } from "./contract";

const host = vi.hoisted(() => ({
  listCalls: [] as string[],
  toggleCalls: [] as { threadId: string; messageId: string; emoji: string }[],
  reactionsByThread: {} as Record<string, Record<string, MessageReactionBadge[]>>,
  toggleHandler: null as null | ((input: { threadId: string; messageId: string; emoji: string }) => Promise<{ messageId: string; added: boolean; reactions: MessageReactionBadge[] }>),
  realtimeListeners: new Map<string, Set<(payload: unknown) => void>>(),
}));

vi.mock("../ui/live", () => ({
  useCall: () => {
    return async (method: string, input: Record<string, unknown>) => {
      if (method === "reactions.list") {
        const threadId = String(input.threadId);
        host.listCalls.push(threadId);
        return { reactions: structuredClone(host.reactionsByThread[threadId] ?? {}) };
      }
      if (method === "reactions.toggle") {
        const payload = {
          threadId: String(input.threadId),
          messageId: String(input.messageId),
          emoji: String(input.emoji),
        };
        host.toggleCalls.push(payload);
        if (host.toggleHandler) return await host.toggleHandler(payload);
        return { messageId: payload.messageId, added: true, reactions: [] };
      }
      return {};
    };
  },
}));

vi.mock("@get-bb/plugin-sdk/app", async (original) => ({
  ...(await original<object>()),
  experimental_Icon: ({ name }: { name: string }) => <span data-icon={name} />,
  useRealtime: (channel: string, handler: (payload: unknown) => void) => {
    let set = host.realtimeListeners.get(channel);
    if (!set) {
      set = new Set();
      host.realtimeListeners.set(channel, set);
    }
    set.add(handler);
  },
}));

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

const {
  applyOptimisticToggle,
  MessageReactionAction,
  MessageReactionBar,
  resetThreadReactionsCache,
} = await import("./badges-ui");

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  host.listCalls = [];
  host.toggleCalls = [];
  host.reactionsByThread = {};
  host.toggleHandler = null;
  host.realtimeListeners.clear();
  resetThreadReactionsCache();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  resetThreadReactionsCache();
  vi.unstubAllGlobals();
});

const render = (node: React.ReactNode) =>
  act(async () => {
    root.render(node);
  });

const settle = (ms = 25) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

describe("MessageReactionBar and MessageReactionAction", () => {
  it("applies optimistic toggle cleanly for add, increment, decrement, and remove", () => {
    const added = applyOptimisticToggle([], "🐸");
    expect(added).toEqual([{ emoji: "🐸", count: 1, actors: ["user"], userReacted: true }]);

    const removed = applyOptimisticToggle(added, "🐸");
    expect(removed).toEqual([]);

    const joinedBot = applyOptimisticToggle(
      [{ emoji: "👍", count: 1, actors: ["bot_main"], userReacted: false }],
      "👍",
    );
    expect(joinedBot).toEqual([
      { emoji: "👍", count: 2, actors: ["bot_main", "user"], userReacted: true },
    ]);

    const leftBot = applyOptimisticToggle(joinedBot, "👍");
    expect(leftBot).toEqual([
      { emoji: "👍", count: 1, actors: ["bot_main"], userReacted: false },
    ]);
  });

  it("shares a single reactions.list RPC across many messages in the same thread", async () => {
    host.reactionsByThread.thr_shared = {
      m1: [{ emoji: "🐸", count: 1, actors: ["bot_main"], userReacted: false }],
      m3: [{ emoji: "👍", count: 2, actors: ["bot_main", "user"], userReacted: true }],
    };

    const messages = ["m1", "m2", "m3", "m4", "m5"].map((id, index) => ({
      id,
      threadId: "thr_shared",
      createdAt: index + 1,
      turnId: "turn_1",
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      ...(index % 2 === 0 ? { initiator: "user" as const } : {}),
    }));

    await render(
      <div>
        {messages.map((message) => (
          <MessageReactionBar key={message.id} message={message as never} />
        ))}
      </div>,
    );
    await settle();

    // Only 1 RPC call for the entire thread, not 5!
    expect(host.listCalls).toEqual(["thr_shared"]);

    // m1 shows 🐸 (no count for 1), m3 shows 👍 2
    const frog = container.querySelector<HTMLButtonElement>('[data-studio-reaction-pill="🐸"]');
    const thumbs = container.querySelector<HTMLButtonElement>('[data-studio-reaction-pill="👍"]');
    expect(frog).not.toBeNull();
    expect(frog!.textContent).toBe("🐸");
    expect(frog!.getAttribute("aria-pressed")).toBe("false");
    expect(thumbs).not.toBeNull();
    expect(thumbs!.textContent).toBe("👍2");
    expect(thumbs!.getAttribute("aria-pressed")).toBe("true");
  });

  it("toggles an existing badge optimistically before the RPC resolves", async () => {
    host.reactionsByThread.thr_opt = {
      m1: [{ emoji: "🐸", count: 1, actors: ["bot_main"], userReacted: false }],
    };

    let resolveToggle!: (value: { messageId: string; added: boolean; reactions: MessageReactionBadge[] }) => void;
    host.toggleHandler = () =>
      new Promise((resolve) => {
        resolveToggle = resolve;
      });

    await render(
      <MessageReactionBar
        message={{ id: "m1", threadId: "thr_opt", createdAt: 1, turnId: null, role: "user", initiator: "user" }}
      />,
    );
    await settle();

    const pill = container.querySelector<HTMLButtonElement>('[data-studio-reaction-pill="🐸"]')!;
    expect(pill.textContent).toBe("🐸");

    // Click triggers optimistic update immediately while RPC is still pending
    await act(async () => {
      pill.click();
    });
    expect(pill.textContent).toBe("🐸2");
    expect(pill.getAttribute("aria-pressed")).toBe("true");
    expect(host.toggleCalls).toEqual([{ threadId: "thr_opt", messageId: "m1", emoji: "🐸" }]);

    // Resolve server response
    await act(async () => {
      resolveToggle({
        messageId: "m1",
        added: true,
        reactions: [{ emoji: "🐸", count: 2, actors: ["bot_main", "user"], userReacted: true }],
      });
    });
    expect(pill.textContent).toBe("🐸2");
  });

  it("refetches once when a realtime message-reactions event arrives for the thread", async () => {
    host.reactionsByThread.thr_rt = {};
    await render(
      <div>
        <MessageReactionBar
          message={{ id: "m1", threadId: "thr_rt", createdAt: 1, turnId: null, role: "user", initiator: "user" }}
        />
        <MessageReactionBar
          message={{ id: "m2", threadId: "thr_rt", createdAt: 2, turnId: "t1", role: "assistant" }}
        />
      </div>,
    );
    await settle();
    expect(host.listCalls).toEqual(["thr_rt"]);

    host.reactionsByThread.thr_rt = {
      m1: [{ emoji: "✅", count: 1, actors: ["bot_main"], userReacted: false }],
    };
    const listeners = host.realtimeListeners.get(MESSAGE_REACTIONS_CHANNEL);
    expect(listeners?.size).toBeGreaterThan(0);
    await act(async () => {
      for (const listener of listeners!) {
        listener({ threadId: "thr_rt", messageId: "m1" });
      }
    });
    await settle(40);

    // Coalesced across both mounted bars -> exactly 1 extra refetch
    expect(host.listCalls).toEqual(["thr_rt", "thr_rt"]);
    expect(container.querySelector('[data-studio-reaction-pill="✅"]')).not.toBeNull();
  });

  it("renders the hover action trigger so any unreacted message can receive a quick reaction", async () => {
    host.reactionsByThread.thr_act = {};
    host.toggleHandler = async ({ messageId, emoji }) => ({
      messageId,
      added: true,
      reactions: [{ emoji, count: 1, actors: ["user"], userReacted: true }],
    });

    await render(
      <div>
        <MessageReactionBar
          message={{ id: "m1", threadId: "thr_act", createdAt: 1, turnId: "t1", role: "assistant" }}
        />
        <MessageReactionAction
          message={{ id: "m1", threadId: "thr_act", createdAt: 1, turnId: "t1", role: "assistant" }}
        />
      </div>,
    );
    await settle();

    // Initially no reaction bar shown
    expect(container.querySelector("[data-studio-message-reactions]")).toBeNull();

    // Open picker from action trigger
    const trigger = container.querySelector<HTMLButtonElement>("[data-studio-reaction-action]")!;
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger.click();
    });

    const heartButton = document.body.querySelector<HTMLButtonElement>('button[aria-label="React with 🩷"]');
    expect(heartButton).not.toBeNull();
    await act(async () => {
      heartButton!.click();
    });
    await settle();

    expect(host.toggleCalls).toEqual([{ threadId: "thr_act", messageId: "m1", emoji: "🩷" }]);
    expect(container.querySelector('[data-studio-reaction-pill="🩷"]')).not.toBeNull();
  });
});
