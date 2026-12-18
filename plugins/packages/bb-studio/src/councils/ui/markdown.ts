import { marked } from "marked";

marked.setOptions({ breaks: true, gfm: true });

const ALLOWED_TAGS = new Set([
  "p",
  "br",
  "strong",
  "em",
  "b",
  "i",
  "code",
  "pre",
  "ul",
  "ol",
  "li",
  "blockquote",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "a",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "del",
  "span",
  "div",
]);

const VOID_TAGS = new Set(["br", "hr"]);

const DROP_CONTENT_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "svg",
  "math",
  "template",
  "noscript",
  "textarea",
  "title",
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  colon: ":",
  tab: "\t",
  newline: "\n",
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);?/giu, (match, body: string) => {
    const lower = body.toLowerCase();
    if (lower.startsWith("#x")) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
    if (lower.startsWith("#")) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
    return NAMED_ENTITIES[lower] ?? match;
  });
}

function escapeAttrValue(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/"/gu, "&quot;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;");
}

function isSafeHref(raw: string): boolean {
  const value = raw.trim();
  if (!value) return false;
  // Strip ASCII control characters and whitespace that browsers ignore in URL schemes.
  const normalized = value.replace(/[\u0000-\u0020\u007f]+/gu, "").toLowerCase();
  if (!normalized) return false;
  if (normalized.startsWith("#")) return true;
  if (normalized.startsWith("/")) return !normalized.startsWith("//");
  return (
    normalized.startsWith("http:") ||
    normalized.startsWith("https:") ||
    normalized.startsWith("mailto:")
  );
}

function sanitizeClassName(raw: string): string {
  return raw
    .split(/\s+/u)
    .filter((token) => /^[A-Za-z0-9_-]+$/u.test(token))
    .join(" ");
}

function filterAllowedAttrs(tag: string, rawAttrs: ReadonlyArray<[string, string]>): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const [rawName, rawValue] of rawAttrs) {
    const name = rawName.toLowerCase();
    if (seen.has(name)) continue;
    if (tag === "a" && name === "href") {
      if (isSafeHref(rawValue)) {
        out.push(["href", rawValue.trim()]);
        seen.add("href");
      }
    } else if (tag === "a" && name === "title") {
      out.push(["title", rawValue]);
      seen.add("title");
    } else if ((tag === "code" || tag === "pre") && name === "class") {
      const safe = sanitizeClassName(rawValue);
      if (safe) {
        out.push(["class", safe]);
        seen.add("class");
      }
    }
  }
  return out;
}

function sanitizeHtmlWithDom(html: string): string {
  const template = document.createElement("template");
  template.innerHTML = html;

  const cloneClean = (node: Node): Node | null => {
    if (node.nodeType === Node.TEXT_NODE) {
      return document.createTextNode(node.textContent ?? "");
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return null;
    }

    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (DROP_CONTENT_TAGS.has(tag)) {
      return null;
    }

    if (!ALLOWED_TAGS.has(tag)) {
      const frag = document.createDocumentFragment();
      for (const child of Array.from(el.childNodes)) {
        const cleanChild = cloneClean(child);
        if (cleanChild) frag.appendChild(cleanChild);
      }
      return frag;
    }

    const cleanEl = document.createElement(tag);
    const rawAttrs: Array<[string, string]> = [];
    for (const attr of Array.from(el.attributes)) {
      rawAttrs.push([attr.name, attr.value]);
    }
    for (const [name, value] of filterAllowedAttrs(tag, rawAttrs)) {
      cleanEl.setAttribute(name, value);
    }

    for (const child of Array.from(el.childNodes)) {
      const cleanChild = cloneClean(child);
      if (cleanChild) cleanEl.appendChild(cleanChild);
    }
    return cleanEl;
  };

  const container = document.createElement("div");
  for (const child of Array.from(template.content.childNodes)) {
    const cleanChild = cloneClean(child);
    if (cleanChild) container.appendChild(cleanChild);
  }
  return container.innerHTML;
}

function parseAttributes(raw: string): Array<[string, string]> {
  const attrs: Array<[string, string]> = [];
  let i = 0;
  const len = raw.length;
  while (i < len) {
    // Skip whitespace and stray slashes between attributes (e.g. `src=x/onerror=alert(1)`).
    while (i < len && /[\s/]/u.test(raw[i]!)) i++;
    if (i >= len) break;

    const nameStart = i;
    while (i < len && !/[\s=/>]/u.test(raw[i]!)) i++;
    const name = raw.slice(nameStart, i);
    if (!name) {
      i++;
      continue;
    }

    while (i < len && /\s/u.test(raw[i]!)) i++;
    let value = "";
    if (i < len && raw[i] === "=") {
      i++;
      while (i < len && /\s/u.test(raw[i]!)) i++;
      if (i < len && (raw[i] === '"' || raw[i] === "'")) {
        const quote = raw[i]!;
        i++;
        const valStart = i;
        while (i < len && raw[i] !== quote) i++;
        value = decodeHtmlEntities(raw.slice(valStart, i));
        if (i < len && raw[i] === quote) i++;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/u.test(raw[i]!)) i++;
        value = decodeHtmlEntities(raw.slice(valStart, i));
      }
    }
    attrs.push([name, value]);
  }
  return attrs;
}

export function sanitizeHtmlFallback(html: string): string {
  const out: string[] = [];
  const dropStack: string[] = [];
  let i = 0;
  const len = html.length;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      if (dropStack.length === 0) out.push(html.slice(i));
      break;
    }

    if (lt > i && dropStack.length === 0) {
      out.push(html.slice(i, lt));
    }

    // HTML comments
    if (html.startsWith("<!--", lt)) {
      const endComment = html.indexOf("-->", lt + 4);
      i = endComment === -1 ? len : endComment + 3;
      continue;
    }

    // Doctype / CDATA / processing instruction
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const gt = html.indexOf(">", lt + 2);
      i = gt === -1 ? len : gt + 1;
      continue;
    }

    // Find the matching `>` respecting quoted attribute values
    let j = lt + 1;
    let quote: string | null = null;
    while (j < len) {
      const ch = html[j]!;
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
      j++;
    }

    if (j >= len) {
      // Unclosed `<` — escape as text if not inside a dropped subtree
      if (dropStack.length === 0) out.push("&lt;", html.slice(lt + 1));
      break;
    }

    const inside = html.slice(lt + 1, j).trim();
    i = j + 1;
    if (!inside) continue;

    const isClosing = inside.startsWith("/");
    const body = isClosing ? inside.slice(1).trim() : inside;
    const tagMatch = /^([A-Za-z][A-Za-z0-9:-]*)/u.exec(body);
    if (!tagMatch) continue;
    const tag = tagMatch[1]!.toLowerCase();

    if (isClosing) {
      if (dropStack.length > 0) {
        const idx = dropStack.lastIndexOf(tag);
        if (idx !== -1) {
          dropStack.length = idx;
        }
        continue;
      }
      if (ALLOWED_TAGS.has(tag) && !VOID_TAGS.has(tag)) {
        out.push(`</${tag}>`);
      }
      continue;
    }

    const rest = body.slice(tagMatch[0].length);
    const selfClosing = /\/\s*$/u.test(rest);

    if (DROP_CONTENT_TAGS.has(tag)) {
      if (!selfClosing) {
        dropStack.push(tag);
      }
      continue;
    }

    if (dropStack.length > 0) {
      continue;
    }

    if (!ALLOWED_TAGS.has(tag)) {
      continue;
    }

    const attrRaw = selfClosing ? rest.replace(/\/\s*$/u, "") : rest;
    const allowedAttrs = filterAllowedAttrs(tag, parseAttributes(attrRaw));
    const serializedAttrs = allowedAttrs
      .map(([name, val]) => ` ${name}="${escapeAttrValue(val)}"`)
      .join("");
    out.push(`<${tag}${serializedAttrs}>`);
  }

  return out.join("");
}

export function sanitizeHtml(html: string): string {
  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    return sanitizeHtmlWithDom(html);
  }
  return sanitizeHtmlFallback(html);
}

export function cleanAssistantMarkdown(text: string): string {
  // Strip raw `::next{...}` directive lines that agents sometimes append.
  return text.replace(/^\s*::next\{[^\n]*\}\s*$/gmu, "").trim();
}

const MARKDOWN_HTML_CACHE_MAX = 200;
const markdownHtmlCache = new Map<string, string>();

export function renderMarkdownHtml(text: string): string {
  const cached = markdownHtmlCache.get(text);
  if (cached !== undefined) {
    markdownHtmlCache.delete(text);
    markdownHtmlCache.set(text, cached);
    return cached;
  }
  const raw = marked.parse(cleanAssistantMarkdown(text), { async: false });
  const html = sanitizeHtml(String(raw));
  markdownHtmlCache.set(text, html);
  if (markdownHtmlCache.size > MARKDOWN_HTML_CACHE_MAX) {
    const oldest = markdownHtmlCache.keys().next().value;
    if (oldest !== undefined) markdownHtmlCache.delete(oldest);
  }
  return html;
}
