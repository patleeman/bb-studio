// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadResponse } from "@bb/server-contract";
import {
  THREAD_TRANSITION_HOLD_MS,
  useTransitionalThread,
} from "./transitionalThread.fork";

function makeThread(id: string, projectId = "proj_1"): ThreadResponse {
  return { id, projectId } as unknown as ThreadResponse;
}

describe("useTransitionalThread", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns undefined immediately on cold first load with no prior thread", () => {
    const { result } = renderHook(() =>
      useTransitionalThread({
        isLoading: true,
        thread: undefined,
        threadId: "thr_a",
      }),
    );

    expect(result.current.displayThread).toBeUndefined();
    expect(result.current.isTransitioning).toBe(false);
  });

  it("retains the outgoing thread during a brief switch and yields to skeleton after the hold window", () => {
    vi.useFakeTimers();
    const threadA = makeThread("thr_a", "proj_a");
    const threadB = makeThread("thr_b", "proj_b");

    const { result, rerender } = renderHook(
      (props: {
        isLoading: boolean;
        thread: ThreadResponse | undefined;
        threadId: string;
      }) => useTransitionalThread(props),
      {
        initialProps: {
          isLoading: false,
          thread: threadA as ThreadResponse | undefined,
          threadId: "thr_a",
        },
      },
    );

    expect(result.current.displayThread).toBe(threadA);
    expect(result.current.isTransitioning).toBe(false);

    rerender({ isLoading: true, thread: undefined, threadId: "thr_b" });
    expect(result.current.displayThread).toBe(threadA);
    expect(result.current.isTransitioning).toBe(true);

    act(() => {
      vi.advanceTimersByTime(THREAD_TRANSITION_HOLD_MS);
    });
    expect(result.current.displayThread).toBeUndefined();
    expect(result.current.isTransitioning).toBe(false);

    rerender({ isLoading: false, thread: threadB, threadId: "thr_b" });
    expect(result.current.displayThread).toBe(threadB);
    expect(result.current.isTransitioning).toBe(false);
  });

  it("stops transitioning immediately when the target thread resolves before the timeout", () => {
    vi.useFakeTimers();
    const threadA = makeThread("thr_a");
    const threadB = makeThread("thr_b");

    const { result, rerender } = renderHook(
      (props: {
        isLoading: boolean;
        thread: ThreadResponse | undefined;
        threadId: string;
      }) => useTransitionalThread(props),
      {
        initialProps: {
          isLoading: false,
          thread: threadA as ThreadResponse | undefined,
          threadId: "thr_a",
        },
      },
    );

    rerender({ isLoading: true, thread: undefined, threadId: "thr_b" });
    expect(result.current.displayThread).toBe(threadA);
    expect(result.current.isTransitioning).toBe(true);

    act(() => {
      vi.advanceTimersByTime(50);
    });
    rerender({ isLoading: false, thread: threadB, threadId: "thr_b" });
    expect(result.current.displayThread).toBe(threadB);
    expect(result.current.isTransitioning).toBe(false);
  });

  it("does not flash stale thread A when switching A -> B (expired) -> C", () => {
    vi.useFakeTimers();
    const threadA = makeThread("thr_a");

    const { result, rerender } = renderHook(
      (props: {
        isLoading: boolean;
        thread: ThreadResponse | undefined;
        threadId: string;
      }) => useTransitionalThread(props),
      {
        initialProps: {
          isLoading: false,
          thread: threadA as ThreadResponse | undefined,
          threadId: "thr_a",
        },
      },
    );

    rerender({ isLoading: true, thread: undefined, threadId: "thr_b" });
    act(() => {
      vi.advanceTimersByTime(THREAD_TRANSITION_HOLD_MS);
    });
    expect(result.current.displayThread).toBeUndefined();

    rerender({ isLoading: true, thread: undefined, threadId: "thr_c" });
    expect(result.current.displayThread).toBeUndefined();
    expect(result.current.isTransitioning).toBe(false);
  });
});
