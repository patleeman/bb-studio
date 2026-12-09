// @vitest-environment jsdom

import { act, cleanup, render } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { useEffect, useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { threadTimelineScrollAnchorAtomFamily } from "@/lib/thread-timeline-scroll-anchor";
import {
  BottomAnchoredScrollBody,
  useBottomAnchoredScroll,
  type BottomAnchorContextValue,
} from "./bottom-anchored-scroll-body";

function rect(top: number, height: number): DOMRect {
  return {
    top,
    bottom: top + height,
    height,
    left: 0,
    right: 400,
    width: 400,
    x: 0,
    y: top,
    toJSON: () => ({}),
  };
}

function configureScrollGeometry(
  scrollArea: HTMLElement,
  {
    clientHeight,
    scrollHeight,
    rows,
  }: {
    clientHeight: number;
    scrollHeight: number;
    rows: readonly { id: string; docTop: number; height: number }[];
  },
): void {
  Object.defineProperty(scrollArea, "clientHeight", {
    configurable: true,
    value: clientHeight,
  });
  Object.defineProperty(scrollArea, "scrollHeight", {
    configurable: true,
    value: scrollHeight,
  });
  Object.defineProperty(scrollArea, "clientWidth", {
    configurable: true,
    value: 400,
  });
  scrollArea.getBoundingClientRect = () => rect(0, clientHeight);
  for (const row of rows) {
    const el = scrollArea.querySelector<HTMLElement>(
      `[data-timeline-row-id="${row.id}"]`,
    );
    if (el !== null) {
      el.getBoundingClientRect = () =>
        rect(row.docTop - scrollArea.scrollTop, row.height);
    }
  }
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("BottomAnchoredScrollBody thread switch reset", () => {
  it("swaps ScrollPositionKeeper and resets isAtBottom on scrollAnchorThreadId change without unmounting footer or children", () => {
    const store = createStore();
    const childMounts = vi.fn();
    const childUnmounts = vi.fn();
    const footerMounts = vi.fn();
    const footerUnmounts = vi.fn();
    const contexts: Array<BottomAnchorContextValue | null> = [];

    function BodyProbe() {
      const ctx = useBottomAnchoredScroll();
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
      contexts.push(ctx);
      return <div data-timeline-row-id="row-1">hello</div>;
    }

    function FooterProbe() {
      const mountedRef = useRef(false);
      useEffect(() => {
        if (!mountedRef.current) {
          mountedRef.current = true;
          footerMounts();
        }
        return () => {
          footerUnmounts();
        };
      }, []);
      return <div>composer</div>;
    }

    const { rerender } = render(
      <Provider store={store}>
        <BottomAnchoredScrollBody
          maxWidthClassName="max-w-[760px]"
          scrollAnchorThreadId="thr_a"
          footer={<FooterProbe />}
        >
          <BodyProbe />
        </BottomAnchoredScrollBody>
      </Provider>,
    );

    const firstCtx = contexts.at(-1);
    expect(firstCtx).not.toBeNull();
    expect(firstCtx?.isAtBottom).toBe(true);
    expect(childMounts).toHaveBeenCalledTimes(1);
    expect(footerMounts).toHaveBeenCalledTimes(1);

    act(() => {
      rerender(
        <Provider store={store}>
          <BottomAnchoredScrollBody
            maxWidthClassName="max-w-[760px]"
            scrollAnchorThreadId="thr_b"
            footer={<FooterProbe />}
          >
            <BodyProbe />
          </BottomAnchoredScrollBody>
        </Provider>,
      );
    });

    const secondCtx = contexts.at(-1);
    expect(secondCtx).not.toBeNull();
    expect(secondCtx?.positionKeeper).not.toBe(firstCtx?.positionKeeper);
    expect(secondCtx?.positionKeeper.hasUserScrolled()).toBe(false);
    expect(secondCtx?.isAtBottom).toBe(true);
    expect(childMounts).toHaveBeenCalledTimes(1);
    expect(childUnmounts).toHaveBeenCalledTimes(0);
    expect(footerMounts).toHaveBeenCalledTimes(1);
    expect(footerUnmounts).toHaveBeenCalledTimes(0);
  });

  it("preserves outgoing thread saved scroll anchor when switching threads with different or empty rows", () => {
    vi.useFakeTimers();
    const store = createStore();
    const rowsA = [
      { id: "row-a1", docTop: 0, height: 300 },
      { id: "row-a2", docTop: 300, height: 300 },
      { id: "row-a3", docTop: 600, height: 400 },
    ];

    const { container, rerender } = render(
      <Provider store={store}>
        <BottomAnchoredScrollBody
          maxWidthClassName="max-w-[760px]"
          scrollAnchorThreadId="thr_a"
          footer={<div>composer</div>}
        >
          <div data-timeline-row-list="top-level">
            {rowsA.map((row) => (
              <div key={row.id} data-timeline-row-id={row.id}>
                {row.id}
              </div>
            ))}
          </div>
        </BottomAnchoredScrollBody>
      </Provider>,
    );

    const scrollArea = container.querySelector<HTMLElement>(
      "[data-page-scroll-viewport]",
    );
    expect(scrollArea).not.toBeNull();
    if (scrollArea === null) return;

    configureScrollGeometry(scrollArea, {
      clientHeight: 200,
      scrollHeight: 1_000,
      rows: rowsA,
    });

    act(() => {
      scrollArea.scrollTop = 800;
      scrollArea.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(200);
    });

    act(() => {
      scrollArea.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
      scrollArea.scrollTop = 320;
      scrollArea.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(200);
    });

    const savedBeforeSwitch = store.get(
      threadTimelineScrollAnchorAtomFamily("thr_a"),
    );
    expect(savedBeforeSwitch).not.toBeNull();
    expect(savedBeforeSwitch?.atBottom).toBe(false);
    expect(savedBeforeSwitch?.rowId).toBe("row-a2");

    configureScrollGeometry(scrollArea, {
      clientHeight: 200,
      scrollHeight: 200,
      rows: [],
    });

    act(() => {
      rerender(
        <Provider store={store}>
          <BottomAnchoredScrollBody
            maxWidthClassName="max-w-[760px]"
            scrollAnchorThreadId="thr_b"
            footer={<div>composer</div>}
          >
            <div data-timeline-row-list="top-level" />
          </BottomAnchoredScrollBody>
        </Provider>,
      );
    });

    const savedAfterSwitch = store.get(
      threadTimelineScrollAnchorAtomFamily("thr_a"),
    );
    expect(savedAfterSwitch).toEqual(savedBeforeSwitch);
    expect(savedAfterSwitch?.atBottom).toBe(false);
    expect(savedAfterSwitch?.rowId).toBe("row-a2");
  });
});
