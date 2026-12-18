// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ ui: { whiteboard: vi.fn(), saveWhiteboard: vi.fn() }, realtime: new Map<string, (payload: unknown) => void>(), active: true }));
vi.mock("./context", () => ({ usePagesUi: () => state.ui }));
vi.mock("@get-bb/plugin-sdk/app", () => ({ useRealtime: (channel: string, handler: (payload: unknown) => void) => { state.realtime.set(channel, handler); } }));
vi.mock("../../kit/app/retained", () => ({ useRetainedActive: () => state.active }));
vi.mock("../../kit/ui/index", () => ({ Icon: () => null, cn: (...values: unknown[]) => values.filter(Boolean).join(" ") }));

import { Whiteboard } from "./whiteboard";

const view = { id: "drawing_1", name: "Sketch", updatedAt: 1, viewBox: null, markup: "" };
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  state.active = true;
  state.ui.whiteboard.mockReset().mockResolvedValue(view);
  state.ui.saveWhiteboard.mockReset()
    .mockRejectedValueOnce(new Error("Disk full"))
    .mockResolvedValue(view);
  Object.defineProperty(SVGElement.prototype, "setPointerCapture", { configurable: true, value: vi.fn() });
  Object.defineProperty(SVGElement.prototype, "getScreenCTM", { configurable: true, value: () => ({ inverse: () => ({}) }) });
  vi.stubGlobal("DOMPoint", class {
    constructor(public x: number, public y: number) {}
    matrixTransform() { return this; }
  });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function button(label: string): HTMLButtonElement {
  const found = [...host.querySelectorAll<HTMLButtonElement>("button")].find((each) => each.textContent?.includes(label));
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

function pointer(type: string, values: Record<string, number>) {
  const event = new Event(type, { bubbles: true });
  for (const [key, value] of Object.entries(values)) Object.defineProperty(event, key, { value, configurable: true });
  return event;
}

it("keeps a failed stroke visible and retries the same stroke id", async () => {
  act(() => root.render(<Whiteboard id="drawing_1" onOpen={() => {}} />));
  await act(async () => { await Promise.resolve(); });
  act(() => button("Sketch").click());
  const svg = host.querySelector<SVGSVGElement>("svg[data-whiteboard]")!;
  act(() => svg.dispatchEvent(pointer("pointerdown", { button: 0, pointerId: 1, clientX: 10, clientY: 10, buttons: 1 })));
  act(() => svg.dispatchEvent(pointer("pointermove", { pointerId: 1, clientX: 20, clientY: 20, buttons: 1 })));
  act(() => svg.dispatchEvent(new Event("pointerup", { bubbles: true })));
  await act(async () => { await vi.advanceTimersByTimeAsync(400); await Promise.resolve(); });

  expect(state.ui.saveWhiteboard).toHaveBeenCalledOnce();
  expect(host.textContent).toContain("Changes weren’t saved.");
  expect(host.querySelectorAll("svg polyline")).toHaveLength(1);
  const failed = state.ui.saveWhiteboard.mock.calls[0]![0] as { add: { id: string }[] };
  expect(failed.add[0]!.id).toMatch(/^pg_/);

  await act(async () => { button("Retry save").click(); await Promise.resolve(); await Promise.resolve(); });
  expect(state.ui.saveWhiteboard).toHaveBeenCalledTimes(2);
  expect(state.ui.saveWhiteboard.mock.calls[1]![0]).toEqual(state.ui.saveWhiteboard.mock.calls[0]![0]);
  expect(host.querySelector("svg polyline")).toBeNull();
  expect(host.textContent).not.toContain("Retry save");
});

it("reloads live when this whiteboard is saved elsewhere, and only this one", async () => {
  act(() => root.render(<Whiteboard id="drawing_1" onOpen={() => {}} />));
  await act(async () => { await Promise.resolve(); });
  expect(state.ui.whiteboard).toHaveBeenCalledTimes(1);
  const push = state.realtime.get("excalidraw")!;
  await act(async () => { push({ type: "drawing:updated", drawingId: "drawing_2", updatedAt: 2 }); await Promise.resolve(); });
  expect(state.ui.whiteboard).toHaveBeenCalledTimes(1);
  await act(async () => { push({ type: "drawing:updated", drawingId: "drawing_1", updatedAt: 2 }); await Promise.resolve(); });
  expect(state.ui.whiteboard).toHaveBeenCalledTimes(2);
});

it("updates the active polyline imperatively on pointermove without replacing SVG markup", async () => {
  state.ui.whiteboard.mockResolvedValue({ ...view, markup: '<g data-id="el_1"><rect width="10" height="10" /></g>' });
  act(() => root.render(<Whiteboard id="drawing_1" onOpen={() => {}} />));
  await act(async () => { await Promise.resolve(); });
  act(() => button("Sketch").click());
  const svg = host.querySelector<SVGSVGElement>("svg[data-whiteboard]")!;
  const innerRect = svg.querySelector("rect")!;

  act(() => svg.dispatchEvent(pointer("pointerdown", { button: 0, pointerId: 1, clientX: 10, clientY: 10, buttons: 1 })));
  const active = svg.querySelector("polyline")!;
  expect(active.getAttribute("points")).toBe("10,10 10.01,10");

  act(() => svg.dispatchEvent(pointer("pointermove", { pointerId: 1, clientX: 20, clientY: 25, buttons: 1 })));
  act(() => svg.dispatchEvent(pointer("pointermove", { pointerId: 1, clientX: 30, clientY: 40, buttons: 1 })));
  expect(active.getAttribute("points")).toBe("10,10 20,25 30,40");
  expect(svg.querySelector("rect")).toBe(innerRect);

  act(() => svg.dispatchEvent(new Event("pointerup", { bubbles: true })));
  await act(async () => { await vi.advanceTimersByTimeAsync(400); await Promise.resolve(); });
  const saved = state.ui.saveWhiteboard.mock.calls[0]![0] as { add: { points: [number, number][] }[] };
  expect(saved.add[0]!.points).toEqual([[10, 10], [20, 25], [30, 40]]);
});

it("pauses background polling while the panel is parked", async () => {
  act(() => root.render(<Whiteboard id="drawing_1" onOpen={() => {}} />));
  await act(async () => { await Promise.resolve(); });
  expect(state.ui.whiteboard).toHaveBeenCalledTimes(1);

  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); await Promise.resolve(); });
  expect(state.ui.whiteboard).toHaveBeenCalledTimes(2);

  state.active = false;
  act(() => root.render(<Whiteboard id="drawing_1" onOpen={() => {}} />));
  await act(async () => { await vi.advanceTimersByTimeAsync(45_000); await Promise.resolve(); });
  expect(state.ui.whiteboard).toHaveBeenCalledTimes(2);

  state.active = true;
  act(() => root.render(<Whiteboard id="drawing_1" onOpen={() => {}} />));
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); await Promise.resolve(); });
  expect(state.ui.whiteboard).toHaveBeenCalledTimes(3);
});
