// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { installFakeFlowLayout, setFakeHeight } from "@/test/fake-flow-layout";
import { ScrollPositionKeeper } from "./scroll-position-keeper";

const VIEWPORT_HEIGHT = 500;

let restoreLayout: (() => void) | null = null;

afterEach(() => {
  restoreLayout?.();
  restoreLayout = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function createTimeline() {
  const scrollElement = document.createElement("div");
  const content = document.createElement("div");
  const list = document.createElement("div");
  list.setAttribute("data-timeline-row-list", "top-level");
  const items = document.createElement("div");
  items.setAttribute("data-timeline-items", "");
  list.append(items);
  content.append(list);
  const floorElement = document.createElement("div");
  const scrollContent = document.createElement("div");
  scrollContent.append(floorElement, content);
  scrollElement.append(scrollContent);
  document.body.append(scrollElement);

  const layout = installFakeFlowLayout({
    scrollElement,
    viewportHeight: VIEWPORT_HEIGHT,
  });
  restoreLayout = layout.restore;

  const setRows = (count: number, height = 200) => {
    const nodes: HTMLElement[] = [];
    for (let index = 0; index < count; index += 1) {
      const row = document.createElement("div");
      row.setAttribute("data-timeline-row-id", `row-${index}`);
      setFakeHeight(row, height);
      nodes.push(row);
    }
    items.replaceChildren(...nodes);
  };
  setRows(10);

  const keeper = new ScrollPositionKeeper({
    bottomThresholdPx: 4,
    deferWritesWhileScrolling: false,
    getContentElement: () => content,
    getFloorElement: () => floorElement,
    getFooterElement: () => null,
    getScrollElement: () => scrollElement,
    getTopLevelRows: () =>
      items.querySelectorAll<HTMLElement>(":scope > [data-timeline-row-id]"),
    initiallyAttached: true,
  });
  const disconnect = keeper.connect(scrollElement);
  const previousRestore = restoreLayout;
  restoreLayout = () => {
    disconnect();
    previousRestore?.();
  };

  return { content, disconnect, floorElement, keeper, layout, setRows };
}

describe("ScrollPositionKeeper fork coalescing", () => {
  it("coalesces a burst of content mutations into a single requestAnimationFrame remeasure", async () => {
    vi.useFakeTimers({
      toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"],
    });
    const timeline = createTimeline();
    const remeasure = vi.spyOn(timeline.keeper, "remeasure");

    for (let count = 11; count <= 15; count += 1) {
      timeline.setRows(count);
      await Promise.resolve();
    }

    expect(remeasure).not.toHaveBeenCalled();

    vi.advanceTimersToNextFrame();

    expect(remeasure).toHaveBeenCalledTimes(1);
    expect(timeline.layout.scrollTop).toBe(timeline.layout.maxScrollTop());
    expect(timeline.keeper.isAttached()).toBe(true);
  });

  it("cancels a pending mutation frame when ResizeObserver delivers first", async () => {
    vi.useFakeTimers({
      toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"],
    });
    const timeline = createTimeline();
    const remeasure = vi.spyOn(timeline.keeper, "remeasure");

    timeline.setRows(12);
    await Promise.resolve();
    expect(remeasure).not.toHaveBeenCalled();

    timeline.layout.flushResizeObservers();
    expect(remeasure).toHaveBeenCalledTimes(1);

    vi.advanceTimersToNextFrame();
    expect(remeasure).toHaveBeenCalledTimes(1);
  });

  it("cancels a pending mutation frame on disconnect", async () => {
    vi.useFakeTimers({
      toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"],
    });
    const timeline = createTimeline();
    const remeasure = vi.spyOn(timeline.keeper, "remeasure");

    timeline.setRows(12);
    await Promise.resolve();
    timeline.disconnect();

    vi.advanceTimersToNextFrame();
    expect(remeasure).not.toHaveBeenCalled();
  });

  it("skips floor style writes when the floor height changes by less than 1px", () => {
    const timeline = createTimeline();
    const heightSetter = vi.spyOn(timeline.floorElement.style, "height", "set");
    const marginSetter = vi.spyOn(
      timeline.floorElement.style,
      "marginBottom",
      "set",
    );

    timeline.keeper.remeasure();

    expect(heightSetter).not.toHaveBeenCalled();
    expect(marginSetter).not.toHaveBeenCalled();
  });
});
