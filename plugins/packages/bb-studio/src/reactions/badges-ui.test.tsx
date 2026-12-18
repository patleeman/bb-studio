// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MESSAGE_REACTIONS_CHANNEL,
  bufoImageUrl,
  type BufoPackEntry,
  type MessageReactionBadge,
  type ReactionPackId,
} from "./contract";

const SAMPLE_BUFOS: BufoPackEntry[] = [
  { id: "bufo-all-warm-and-fuzzy-inside", shortcode: ":bufo-all-warm-and-fuzzy-inside:", tags: ["core", "happy"], imageUrl: bufoImageUrl("bufo-all-warm-and-fuzzy-inside") },
  { id: "bufo+1", shortcode: ":bufo+1:", tags: ["core", "approve", "happy"], imageUrl: bufoImageUrl("bufo+1") },
  { id: "bufo-approve", shortcode: ":bufo-approve:", tags: ["core", "approve"], imageUrl: bufoImageUrl("bufo-approve") },
  { id: "bufo-ack", shortcode: ":bufo-ack:", tags: ["core", "approve"], imageUrl: bufoImageUrl("bufo-ack") },
  { id: "bufo-amaze", shortcode: ":bufo-amaze:", tags: ["core", "happy"], imageUrl: bufoImageUrl("bufo-amaze") },
  { id: "bufo-alarma", shortcode: ":bufo-alarma:", tags: ["core", "panic", "animated"], imageUrl: bufoImageUrl("bufo-alarma") },
  { id: "bufo-cry", shortcode: ":bufo-cry:", tags: ["sad"], imageUrl: bufoImageUrl("bufo-cry") },
  { id: "bufo-laugh", shortcode: ":bufo-laugh:", tags: ["laugh", "happy"], imageUrl: bufoImageUrl("bufo-laugh") },
];

const host = vi.hoisted(() => ({
  listCalls: [] as string[],
  packCalls: 0,
  defaultPack: "bufo" as ReactionPackId,
  bufoEntries: null as BufoPackEntry[] | null,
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
      if (method === "reaction_packs") {
        host.packCalls += 1;
        return {
          defaultPack: host.defaultPack,
          packs: [
            { id: "bufo", label: "Bufos", entries: structuredClone(host.bufoEntries ?? SAMPLE_BUFOS) },
            { id: "emoji", label: "Emojis" },
          ],
        };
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
  MessageReactionsRealtimeBridge,
  RECENT_BUFOS_STORAGE_KEY,
  resetThreadReactionsCache,
} = await import("./badges-ui");
const { registerReactionsApp } = await import("./app");
const { RECENT_EMOJIS_STORAGE_KEY } = await import("./emoji-catalog");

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
  host.packCalls = 0;
  host.defaultPack = "bufo";
  host.bufoEntries = null;
  host.toggleCalls = [];
  host.reactionsByThread = {};
  host.toggleHandler = null;
  host.realtimeListeners.clear();
  localStorage.clear();
  resetThreadReactionsCache();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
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

  it("refetches once via a single app-wide realtime bridge when an event arrives for the thread", async () => {
    host.reactionsByThread.thr_rt = {};
    await render(
      <div>
        <MessageReactionsRealtimeBridge />
        <MessageReactionBar
          message={{ id: "m1", threadId: "thr_rt", createdAt: 1, turnId: null, role: "user", initiator: "user" }}
        />
        <MessageReactionBar
          message={{ id: "m2", threadId: "thr_rt", createdAt: 2, turnId: "t1", role: "assistant" }}
        />
        <MessageReactionAction
          message={{ id: "m1", threadId: "thr_rt", createdAt: 1, turnId: null, role: "user", initiator: "user" }}
        />
        <MessageReactionAction
          message={{ id: "m2", threadId: "thr_rt", createdAt: 2, turnId: "t1", role: "assistant" }}
        />
      </div>,
    );
    await settle();
    expect(host.listCalls).toEqual(["thr_rt"]);

    // Exactly 1 realtime listener for the entire app, regardless of message count
    const listeners = host.realtimeListeners.get(MESSAGE_REACTIONS_CHANNEL);
    expect(listeners?.size).toBe(1);

    // Events for unmounted threads are ignored
    await act(async () => {
      for (const listener of listeners!) {
        listener({ threadId: "thr_other", messageId: "m9" });
      }
    });
    await settle(40);
    expect(host.listCalls).toEqual(["thr_rt"]);

    host.reactionsByThread.thr_rt = {
      m1: [{ emoji: "✅", count: 1, actors: ["bot_main"], userReacted: false }],
    };
    await act(async () => {
      for (const listener of listeners!) {
        listener({ threadId: "thr_rt", messageId: "m1" });
      }
    });
    await settle(40);

    // Coalesced across mounted bars -> exactly 1 extra refetch
    expect(host.listCalls).toEqual(["thr_rt", "thr_rt"]);
    expect(container.querySelector('[data-studio-reaction-pill="✅"]')).not.toBeNull();
  });

  it("defers popover and reaction subscription in MessageReactionAction until clicked, then unmounts on close", async () => {
    host.reactionsByThread.thr_lazy = {};
    const messages = Array.from({ length: 10 }, (_, index) => ({
      id: `m${index + 1}`,
      threadId: "thr_lazy",
      createdAt: index + 1,
      turnId: "t1",
      role: "assistant" as const,
    }));

    await render(
      <div>
        {messages.map((message) => (
          <MessageReactionAction key={message.id} message={message as never} />
        ))}
      </div>,
    );
    await settle();

    // Mounting 10 unopened actions makes 0 RPC calls and 0 realtime subscriptions
    expect(host.listCalls).toEqual([]);
    expect(host.realtimeListeners.get(MESSAGE_REACTIONS_CHANNEL)?.size ?? 0).toBe(0);

    const buttons = container.querySelectorAll<HTMLButtonElement>("[data-studio-reaction-action]");
    expect(buttons).toHaveLength(10);
    expect(buttons[0]!.getAttribute("title")).toBe("Add reaction");
    expect(buttons[0]!.getAttribute("aria-label")).toBe("Add reaction");
    expect(document.body.querySelector('[role="group"][aria-label="Quick reactions"]')).toBeNull();

    // Clicking opens the picker and subscribes on demand
    await act(async () => {
      buttons[0]!.click();
    });
    await settle();
    expect(document.body.querySelector('[role="group"][aria-label="Quick reactions"]')).not.toBeNull();
    expect(host.listCalls).toEqual(["thr_lazy"]);

    // Clicking the trigger again closes and unmounts the popover
    const activeTrigger = container.querySelector<HTMLButtonElement>("[data-studio-reaction-action]")!;
    await act(async () => {
      activeTrigger.click();
    });
    await settle();
    expect(document.body.querySelector('[role="group"][aria-label="Quick reactions"]')).toBeNull();
  });

  it("restores focus to the plain trigger button on Escape and emoji selection, but not on outside pointer dismiss", async () => {
    host.reactionsByThread.thr_focus = {
      m1: [{ emoji: "👍", count: 1, actors: ["bot_main"], userReacted: false }],
    };
    host.toggleHandler = async ({ messageId, emoji }) => ({
      messageId,
      added: true,
      reactions: [
        { emoji: "👍", count: 1, actors: ["bot_main"], userReacted: false },
        { emoji, count: 1, actors: ["user"], userReacted: true },
      ],
    });

    await render(
      <div>
        <button type="button" data-outside-target="">
          Outside
        </button>
        <MessageReactionBar
          message={{ id: "m1", threadId: "thr_focus", createdAt: 1, turnId: "t1", role: "assistant" }}
        />
        <MessageReactionAction
          message={{ id: "m1", threadId: "thr_focus", createdAt: 1, turnId: "t1", role: "assistant" }}
        />
      </div>,
    );
    await settle();

    // Reacted message hides hover [data-studio-reaction-action] and uses [data-studio-reaction-bar-add]
    expect(container.querySelector("[data-studio-reaction-action]")).toBeNull();
    const actionBtn = container.querySelector<HTMLButtonElement>("[data-studio-reaction-bar-add]")!;
    await act(async () => {
      actionBtn.click();
    });
    await settle();
    expect(document.body.querySelector('[role="group"][aria-label="Quick reactions"]')).not.toBeNull();

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await settle();
    expect(document.body.querySelector('[role="group"][aria-label="Quick reactions"]')).toBeNull();
    expect(document.activeElement).toBe(container.querySelector("[data-studio-reaction-bar-add]"));

    // 2. Picking a reaction restores focus to [data-studio-reaction-bar-add]
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-studio-reaction-bar-add]")!.click();
    });
    await settle();
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[aria-label="React with bufo-approve"]')!.click();
    });
    await settle();
    expect(document.activeElement).toBe(container.querySelector("[data-studio-reaction-bar-add]"));

    // 3. Outside pointer click does NOT steal focus back
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-studio-reaction-bar-add]")!.click();
    });
    await settle();
    const outsideBtn = container.querySelector<HTMLButtonElement>("[data-outside-target]")!;
    await act(async () => {
      outsideBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      outsideBtn.focus();
      outsideBtn.click();
    });
    await settle();
    expect(document.body.querySelector('[role="group"][aria-label="Quick reactions"]')).toBeNull();
    expect(document.activeElement).toBe(outsideBtn);
  });

  it("renders SmilePlus as a local SVG icon instead of falling back to experimental_Icon", async () => {
    await render(
      <MessageReactionAction
        message={{ id: "m1", threadId: "thr_icon", createdAt: 1, turnId: "t1", role: "assistant" }}
      />,
    );
    await settle();

    const trigger = container.querySelector<HTMLButtonElement>("[data-studio-reaction-action]")!;
    const svg = trigger.querySelector('svg[data-icon-name="SmilePlus"]');
    expect(svg).not.toBeNull();
    expect(trigger.querySelector("[data-icon]")).toBeNull();
  });

  it("registers message reaction pills above (always visible) and add trigger in actionRow, with bigger pills and scoped style cleanup", async () => {
    const metadataSlots: Array<{ id: string; placement?: string }> = [];
    const contentScripts: Array<{ id: string; mount: (ctx: { signal: AbortSignal }) => (() => void) | void }> = [];
    const fakeApp = {
      slots: {
        messageAction: vi.fn(),
        messageDirective: vi.fn(),
        experimental_appOverlay: vi.fn(),
        experimental_messageMetadata: vi.fn((reg: { id: string; placement?: string }) => {
          metadataSlots.push(reg);
        }),
      },
      contentScripts: {
        register: vi.fn((reg: { id: string; mount: (ctx: { signal: AbortSignal }) => (() => void) | void }) => {
          contentScripts.push(reg);
        }),
      },
    };

    registerReactionsApp(fakeApp as never);
    expect(metadataSlots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "message-reactions", placement: "below" }),
        expect.objectContaining({ id: "message-reactions-add", placement: "actionRow" }),
      ]),
    );
    expect(contentScripts.find((script) => script.id === "message-reactions-bar-style")).toBeUndefined();

    // Older hosts record the slot id before validating placement, so fallback uses a distinct id
    const seenIds = new Set<string>();
    const legacySlots: Array<{ id: string; placement?: string }> = [];
    const legacyApp = {
      slots: {
        messageAction: vi.fn(),
        messageDirective: vi.fn(),
        experimental_appOverlay: vi.fn(),
        experimental_messageMetadata: vi.fn((reg: { id: string; placement?: string }) => {
          if (seenIds.has(reg.id)) throw new Error(`duplicate id "${reg.id}"`);
          seenIds.add(reg.id);
          if (reg.placement === "below") throw new Error('unsupported placement "below"');
          legacySlots.push(reg);
        }),
      },
      contentScripts: { register: vi.fn() },
    };
    registerReactionsApp(legacyApp as never);
    expect(legacySlots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "message-reactions-fallback", placement: "actionRow" }),
        expect.objectContaining({ id: "message-reactions-add", placement: "actionRow" }),
      ]),
    );

    // Empty message renders null (no [data-studio-reaction-bar] in DOM)
    host.reactionsByThread.thr_noplus = {
      m1: [
        { emoji: "👍", count: 2, actors: ["bot_main", "user"], userReacted: true },
        { emoji: ":bufo-approve:", count: 1, actors: ["user"], userReacted: true },
      ],
    };
    await render(
      <div>
        <MessageReactionBar
          message={{ id: "m0", threadId: "thr_noplus", createdAt: 0, turnId: "t0", role: "assistant" }}
        />
        <MessageReactionBar
          message={{ id: "m1", threadId: "thr_noplus", createdAt: 1, turnId: "t1", role: "assistant" }}
        />
      </div>,
    );
    await settle();

    const bars = container.querySelectorAll("[data-studio-reaction-bar]");
    expect(bars).toHaveLength(1);

    const emojiPill = container.querySelector<HTMLButtonElement>('[data-studio-reaction-pill="👍"]')!;
    expect(emojiPill).not.toBeNull();
    expect(emojiPill.className).toContain("h-7");
    expect(emojiPill.className).toContain("px-2");
    expect(emojiPill.className).toContain("gap-1.5");
    expect(emojiPill.className).toContain("rounded-full");
    const emojiGlyph = emojiPill.querySelector("span[aria-hidden='true']")!;
    expect(emojiGlyph.className).toContain("text-base");
    const countSpan = emojiPill.querySelector("span.tabular-nums")!;
    expect(countSpan.className).toContain("text-xs");
    expect(countSpan.textContent).toBe("2");

    const bufoPill = container.querySelector<HTMLButtonElement>('[data-studio-reaction-pill=":bufo-approve:"]')!;
    expect(bufoPill).not.toBeNull();
    const bufoImg = bufoPill.querySelector("img")!;
    expect(bufoImg).not.toBeNull();
    expect(bufoImg.className).toContain("h-[22px]");
    expect(bufoImg.className).toContain("w-[22px]");
    expect(container.querySelector("[data-studio-reaction-add]")).toBeNull();
  });

  it("supports searchable emoji filtering, category tabs, recent persistence, and raw emoji Enter fallback", async () => {
    host.defaultPack = "emoji";
    host.reactionsByThread.thr_picker = {};
    host.toggleHandler = async ({ messageId, emoji }) => ({
      messageId,
      added: true,
      reactions: [{ emoji, count: 1, actors: ["user"], userReacted: true }],
    });

    const setInputValue = (input: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };

    await render(
      <div>
        <MessageReactionBar
          message={{ id: "m1", threadId: "thr_picker", createdAt: 1, turnId: "t1", role: "assistant" }}
        />
        <MessageReactionAction
          message={{ id: "m1", threadId: "thr_picker", createdAt: 1, turnId: "t1", role: "assistant" }}
        />
      </div>,
    );
    await settle();

    // Open picker -> search input auto-focused
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-studio-reaction-action]")!.click();
    });
    await settle();

    const searchInput = document.body.querySelector<HTMLInputElement>("[data-studio-emoji-search]")!;
    expect(searchInput).not.toBeNull();
    expect(document.activeElement).toBe(searchInput);

    // Switch category tab to "objects" -> rocket appears in grid
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-studio-emoji-tab="objects"]')!.click();
    });
    expect(document.body.querySelector('[data-studio-emoji-option="🚀"]')).not.toBeNull();

    // Filter by keyword "fire" -> 🔥 appears, unrelated smileys filtered out
    await act(async () => {
      setInputValue(searchInput, "fire");
    });
    expect(document.body.querySelector('[data-studio-emoji-option="🔥"]')).not.toBeNull();
    expect(document.body.querySelector('[data-studio-emoji-option="😀"]')).toBeNull();

    // Clicking 🔥 toggles immediately, closes picker, and stores in localStorage recents
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-studio-emoji-option="🔥"]')!.click();
    });
    await settle();
    expect(host.toggleCalls).toEqual([{ threadId: "thr_picker", messageId: "m1", emoji: "🔥" }]);
    expect(document.body.querySelector("[data-studio-emoji-search]")).toBeNull();
    expect(JSON.parse(localStorage.getItem(RECENT_EMOJIS_STORAGE_KEY) ?? "[]")).toEqual(["🔥"]);

    // Reopen picker via reaction bar's add button -> 🔥 now appears in the top quick-react row alongside the 6 defaults
    expect(container.querySelector("[data-studio-reaction-action]")).toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-studio-reaction-bar-add]")!.click();
    });
    await settle();
    const quickRow = document.body.querySelector('[role="group"][aria-label="Quick reactions"]')!;
    expect(quickRow.querySelector('button[aria-label="React with 🔥"]')).not.toBeNull();

    // Type a raw Unicode emoji not in the catalog ("🦖") -> shows fallback button and Enter reacts
    const searchInput2 = document.body.querySelector<HTMLInputElement>("[data-studio-emoji-search]")!;
    await act(async () => {
      setInputValue(searchInput2, "🦖");
    });
    expect(document.body.querySelector("[data-studio-emoji-custom]")?.textContent).toContain("🦖");

    await act(async () => {
      searchInput2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await settle();
    expect(host.toggleCalls).toEqual([
      { threadId: "thr_picker", messageId: "m1", emoji: "🔥" },
      { threadId: "thr_picker", messageId: "m1", emoji: "🦖" },
    ]);
    expect(document.body.querySelector("[data-studio-emoji-search]")).toBeNull();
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

    // Open picker from action trigger -> defaults to Bufos pack
    const trigger = container.querySelector<HTMLButtonElement>("[data-studio-reaction-action]")!;
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger.click();
    });
    await settle();

    // Switch to Emojis pack without closing popover
    const emojiTab = document.body.querySelector<HTMLButtonElement>('[data-studio-reaction-pack="emoji"]')!;
    expect(emojiTab).not.toBeNull();
    await act(async () => {
      emojiTab.click();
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

  it("defaults to Bufos pack, switches packs, searches by tag/name, toggles :bufo-approve:, and renders Bufo img pills", async () => {
    host.reactionsByThread.thr_bufo = {};
    host.toggleHandler = async ({ messageId, emoji }) => ({
      messageId,
      added: true,
      reactions: [{ emoji, count: 1, actors: ["user"], userReacted: true }],
    });

    const setInputValue = (input: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };

    await render(
      <div>
        <MessageReactionBar
          message={{ id: "m1", threadId: "thr_bufo", createdAt: 1, turnId: "t1", role: "assistant" }}
        />
        <MessageReactionAction
          message={{ id: "m1", threadId: "thr_bufo", createdAt: 1, turnId: "t1", role: "assistant" }}
        />
      </div>,
    );
    await settle();

    // Open picker -> defaults to Bufos pack
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-studio-reaction-action]")!.click();
    });
    await settle();

    const bufoTab = document.body.querySelector<HTMLButtonElement>('[data-studio-reaction-pack="bufo"]')!;
    const emojiTab = document.body.querySelector<HTMLButtonElement>('[data-studio-reaction-pack="emoji"]')!;
    expect(bufoTab.getAttribute("aria-selected")).toBe("true");
    expect(emojiTab.getAttribute("aria-selected")).toBe("false");
    expect(document.body.querySelector("[data-studio-bufo-grid]")).not.toBeNull();

    // Quick-react row shows 6 core Bufos
    const quickBufos = document.body.querySelectorAll("[data-studio-quick-bufo]");
    expect(quickBufos).toHaveLength(6);

    // Switch to Emojis pack without closing popover, then back to Bufos
    await act(async () => {
      emojiTab.click();
    });
    expect(emojiTab.getAttribute("aria-selected")).toBe("true");
    expect(document.body.querySelector("[data-studio-emoji-grid]")).not.toBeNull();

    await act(async () => {
      bufoTab.click();
    });
    expect(bufoTab.getAttribute("aria-selected")).toBe("true");
    expect(document.body.querySelector("[data-studio-bufo-grid]")).not.toBeNull();

    // Filter by tag pill ("sad") -> shows bufo-cry, hides bufo-approve
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-studio-bufo-tag="sad"]')!.click();
    });
    expect(document.body.querySelector('[data-studio-bufo-option=":bufo-cry:"]')).not.toBeNull();
    expect(document.body.querySelector('[data-studio-bufo-option=":bufo-approve:"]')).toBeNull();

    // Search Bufos by tag ("panic") -> shows bufo-alarma
    const searchInput = document.body.querySelector<HTMLInputElement>("[data-studio-emoji-search]")!;
    expect(searchInput.placeholder).toBe("Search bufos…");
    await act(async () => {
      setInputValue(searchInput, "panic");
    });
    expect(document.body.querySelector('[data-studio-bufo-option=":bufo-alarma:"]')).not.toBeNull();
    expect(document.body.querySelector('[data-studio-bufo-option=":bufo-cry:"]')).toBeNull();

    // Search Bufos by name ("approve") -> click :bufo-approve:
    await act(async () => {
      setInputValue(searchInput, "approve");
    });
    const approveBtn = document.body.querySelector<HTMLButtonElement>('[data-studio-bufo-option=":bufo-approve:"]')!;
    expect(approveBtn).not.toBeNull();
    await act(async () => {
      approveBtn.click();
    });
    await settle();

    expect(host.toggleCalls).toEqual([{ threadId: "thr_bufo", messageId: "m1", emoji: ":bufo-approve:" }]);
    expect(JSON.parse(localStorage.getItem(RECENT_BUFOS_STORAGE_KEY) ?? "[]")).toEqual([":bufo-approve:"]);

    // Reaction pill renders <img> for :bufo-approve:
    const pill = container.querySelector<HTMLButtonElement>('[data-studio-reaction-pill=":bufo-approve:"]')!;
    expect(pill).not.toBeNull();
    const img = pill.querySelector("img")!;
    expect(img).not.toBeNull();
    expect(img.getAttribute("src")).toBe(bufoImageUrl("bufo-approve"));
    expect(img.getAttribute("alt")).toBe(":bufo-approve:");
    expect(img.getAttribute("title")).toBe("bufo-approve");

    // Image error falls back gracefully to shortcode text
    await act(async () => {
      img.dispatchEvent(new Event("error"));
    });
    expect(pill.querySelector("img")).toBeNull();
    expect(pill.textContent).toContain(":bufo-approve:");
  });

  it("serializes rapid concurrent clicks on the same message without clobbering state", async () => {
    host.reactionsByThread.thr_rapid = {
      m1: [{ emoji: "🐸", count: 1, actors: ["bot_main"], userReacted: false }],
    };

    const resolvers: Array<() => void> = [];
    let callIndex = 0;
    host.toggleHandler = ({ messageId, emoji }) => {
      const idx = ++callIndex;
      return new Promise((resolve) => {
        resolvers.push(() => {
          if (idx === 1) {
            resolve({
              messageId,
              added: true,
              reactions: [{ emoji, count: 2, actors: ["bot_main", "user"], userReacted: true }],
            });
          } else {
            resolve({
              messageId,
              added: false,
              reactions: [{ emoji, count: 1, actors: ["bot_main"], userReacted: false }],
            });
          }
        });
      });
    };

    await render(
      <MessageReactionBar
        message={{ id: "m1", threadId: "thr_rapid", createdAt: 1, turnId: null, role: "user", initiator: "user" }}
      />,
    );
    await settle();

    const pill = container.querySelector<HTMLButtonElement>('[data-studio-reaction-pill="🐸"]')!;
    // Rapid double-click: add then immediately remove while first RPC is still pending
    await act(async () => {
      pill.click();
      pill.click();
    });

    // Only the first RPC should be in flight; second is queued behind it
    expect(host.toggleCalls).toHaveLength(1);
    expect(pill.textContent).toBe("🐸");
    expect(pill.getAttribute("aria-pressed")).toBe("false");

    // Resolve first RPC -> should NOT clobber the second click's optimistic state
    await act(async () => {
      resolvers[0]!();
    });
    expect(host.toggleCalls).toHaveLength(2);
    expect(pill.textContent).toBe("🐸");
    expect(pill.getAttribute("aria-pressed")).toBe("false");

    // Resolve second RPC -> settles cleanly to server's final state
    await act(async () => {
      resolvers[1]!();
    });
    expect(pill.textContent).toBe("🐸");
    expect(pill.getAttribute("aria-pressed")).toBe("false");
  });

  it("reconciles from server on toggle RPC failure without restoring stale state", async () => {
    host.reactionsByThread.thr_err = {
      m1: [{ emoji: "🐸", count: 1, actors: ["bot_main"], userReacted: false }],
    };
    host.toggleHandler = async () => {
      throw new Error("network down");
    };

    await render(
      <MessageReactionBar
        message={{ id: "m1", threadId: "thr_err", createdAt: 1, turnId: null, role: "user", initiator: "user" }}
      />,
    );
    await settle();
    expect(host.listCalls).toEqual(["thr_err"]);

    const pill = container.querySelector<HTMLButtonElement>('[data-studio-reaction-pill="🐸"]')!;
    await act(async () => {
      pill.click();
    });
    await settle();

    // Error triggers a forced refresh from server, rolling back to authoritative state
    expect(host.listCalls).toEqual(["thr_err", "thr_err"]);
    expect(pill.textContent).toBe("🐸");
    expect(pill.getAttribute("aria-pressed")).toBe("false");
  });

  it("retains unmounted threads in the LRU cache and invalidates them on realtime updates", async () => {
    host.reactionsByThread.thr_cached = {
      m1: [{ emoji: "👍", count: 1, actors: ["user"], userReacted: true }],
    };

    await render(
      <div>
        <MessageReactionsRealtimeBridge />
        <MessageReactionBar
          message={{ id: "m1", threadId: "thr_cached", createdAt: 1, turnId: null, role: "assistant" }}
        />
      </div>,
    );
    await settle();
    expect(host.listCalls).toEqual(["thr_cached"]);

    // Unmount thread subscribers while keeping the realtime bridge -> cache entry stays warm
    await render(<MessageReactionsRealtimeBridge />);

    // Remounting an untouched thread reuses the cache without another RPC
    await render(
      <div>
        <MessageReactionsRealtimeBridge />
        <MessageReactionBar
          message={{ id: "m1", threadId: "thr_cached", createdAt: 1, turnId: null, role: "assistant" }}
        />
      </div>,
    );
    await settle();
    expect(host.listCalls).toEqual(["thr_cached"]);

    // Unmount again and deliver a realtime update for the unmounted thread -> cache entry is invalidated
    await render(<MessageReactionsRealtimeBridge />);
    host.reactionsByThread.thr_cached = {
      m1: [{ emoji: "🎉", count: 1, actors: ["bot_main"], userReacted: false }],
    };
    const listeners = host.realtimeListeners.get(MESSAGE_REACTIONS_CHANNEL);
    expect(listeners?.size).toBeGreaterThan(0);
    await act(async () => {
      for (const listener of listeners!) listener({ threadId: "thr_cached" });
    });
    await settle();
    expect(host.listCalls).toEqual(["thr_cached"]);

    // Remounting now fetches fresh data because the unmounted entry was invalidated
    await render(
      <div>
        <MessageReactionsRealtimeBridge />
        <MessageReactionBar
          message={{ id: "m1", threadId: "thr_cached", createdAt: 1, turnId: null, role: "assistant" }}
        />
      </div>,
    );
    await settle();
    expect(host.listCalls).toEqual(["thr_cached", "thr_cached"]);
    expect(container.querySelector('[data-studio-reaction-pill="🎉"]')).not.toBeNull();
  });
});
