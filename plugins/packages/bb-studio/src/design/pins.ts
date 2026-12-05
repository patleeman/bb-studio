// Where a comment's pin sits on a screen, and how its element reads to an
// agent. A pin keeps two anchors: the point inside the element that was
// clicked (so it follows the element when the screen reflows) and the point
// as a percent of the frame (so it still lands near the spot when the
// element is gone after a rewrite). Shared by the canvas and the server.

export type Point = { x: number; y: number };
export type Rect = { x: number; y: number; width: number; height: number };
export type Size = { width: number; height: number };

/** What a pin stores about where it was dropped. */
export type PinAnchor = {
  /** Percent of the frame's width and height, 0–100. */
  x: number;
  y: number;
  /** The point inside the element's box, 0–1 of its width and height. */
  elementX: number;
  elementY: number;
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
/** One decimal is finer than a pixel on any frame up to 1000px; two keep 0–1 fractions as precise. */
const round = (value: number, places: number) => Math.round(value * 10 ** places) / 10 ** places;

/** Where a click at `point` (frame pixels) on an element at `rect` pins, in a frame of `frame` size. */
export function pinAnchor(point: Point, rect: Rect, frame: Size): PinAnchor {
  return {
    x: round(clamp(frame.width ? (point.x / frame.width) * 100 : 0, 0, 100), 1),
    y: round(clamp(frame.height ? (point.y / frame.height) * 100 : 0, 0, 100), 1),
    elementX: round(rect.width ? clamp((point.x - rect.x) / rect.width, 0, 1) : 0.5, 3),
    elementY: round(rect.height ? clamp((point.y - rect.y) / rect.height, 0, 1) : 0.5, 3),
  };
}

/** The anchors a stored comment has; older comments have no point. */
export type PinSource = { x: number | null; y: number | null; elementX: number | null; elementY: number | null };

/**
 * Where a pin shows now, as a percent of the frame, or null when it can't be
 * placed or sits outside the frame (scrolled away).
 * `rect` is the element's box now (frame pixels), null when its selector finds
 * nothing, undefined while the frame hasn't answered yet.
 */
export function pinPosition(comment: PinSource, rect: Rect | null | undefined, frame: Size): Point | null {
  if (!frame.width || !frame.height) return null;
  let point: Point | null = null;
  if (rect && comment.elementX !== null && comment.elementY !== null) {
    point = { x: rect.x + rect.width * comment.elementX, y: rect.y + rect.height * comment.elementY };
  } else if (comment.x !== null && comment.y !== null) {
    // The element is gone (or the frame hasn't answered): the spot on the frame still means something.
    if (rect === undefined && comment.elementX !== null) return null;
    point = { x: (comment.x / 100) * frame.width, y: (comment.y / 100) * frame.height };
  } else if (rect) {
    // Pinned before pins kept a point: the element's top right corner, as they showed then.
    point = { x: rect.x + rect.width, y: rect.y };
  }
  if (!point) return null;
  if (point.x < 0 || point.y < 0 || point.x > frame.width || point.y > frame.height) return null;
  return { x: (point.x / frame.width) * 100, y: (point.y / frame.height) * 100 };
}

/** Readable words for ARIA roles an agent would otherwise have to decode. */
const ROLE_WORDS: Record<string, string> = {
  textbox: "text field",
  searchbox: "search field",
  combobox: "dropdown",
  listbox: "list",
  listitem: "list item",
  menuitem: "menu item",
  img: "image",
  banner: "header",
  contentinfo: "footer",
  complementary: "sidebar",
  navigation: "navigation",
  region: "section",
  main: "main area",
  gridcell: "cell",
  columnheader: "column header",
  rowheader: "row header",
  tabpanel: "tab panel",
  progressbar: "progress bar",
};

/** Roles whose text is a whole region's, not a name. */
const CONTAINERS = new Set(["main", "navigation", "banner", "contentinfo", "complementary", "region", "form", "list", "table", "article", "dialog", "tabpanel", "listbox", "grid", "group", "toolbar", "menu", "tablist"]);

/** Roles plain tags imply, for comments that didn't record one. */
const TAG_ROLES: Record<string, string> = { button: "button", a: "link", img: "img", input: "textbox", textarea: "textbox", select: "combobox", nav: "navigation", li: "listitem", p: "paragraph" };

/** An element's tag from its markup: `<button class="x">` gives "button". */
export function tagOf(html: string): string {
  return /^\s*<([a-zA-Z][a-zA-Z0-9-]*)/.exec(html)?.[1]?.toLowerCase() ?? "";
}

const quoted = (text: string, max = 80) => {
  const clean = text.replace(/\s+/g, " ").trim();
  return `"${clean.length > max ? `${clean.slice(0, max - 1)}…` : clean}"`;
};

/**
 * The element as a person would name it: `the "Hand off to thread" button`,
 * `a text field`, `the <div> with text "Total"`. Empty when nothing is known.
 */
export function describeElement(element: { role: string; name: string; text: string; html: string }): string {
  const tag = tagOf(element.html);
  // Comments from before pins kept a role still have their markup's tag.
  const role = element.role.trim().toLowerCase() || TAG_ROLES[tag] || (/^h[1-6]$/.test(tag) ? "heading" : "");
  // A landmark or a list holds a whole region's text, which names nothing; only its own label does.
  const name = element.name.trim() || (CONTAINERS.has(role) ? "" : element.text.trim());
  if (role) {
    const word = ROLE_WORDS[role] ?? role;
    if (!name && CONTAINERS.has(role)) return `the ${word}`;
    return name ? `the ${quoted(name)} ${word}` : `${/^[aeiou]/.test(word) ? "an" : "a"} ${word}`;
  }
  if (!tag) return name ? `the element with text ${quoted(name)}` : "";
  return name ? `the <${tag}> with text ${quoted(name)}` : `the <${tag}> element`;
}

/** The pin's point as words for an agent: "72% across, 41% down (x 1037, y 369 of the 1440×900 frame)". */
export function describePosition(anchor: { x: number; y: number }, frame: Size): string {
  const px = (percent: number, size: number) => Math.round((percent / 100) * size);
  return `${Math.round(anchor.x)}% across, ${Math.round(anchor.y)}% down (x ${px(anchor.x, frame.width)}, y ${px(anchor.y, frame.height)} of the ${frame.width}×${frame.height} frame)`;
}
