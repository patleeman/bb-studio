// @vitest-environment happy-dom
import type { PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  rpcCall: vi.fn().mockResolvedValue({}),
  replace: vi.fn(),
  focus: vi.fn(),
}));

vi.mock("../client", () => ({ useExploreRpc: () => ({ call: state.rpcCall }) }));
vi.mock("../../kit/composer", () => ({
  composerFor: () => ({ replace: state.replace, focus: state.focus }),
}));
vi.mock("../../ui/conversations/ReadOnlyComposer", () => ({
  useReadOnly: () => null,
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../../kit/ui/index", () => ({
  Icon: ({ name }: { name: string }) => <i data-icon={name} />,
  cn: (...parts: unknown[]) => parts.filter(Boolean).join(" "),
}));

import { NextDirective, resetNextShownCache } from "./next";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  resetNextShownCache();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  state.rpcCall.mockClear();
  state.replace.mockClear();
  state.focus.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("NextDirective", () => {
  it("renders Summary, Result, numbered Reply/Ask for, and actionable By the way items with 1-9 keyboard shortcuts", () => {
    act(() => {
      const props = {
        attributes: {
          summary: "Fix promo set filters in Binder.tsx",
          result: "Added filterPromoSlot() for all 9 filters; pushed 82f28bb",
          reply: "👍 Ship it",
          do: "📄 Write it up",
          btw: "🔎 Focus first on ingesting open design systems -> Inspect ; Spin off thread|🐛 Retry loop has no backoff",
        },
        message: { id: "msg_1", threadId: "thr_1", role: "assistant" },
      } as unknown as PluginMessageDirectiveProps;
      root.render(<NextDirective {...props} />);
    });

    expect(container.querySelector('[data-testid="next-summary"]')?.textContent).toBe("Fix promo set filters in Binder.tsx");
    expect(container.querySelector('[data-testid="next-result"]')?.textContent).toBe("Added filterPromoSlot() for all 9 filters; pushed 82f28bb");
    expect(container.textContent).toContain("Focus first on ingesting open design systems");

    const buttons = Array.from(container.querySelectorAll("button"));
    const inspectBtn = buttons.find((button) => button.textContent?.includes("Inspect"));
    expect(inspectBtn).toBeTruthy();

    act(() => {
      inspectBtn!.click();
    });

    expect(state.replace).toHaveBeenCalledTimes(1);
    const updater = state.replace.mock.calls[0][0] as (c: { text: string; mentions: unknown[] }) => { text: string; mentions: unknown[] };
    expect(updater({ text: "", mentions: [] }).text).toBe("Inspect: Focus first on ingesting open design systems");
    expect(state.focus).toHaveBeenCalledTimes(1);
    expect(state.rpcCall).toHaveBeenCalledWith("explore.nextClicked", {
      threadId: "thr_1",
      messageId: "msg_1",
      kind: "more",
      emoji: "🔎",
      label: "Focus first on ingesting open design systems",
    });

    const fixBtn = buttons.find((button) => button.textContent?.includes("Fix it"));
    expect(fixBtn).toBeTruthy();
    act(() => {
      fixBtn!.click();
    });
    expect(state.rpcCall).toHaveBeenCalledWith("explore.nextClicked", {
      threadId: "thr_1",
      messageId: "msg_1",
      kind: "fix",
      emoji: "🐛",
      label: "Retry loop has no backoff",
    });

    // Single-key "1" triggers the first numbered action (Reply: Ship it) when unfocused.
    state.replace.mockClear();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true }));
    });
    expect(state.replace).toHaveBeenCalledTimes(1);
    const keyUpdater = state.replace.mock.calls[0][0] as (c: { text: string; mentions: unknown[] }) => { text: string; mentions: unknown[] };
    expect(keyUpdater({ text: "", mentions: [] }).text).toBe("👍 Ship it");
  });

  it("defers explore.nextShown by 500ms, only reports the active (newest) card, cancels on unmount, and deduplicates remounts", () => {
    vi.useFakeTimers();
    try {
      const older = {
        attributes: { reply: "👍 Older" },
        message: { id: "msg_older", threadId: "thr_dedup", role: "assistant" },
      } as unknown as PluginMessageDirectiveProps;
      const newest = {
        attributes: { reply: "👍 Looks good", do: "🔎 Check logs" },
        message: { id: "msg_dedup", threadId: "thr_dedup", role: "assistant" },
      } as unknown as PluginMessageDirectiveProps;

      // Mounting two cards in the same thread does NOT fire immediately.
      act(() => root.render(<><NextDirective {...older} /><NextDirective {...newest} /></>));
      expect(state.rpcCall.mock.calls.filter(([method]) => method === "explore.nextShown")).toHaveLength(0);

      // Unmounting before 500ms cancels the deferred analytics RPC completely.
      act(() => { vi.advanceTimersByTime(250); });
      act(() => root.render(null));
      act(() => { vi.advanceTimersByTime(500); });
      expect(state.rpcCall.mock.calls.filter(([method]) => method === "explore.nextShown")).toHaveLength(0);

      // Re-mounting both cards and staying 500ms fires ONLY ONE RPC for the newest (active) card.
      act(() => root.render(<><NextDirective {...older} /><NextDirective {...newest} /></>));
      act(() => { vi.advanceTimersByTime(500); });
      const shownCalls = state.rpcCall.mock.calls.filter(([method]) => method === "explore.nextShown");
      expect(shownCalls).toHaveLength(1);
      expect((shownCalls[0]![1] as { messageId: string }).messageId).toBe("msg_dedup");

      // Unmount and remount (e.g. thread switch A -> B -> A) must not re-fire nextShown.
      act(() => root.render(null));
      act(() => root.render(<NextDirective {...newest} />));
      act(() => { vi.advanceTimersByTime(500); });
      expect(state.rpcCall.mock.calls.filter(([method]) => method === "explore.nextShown")).toHaveLength(1);

      // A different newest message still reports once after 500ms.
      const other = { ...newest, message: { id: "msg_dedup_2", threadId: "thr_dedup", role: "assistant" } } as unknown as PluginMessageDirectiveProps;
      act(() => root.render(<NextDirective {...other} />));
      act(() => { vi.advanceTimersByTime(500); });
      expect(state.rpcCall.mock.calls.filter(([method]) => method === "explore.nextShown")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

type DraftUpdater = (current: { text: string; mentions: unknown[] }) => { text: string; mentions: unknown[] };

/** The draft text the most recent `composer.replace` call would produce from an empty draft. */
function lastDraftedText(): string {
  const updater = state.replace.mock.calls.at(-1)?.[0] as DraftUpdater;
  return updater({ text: "", mentions: [] }).text;
}

describe("NextDirective briefing card", () => {
  it("renders the summary above a bulleted tldr list, with the first bullet tagged as the result", () => {
    act(() => {
      const props = {
        attributes: {
          summary: "Fix promo set filters in Binder.tsx",
          tldr: "Added filterPromoSlot() for all 9 filters|Covers every promo slot kind|Pushed 82f28bb",
          reply: "👍 Ship it",
        },
        message: { id: "msg_brief", threadId: "thr_brief", role: "assistant" },
      } as unknown as PluginMessageDirectiveProps;
      root.render(<NextDirective {...props} />);
    });

    expect(container.querySelector('[data-testid="next-summary"]')?.textContent).toBe("Fix promo set filters in Binder.tsx");

    const tldr = container.querySelector('[data-testid="next-tldr"]');
    expect(tldr?.tagName).toBe("UL");
    expect(Array.from(tldr?.querySelectorAll("li") ?? []).map((li) => li.textContent?.trim())).toEqual([
      "Added filterPromoSlot() for all 9 filters",
      "Covers every promo slot kind",
      "Pushed 82f28bb",
    ]);

    // The first bullet carries the result identity; later bullets do not.
    expect(tldr?.querySelector('[data-testid="next-result"]')?.textContent?.trim()).toBe("Added filterPromoSlot() for all 9 filters");
    expect(container.querySelectorAll('[data-testid="next-result"]')).toHaveLength(1);
  });

  it("lays out Continue, Expand / Cut, and By the way as ordered groups holding the right chips", () => {
    act(() => {
      const props = {
        attributes: {
          reply: "👍 Ship it",
          do: "📄 Write it up",
          btw: "🔎 Focus first on ingesting open design systems -> Inspect ; Spin off thread",
        },
        message: { id: "msg_sections", threadId: "thr_sections", role: "assistant" },
      } as unknown as PluginMessageDirectiveProps;
      root.render(<NextDirective {...props} />);
    });

    const groups = Array.from(container.querySelectorAll('[role="group"]'));
    expect(groups.map((group) => group.getAttribute("aria-label"))).toEqual(["Continue", "Expand / Cut", "By the way"]);

    const buttonIn = (group: Element | undefined, text: string): HTMLElement | undefined =>
      Array.from(group?.querySelectorAll("button") ?? []).find((button) => button.textContent?.includes(text));

    // Reply chips live in Continue, do chips in Expand / Cut, btw note actions in By the way.
    expect(buttonIn(groups[0], "Ship it")).toBeTruthy();
    expect(buttonIn(groups[1], "Write it up")).toBeTruthy();
    expect(buttonIn(groups[2], "Inspect")).toBeTruthy();
    expect(buttonIn(groups[2], "Spin off thread")).toBeTruthy();
    // …and nowhere else.
    expect(buttonIn(groups[0], "Write it up")).toBeUndefined();
    expect(buttonIn(groups[1], "Inspect")).toBeUndefined();
  });

  it("numbers actions 1-9 across all three sections and ignores digits past the last action", () => {
    act(() => {
      const props = {
        attributes: {
          reply: "👍 Ship it|❓ Why",
          do: "📄 Write it up",
          btw: "🔎 Focus first on ingesting open design systems -> Inspect ; Spin off thread",
        },
        message: { id: "msg_keys", threadId: "thr_keys", role: "assistant" },
      } as unknown as PluginMessageDirectiveProps;
      root.render(<NextDirective {...props} />);
    });

    // Badges count up in render order: replies, then do, then btw actions.
    const badges = Array.from(container.querySelectorAll("kbd")).map((kbd) => kbd.textContent);
    expect(badges).toEqual(["1", "2", "3", "4", "5"]);

    const expected: Array<[string, string]> = [
      ["1", "👍 Ship it"],
      ["2", "❓ Why"],
      ["3", "📄 Write it up"],
      ["4", "Inspect: Focus first on ingesting open design systems"],
      ["5", "Spin off thread: Focus first on ingesting open design systems"],
    ];
    for (const [digit, draft] of expected) {
      state.replace.mockClear();
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: digit, bubbles: true }));
      });
      expect(state.replace).toHaveBeenCalledTimes(1);
      expect(lastDraftedText()).toBe(draft);
    }

    // A digit past the last action is a no-op: no draft, and the event is not consumed.
    state.replace.mockClear();
    const past = new KeyboardEvent("keydown", { key: "6", bubbles: true, cancelable: true });
    act(() => {
      window.dispatchEvent(past);
    });
    expect(state.replace).not.toHaveBeenCalled();
    expect(past.defaultPrevented).toBe(false);
  });
});
