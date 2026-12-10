// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TimelineRow } from "@bb/server-contract";
import { useThreadReasoningOverrides } from "./timeline-reasoning-expansion.fork";
import {
  TIMELINE_TRANSITION_HOLD_MS,
  useRetainedTimelineRows,
} from "./timeline-transition.fork";

function makeRows(id: string): TimelineRow[] {
  return [{ id } as unknown as TimelineRow];
}

describe("useRetainedTimelineRows", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("holds outgoing rows during a brief switch and expires to skeleton after the hold window", () => {
    vi.useFakeTimers();
    const rowsA = makeRows("row_a");
    const rowsB = makeRows("row_b");

    const { result, rerender } = renderHook(
      (props: {
        hasCustomLoading: boolean;
        isPending: boolean;
        rows: TimelineRow[];
        threadId: string;
      }) => useRetainedTimelineRows(props),
      {
        initialProps: {
          hasCustomLoading: false,
          isPending: false,
          rows: rowsA,
          threadId: "thr_a",
        },
      },
    );

    expect(result.current.showRetained).toBe(false);

    rerender({
      hasCustomLoading: false,
      isPending: true,
      rows: [],
      threadId: "thr_b",
    });
    expect(result.current.showRetained).toBe(true);
    expect(result.current.didHoldExpire).toBe(false);
    expect(result.current.retainedRows).toBe(rowsA);
    expect(result.current.retainedThreadId).toBe("thr_a");

    act(() => {
      vi.advanceTimersByTime(TIMELINE_TRANSITION_HOLD_MS);
    });
    expect(result.current.showRetained).toBe(false);
    expect(result.current.didHoldExpire).toBe(true);

    rerender({
      hasCustomLoading: false,
      isPending: false,
      rows: rowsB,
      threadId: "thr_b",
    });
    expect(result.current.showRetained).toBe(false);
    expect(result.current.didHoldExpire).toBe(false);
  });

  it("does not hold rows when custom loadingContent is provided", () => {
    const rowsA = makeRows("row_a");
    const { result, rerender } = renderHook(
      (props: {
        hasCustomLoading: boolean;
        isPending: boolean;
        rows: TimelineRow[];
        threadId: string;
      }) => useRetainedTimelineRows(props),
      {
        initialProps: {
          hasCustomLoading: false,
          isPending: false,
          rows: rowsA,
          threadId: "thr_a",
        },
      },
    );

    rerender({
      hasCustomLoading: true,
      isPending: true,
      rows: [],
      threadId: "thr_b",
    });
    expect(result.current.showRetained).toBe(false);
  });

  it("does not flash stale rows from A when switching A -> B (expired) -> C", () => {
    vi.useFakeTimers();
    const rowsA = makeRows("row_a");
    const { result, rerender } = renderHook(
      (props: {
        hasCustomLoading: boolean;
        isPending: boolean;
        rows: TimelineRow[];
        threadId: string;
      }) => useRetainedTimelineRows(props),
      {
        initialProps: {
          hasCustomLoading: false,
          isPending: false,
          rows: rowsA,
          threadId: "thr_a",
        },
      },
    );

    rerender({
      hasCustomLoading: false,
      isPending: true,
      rows: [],
      threadId: "thr_b",
    });
    act(() => {
      vi.advanceTimersByTime(TIMELINE_TRANSITION_HOLD_MS);
    });
    expect(result.current.showRetained).toBe(false);

    rerender({
      hasCustomLoading: false,
      isPending: true,
      rows: [],
      threadId: "thr_c",
    });
    expect(result.current.showRetained).toBe(false);
    expect(result.current.retainedRows).toEqual([]);
  });
});

describe("useThreadReasoningOverrides", () => {
  it("returns the same map for the same threadId and resets when threadId changes", () => {
    const { result, rerender } = renderHook(
      ({ threadId }: { threadId?: string }) =>
        useThreadReasoningOverrides(threadId),
      { initialProps: { threadId: "thr_a" } },
    );

    const firstMap = result.current;
    firstMap.set("r1", true);

    rerender({ threadId: "thr_a" });
    expect(result.current).toBe(firstMap);
    expect(result.current.get("r1")).toBe(true);

    rerender({ threadId: "thr_b" });
    expect(result.current).not.toBe(firstMap);
    expect(result.current.size).toBe(0);
  });
});
