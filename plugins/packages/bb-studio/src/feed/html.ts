// Feed HTML: a text card's rich body, cleaned with one strict allowlist.
//
// Publishers send structure and Studio's classes, never styling. Studio
// cleans the HTML when it is published (src/feed/validate.ts), the desktop
// cleans it again and draws what's left as React elements (ui/FeedHtml.tsx),
// and the phone draws the cleaned HTML in a WKWebView with no JavaScript.
// Every client styles it with the one stylesheet (./html-style.ts).
//
// The allowlist:
//   h2 h3 h4 p br hr ul ol li strong em b i code pre blockquote
//   a (href: https only; it opens in the browser)
//   table thead tbody tr th td (colspan, rowspan)
//   figure figcaption img (src: https only, alt; loaded lazily)
//   span and div, with Studio's classes only (FEED_HTML_CLASSES)
// h1 reads as h2, h5 and h6 as h4, and the plain block containers
// (section, article, header, footer…) as div. Script, style, svg, math,
// iframes, forms and the like go whole; any other element is unwrapped
// (its text stays). Every other attribute goes: style, on…, id, a class
// that isn't Studio's.
//
// Pure: no DOM, no React. A forgiving tokenizer reads the HTML into a
// bounded tree (at most FEED_HTML_MAX_DEPTH open elements and
// FEED_HTML_MAX_NODES nodes), and only the allowlist is written back, its
// text and attribute values escaped. Whatever a browser would have made of
// the original, the output holds nothing else.
import { FEED_BRIEF_ACCENTS, FEED_HTML_TONES } from "./contract";
import { markdownText, markdownTarget } from "./brief";

export const FEED_HTML_MAX_DEPTH = 32;
export const FEED_HTML_MAX_NODES = 4000;
const MAX_URL = 2000;
const MAX_ALT = 300;
const MAX_WARNINGS = 8;

/** The elements kept. */
export const FEED_HTML_TAGS = [
  "h2", "h3", "h4", "p", "br", "hr", "ul", "ol", "li", "strong", "em", "b", "i", "code", "pre", "blockquote",
  "a", "table", "thead", "tbody", "tr", "th", "td", "figure", "figcaption", "img", "span", "div",
] as const;
export type FeedHtmlTag = (typeof FEED_HTML_TAGS)[number];

/**
 * Studio's classes, by element. A div: a callout (with a tone), stats (a row
 * of stat tiles, each a label and a value), kv (a key-value list: its
 * children alternate key, value), cols (two columns on a wide screen,
 * stacked on the phone), muted. A span: a badge (with an accent), muted, a
 * stat's label and value; an accent alone tints a span's text.
 */
export const FEED_HTML_CLASSES = {
  div: ["callout", ...FEED_HTML_TONES, "stats", "stat", "label", "value", "kv", "cols", "muted"],
  span: ["badge", ...FEED_BRIEF_ACCENTS, "muted", "label", "value"],
} as const satisfies Partial<Record<FeedHtmlTag, readonly string[]>>;

/** A cleaned node: text, or an allowed element with its kept attributes. */
export type FeedHtmlNode = string | FeedHtmlElement;
export interface FeedHtmlElement {
  tag: FeedHtmlTag;
  /** class (Studio's), href (a), src and alt (img), colspan and rowspan (th, td). */
  attrs: { class?: string; href?: string; src?: string; alt?: string; colspan?: string; rowspan?: string };
  children: FeedHtmlNode[];
}

export interface FeedHtmlClean {
  nodes: FeedHtmlNode[];
  /** What was left out, for the publisher ("<script>", "style attribute"…); at most a few. */
  removed: string[];
  /** The HTML was too long or too deep: the rest was left out. */
  truncated: boolean;
}

const ALLOWED = new Set<string>(FEED_HTML_TAGS);
const VOID = new Set(["br", "hr", "img", "meta", "link", "input", "base", "col", "area", "wbr", "source", "embed", "param", "track", "keygen"]);
/** Their contents are text up to their own end tag, and all of them go whole. */
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext"]);
/** Dropped with everything inside: their contents aren't the card's words. */
const DROP_WHOLE = new Set([
  ...RAW_TEXT, "svg", "math", "template", "frame", "frameset", "object", "embed", "applet", "head", "select", "option", "optgroup",
  "datalist", "button", "form", "input", "video", "audio", "source", "track", "canvas", "portal", "link", "meta", "base", "dialog",
  "map", "area", "slot",
]);
/** Read as another allowed element. */
const RENAME: Record<string, FeedHtmlTag> = {
  h1: "h2", h5: "h4", h6: "h4", tfoot: "tbody",
  section: "div", article: "div", header: "div", footer: "div", main: "div", aside: "div", nav: "div", address: "div",
  center: "div", details: "div", summary: "div", dl: "div", dt: "div", dd: "div", hgroup: "div",
};
/** Attributes a publisher may send that Studio sets itself: dropped without a word. */
const QUIET = new Set(["target", "rel", "loading", "decoding", "referrerpolicy", "width", "height", "title", "lang", "dir", "scope"]);
const BLOCKS = ["p", "div", "ul", "ol", "table", "pre", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "figure", "section",
  "article", "header", "footer", "main", "aside", "nav", "address", "center", "details", "dl", "figcaption", "hgroup"];
/** Opening one closes an open one of the group (an unclosed <p>, <li>, <td>…), unless a table or list lies between. */
const HEADINGS = ["h1", "h2", "h3", "h4", "h5", "h6"];
const CLOSES: Record<string, Set<string>> = {
  ...Object.fromEntries(BLOCKS.map((tag) => [tag, new Set(["p"])])),
  ...Object.fromEntries(HEADINGS.map((tag) => [tag, new Set(["p", ...HEADINGS])])),
  li: new Set(["li", "p"]), dt: new Set(["dt", "dd", "p"]), dd: new Set(["dt", "dd", "p"]), a: new Set(["a"]),
  td: new Set(["td", "th"]), th: new Set(["td", "th"]), tr: new Set(["tr", "td", "th"]),
  thead: new Set(["tbody", "tfoot", "thead", "tr", "td", "th"]), tbody: new Set(["thead", "tfoot", "tbody", "tr", "td", "th"]),
  tfoot: new Set(["thead", "tbody", "tfoot", "tr", "td", "th"]),
};
/** An open one of these hides what's under it from an implied close (an <li> in a nested list doesn't close the outer one). */
const SCOPES = new Set(["table", "td", "th", "ul", "ol"]);
const HTTPS = /^https:\/\/[^\s"'<>\\`\u0000-\u001f\u007f]+$/i;

// MARK: Parsing

interface Raw { tag: string; attrs: [string, string][]; children: (Raw | string)[] }

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: "\u00a0", mdash: "—", ndash: "–", hellip: "…", rsquo: "’", lsquo: "‘",
  rdquo: "”", ldquo: "“", middot: "·", bull: "•", copy: "©", reg: "®", trade: "™", times: "×", divide: "÷", deg: "°", plusmn: "±",
  larr: "←", rarr: "→", uarr: "↑", darr: "↓", harr: "↔", check: "✓", euro: "€", pound: "£", yen: "¥", cent: "¢", sect: "§",
  para: "¶", laquo: "«", raquo: "»", ensp: "\u2002", emsp: "\u2003", thinsp: "\u2009", zwj: "\u200d", zwnj: "\u200c", minus: "−",
  le: "≤", ge: "≥", ne: "≠", asymp: "≈", infin: "∞", frac12: "½", frac14: "¼", frac34: "¾", hearts: "♥", star: "☆",
};

/** HTML character references: the named ones above and every numeric one; anything else stays as written. */
export function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,31});?/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      if (!Number.isFinite(code) || code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "\ufffd";
      return String.fromCodePoint(code);
    }
    const named = NAMED[name.toLowerCase()];
    return named !== undefined && (whole.endsWith(";") || name.toLowerCase() in { amp: 1, lt: 1, gt: 1, quot: 1, nbsp: 1 }) ? named : whole;
  });
}

const isSpace = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
const isLetter = (c: string | undefined) => !!c && ((c >= "a" && c <= "z") || (c >= "A" && c <= "Z"));

/**
 * A forgiving tokenizer and tree builder: tags, attributes, text, comments
 * and character references. Linear in the input; the open-element stack
 * never passes FEED_HTML_MAX_DEPTH and the tree never passes
 * FEED_HTML_MAX_NODES nodes (past either, the rest is left out).
 */
function parse(html: string): { root: Raw; truncated: boolean } {
  const s = html.replace(/\r\n?/g, "\n").replaceAll("\u0000", "\ufffd");
  const n = s.length;
  const root: Raw = { tag: "body", attrs: [], children: [] };
  const stack: Raw[] = [root];
  let truncated = false;
  let count = 0;
  let textStart = -1;
  let i = 0;

  const attach = (node: Raw | string): boolean => {
    if (++count > FEED_HTML_MAX_NODES) { truncated = true; return false; }
    stack[stack.length - 1]!.children.push(node);
    return true;
  };
  const flush = (end: number): boolean => {
    const start = textStart;
    textStart = -1;
    return start < 0 || start >= end || attach(decodeEntities(s.slice(start, end)));
  };
  /** A close tag's element: the innermost open one with its name. */
  const openIndex = (name: string): number => {
    for (let at = stack.length - 1; at > 0; at--) if (stack[at]!.tag === name) return at;
    return -1;
  };
  /** What an opening tag implies closed: the outermost open one of its group, short of a table or list (an <tr> closes the open row, not just its cell). */
  const impliedIndex = (group: Set<string>): number => {
    let found = -1;
    for (let at = stack.length - 1; at > 0; at--) {
      const tag = stack[at]!.tag;
      if (group.has(tag)) found = at;
      else if (SCOPES.has(tag)) break;
    }
    return found;
  };

  scan: while (i < n) {
    if (s[i] !== "<" || i + 1 >= n) {
      if (textStart < 0) textStart = i;
      i++;
      continue;
    }
    if (s.startsWith("<!--", i)) {
      if (!flush(i)) break scan;
      const end = s.indexOf("-->", i + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (s[i + 1] === "!" || s[i + 1] === "?") {
      if (!flush(i)) break scan;
      const end = s.indexOf(">", i + 2);
      i = end < 0 ? n : end + 1;
      continue;
    }
    const closing = s[i + 1] === "/";
    const nameStart = closing ? i + 2 : i + 1;
    if (!isLetter(s[nameStart])) {
      if (textStart < 0) textStart = i;
      i++;
      continue;
    }
    if (!flush(i)) break scan;
    let j = nameStart;
    while (j < n && !isSpace(s[j]) && s[j] !== "/" && s[j] !== ">") j++;
    const name = s.slice(nameStart, j).toLowerCase();
    const attrs: [string, string][] = [];
    while (j < n && s[j] !== ">") {
      if (isSpace(s[j]) || s[j] === "/") { j++; continue; }
      const keyStart = j;
      while (j < n && !isSpace(s[j]) && s[j] !== "=" && s[j] !== ">" && s[j] !== "/") j++;
      // A key may start with "=" (`<a =x>`): read it as part of the key.
      if (j === keyStart) j++;
      const key = s.slice(keyStart, j).toLowerCase();
      while (j < n && isSpace(s[j])) j++;
      let value = "";
      if (s[j] === "=") {
        j++;
        while (j < n && isSpace(s[j])) j++;
        if (s[j] === "\"" || s[j] === "'") {
          const quote = s[j]!;
          const end = s.indexOf(quote, j + 1);
          value = s.slice(j + 1, end < 0 ? n : end);
          j = end < 0 ? n : end + 1;
        } else {
          const valueStart = j;
          while (j < n && !isSpace(s[j]) && s[j] !== ">") j++;
          value = s.slice(valueStart, j);
        }
      }
      if (key && attrs.length < 32) attrs.push([key, decodeEntities(value)]);
    }
    i = j + 1;
    if (closing) {
      const at = openIndex(name);
      if (at > 0) stack.length = at;
      continue;
    }
    const group = CLOSES[name];
    if (group) {
      const at = impliedIndex(group);
      if (at > 0) stack.length = at;
    }
    if (RAW_TEXT.has(name)) {
      // Its contents run to its own end tag (`</name` then a space, "/" or ">"); all of it goes.
      const end = new RegExp(`</${name}(?=[\\s/>]|$)`, "gi");
      end.lastIndex = i;
      const found = end.exec(s);
      const gt = found ? s.indexOf(">", found.index) : -1;
      i = found && gt >= 0 ? gt + 1 : n;
      if (!attach({ tag: name, attrs, children: [] })) break scan;
      continue;
    }
    const opens = !VOID.has(name);
    if (opens && stack.length > FEED_HTML_MAX_DEPTH) {
      // Too deep: left out, and said so. Its text goes to the deepest element kept.
      truncated = true;
      continue;
    }
    const node: Raw = { tag: name, attrs, children: [] };
    if (!attach(node)) break scan;
    // `<div/>` opens a div all the same (only void elements close themselves), as in a browser.
    if (opens) stack.push(node);
  }
  if (!truncated) flush(n);
  return { root, truncated };
}

// MARK: The allowlist

const httpsUrl = (value: string): string | null => {
  const url = value.trim();
  if (url.length > MAX_URL || !HTTPS.test(url)) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname ? url : null;
  } catch {
    return null;
  }
};
const span = (value: string): string | null => (/^\d{1,2}$/.test(value.trim()) && Number(value) >= 1 ? String(Number(value)) : null);

/** Table parts and lists take no whitespace text, and table parts no text at all. */
const TABLE_PARTS = new Set(["table", "thead", "tbody", "tr"]);
const LISTS = new Set(["ul", "ol"]);

/** The HTML as the allowlist keeps it, with what was left out. */
export function cleanFeedHtml(html: string): FeedHtmlClean {
  const { root, truncated } = parse(html);
  const removed = new Set<string>();
  const note = (what: string) => { if (removed.size < MAX_WARNINGS) removed.add(what); };

  const element = (tag: FeedHtmlTag, attrs: FeedHtmlElement["attrs"], children: FeedHtmlNode[]): FeedHtmlElement => ({ tag, attrs, children });
  const isCell = (node: FeedHtmlNode): node is FeedHtmlElement => typeof node !== "string" && (node.tag === "td" || node.tag === "th");
  const isRow = (node: FeedHtmlNode): node is FeedHtmlElement => typeof node !== "string" && node.tag === "tr";
  const blank = (node: FeedHtmlNode) => typeof node === "string" && !node.trim();

  /** Cells and stray content sorted into rows: a cell outside a row gets one; anything else goes to `before`. */
  const rowsOf = (children: FeedHtmlNode[], before: FeedHtmlNode[]): FeedHtmlElement[] => {
    const rows: FeedHtmlElement[] = [];
    let open: FeedHtmlElement | null = null;
    for (const child of children) {
      if (blank(child)) continue;
      if (isRow(child)) { open = null; rows.push(child); }
      else if (isCell(child)) {
        if (!open) { open = element("tr", {}, []); rows.push(open); }
        open.children.push(child);
      } else before.push(child);
    }
    return rows;
  };
  /** A table's parts in order: a thead, then bodies; rows and cells outside one go in a body; anything else goes before the table (as a browser does). */
  const table = (children: FeedHtmlNode[]): FeedHtmlNode[] => {
    const before: FeedHtmlNode[] = [];
    const parts: FeedHtmlElement[] = [];
    let loose: FeedHtmlNode[] = [];
    const settle = () => {
      const rows = rowsOf(loose, before);
      if (rows.length) parts.push(element("tbody", {}, rows));
      loose = [];
    };
    for (const child of children) {
      if (typeof child !== "string" && (child.tag === "thead" || child.tag === "tbody")) {
        settle();
        const rows = rowsOf(child.children, before);
        if (rows.length) parts.push(element(child.tag, {}, rows));
      } else loose.push(child);
    }
    settle();
    return parts.length ? [...before, element("table", {}, parts)] : before;
  };
  /** Where each table part may stand; elsewhere it is unwrapped. */
  const PLACE: Record<string, Set<string>> = {
    thead: new Set(["table"]), tbody: new Set(["table"]), tr: new Set(["table", "thead", "tbody"]),
    td: new Set(["table", "thead", "tbody", "tr"]), th: new Set(["table", "thead", "tbody", "tr"]),
  };

  const build = (node: Raw | string, parent: string): FeedHtmlNode[] => {
    if (typeof node === "string") {
      if (TABLE_PARTS.has(parent)) { if (node.trim()) note("text outside a table cell"); return []; }
      return LISTS.has(parent) && !node.trim() ? [] : [node];
    }
    const raw = node.tag;
    if (DROP_WHOLE.has(raw)) { note(`<${raw}>`); return []; }
    const tag = (RENAME[raw] ?? raw) as FeedHtmlTag;
    const children = (context: string) => node.children.flatMap((child) => build(child, context));
    if (!ALLOWED.has(tag)) { note(`<${raw}>`); return children(parent); }
    if (PLACE[tag] && !PLACE[tag]!.has(parent)) return children(parent);

    const attrs: FeedHtmlElement["attrs"] = {};
    for (const [name, value] of node.attrs) {
      if (name === "class" && (tag === "div" || tag === "span")) {
        const allowed: readonly string[] = FEED_HTML_CLASSES[tag];
        const tokens = [...new Set(value.split(/\s+/).filter(Boolean))];
        for (const token of tokens) if (!allowed.includes(token)) note(`class "${token.slice(0, 40)}"`);
        const kept = tokens.filter((token) => allowed.includes(token));
        if (kept.length) attrs.class = kept.join(" ");
      } else if (name === "href" && tag === "a") {
        const url = httpsUrl(value);
        if (url) attrs.href = url;
        else note("a link that isn't https");
      } else if (name === "src" && tag === "img") {
        const url = httpsUrl(value);
        if (url) attrs.src = url;
        else note("an image that isn't https");
      } else if (name === "alt" && tag === "img") {
        attrs.alt = value.slice(0, MAX_ALT);
      } else if ((name === "colspan" || name === "rowspan") && (tag === "td" || tag === "th") && span(value)) {
        attrs[name] = span(value)!;
      } else if (name === "style") {
        note("style attribute");
      } else if (name.startsWith("on")) {
        note("on… attribute");
      } else if (!QUIET.has(name) && !(name === "href" || name === "src" || name === "alt" || name === "colspan" || name === "rowspan")) {
        note(`${name.slice(0, 30)} attribute`);
      }
    }
    if (tag === "img") return attrs.src ? [element("img", attrs, [])] : [];
    if (tag === "br" || tag === "hr") return [element(tag, {}, [])];
    // A link without an https address is its words.
    if (tag === "a" && !attrs.href) return children(parent);
    const kids = children(tag);
    if (tag === "table") return table(kids);
    if (tag === "tr") {
      if (kids.some((kid) => !isCell(kid))) note("content outside a table cell");
      return [element("tr", {}, kids.filter(isCell))];
    }
    return [element(tag, attrs, kids)];
  };

  const nodes = root.children.flatMap((child) => build(child, ""));
  if (truncated) note("the rest (too long or too deep)");
  return { nodes, removed: [...removed], truncated };
}

/** Whether the cleaned HTML shows anything: words or an image. */
export function feedHtmlHasContent(nodes: FeedHtmlNode[]): boolean {
  return nodes.some((node) => (typeof node === "string" ? !!node.trim() : node.tag === "img" || node.tag === "hr" || feedHtmlHasContent(node.children)));
}

// MARK: Writing it back

const escapeText = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const escapeAttr = (text: string) => escapeText(text).replaceAll("\"", "&quot;");

/** The host an image would load from, for its placeholder ("Image from example.com"). */
export function feedHtmlImageHost(src: string): string {
  try {
    return new URL(src).host || "the web";
  } catch {
    return "the web";
  }
}

/** Cleaned nodes as HTML: only the allowlist, every value escaped. Links open in a new window, images load lazily. */
export function feedHtmlString(nodes: FeedHtmlNode[]): string {
  return nodes.map((node) => {
    if (typeof node === "string") return escapeText(node);
    const { tag, attrs } = node;
    let open = `<${tag}`;
    if (attrs.class) open += ` class="${escapeAttr(attrs.class)}"`;
    if (tag === "a" && attrs.href) open += ` href="${escapeAttr(attrs.href)}" target="_blank" rel="noopener noreferrer nofollow"`;
    if (tag === "img") {
      open += ` src="${escapeAttr(attrs.src ?? "")}"`;
      if (attrs.alt !== undefined) open += ` alt="${escapeAttr(attrs.alt)}"`;
      open += ` loading="lazy" decoding="async" referrerpolicy="no-referrer"`;
    }
    if (attrs.colspan) open += ` colspan="${attrs.colspan}"`;
    if (attrs.rowspan) open += ` rowspan="${attrs.rowspan}"`;
    open += ">";
    return tag === "br" || tag === "hr" || tag === "img" ? open : `${open}${feedHtmlString(node.children)}</${tag}>`;
  }).join("");
}

export interface FeedHtmlSanitized {
  /** The cleaned HTML; empty when nothing was left to show. */
  html: string;
  removed: string[];
}

/** A publisher's HTML, cleaned: what Studio stores and every client draws. */
export function sanitizeFeedHtml(html: string): FeedHtmlSanitized {
  const { nodes, removed } = cleanFeedHtml(html);
  return { html: feedHtmlHasContent(nodes) ? feedHtmlString(nodes).trim() : "", removed };
}

// MARK: Page Markdown

/** The plain words of nodes, their whitespace as written. */
export function feedHtmlText(nodes: FeedHtmlNode[]): string {
  return nodes.map((node) => (typeof node === "string" ? node : node.tag === "br" ? "\n" : feedHtmlText(node.children))).join("");
}

const classes = (node: FeedHtmlElement) => new Set((node.attrs.class ?? "").split(" ").filter(Boolean));
const INLINE = new Set<string>(["strong", "em", "b", "i", "code", "a", "span", "br", "img"]);

/** Moves the run's edge whitespace outside its marks, so `** x**` never happens. */
const wrap = (inner: string, mark: string) => {
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)!;
  return match[2] ? `${match[1]}${mark}${match[2]}${mark}${match[3]}` : inner;
};
const codeSpan = (text: string) => {
  const words = text.replace(/\s+/g, " ");
  if (!words.trim()) return "";
  const longest = Math.max(0, ...(words.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = words.startsWith("`") || words.endsWith("`") ? " " : "";
  return `${fence}${pad}${words}${pad}${fence}`;
};

/** Inline nodes as Markdown; `line`: one line (a heading, a table cell), so a break is a space. */
function inline(nodes: FeedHtmlNode[], line: boolean): string {
  return nodes.map((node) => {
    if (typeof node === "string") return markdownText(node);
    switch (node.tag) {
      case "br": return line ? " " : "\\\n";
      case "strong": case "b": return wrap(inline(node.children, line), "**");
      case "em": case "i": return wrap(inline(node.children, line), "*");
      case "code": return codeSpan(feedHtmlText(node.children));
      case "a": {
        const label = inline(node.children, true).trim() || markdownText(node.attrs.href!);
        return `[${label}](${markdownTarget(node.attrs.href!)})`;
      }
      case "img": return `![${markdownText(node.attrs.alt ?? "")}](${markdownTarget(node.attrs.src!)})`;
      case "span": return classes(node).has("badge") ? codeSpan(feedHtmlText(node.children)) : inline(node.children, line);
      default: return inline(node.children, line);
    }
  }).join("");
}

/** A paragraph's words, trimmed, each line's leading block mark escaped so it stays text. */
const paragraph = (text: string) => text.split("\n").map((each) => each.replace(/^[ \t]+/, "")
  .replace(/^([+\-=])/, "\\$1").replace(/^(\d+)([.)])(?=\s|$)/, "$1\\$2")).join("\n").trim();

/** Nodes as Markdown blocks: runs of inline nodes become paragraphs. */
function blocks(nodes: FeedHtmlNode[]): string[] {
  const out: string[] = [];
  let run: FeedHtmlNode[] = [];
  const flush = () => {
    const text = paragraph(inline(run, false).replace(/[ \t]+/g, " ").replace(/^\s*(\\\n\s*)+/, "").replace(/(\s*\\\n)+\s*$/, ""));
    if (text) out.push(text);
    run = [];
  };
  for (const node of nodes) {
    if (typeof node === "string" || INLINE.has(node.tag)) { run.push(node); continue; }
    flush();
    out.push(...block(node));
  }
  flush();
  return out;
}

const indent = (text: string, by: string, first = by) => text.split("\n").map((line, index) => (index === 0 ? first : line ? by : "") + line).join("\n");

function block(node: FeedHtmlElement): string[] {
  const one = (nodes: FeedHtmlNode[]) => inline(nodes, true).replace(/\s+/g, " ").trim();
  switch (node.tag) {
    case "h2": case "h3": case "h4": {
      const text = one(node.children);
      return text ? [`${"#".repeat(Number(node.tag[1]))} ${text}`] : [];
    }
    case "hr": return ["---"];
    case "ul": case "ol": return list(node);
    case "blockquote": return quote(blocks(node.children));
    case "pre": {
      const text = feedHtmlText(node.children).replace(/^\n/, "").replace(/\s+$/, "");
      const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
      const fence = "`".repeat(longest + 1);
      return text ? [`${fence}\n${text}\n${fence}`] : [];
    }
    case "table": return table(node);
    case "figcaption": {
      const text = one(node.children);
      return text ? [`*${text}*`] : [];
    }
    case "div": {
      const kind = classes(node);
      if (kind.has("callout")) return quote(blocks(node.children));
      if (kind.has("stats")) return stats(node);
      if (kind.has("kv")) return pairs(node);
      return blocks(node.children);
    }
    default: return blocks(node.children);
  }
}

const quote = (inner: string[]) => (inner.length ? [inner.join("\n\n").split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n")] : []);

function list(node: FeedHtmlElement): string[] {
  const items = node.children.filter((child) => typeof child !== "string" || child.trim());
  if (!items.length) return [];
  const lines = items.map((item, index) => {
    const marker = node.tag === "ol" ? `${index + 1}. ` : "- ";
    const inner = typeof item === "string" ? [paragraph(markdownText(item))] : item.tag === "li" ? blocks(item.children) : blocks([item]);
    return indent(inner.join("\n") || "", " ".repeat(marker.length), marker);
  });
  return [lines.join("\n")];
}

/** The text of a stat's (or any node's) descendants with one of Studio's classes. */
function classed(nodes: FeedHtmlNode[], name: string): FeedHtmlElement | null {
  for (const node of nodes) {
    if (typeof node === "string") continue;
    if (classes(node).has(name)) return node;
    const found = classed(node.children, name);
    if (found) return found;
  }
  return null;
}

function stats(node: FeedHtmlElement): string[] {
  const lines = node.children.flatMap((child) => {
    if (typeof child === "string") return child.trim() ? [`- ${markdownText(child.trim())}`] : [];
    const label = classed(child.children, "label");
    const value = classed(child.children, "value");
    if (!label && !value) {
      const text = inline(child.children, true).replace(/\s+/g, " ").trim();
      return text ? [`- ${text}`] : [];
    }
    const words = (part: FeedHtmlElement | null) => (part ? inline(part.children, true).replace(/\s+/g, " ").trim() : "");
    return [`- ${[words(label) && `${words(label)}:`, words(value) && wrap(words(value), "**")].filter(Boolean).join(" ")}`];
  });
  return lines.length ? [lines.join("\n")] : [];
}

function pairs(node: FeedHtmlElement): string[] {
  const parts = node.children.filter((child) => typeof child !== "string" || child.trim());
  const words = (part: FeedHtmlNode | undefined) => (part === undefined ? "" : inline([part], true).replace(/\s+/g, " ").trim());
  const lines: string[] = [];
  for (let at = 0; at < parts.length; at += 2) {
    const key = words(parts[at]);
    const value = words(parts[at + 1]);
    if (key || value) lines.push(`- ${key ? `${wrap(key, "**")}: ` : ""}${value}`.trimEnd());
  }
  return lines.length ? [lines.join("\n")] : [];
}

function table(node: FeedHtmlElement): string[] {
  const head = node.children.find((part) => typeof part !== "string" && part.tag === "thead") as FeedHtmlElement | undefined;
  const rows = node.children.flatMap((part) => (typeof part === "string" ? [] : part.children)).filter((row): row is FeedHtmlElement => typeof row !== "string" && row.tag === "tr");
  if (!rows.length) return [];
  const cells = (row: FeedHtmlElement) => row.children.flatMap((cell) => {
    if (typeof cell === "string") return [];
    const text = inline(cell.children, true).replace(/\s+/g, " ").trim();
    return [text, ...Array.from({ length: Number(cell.attrs.colspan ?? 1) - 1 }, () => "")];
  });
  const grid = rows.map(cells);
  const width = Math.max(1, ...grid.map((row) => row.length));
  const line = (row: string[]) => `| ${Array.from({ length: width }, (_, at) => row[at] ?? "").join(" | ")} |`;
  // The header: the thead's first row, else the first row.
  const headIndex = head ? rows.indexOf(head.children.find((row) => typeof row !== "string" && row.tag === "tr") as FeedHtmlElement) : 0;
  const top = Math.max(0, headIndex);
  const body = grid.filter((_, at) => at !== top);
  return [[line(grid[top]!), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`, ...body.map(line)].join("\n")];
}

/** Cleaned HTML as page Markdown: headings, paragraphs, lists, quotes, code, tables, links and images. What Save as page writes. */
export function feedHtmlMarkdown(html: string): string {
  const out = blocks(cleanFeedHtml(html).nodes).filter(Boolean);
  return out.length ? `${out.join("\n\n")}\n` : "";
}
