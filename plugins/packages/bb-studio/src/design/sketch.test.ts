import { describe, expect, it } from "vitest";
import { describeMark, elementWords, markShape, marksSvg, markWords, pagePercent, parseMarks, pictureScroll, regionWords, thinStroke, type Mark, type MarkElement } from "./sketch";

const frame = { width: 1280, height: 800 };
const reply: MarkElement = { role: "button", name: "", text: "Reply", html: '<button id="reply">', rect: { x: 900, y: 100, width: 80, height: 32 } };
const deposit: MarkElement = { role: "", name: "", text: "Deposit $2,400", html: '<div class="row">', rect: { x: 300, y: 400, width: 600, height: 60 } };
const main: MarkElement = { role: "main", name: "", text: "Everything on the page", html: "<main>", rect: { x: 0, y: 0, width: 1280, height: 800 } };

describe("describeMark", () => {
  it("words an arrow by the elements or places at its ends", () => {
    const arrow: Mark = { kind: "arrow", points: [{ x: 73.4, y: 14.5 }, { x: 97, y: 2 }] };
    expect(describeMark(arrow, { start: reply, end: null }, frame)).toBe('Arrow from the "Reply" button to the top-right corner (x 940, y 116 → x 1242, y 16)');
  });

  it("words a box by the element it goes around", () => {
    const box: Mark = { kind: "rect", points: [{ x: 22.7, y: 49 }, { x: 71.1, y: 58.5 }] };
    expect(describeMark(box, { inside: deposit }, frame)).toBe('Box around the <div> with text "Deposit $2,400" (x 291–910, y 392–468)');
  });

  it("names the place, not a whole region, when a mark covers a landmark or most of the frame", () => {
    const box: Mark = { kind: "rect", points: [{ x: 2, y: 80 }, { x: 20, y: 95 }] };
    expect(describeMark(box, { inside: main }, frame)).toBe("Box around an area at the bottom-left corner (x 26–256, y 640–760)");
    expect(elementWords({ ...deposit, rect: { x: 0, y: 0, width: 1280, height: 700 } }, frame)).toBeNull();
    expect(elementWords({ ...deposit, html: "<body>" }, frame)).toBeNull();
  });

  it("words a pen stroke and text by what they're on", () => {
    const pen: Mark = { kind: "pen", points: [{ x: 70, y: 12 }, { x: 77, y: 18 }, { x: 72, y: 20 }] };
    expect(describeMark(pen, { inside: reply }, frame)).toBe('Pen mark over the "Reply" button (x 896–986, y 96–160)');
    const note: Mark = { kind: "text", points: [{ x: 40, y: 50 }], text: 'Too "loud"' };
    expect(describeMark(note, { start: deposit }, frame)).toBe('Text "Too \\"loud\\"" written on the <div> with text "Deposit $2,400" (x 512, y 400)');
  });

  it("says when an arrow starts and ends on one element", () => {
    expect(describeMark({ kind: "arrow", points: [{ x: 71, y: 13 }, { x: 75, y: 15 }] }, { start: reply, end: reply }, frame)).toMatch(/^Arrow pointing at the "Reply" button/);
  });

  it("places marks further down a long screen in page pixels, and without the frame in screen heights", () => {
    expect(regionWords({ x: 10, y: 250 }, frame)).toBe("the left side, 2000 px down the page");
    expect(regionWords({ x: 90, y: 250 }, null)).toBe("the right side, 2.5 screen heights down the page");
    expect(regionWords({ x: 50, y: 50 }, frame)).toBe("the middle");
  });

  it("keeps the words written when saved, and words a mark from its points otherwise", () => {
    expect(markWords({ kind: "rect", points: [{ x: 1, y: 1 }, { x: 5, y: 5 }], said: "Box around the logo" }, frame)).toBe("Box around the logo");
    expect(markWords({ kind: "arrow", points: [{ x: 10, y: 10 }, { x: 90, y: 90 }] }, null)).toBe("Arrow from the top-left corner to the bottom-right corner");
  });
});

describe("drawing marks", () => {
  it("draws a box, an arrow with its head, and a stroke in frame pixels at the frame's scroll", () => {
    expect(markShape({ kind: "rect", points: [{ x: 10, y: 10 }, { x: 20, y: 20 }] }, frame).d).toBe("M128 80H256V160H128Z");
    expect(markShape({ kind: "rect", points: [{ x: 10, y: 110 }, { x: 20, y: 120 }] }, frame, { x: 0, y: 800 }).d).toBe("M128 80H256V160H128Z");
    const arrow = markShape({ kind: "arrow", points: [{ x: 0, y: 50 }, { x: 50, y: 50 }] }, frame).d;
    expect(arrow.startsWith("M0 400L640 400M")).toBe(true);
    expect(arrow.endsWith("L640 400L" + arrow.split("L").at(-1))).toBe(true);
    expect(markShape({ kind: "pen", points: [{ x: 0, y: 0 }, { x: 10, y: 10 }] }, frame).d).toBe("M0 0L128 80");
    expect(markShape({ kind: "text", points: [{ x: 50, y: 50 }], text: "Hi" }, frame).text).toMatchObject({ x: 640, y: 400, value: "Hi" });
  });

  it("draws the picture's marks over the whole page, with text escaped", () => {
    const svg = marksSvg([{ kind: "text", points: [{ x: 10, y: 150 }], text: "<b>&" }], frame);
    expect(svg).toContain("&lt;b&gt;&amp;");
    expect(svg).toContain('height="1280"');
    expect(svg).toContain("position:absolute;left:0;top:0");
  });

  it("scrolls the picture to marks below the first screenful only", () => {
    expect(pictureScroll([{ kind: "rect", points: [{ x: 0, y: 10 }, { x: 10, y: 90 }] }], frame)).toBe(0);
    expect(pictureScroll([{ kind: "rect", points: [{ x: 0, y: 150 }, { x: 10, y: 180 }] }], frame)).toBe(1120);
  });

  it("turns a pointer in frame pixels into a point on the page", () => {
    expect(pagePercent({ x: 640, y: 400 }, frame, { x: 0, y: 800 })).toEqual({ x: 50, y: 150 });
  });

  it("thins a pen stroke to points a few pixels apart, and caps it", () => {
    const dense = Array.from({ length: 50 }, (_, index) => ({ x: index * 0.01, y: 0 }));
    expect(thinStroke(dense, frame).length).toBeLessThan(5);
    const long = Array.from({ length: 2000 }, (_, index) => ({ x: (index % 100), y: Math.floor(index / 100) * 5 }));
    expect(thinStroke(long, frame)).toHaveLength(400);
  });

  it("reads stored marks, and nothing from malformed JSON", () => {
    expect(parseMarks('[{"kind":"rect","points":[{"x":1,"y":2},{"x":3,"y":4}],"said":"Box"}]')).toEqual([{ kind: "rect", points: [{ x: 1, y: 2 }, { x: 3, y: 4 }], said: "Box" }]);
    expect(parseMarks("not json")).toEqual([]);
    expect(parseMarks('[{"kind":"blob","points":[]}]')).toEqual([]);
    expect(parseMarks("")).toEqual([]);
  });
});
