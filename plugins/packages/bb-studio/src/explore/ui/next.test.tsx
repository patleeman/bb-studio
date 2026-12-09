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
  it("renders By the way items as clickable buttons that draft into the composer", () => {
    act(() => {
      const props = {
        attributes: {
          reply: "👍 Ship it",
          do: "📄 Write it up",
          btw: "🔎 Focus first on ingesting open design systems|🐛 Retry loop has no backoff",
        },
        message: { id: "msg_1", threadId: "thr_1", role: "assistant" },
      } as unknown as PluginMessageDirectiveProps;
      root.render(<NextDirective {...props} />);
    });

    const buttons = Array.from(container.querySelectorAll("button"));
    const btwButton = buttons.find((button) => button.textContent?.includes("Focus first on ingesting open design systems"));
    expect(btwButton).toBeTruthy();

    act(() => {
      btwButton!.click();
    });

    expect(state.replace).toHaveBeenCalledTimes(1);
    const updater = state.replace.mock.calls[0][0] as (c: { text: string; mentions: unknown[] }) => { text: string; mentions: unknown[] };
    expect(updater({ text: "", mentions: [] }).text).toBe("🔎 Focus first on ingesting open design systems");
    expect(state.focus).toHaveBeenCalledTimes(1);
    expect(state.rpcCall).toHaveBeenCalledWith("explore.nextClicked", {
      threadId: "thr_1",
      messageId: "msg_1",
      kind: "more",
      emoji: "🔎",
      label: "Focus first on ingesting open design systems",
    });

    const bugButton = buttons.find((button) => button.textContent?.includes("Retry loop has no backoff"));
    expect(bugButton).toBeTruthy();
    act(() => {
      bugButton!.click();
    });
    expect(state.rpcCall).toHaveBeenCalledWith("explore.nextClicked", {
      threadId: "thr_1",
      messageId: "msg_1",
      kind: "fix",
      emoji: "🐛",
      label: "Retry loop has no backoff",
    });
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
