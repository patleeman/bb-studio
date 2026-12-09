// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivityLogEvent } from "../contract";

const state = vi.hoisted(() => ({
  events: [] as ActivityLogEvent[],
  areas: [] as { id: string; name: string }[],
  error: null as string | null,
  liveCalls: [] as [string, unknown][],
  open: vi.fn(async (_link: string, _options: unknown) => ({ via: "workbench" })),
  openAppPath: vi.fn(),
}));

vi.mock("../../kit/app/index", () => ({ openAppPath: state.openAppPath }));
vi.mock("../../kit/ui/icon", () => ({ Icon: ({ name }: { name: string }) => <i data-icon={name} /> }));
vi.mock("../../links/open", () => ({ useOpenLink: () => state.open }));
vi.mock("../../ui/live", () => ({
  useLive: (method: string, input?: unknown) => {
    state.liveCalls.push([method, input]);
    return {
      data: state.error ? null : { areas: state.areas, events: state.events },
      error: state.error,
      loading: false,
      refresh: () => {},
    };
  },
}));

const { ActivityLog } = await import("./ActivityLog");

const NOW = Date.UTC(2026, 11, 9, 15, 30);

let root: Root, container: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  state.liveCalls = [];
  state.error = null;
  state.open.mockClear();
  state.openAppPath.mockClear();
  state.areas = [
    { id: "systems", name: "Systems" },
    { id: "area_studio", name: "BB Studio" },
  ];
  state.events = [
    {
      id: "ev_1",
      at: NOW - 60_000,
      type: "SHIP",
      areaId: "area_studio",
      areaName: "BB Studio",
      threadId: "thr_studio",
      threadTitle: "BB Studio",
      messageSeq: 58,
      summary: "Shipped Areas Dashboard",
      bullets: ["Added top tabs", "Wired areas.dashboard RPC"],
      meta: { branch: "bb/areas", machine: "homelab" },
    },
    {
      id: "ev_2",
      at: NOW - 120_000,
      type: "ROUT",
      areaId: "systems",
      areaName: "Systems",
      threadId: null,
      threadTitle: "router",
      messageSeq: null,
      summary: "primary → agy/neon (headroom ok)",
      bullets: ["Role: primary"],
      meta: { role: "primary" },
    },
  ];
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

const render = (node: ReactNode) => act(() => root.render(node));
const $ = <T extends Element = HTMLElement>(selector: string) => container.querySelector<T>(selector);
const click = async (element: Element | null) => {
  await act(async () => { (element as HTMLElement).click(); });
};
const type = (element: HTMLInputElement, value: string) => act(() => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!;
  setter.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
});

describe("ActivityLog", () => {
  it("reads areas from areas.activityLog without calling areas.dashboard, and debounces search", async () => {
    render(<ActivityLog />);
    expect(state.liveCalls.every(([method]) => method === "areas.activityLog")).toBe(true);
    expect($("[data-testid=log-row-ev_1]")).not.toBeNull();
    expect($("[data-testid=log-row-ev_2]")).not.toBeNull();

    await click($("[data-testid=log-area-chip-area_studio]"));
    expect(state.liveCalls.at(-1)).toEqual(["areas.activityLog", { area: "area_studio", limit: 150 }]);

    const search = $<HTMLInputElement>("[data-testid=log-search-input]")!;
    type(search, "Shipped");
    // Client-side filter is immediate; RPC query waits for 200ms debounce.
    expect($("[data-testid=log-row-ev_1]")).not.toBeNull();
    expect($("[data-testid=log-row-ev_2]")).toBeNull();
    expect(state.liveCalls.at(-1)).toEqual(["areas.activityLog", { area: "area_studio", limit: 150 }]);

    await act(async () => { vi.advanceTimersByTime(200); });
    expect(state.liveCalls.at(-1)).toEqual(["areas.activityLog", { area: "area_studio", query: "Shipped", limit: 150 }]);
  });

  it("expands a row on click and jumps to transcript via openAppPath when messageSeq is set", async () => {
    render(<ActivityLog />);
    expect($("[data-testid=log-row-detail-ev_1]")).toBeNull();
    await click($("[data-testid=log-row-toggle-ev_1]"));
    const detail = $("[data-testid=log-row-detail-ev_1]")!;
    expect(detail).not.toBeNull();
    expect(detail.textContent).toContain("Added top tabs");
    expect(detail.textContent).toContain("branch:");

    await click($("[data-testid=log-jump-ev_1]"));
    expect(state.openAppPath).toHaveBeenCalledWith("/threads/thr_studio#msg=58");
  });

  it("surfaces live.error as an alert instead of empty state", () => {
    state.error = "Activity log failed";
    render(<ActivityLog />);
    expect($("[data-testid=log-error]")?.textContent).toBe("Activity log failed");
    expect($("[data-testid=log-empty]")).toBeNull();
  });
});
