// Marks drawn on a design screen: pen strokes, arrows, boxes and text. Like
// pins, their points sit on the page (scroll included) as a percent of the
// frame, so they stay on the spot they were drawn on however the screen
// scrolls. Each mark is described in words for the agent ("Arrow from the
// "Reply" button to the top-right corner") from what the screen found under
// it, and drawn the same way on the canvas, in the player and in the picture
// the agent gets. Shared by the canvas and the server.
import { CONTAINERS, MAX_PAGE_PERCENT, describeElement, quoted, tagOf, type Point, type Rect, type Size } from "./pins";

export type MarkKind = "pen" | "arrow" | "rect" | "text";
export const MARK_KINDS: readonly MarkKind[] = ["pen", "arrow", "rect", "text"];

/** One mark. Arrows and boxes keep two points (start and end corner), text one, a pen stroke many. */
export type Mark = {
  kind: MarkKind;
  points: Point[];
  /** What a text mark says. */
  text?: string;
  /** The mark in words, written when the sketch is saved. */
  said?: string;
};

export const MAX_MARKS = 40;
export const MAX_MARK_POINTS = 400;
export const MAX_MARK_TEXT = 200;
export const MAX_MARK_WORDS = 400;
/** Pen points closer than this (frame pixels) to the last kept one are dropped. */
export const PEN_STEP = 3;
export { MAX_PAGE_PERCENT };

/** The element the screen found under (or around) part of a mark. */
export type MarkElement = { role: string; name: string; text: string; html: string; rect: Rect | null };
/** What the screen found: under an arrow's or a text's start, under an arrow's end, and the element a box or a stroke surrounds. */
export type MarkHits = { start?: MarkElement | null; end?: MarkElement | null; inside?: MarkElement | null };

const round = (value: number) => Math.round(value);
/** A page-percent point in page pixels. */
export const pagePixels = (point: Point, frame: Size): Point => ({ x: (point.x / 100) * frame.width, y: (point.y / 100) * frame.height });
/** A point in frame pixels at the given scroll, as a page-percent point. */
export function pagePercent(point: Point, frame: Size, scroll: Point = { x: 0, y: 0 }): Point {
  const clamp = (value: number) => Math.round(Math.min(MAX_PAGE_PERCENT, Math.max(0, value)) * 100) / 100;
  return {
    x: clamp(frame.width ? ((point.x + scroll.x) / frame.width) * 100 : 0),
    y: clamp(frame.height ? ((point.y + scroll.y) / frame.height) * 100 : 0),
  };
}

/** The box around a mark's points, in page-percent. */
export function markBounds(mark: Pick<Mark, "points">): { left: number; top: number; right: number; bottom: number } {
  const xs = mark.points.map((point) => point.x);
  const ys = mark.points.map((point) => point.y);
  return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
}

const REGIONS = [
  ["top-left corner", "top edge", "top-right corner"],
  ["left edge", "middle", "right edge"],
  ["bottom-left corner", "bottom edge", "bottom-right corner"],
] as const;
const SIDES = ["left side", "middle", "right side"] as const;
const third = (percent: number) => (percent < 100 / 3 ? 0 : percent > 200 / 3 ? 2 : 1);

/** Where a page-percent point is, in words: "the top-right corner", or further down a long screen "the left side, 1660 px down the page". */
export function regionWords(point: Point, frame: Size | null): string {
  if (point.y <= 100) return `the ${REGIONS[third(point.y)][third(point.x)]}`;
  const down = frame ? `${round((point.y / 100) * frame.height)} px down the page` : `${(point.y / 100).toFixed(1)} screen heights down the page`;
  return `the ${SIDES[third(point.x)]}, ${down}`;
}

/** An element as words, or null when it names nothing more than the place (the page, a whole region, a box most of the frame). */
export function elementWords(element: MarkElement | null | undefined, frame: Size | null): string | null {
  if (!element) return null;
  const tag = tagOf(element.html);
  if (tag === "body" || tag === "html") return null;
  if (CONTAINERS.has(element.role) && !element.name.trim()) return null;
  if (frame && element.rect && element.rect.width * element.rect.height > frame.width * frame.height * 0.6) return null;
  return describeElement(element) || null;
}

const at = (point: Point, frame: Size | null) => {
  if (!frame) return "";
  const pixels = pagePixels(point, frame);
  return `x ${round(pixels.x)}, y ${round(pixels.y)}`;
};
const span = (mark: Mark, frame: Size | null) => {
  if (!frame) return "";
  const box = markBounds(mark);
  const from = pagePixels({ x: box.left, y: box.top }, frame);
  const to = pagePixels({ x: box.right, y: box.bottom }, frame);
  return `x ${round(from.x)}–${round(to.x)}, y ${round(from.y)}–${round(to.y)}`;
};
const center = (mark: Mark): Point => {
  const box = markBounds(mark);
  return { x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 };
};
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const where = (detail: string) => (detail ? ` (${detail})` : "");

/**
 * A mark in words, from what the screen found under it. `frame` is the
 * screen's frame size; without it (the screen is gone) there are no pixels.
 */
export function describeMark(mark: Mark, hits: MarkHits, frame: Size | null): string {
  const first = mark.points[0] ?? { x: 0, y: 0 };
  const last = mark.points.at(-1) ?? first;
  switch (mark.kind) {
    case "arrow": {
      const from = elementWords(hits.start, frame) ?? regionWords(first, frame);
      const to = elementWords(hits.end, frame) ?? regionWords(last, frame);
      const detail = frame ? `${at(first, frame)} → ${at(last, frame)}` : "";
      return from === to ? `Arrow pointing at ${to}${where(detail)}` : `Arrow from ${from} to ${to}${where(detail)}`;
    }
    case "rect": {
      const inside = elementWords(hits.inside, frame);
      return `${inside ? `Box around ${inside}` : `Box around an area at ${regionWords(center(mark), frame)}`}${where(span(mark, frame))}`;
    }
    case "pen": {
      const inside = elementWords(hits.inside, frame);
      return `${inside ? `Pen mark over ${inside}` : `Pen mark at ${regionWords(center(mark), frame)}`}${where(span(mark, frame))}`;
    }
    case "text": {
      const on = elementWords(hits.start, frame);
      return `Text ${quoted(mark.text ?? "", MAX_MARK_TEXT)} written ${on ? `on ${on}` : `at ${regionWords(first, frame)}`}${where(at(first, frame))}`;
    }
  }
}

/** A mark's words for the agent: what was said when it was saved, or a plain description from its points. */
export function markWords(mark: Mark, frame: Size | null): string {
  return mark.said?.trim() || capital(describeMark(mark, {}, frame));
}

/** What a mark draws, in frame pixels at the frame's scroll: one path, plus a text label for a text mark. */
export type MarkShape = { d: string; text?: { x: number; y: number; value: string; size: number } };

/** Arrowheads and text scale with the frame, so they read the same at any frame size. */
export const headLength = (frame: Size) => Math.max(14, frame.width * 0.016);
export const textSize = (frame: Size) => Math.max(14, Math.round(frame.width * 0.014));

const fixed = (value: number) => Math.round(value * 10) / 10;

export function markShape(mark: Mark, frame: Size, scroll: Point = { x: 0, y: 0 }): MarkShape {
  const points = mark.points.map((point) => {
    const pixels = pagePixels(point, frame);
    return { x: fixed(pixels.x - scroll.x), y: fixed(pixels.y - scroll.y) };
  });
  const first = points[0] ?? { x: 0, y: 0 };
  const last = points.at(-1) ?? first;
  switch (mark.kind) {
    case "rect":
      return { d: `M${first.x} ${first.y}H${last.x}V${last.y}H${first.x}Z` };
    case "arrow": {
      const angle = Math.atan2(last.y - first.y, last.x - first.x);
      const length = headLength(frame);
      const wing = (turn: number) => `${fixed(last.x - length * Math.cos(angle + turn))} ${fixed(last.y - length * Math.sin(angle + turn))}`;
      return { d: `M${first.x} ${first.y}L${last.x} ${last.y}M${wing(0.5)}L${last.x} ${last.y}L${wing(-0.5)}` };
    }
    case "text":
      return { d: "", text: { x: first.x, y: first.y, value: mark.text ?? "", size: textSize(frame) } };
    case "pen":
      return { d: points.length === 1 ? `M${first.x} ${first.y}l0.1 0` : `M${points.map((point) => `${point.x} ${point.y}`).join("L")}` };
  }
}

export const MARK_COLOR = "#ef4444";

const escapeXml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * The marks as one SVG over the whole page (top left at the page's top left,
 * as tall as the marks reach), for the agent's picture. Strokes as they show
 * on the canvas at full size.
 */
export function marksSvg(marks: Mark[], frame: Size): string {
  const bottom = Math.max(0, ...marks.flatMap((mark) => mark.points.map((point) => pagePixels(point, frame).y)));
  const height = Math.ceil(Math.max(frame.height, bottom + frame.height * 0.1));
  const parts = marks.map((mark) => {
    const shape = markShape(mark, frame);
    if (shape.text) return `<text x="${shape.text.x}" y="${shape.text.y}" font-size="${shape.text.size}" font-family="system-ui, sans-serif" font-weight="600" fill="${MARK_COLOR}" stroke="#fff" stroke-width="4" paint-order="stroke" dominant-baseline="hanging">${escapeXml(shape.text.value)}</text>`;
    return `<path d="${shape.d}" fill="none" stroke="${MARK_COLOR}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${frame.width}" height="${height}" viewBox="0 0 ${frame.width} ${height}" style="position:absolute;left:0;top:0;z-index:2147483647;pointer-events:none">${parts.join("")}</svg>`;
}

/** Where the picture of a sketch should scroll to so its marks show: a little above the highest one. */
export function pictureScroll(marks: Mark[], frame: Size): number {
  if (!marks.length) return 0;
  const top = Math.min(...marks.flatMap((mark) => mark.points.map((point) => pagePixels(point, frame).y)));
  const bottom = Math.max(...marks.flatMap((mark) => mark.points.map((point) => pagePixels(point, frame).y)));
  // Everything fits in the first screenful: no scroll.
  if (bottom <= frame.height) return 0;
  return Math.max(0, Math.round(top - frame.height * 0.1));
}

/** Keeps a pen stroke's points at least PEN_STEP frame pixels apart, and no more than MAX_MARK_POINTS. */
export function thinStroke(points: Point[], frame: Size): Point[] {
  const kept: Point[] = [];
  for (const point of points) {
    const previous = kept.at(-1);
    if (previous) {
      const a = pagePixels(previous, frame);
      const b = pagePixels(point, frame);
      if (Math.hypot(a.x - b.x, a.y - b.y) < PEN_STEP) continue;
    }
    kept.push(point);
  }
  if (kept.length <= MAX_MARK_POINTS) return kept;
  const every = kept.length / MAX_MARK_POINTS;
  return Array.from({ length: MAX_MARK_POINTS }, (_, index) => kept[Math.min(kept.length - 1, Math.round(index * every))]!);
}

/** Parses stored marks; anything malformed reads as no marks. */
export function parseMarks(json: string): Mark[] {
  if (!json) return [];
  try {
    const value = JSON.parse(json) as unknown;
    if (!Array.isArray(value)) return [];
    return value.flatMap((item): Mark[] => {
      if (!item || typeof item !== "object") return [];
      const mark = item as Record<string, unknown>;
      if (!MARK_KINDS.includes(mark.kind as MarkKind) || !Array.isArray(mark.points)) return [];
      const points = mark.points.filter((point): point is Point => Boolean(point) && typeof (point as Point).x === "number" && typeof (point as Point).y === "number");
      if (!points.length) return [];
      return [{ kind: mark.kind as MarkKind, points, ...(typeof mark.text === "string" ? { text: mark.text } : {}), ...(typeof mark.said === "string" ? { said: mark.said } : {}) }];
    });
  } catch {
    return [];
  }
}
