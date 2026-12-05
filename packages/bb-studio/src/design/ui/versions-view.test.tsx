// @vitest-environment happy-dom
// A screen's versions: the version button on its frame opens them over the
// canvas, to compare any two with a slider or side by side and to restore one.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DesignView } from "../shared";

const versions = [
  { version: 3, createdAt: 3, by: "user", note: "Restored version 1", viewport: "desktop", url: "/v3" },
  { version: 2, createdAt: 2, by: "agent", note: "", viewport: "desktop", url: "/v2" },
  { version: 1, createdAt: 1, by: "agent", note: "", viewport: "desktop", url: "/v1" },
];
const { call } = vi.hoisted(() => ({ call: vi.fn(async (_method: string, _input?: unknown): Promise<unknown> => ({ ok: true }) ) }));
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({ ...(await importOriginal<object>()), useRpc: () => ({ call }), useBbNavigate: () => ({ toThread: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));
vi.mock("../../kit/app/index", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../kit/app/index")>()), Icon: () => null }));
vi.mock("../../kit/ui/index", async (importOriginal) => ({ ...(await importOriginal<object>()), Icon: () => null }));
vi.mock("../../ui/comments/CommentAuthor", () => ({ CommentAuthor: () => <span>You</span> }));

const { DesignBoard } = await import("./design-view");

const design: DesignView = {
  id: "dsn_test", name: "Inbox", projectId: null, threadId: null, updatedAt: 1, review: null,
  rounds: [{ round: 1, title: "", intro: "", screens: [{ id: "1a", round: 1, option: "a", title: "Inbox", caption: "", viewport: "desktop", updatedAt: 1, steps: [], url: "", version: 3 }] }],
  comments: [],
  resolvedComments: [],
};

let root: Root, container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe() { this.callback([{ contentRect: { width: 1600, height: 1000 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
    disconnect() {}
    unobserve() {}
  });
  call.mockImplementation(async (method: string) => (method === "designs.screenVersions" ? { versions } : method === "designs.restoreVersion" ? { ok: true, version: 4 } : { ok: true }));
  call.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const $ = (selector: string) => container.querySelector<HTMLElement>(selector);
const frames = () => [...container.querySelectorAll<HTMLIFrameElement>("[role='dialog'] iframe")].map((frame) => frame.getAttribute("src"));

it("opens a screen's versions from its frame, comparing the one before with the newest on a slider", async () => {
  await act(async () => root.render(<DesignBoard design={design} />));
  const button = $("button[aria-label='Versions of 1a, now version 3']")!;
  expect(button.textContent?.trim()).toBe("v3");
  await act(async () => button.click());
  expect(call).toHaveBeenCalledWith("designs.screenVersions", { designId: "dsn_test", screenId: "1a" });
  expect($("[role='dialog'][aria-label='Versions of 1a']")).not.toBeNull();
  expect(frames()).toEqual(["/v3", "/v2"]);
  expect($("[data-compare='slider']")).not.toBeNull();
  // The handle moves with the arrow keys; the before frame is cut at it.
  const handle = $("[role='slider']")!;
  await act(async () => { handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); });
  expect(handle.getAttribute("aria-valuenow")).toBe("45");
  expect(container.querySelector<HTMLElement>("[data-compare='slider'] > div:nth-child(2)")!.style.clipPath).toBe("inset(0 55% 0 0)");
});

it("compares any two side by side, and restores the older as a new version", async () => {
  await act(async () => root.render(<DesignBoard design={design} />));
  await act(async () => $("button[aria-label='Versions of 1a, now version 3']")!.click());
  const before = $("select[aria-label='Before version']") as HTMLSelectElement;
  await act(async () => {
    before.value = "1";
    before.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => ([...container.querySelectorAll("button")].find((each) => each.textContent === "Side by side") as HTMLElement).click());
  expect($("[data-compare='side']")).not.toBeNull();
  expect(frames()).toEqual(["/v1", "/v3"]);
  expect(container.textContent).toContain("v3 · You");
  expect(container.textContent).toContain("Restored version 1");
  const restore = [...container.querySelectorAll("button")].find((each) => each.textContent === "Restore v1") as HTMLButtonElement;
  await act(async () => restore.click());
  expect(call).toHaveBeenCalledWith("designs.restoreVersion", { designId: "dsn_test", screenId: "1a", version: 1 });
});

it("can't restore the newest version over itself", async () => {
  await act(async () => root.render(<DesignBoard design={design} />));
  await act(async () => $("button[aria-label='Versions of 1a, now version 3']")!.click());
  const before = $("select[aria-label='Before version']") as HTMLSelectElement;
  // The newest is the first option.
  await act(async () => {
    before.options[0]!.selected = true;
    before.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(before.value).toBe("3");
  expect(([...container.querySelectorAll("button")].find((each) => each.textContent === "Restore v3") as HTMLButtonElement).disabled).toBe(true);
});
