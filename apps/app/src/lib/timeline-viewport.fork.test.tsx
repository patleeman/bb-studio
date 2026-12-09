// @vitest-environment jsdom

import { act, cleanup, render } from "@testing-library/react";
import { useEffect, useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BottomAnchorContext,
  type BottomAnchorContextValue,
} from "@/components/ui/bottom-anchored-scroll-body";
import { createInertScrollPositionKeeper } from "@/test/scroll-position-keeper";
import {
  TIMELINE_VIEWPORT_SETTLE_MS,
  TimelineViewportProvider,
  useTimelinePaneThreadId,
  useTimelineViewport,
} from "./timeline-viewport";
import { TimelineViewportScrollSource } from "./timeline-viewport-scroll-source";

function rect(top: number, bottom: number): DOMRect {
  return {
    top,
    bottom,
    height: bottom - top,
    left: 0,
    right: 100,
    width: 100,
    x: 0,
    y: top,
    toJSON: () => ({}),
  };
}

function createScrollElement(
  rows: readonly { id: string; top: number; bottom: number }[],
): HTMLElement {
  const scrollElement = document.createElement("div");
  Object.defineProperty(scrollElement, "clientHeight", { value: 100 });
  Object.defineProperty(scrollElement, "scrollHeight", { value: 1_000 });
  scrollElement.scrollTop = 900;
  scrollElement.getBoundingClientRect = () => rect(0, 100);
  for (const row of rows) {
    const element = document.createElement("div");
    element.dataset.timelineRowId = row.id;
    element.getBoundingClientRect = () => rect(row.top, row.bottom);
    scrollElement.appendChild(element);
  }
  document.body.appendChild(scrollElement);
  return scrollElement;
}

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("TimelineViewportProvider thread switch reset", () => {
  it("resets viewport state when threadId changes without unmounting children", () => {
    vi.useFakeTimers();
    const scrollElement = createScrollElement([
      { id: "msg-a1", top: 10, bottom: 30 },
    ]);
    const bottomAnchor: BottomAnchorContextValue = {
      positionKeeper: createInertScrollPositionKeeper(),
      holdContentPosition: vi.fn(),
      getScrollElement: () => scrollElement,
      isAtBottom: true,
      scrollElementIntoView: vi.fn(),
      scrollToBottom: vi.fn(),
    };

    const childMounts = vi.fn();
    const childUnmounts = vi.fn();
    const snapshots: Array<{
      threadId: string | null;
      visibleMessageIds: readonly string[];
      atLatest: boolean;
    }> = [];

    function ObserverChild() {
      const threadId = useTimelinePaneThreadId();
      const viewport = useTimelineViewport();
      const mountedRef = useRef(false);
      useEffect(() => {
        if (!mountedRef.current) {
          mountedRef.current = true;
          childMounts();
        }
        return () => {
          childUnmounts();
        };
      }, []);
      snapshots.push({
        threadId,
        visibleMessageIds: viewport?.visibleMessageIds ?? [],
        atLatest: viewport?.atLatest ?? false,
      });
      return null;
    }

    const { rerender } = render(
      <TimelineViewportProvider
        messageIds={new Set(["msg-a1"])}
        threadId="thr_a"
      >
        <BottomAnchorContext.Provider value={bottomAnchor}>
          <TimelineViewportScrollSource />
          <ObserverChild />
        </BottomAnchorContext.Provider>
      </TimelineViewportProvider>,
    );

    act(() => {
      vi.advanceTimersByTime(TIMELINE_VIEWPORT_SETTLE_MS);
    });

    expect(childMounts).toHaveBeenCalledTimes(1);
    expect(childUnmounts).toHaveBeenCalledTimes(0);
    expect(snapshots.at(-1)).toEqual({
      threadId: "thr_a",
      visibleMessageIds: ["msg-a1"],
      atLatest: true,
    });

    scrollElement.replaceChildren();
    const rowB = document.createElement("div");
    rowB.dataset.timelineRowId = "msg-b1";
    rowB.getBoundingClientRect = () => rect(20, 40);
    scrollElement.appendChild(rowB);
    scrollElement.scrollTop = 400;

    snapshots.length = 0;
    rerender(
      <TimelineViewportProvider
        messageIds={new Set(["msg-b1"])}
        threadId="thr_b"
      >
        <BottomAnchorContext.Provider value={bottomAnchor}>
          <TimelineViewportScrollSource />
          <ObserverChild />
        </BottomAnchorContext.Provider>
      </TimelineViewportProvider>,
    );

    expect(childMounts).toHaveBeenCalledTimes(1);
    expect(childUnmounts).toHaveBeenCalledTimes(0);
    expect(snapshots[0]).toEqual({
      threadId: "thr_b",
      visibleMessageIds: [],
      atLatest: false,
    });

    act(() => {
      vi.advanceTimersByTime(TIMELINE_VIEWPORT_SETTLE_MS);
    });

    expect(snapshots.at(-1)).toEqual({
      threadId: "thr_b",
      visibleMessageIds: ["msg-b1"],
      atLatest: false,
    });
  });
});
