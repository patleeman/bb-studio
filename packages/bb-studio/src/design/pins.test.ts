import { describe, expect, it } from "vitest";
import { describeElement, describePosition, pinAnchor, pinPosition, quoted, tagOf } from "./pins";

const frame = { width: 1440, height: 900 };
const button = { x: 1000, y: 300, width: 200, height: 40 };

describe("pinAnchor", () => {
  it("keeps the point as a percent of the frame and as a fraction of the element", () => {
    expect(pinAnchor({ x: 1050, y: 310 }, button, frame)).toEqual({ x: 72.9, y: 34.4, elementX: 0.25, elementY: 0.25 });
  });

  it("clamps a point just outside the element, or above or left of the page", () => {
    expect(pinAnchor({ x: 1210, y: -4 }, button, frame)).toEqual({ x: 84, y: 0, elementX: 1, elementY: 0 });
  });

  it("keeps the point on the page, scroll included, on a long screen", () => {
    // Scrolled 1350px down: the click is a screenful and a half below the top of the page.
    expect(pinAnchor({ x: 1050, y: 310 }, button, frame, { x: 0, y: 1350 })).toEqual({ x: 72.9, y: 184.4, elementX: 0.25, elementY: 0.25 });
  });

  it("puts a point on an empty box in its middle", () => {
    expect(pinAnchor({ x: 10, y: 10 }, { x: 10, y: 10, width: 0, height: 0 }, frame)).toMatchObject({ elementX: 0.5, elementY: 0.5 });
  });
});

describe("pinPosition", () => {
  const pinned = { x: 72.9, y: 34.4, elementX: 0.25, elementY: 0.25 };

  it("puts the pin back where it was clicked", () => {
    const at = pinPosition(pinned, button, frame)!;
    expect(at.x).toBeCloseTo((1050 / 1440) * 100);
    expect(at.y).toBeCloseTo((310 / 900) * 100);
  });

  it("follows its element when the screen reflows", () => {
    const moved = { x: 200, y: 600, width: 400, height: 80 };
    const at = pinPosition(pinned, moved, frame)!;
    expect(at.x).toBeCloseTo((300 / 1440) * 100);
    expect(at.y).toBeCloseTo((620 / 900) * 100);
  });

  it("falls back to the spot on the frame when the element is gone", () => {
    const at = pinPosition(pinned, null, frame)!;
    expect(at.x).toBeCloseTo(72.9);
    expect(at.y).toBeCloseTo(34.4);
  });

  it("waits for the frame to answer before placing a pin that has an element", () => {
    expect(pinPosition(pinned, undefined, frame)).toBeNull();
  });

  it("places a fallback pin by its point on the page, wherever the frame is scrolled", () => {
    const low = { x: 50, y: 184.4, elementX: 0.5, elementY: 0.5 };
    expect(pinPosition(low, null, frame)).toBeNull();
    const at = pinPosition(low, null, frame, { x: 0, y: 1350 })!;
    expect(at.x).toBeCloseTo(50);
    expect(at.y).toBeCloseTo(((1.844 * 900 - 1350) / 900) * 100);
  });

  it("hides a pin whose element scrolled out of the frame", () => {
    expect(pinPosition(pinned, { ...button, y: -500 }, frame)).toBeNull();
  });

  it("places comments from before pins kept a point at their element's top right corner, as before", () => {
    const legacy = { x: null, y: null, elementX: null, elementY: null };
    expect(pinPosition(legacy, button, frame)).toEqual({ x: (1200 / 1440) * 100, y: (300 / 900) * 100 });
    expect(pinPosition(legacy, null, frame)).toBeNull();
  });
});

describe("describeElement", () => {
  it("names a control by its accessible name and role", () => {
    expect(describeElement({ role: "button", name: "", text: "Hand off to thread", html: "<button>" })).toBe('the "Hand off to thread" button');
    expect(describeElement({ role: "textbox", name: "Email", text: "", html: "<input>" })).toBe('the "Email" text field');
    expect(describeElement({ role: "img", name: "", text: "", html: "<img>" })).toBe("an image");
  });

  it("names a landmark or a list by its label or its kind, not by all the text inside it", () => {
    expect(describeElement({ role: "main", name: "", text: "Venue contract, final draft From the venue team · 9:41 Here is…", html: "<main>" })).toBe("the main area");
    expect(describeElement({ role: "navigation", name: "Mail folders", text: "Inbox Waiting Done", html: "<nav>" })).toBe('the "Mail folders" navigation');
    expect(describeElement({ role: "list", name: "", text: "One Two", html: "<ul>" })).toBe("the list");
  });

  it("names a plain box by its tag and text", () => {
    expect(describeElement({ role: "", name: "", text: "Total  $42", html: '<div class="sum">' })).toBe('the <div> with text "Total $42"');
    expect(describeElement({ role: "", name: "", text: "", html: "<section>" })).toBe("the <section> element");
  });

  it("reads a role from the tag of comments that didn't record one", () => {
    expect(describeElement({ role: "", name: "", text: "Go", html: '<button id="cta">Go</button>' })).toBe('the "Go" button');
    expect(describeElement({ role: "", name: "", text: "Welcome", html: "<h2>Welcome</h2>" })).toBe('the "Welcome" heading');
  });

  it("shortens long text", () => {
    const said = describeElement({ role: "paragraph", name: "", text: "word ".repeat(40), html: "<p>" });
    expect(said.length).toBeLessThan(110);
    expect(said).toMatch(/…" paragraph$/);
  });

  it("reads the tag of markup", () => {
    expect(tagOf('  <Button type="submit">')).toBe("button");
    expect(tagOf("text")).toBe("");
  });
});

describe("describePosition", () => {
  it("words a point in the first screenful as percents and the frame's pixels", () => {
    expect(describePosition({ x: 72.9, y: 34.4 }, frame)).toBe("73% across, 34% down (x 1050, y 310 of the 1440×900 frame)");
  });

  it("words a point further down a long screen in page pixels", () => {
    expect(describePosition({ x: 72.9, y: 184.4 }, frame)).toBe("73% across, 1660 px down the page, below the first screenful (x 1050, y 1660; the frame is 1440×900)");
  });

  it("gives no pixels without the frame (the screen is gone)", () => {
    expect(describePosition({ x: 72.9, y: 34.4 }, null)).toBe("73% across, 34% down the screen");
    expect(describePosition({ x: 72.9, y: 184.4 }, null)).toBe("73% across, 1.8 screen heights down the page");
  });
});

it("quotes text with its own quotes escaped", () => {
  expect(quoted('Say "hi"')).toBe('"Say \\"hi\\""');
  expect(describeElement({ role: "button", name: 'Say "hi"', text: "", html: "<button>" })).toBe('the "Say \\"hi\\"" button');
});
