// @vitest-environment happy-dom
// Right-click inside a screen: the screen's script reports the spot and the
// element a person would name, and keeps the browser's menu on Shift.
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { withScreenScript } from "./screen-script";

let posted: Array<Record<string, unknown>> = [];

beforeEach(() => {
  posted = [];
  document.body.innerHTML = `
    <main>
      <h1 id="title">Inbox <em>today</em></h1>
      <button id="handoff"><svg><path d="M0 0"/></svg><span>Hand off to thread</span></button>
      <label for="email">Email</label><input id="email" placeholder="you@example.com">
      <p id="subject-hidden">Hidden</p>
      <div class="card"><p>Total <b>due</b></p><div class="sum">Deposit <span id="deposit">$2,400</span></div></div>
    </main>`;
});
// One copy of the script, as in a screen: its listeners stay on the window and document.
beforeAll(() => {
  vi.spyOn(window.parent, "postMessage").mockImplementation(((message: Record<string, unknown>) => { posted.push(message); }) as typeof window.postMessage);
  const script = withScreenScript("").replace(/^\n<style data-bb-design-ui>[^<]*<\/style><script data-bb-design-ui>/, "").replace(/<\/script>$/, "");
  new Function(script)();
});
afterEach(() => { document.body.innerHTML = ""; });
afterAll(() => { vi.restoreAllMocks(); });

function rightClick(target: Element, init: MouseEventInit = {}) {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 120, clientY: 80, ...init });
  target.dispatchEvent(event);
  return event;
}
const picks = () => posted.filter((message) => message.type === "pick");

it("reports the spot and the button under a right-click on its label, instead of the browser's menu", () => {
  const event = rightClick(document.querySelector("#handoff span")!);
  expect(event.defaultPrevented).toBe(true);
  expect(picks()).toEqual([expect.objectContaining({
    bbDesign: true,
    selector: "#handoff",
    role: "button",
    text: "Hand off to thread",
    point: { x: 120, y: 80 },
    rect: expect.objectContaining({ x: expect.any(Number), width: expect.any(Number) }),
    frame: { width: window.innerWidth, height: window.innerHeight },
  })]);
  expect(String(picks()[0]!.html)).toMatch(/^<button id="handoff">/);
});

it("means the icon's button when the click lands on the icon's path", () => {
  rightClick(document.querySelector("path")!);
  expect(picks()[0]).toMatchObject({ selector: "#handoff", role: "button" });
});

/** A message from the canvas, as the frame's parent. */
const fromCanvas = (data: Record<string, unknown>) => window.dispatchEvent(new MessageEvent("message", { data: { bbDesign: true, ...data }, source: window }));

it("names a field by its label and a heading by its text", () => {
  // A text field keeps its own menu; comment mode's click comments on it.
  fromCanvas({ type: "mode", on: true });
  document.querySelector("#email")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }));
  fromCanvas({ type: "mode", on: false });
  rightClick(document.querySelector("#title em")!);
  expect(picks()).toEqual([
    expect.objectContaining({ selector: "#email", role: "textbox", name: "Email" }),
    expect.objectContaining({ selector: "#title", role: "heading" }),
  ]);
});

it("keeps a span that holds a value, and climbs from bold words to their paragraph", () => {
  rightClick(document.querySelector("#deposit")!);
  rightClick(document.querySelector(".card b")!);
  expect(picks()).toEqual([
    expect.objectContaining({ selector: "#deposit", role: "", text: "$2,400" }),
    expect.objectContaining({ role: "paragraph", text: "Total due" }),
  ]);
});

it("keeps the browser's menu in a text field and on selected text", () => {
  expect(rightClick(document.querySelector("#email")!).defaultPrevented).toBe(false);
  const words = document.querySelector("#title")!;
  getSelection()!.selectAllChildren(words);
  expect(rightClick(words.querySelector("em")!).defaultPrevented).toBe(false);
  getSelection()!.removeAllRanges();
  expect(picks()).toEqual([]);
});

it("comments on the centre of the focused element when the menu comes from the keyboard", () => {
  const button = document.querySelector<HTMLElement>("#handoff")!;
  vi.spyOn(button, "getBoundingClientRect").mockReturnValue({ x: 100, y: 40, left: 100, top: 40, width: 200, height: 40, right: 300, bottom: 80, toJSON: () => ({}) });
  rightClick(button, { button: 0, clientX: 0, clientY: 0 });
  expect(picks()[0]).toMatchObject({ selector: "#handoff", point: { x: 200, y: 60 } });
});

it("sends how far the page is scrolled with a pick and with pinned elements' boxes", () => {
  window.scrollTo(0, 0);
  Object.defineProperty(window, "scrollY", { value: 900, configurable: true });
  rightClick(document.querySelector("#handoff")!);
  expect(picks()[0]).toMatchObject({ scroll: { x: 0, y: 900 } });
  fromCanvas({ type: "locate", selectors: [] });
  expect(posted.filter((message) => message.type === "rects").at(-1)).toMatchObject({ scroll: { x: 0, y: 900 } });
  Object.defineProperty(window, "scrollY", { value: 0, configurable: true });
});

it("reports no box for a pinned element that isn't shown, so its pin uses the saved point", () => {
  const shown = document.querySelector<HTMLElement>("#handoff")!;
  vi.spyOn(shown, "getBoundingClientRect").mockReturnValue({ x: 10, y: 10, left: 10, top: 10, width: 50, height: 20, right: 60, bottom: 30, toJSON: () => ({}) });
  vi.spyOn(shown, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
  document.querySelector<HTMLElement>("#subject-hidden")!.style.display = "none";
  fromCanvas({ type: "locate", selectors: ["#handoff", "#subject-hidden", "#missing"] });
  expect(posted.filter((message) => message.type === "rects").at(-1)!.rects).toEqual({
    "#handoff": { x: 10, y: 10, width: 50, height: 20 },
    "#subject-hidden": null,
    "#missing": null,
  });
});

it("leaves C to a screen that handled it", () => {
  const handled = (event: KeyboardEvent) => event.preventDefault();
  document.addEventListener("keydown", handled);
  document.querySelector("#handoff")!.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true, cancelable: true }));
  document.removeEventListener("keydown", handled);
  expect(posted.filter((message) => message.type === "comment-key")).toEqual([]);
});

it("keeps the browser's menu with Shift held", () => {
  const event = rightClick(document.querySelector("#handoff")!, { shiftKey: true });
  expect(event.defaultPrevented).toBe(false);
  expect(picks()).toEqual([]);
});

it("passes C and Escape to the canvas, but not while typing", () => {
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "c" }));
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  document.querySelector<HTMLInputElement>("#email")!.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true }));
  expect(posted.filter((message) => message.type === "comment-key" || message.type === "escape").map((message) => message.type)).toEqual(["comment-key", "escape"]);
});

it("names the elements under a sketch's marks: an arrow's ends, and what a box goes around", () => {
  const box = (x: number, y: number, width: number, height: number) => ({ x, y, left: x, top: y, width, height, right: x + width, bottom: y + height, toJSON: () => ({}) });
  const button = document.querySelector<HTMLElement>("#handoff")!;
  vi.spyOn(button, "getBoundingClientRect").mockReturnValue(box(100, 60, 200, 40));
  vi.spyOn(document.querySelector<HTMLElement>("#deposit")!, "getBoundingClientRect").mockReturnValue(box(300, 400, 100, 20));
  vi.spyOn(document.querySelector<HTMLElement>(".sum")!, "getBoundingClientRect").mockReturnValue(box(200, 390, 500, 40));
  const fromPoint = vi.spyOn(document, "elementFromPoint").mockImplementation((x, y) => (x >= 100 && x <= 300 && y >= 60 && y <= 100 ? button.querySelector("span") : null));
  fromCanvas({ type: "describe", id: "req1", marks: [
    { kind: "arrow", points: [{ x: 120, y: 80 }, { x: 5000, y: 10 }] },
    { kind: "rect", points: [{ x: 295, y: 395 }, { x: 405, y: 425 }] },
  ] });
  const answer = posted.filter((message) => message.type === "described").at(-1)!;
  expect(answer).toMatchObject({
    id: "req1",
    hits: [
      { start: expect.objectContaining({ selector: "#handoff", role: "button", text: "Hand off to thread", rect: expect.objectContaining({ x: 100, width: 200 }) }), end: null },
      { inside: expect.objectContaining({ selector: "#deposit", text: "$2,400" }) },
    ],
    // The comment pins to the element under the first mark's start.
    anchor: expect.objectContaining({ selector: "#handoff", html: expect.stringMatching(/^<button id="handoff">/) }),
  });
  fromPoint.mockRestore();
});
