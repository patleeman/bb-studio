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
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 80, ...init });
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

it("names a field by its label and a heading by its text", () => {
  rightClick(document.querySelector("#email")!);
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
