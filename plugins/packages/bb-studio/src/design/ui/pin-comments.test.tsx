// @vitest-environment happy-dom
// Right-click a screen to comment on that spot: the box opens at the point,
// Enter saves it with the point and the element, Escape drops it. Pins sit at
// their points and open their row in the comments list.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CommentView, DesignView, ScreenView } from "../shared";

const { call } = vi.hoisted(() => ({ call: vi.fn(async (method: string, _input?: unknown) => (method === "designs.addComment" ? { id: "dcm_new", sent: false } : { ok: true })) }));
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({ ...(await importOriginal<object>()), useRpc: () => ({ call }), useBbNavigate: () => ({ toThread: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));
vi.mock("../../kit/app/index", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../kit/app/index")>()), Icon: () => null }));
vi.mock("../../kit/ui/index", async (importOriginal) => ({ ...(await importOriginal<object>()), Icon: () => null }));
vi.mock("../../ui/comments/CommentAuthor", () => ({ CommentAuthor: () => <span>You</span> }));

const { DesignBoard } = await import("./design-view");

const pinned: CommentView = {
  id: "dcm_old", screenId: "1a", step: "", selector: "#total", elementText: "Total", body: "Bigger total", createdAt: 1, sent: false,
  pin: 4, x: 10, y: 20, elementX: 0.5, elementY: 0.5, elementRole: "", elementName: "", elementTag: "p",
};
const design: DesignView = {
  id: "dsn_test", name: "Inbox", projectId: null, threadId: null, updatedAt: 1, review: null,
  rounds: [{ round: 1, title: "", intro: "", screens: [{ id: "1a", round: 1, option: "a", title: "Inbox", caption: "", viewport: "desktop", updatedAt: 1, steps: [], url: "" }] }],
  comments: [pinned],
  resolvedComments: [],
};

let root: Root, container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  Element.prototype.scrollIntoView = vi.fn();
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

async function render() {
  await act(async () => root.render(<DesignBoard design={design} />));
  const frame = container.querySelector<HTMLIFrameElement>("iframe[title='Screen 1a']")!;
  /** A message from the screen's own script. */
  const fromScreen = (data: Record<string, unknown>) => act(() => {
    window.dispatchEvent(new MessageEvent("message", { data: { bbDesign: true, ...data }, source: frame.contentWindow }));
  });
  return { frame, fromScreen };
}

/** A right-click on the "Hand off to thread" button, at the middle of a 1280×800 frame. */
const rightClick = {
  type: "pick", selector: "#handoff", html: '<button id="handoff">Hand off to thread</button>', text: "Hand off to thread", role: "button", name: "",
  point: { x: 640, y: 400 }, rect: { x: 600, y: 380, width: 160, height: 40 }, frame: { width: 1280, height: 800 },
};

const $ = (selector: string) => container.querySelector<HTMLElement>(selector);
const box = () => $("[data-frame-pins='1a'] [data-testid='comment-draft']");
function type(value: string) {
  const field = box()!.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return field;
}
const press = (target: EventTarget, key: string) => act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });

it("opens a comment box at the right-clicked spot, naming the element, with no mode on", async () => {
  const { fromScreen } = await render();
  expect($("button[title='Comment (C)']")!.getAttribute("aria-pressed")).toBe("false");
  await fromScreen(rightClick);
  expect(box()).not.toBeNull();
  const spot = box()!.closest<HTMLElement>("[style*='left']")!;
  expect(spot.style.left).toBe("50%");
  expect(spot.style.top).toBe("50%");
  expect(box()!.textContent).toContain('The "Hand off to thread" button');
  // The new pin shows the number it will get: one past the design's highest.
  expect(spot.textContent).toContain("5");
});

it("saves on Enter with the spot and the element, then closes the box", async () => {
  const { fromScreen } = await render();
  await fromScreen(rightClick);
  const field = type("Make this the primary action");
  await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  expect(call).toHaveBeenCalledWith("designs.addComment", expect.objectContaining({
    designId: "dsn_test", screenId: "1a", step: "", selector: "#handoff", elementText: "Hand off to thread", elementRole: "button",
    anchor: { x: 50, y: 50, elementX: 0.25, elementY: 0.5 }, body: "Make this the primary action", send: false,
  }));
  expect(box()).toBeNull();
});

it("drops the box on Escape without saving", async () => {
  const { fromScreen } = await render();
  await fromScreen(rightClick);
  press(type("never mind"), "Escape");
  expect(box()).toBeNull();
  expect(call).not.toHaveBeenCalledWith("designs.addComment", expect.anything());
});

it("C turns on comment mode for one click, and Escape turns it off", async () => {
  const { fromScreen } = await render();
  const mode = $("button[title='Comment (C)']")!;
  press(mode, "c");
  expect(mode.getAttribute("aria-pressed")).toBe("true");
  press(mode, "Escape");
  expect(mode.getAttribute("aria-pressed")).toBe("false");
  // C typed inside a screen arrives as a message.
  await fromScreen({ type: "comment-key" });
  expect(mode.getAttribute("aria-pressed")).toBe("true");
  await fromScreen({ ...rightClick, type: "pick" });
  expect(box()).not.toBeNull();
  expect(mode.getAttribute("aria-pressed")).toBe("false");
});

it("puts pins at their points once the screen says where their elements are, and a pin opens its row in the list", async () => {
  const { fromScreen } = await render();
  expect($("[data-comment-pin='dcm_old']")).toBeNull();
  await fromScreen({ type: "rects", rects: { "#total": { x: 100, y: 100, width: 200, height: 40 } } });
  const pin = $("[data-comment-pin='dcm_old']")!;
  expect(pin.textContent).toBe("4");
  const spot = pin.parentElement!;
  expect(spot.style.left).toBe(`${(200 / 1280) * 100}%`);
  expect(spot.style.top).toBe(`${(120 / 800) * 100}%`);
  // Hovering shows the comment and its element.
  expect($("[data-pin-card='dcm_old']")!.textContent).toContain("Bigger total");
  expect($("[data-pin-card='dcm_old']")!.textContent).toContain('The "Total" paragraph');
  await act(async () => pin.click());
  const row = $("[data-comment-thread='dcm_old']")!;
  expect(row.dataset.active).toBe("true");
  expect(row.textContent).toContain("Pin 4 · 1a");
});

it("keeps a pin on its spot when its element is gone from the rewritten screen", async () => {
  const { fromScreen } = await render();
  await fromScreen({ type: "rects", rects: { "#total": null } });
  const spot = $("[data-comment-pin='dcm_old']")!.parentElement!;
  expect(spot.style.left).toBe("10%");
  expect(spot.style.top).toBe("20%");
});

it("hides the pins of resolved comments", async () => {
  await act(async () => root.render(<DesignBoard design={{ ...design, comments: [], resolvedComments: [{ ...pinned, resolvedAt: 2 }] }} />));
  const frame = container.querySelector<HTMLIFrameElement>("iframe[title='Screen 1a']")!;
  act(() => { window.dispatchEvent(new MessageEvent("message", { data: { bbDesign: true, type: "rects", rects: { "#total": { x: 100, y: 100, width: 200, height: 40 } } }, source: frame.contentWindow })); });
  expect($("[data-comment-pin]")).toBeNull();
});

it("opens the box where the click shows, and saves the point on the page, on a scrolled screen", async () => {
  const { fromScreen } = await render();
  await fromScreen({ ...rightClick, scroll: { x: 0, y: 1200 } });
  const spot = box()!.closest<HTMLElement>("[style*='left']")!;
  expect(spot.style.top).toBe("50%");
  const field = type("Lower down");
  await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  expect(call).toHaveBeenCalledWith("designs.addComment", expect.objectContaining({ anchor: { x: 50, y: 200, elementX: 0.25, elementY: 0.5 } }));
});

it("moves a fallback pin with the screen's scroll", async () => {
  const { fromScreen } = await render();
  await fromScreen({ type: "rects", rects: { "#total": null }, scroll: { x: 0, y: 80 } });
  const spot = $("[data-comment-pin='dcm_old']")!.parentElement!;
  // 20% of 800 is 160 on the page; scrolled 80, it shows at 80, or 10%.
  expect(spot.style.top).toBe("10%");
});

it("in the player, asks again where pinned elements are when the deck moves to another slide, and shows that slide's pins", async () => {
  const deck: ScreenView = { ...design.rounds[0]!.screens[0]!, viewport: "slide", steps: [{ id: "one", label: "One" }, { id: "two", label: "Two" }] };
  const onTwo: CommentView = { ...pinned, id: "dcm_two", step: "two", selector: "#chart", pin: 2 };
  // The player sizes its stage from a ResizeObserver; give it room.
  vi.stubGlobal("ResizeObserver", class {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe() { this.callback([{ contentRect: { width: 1600, height: 1000 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
    disconnect() {}
    unobserve() {}
  });
  await act(async () => root.render(<DesignBoard design={{ ...design, rounds: [{ ...design.rounds[0]!, screens: [deck] }], comments: [onTwo] }} />));
  await act(async () => $("button[title='Play 1a from One']")!.click());
  // The player's frame as its own window (happy-dom doesn't load frames).
  const player = $("[role='dialog'] iframe") as HTMLIFrameElement;
  const screenWindow = { postMessage: vi.fn() };
  Object.defineProperty(player, "contentWindow", { value: screenWindow });
  press(document.body, "ArrowRight");
  expect(screenWindow.postMessage).toHaveBeenCalledWith(expect.objectContaining({ bbDesign: true, type: "locate", selectors: ["#chart"] }), "*");
  const rects = new Event("message");
  Object.defineProperties(rects, { data: { value: { bbDesign: true, type: "rects", rects: { "#chart": { x: 100, y: 100, width: 200, height: 100 } } } }, source: { value: screenWindow } });
  act(() => { window.dispatchEvent(rects); });
  expect($("[role='dialog'] [data-comment-pin='dcm_two']")).not.toBeNull();
});
