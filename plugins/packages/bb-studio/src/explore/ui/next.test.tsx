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

  it("deduplicates explore.nextShown across unmount and remount for the same card", () => {
    const props = {
      attributes: { reply: "👍 Looks good", do: "🔎 Check logs" },
      message: { id: "msg_dedup", threadId: "thr_dedup", role: "assistant" },
    } as unknown as PluginMessageDirectiveProps;

    act(() => root.render(<NextDirective {...props} />));
    expect(state.rpcCall.mock.calls.filter(([method]) => method === "explore.nextShown")).toHaveLength(1);

    // Unmount and remount (e.g. thread switch A -> B -> A) must not re-fire nextShown.
    act(() => root.render(null));
    act(() => root.render(<NextDirective {...props} />));
    expect(state.rpcCall.mock.calls.filter(([method]) => method === "explore.nextShown")).toHaveLength(1);

    // A different message still reports once.
    const other = { ...props, message: { id: "msg_dedup_2", threadId: "thr_dedup", role: "assistant" } } as unknown as PluginMessageDirectiveProps;
    act(() => root.render(<NextDirective {...other} />));
    expect(state.rpcCall.mock.calls.filter(([method]) => method === "explore.nextShown")).toHaveLength(2);
  });
});
