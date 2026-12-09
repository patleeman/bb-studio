// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivityLogEvent } from "../contract";

const state = vi.hoisted(() => ({
  events: [] as ActivityLogEvent[],
  areas: [] as { id: string; name: string }[],
  liveCalls: [] as [string, unknown][],
  open: vi.fn(async (_link: string, _options: unknown) => ({ via: "workbench" })),
}));

vi.mock("../../kit/ui/icon", () => ({ Icon: ({ name }: { name: string }) => <i data-icon={name} /> }));
vi.mock("../../links/open", () => ({ useOpenLink: () => state.open }));
vi.mock("../../ui/live", () => ({
  useLive: (method: string, input?: unknown) => {
    state.liveCalls.push([method, input]);
    if (method === "areas.dashboard") {
      return { data: { areas: state.areas, generalFeed: [], updatedAt: 0 }, error: null, loading: false, refresh: () => {} };
    }
    return { data: { events: state.events }, error: null, loading: false, refresh: () => {} };
  },
}));

const { ActivityLog } = await import("./ActivityLog");

const NOW = Date.UTC(2026, 11, 9, 15, 30);

let root: Root, container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  state.liveCalls = [];
  state.open.mockClear();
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
  it("filters by Area chip and search text", async () => {
    render(<ActivityLog />);
    expect($("[data-testid=log-row-ev_1]")).not.toBeNull();
    expect($("[data-testid=log-row-ev_2]")).not.toBeNull();

    await click($("[data-testid=log-area-chip-area_studio]"));
    expect(state.liveCalls.at(-2)).toEqual(["areas.activityLog", { area: "area_studio", limit: 150 }]);

    const search = $<HTMLInputElement>("[data-testid=log-search-input]")!;
    type(search, "Shipped");
    const lastLogCall = [...state.liveCalls].reverse().find(([m]) => m === "areas.activityLog");
    expect(lastLogCall).toEqual(["areas.activityLog", { area: "area_studio", query: "Shipped", limit: 150 }]);
  });

  it("expands a row on click and jumps to transcript in Workbench", async () => {
    render(<ActivityLog />);
    expect($("[data-testid=log-row-detail-ev_1]")).toBeNull();
    await click($("[data-testid=log-row-toggle-ev_1]"));
    const detail = $("[data-testid=log-row-detail-ev_1]")!;
    expect(detail).not.toBeNull();
    expect(detail.textContent).toContain("Added top tabs");
    expect(detail.textContent).toContain("branch:");

    await click($("[data-testid=log-jump-ev_1]"));
    expect(state.open).toHaveBeenCalledWith("/threads/thr_studio#msg=58", {
      source: "botPage",
      title: "BB Studio",
    });
  });
});
