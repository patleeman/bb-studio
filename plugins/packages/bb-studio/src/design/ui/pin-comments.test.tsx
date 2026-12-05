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

it("puts pins at their points once the screen says where their elements are", async () => {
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
});

/** Types into a field and presses Enter. */
async function submit(field: HTMLTextAreaElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
}

it("opens a pin's thread in a bubble beside the pin, to reply, resolve or delete it there", async () => {
  const withThread = { ...pinned, sent: true, replies: [{ id: "dcr_1", author: "agent" as const, body: "Which total?", createdAt: 2 }] };
  await act(async () => root.render(<DesignBoard design={{ ...design, threadId: "thr_design", comments: [withThread] }} />));
  const frame = container.querySelector<HTMLIFrameElement>("iframe[title='Screen 1a']")!;
  act(() => { window.dispatchEvent(new MessageEvent("message", { data: { bbDesign: true, type: "rects", rects: { "#total": { x: 100, y: 100, width: 200, height: 40 } } }, source: frame.contentWindow })); });
  const pin = $("[data-comment-pin='dcm_old']")!;
  await act(async () => pin.click());
  const bubble = $("[data-frame-pins='1a'] [data-comment-bubble='dcm_old']")!;
  expect(bubble.closest<HTMLElement>("[style*='left']")!.style.left).toBe(pin.parentElement!.style.left);
  expect(bubble.textContent).toContain("Bigger total");
  expect(bubble.textContent).toContain("Which total?");
  expect(bubble.textContent).toContain("Pin 4 · 1a · Sent to the agent");
  // No list opened: the drawer stays closed.
  expect($("[data-comments-drawer]")).toBeNull();

  await submit(bubble.querySelector("textarea")!, "The grand total");
  expect(call).toHaveBeenCalledWith("designs.replyComment", { id: "dcm_old", body: "The grand total" });

  await act(async () => (bubble.querySelector("[data-testid='comment-resolve']") as HTMLElement).click());
  expect(call).toHaveBeenCalledWith("designs.resolveComment", { id: "dcm_old", resolved: true });
  expect($("[data-comment-bubble]")).toBeNull();

  await act(async () => pin.click());
  await act(async () => ($("[data-comment-bubble] button[aria-label='Delete comment']") as HTMLElement).click());
  expect(call).toHaveBeenCalledWith("designs.deleteComment", { id: "dcm_old" });
  expect($("[data-comment-bubble]")).toBeNull();
});

it("closes the bubble on Escape and when its pin is clicked again", async () => {
  const { fromScreen } = await render();
  await fromScreen({ type: "rects", rects: { "#total": { x: 100, y: 100, width: 200, height: 40 } } });
  const pin = $("[data-comment-pin='dcm_old']")!;
  await act(async () => pin.click());
  expect($("[data-comment-bubble='dcm_old']")).not.toBeNull();
  press($("[data-comment-bubble='dcm_old'] textarea")!, "Escape");
  expect($("[data-comment-bubble]")).toBeNull();
  await act(async () => pin.click());
  await act(async () => pin.click());
  expect($("[data-comment-bubble]")).toBeNull();
});

it("keeps the comments list in a drawer over the canvas, closed until the toolbar's count opens it", async () => {
  const { fromScreen } = await render();
  await fromScreen({ type: "rects", rects: { "#total": { x: 100, y: 100, width: 200, height: 40 } } });
  expect($("[data-comments-drawer]")).toBeNull();
  const toggle = $("button[aria-label='Comments']")!;
  expect(toggle.textContent).toBe("1");
  await act(async () => toggle.click());
  const drawer = $("[data-comments-drawer]")!;
  expect(drawer.closest("[data-frame-pins]")).toBeNull();
  const row = drawer.querySelector<HTMLElement>("[data-comment-thread='dcm_old']")!;
  expect(row.textContent).toContain("Pin 4 · 1a");
  // A row opens its pin's bubble on the canvas.
  await act(async () => row.click());
  expect($("[data-frame-pins='1a'] [data-comment-bubble='dcm_old']")).not.toBeNull();
});

it("draws a box in sketch mode, names what it goes around, and saves it with no note", async () => {
  await render();
  const frame = container.querySelector<HTMLIFrameElement>("iframe[title='Screen 1a']")!;
  const screenWindow = { postMessage: vi.fn() };
  Object.defineProperty(frame, "contentWindow", { value: screenWindow });
  const buttonIn = (scope: ParentNode, text: string) => [...scope.querySelectorAll("button")].find((each) => each.textContent?.trim() === text) as HTMLElement;
  await act(async () => buttonIn(container, "Sketch").click());
  await act(async () => buttonIn($("[data-sketch-bar]")!, "Box").click());
  const layer = $("[data-sketch-layer='1a']")!;
  layer.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, width: 1280, height: 800, right: 1280, bottom: 800, toJSON: () => ({}) });
  const pointer = (type: string, x: number, y: number) => act(() => { layer.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, pointerId: 1 })); });
  pointer("pointerdown", 100, 100);
  pointer("pointermove", 300, 200);
  pointer("pointerup", 300, 200);
  expect($("[data-frame-pins='1a'] svg[aria-label='Sketch, 1 mark']")).not.toBeNull();

  await act(async () => buttonIn($("[data-sketch-bar]")!, "Done").click());
  const request = screenWindow.postMessage.mock.calls.map(([message]) => message as { type: string; id: string; marks: unknown }).find((message) => message.type === "describe")!;
  expect(request.marks).toEqual([{ kind: "rect", points: [{ x: expect.closeTo(100, 0), y: 100 }, { x: expect.closeTo(300, 0), y: 200 }] }]);
  const answer = new Event("message");
  const sum = { role: "", name: "", text: "Total $42", html: '<div class="sum">', rect: { x: 100, y: 100, width: 200, height: 100 } };
  Object.defineProperties(answer, {
    data: { value: { bbDesign: true, type: "described", id: request.id, hits: [{ inside: sum }], anchor: { ...sum, selector: ".sum" } } },
    source: { value: screenWindow },
  });
  await act(async () => { window.dispatchEvent(answer); await new Promise((resolve) => setTimeout(resolve, 0)); });
  const said = 'Box around the <div> with text "Total $42" (x 100–300, y 100–200)';
  expect(box()!.textContent).toContain(said);
  await act(async () => buttonIn(box()!, "Save").click());
  expect(call).toHaveBeenCalledWith("designs.addComment", expect.objectContaining({
    selector: ".sum", body: "",
    marks: [{ kind: "rect", points: [{ x: 7.81, y: 12.5 }, { x: 23.44, y: 25 }], said }],
  }));
  // Saved: the sketch is cleared and sketch mode left.
  expect($("[data-sketch-bar]")).toBeNull();
  expect($("svg[aria-label^='Sketch']")).toBeNull();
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
