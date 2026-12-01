// A publisher's custom card, safe by construction.
//
// HTML is never run or framed. It's parsed into an inert document
// (DOMParser: no scripts, no loads) and rebuilt as React elements from a
// strict allowlist: p, h1–h4, ul/ol/li, strong/em/code/pre, br, hr, table
// elements, and img with a data:image src. The only attributes kept are alt
// (img) and colspan (table cells). Anything else is dropped (an unknown
// element's text stays; script, style, svg, math and the like go whole), and
// then the card says so and shows the item's summary.
//
// A mini app card doesn't run in the feed in v1: it shows the summary with
// Open, which opens the app in a Workbench tab, where mini apps already run.
// (Running it here needs a host guard on subframe navigation.)
import { createElement, useMemo, type ReactNode } from "react";
import type { z } from "zod";
import { miniHref } from "../../minis/shared";
import type { feedPayloadSchemas } from "../contract";

type CustomPayload = z.output<(typeof feedPayloadSchemas)["custom"]>;

const ALLOWED = new Set(["p", "h1", "h2", "h3", "h4", "ul", "ol", "li", "strong", "em", "code", "pre", "br", "hr", "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption", "img"]);
const VOID = new Set(["br", "hr", "img"]);
/** Dropped with everything inside: their contents aren't card text. */
const DROP_WHOLE = new Set(["script", "style", "svg", "math", "template", "iframe", "frame", "frameset", "object", "embed", "noscript", "head", "title", "textarea", "select", "option", "button", "form", "video", "audio", "canvas", "portal", "link", "meta", "base"]);
const DATA_IMAGE = /^data:image\/(png|gif|jpeg|webp);base64,[a-z0-9+/=\s]+$/i;
const MAX_NODES = 2000;
const HTML_NS = "http://www.w3.org/1999/xhtml";
/** Table parts take no text children (a whitespace text node there is invalid DOM nesting). */
const NO_TEXT = new Set(["table", "thead", "tbody", "tfoot", "tr", "ul", "ol"]);

export interface CardContent { nodes: ReactNode[]; dropped: boolean }

/** The card's HTML as React elements from the allowlist, and whether anything was left out. */
export function cardContent(html: string): CardContent {
  const doc = new DOMParser().parseFromString(`<!doctype html><body>${html}</body>`, "text/html");
  let dropped = false;
  let count = 0;
  const build = (node: Node, key: string, parent = ""): ReactNode[] => {
    if (++count > MAX_NODES) { dropped = true; return []; }
    if (node.nodeType === 3) return NO_TEXT.has(parent) && !(node.textContent ?? "").trim() ? [] : [node.textContent ?? ""];
    if (node.nodeType !== 1) { if (node.nodeType !== 8) dropped = true; return []; }
    const element = node as Element;
    const tag = element.tagName.toLowerCase();
    const children = () => [...element.childNodes].flatMap((child, index) => build(child, `${key}.${index}`, ALLOWED.has(tag) ? tag : parent));
    if (DROP_WHOLE.has(tag) || (element.namespaceURI && element.namespaceURI !== HTML_NS)) { dropped = true; return []; }
    if (!ALLOWED.has(tag)) { dropped = true; return children(); }
    const props: Record<string, unknown> = { key };
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      if (tag === "img" && name === "alt") props.alt = attribute.value.slice(0, 300);
      else if (tag === "img" && name === "src" && DATA_IMAGE.test(attribute.value.trim())) props.src = attribute.value.trim();
      else if ((tag === "td" || tag === "th") && name === "colspan" && /^\d{1,2}$/.test(attribute.value) && Number(attribute.value) >= 1) props.colSpan = Number(attribute.value);
      else dropped = true;
    }
    if (tag === "img") {
      if (!props.src) { dropped = true; return []; }
      return [createElement("img", { ...props, className: "max-w-full" })];
    }
    return [VOID.has(tag) ? createElement(tag, props) : createElement(tag, props, ...children())];
  };
  const nodes = [...doc.body.childNodes].flatMap((child, index) => build(child, String(index)));
  return { nodes, dropped };
}

export function CustomCard({ payload, summary, onOpen }: { payload: CustomPayload; summary: string; onOpen(href: string, title: string): void }) {
  // Parsed once per HTML, not on every render of the card.
  const html = payload.card.type === "html" ? payload.card.html : null;
  const content = useMemo(() => (html === null ? null : cardContent(html)), [html]);
  if (payload.card.type === "mini") {
    const href = miniHref(payload.card.miniId);
    return (
      <div className="flex items-center gap-3 rounded-md border border-border bg-muted/30 px-3 py-2.5" data-testid="feed-custom-mini">
        <p className="min-w-0 flex-1 text-[13px] text-foreground/80">{summary}</p>
        <button type="button" data-testid="feed-custom-open" className="shrink-0 rounded-md border border-border px-2.5 py-1 text-[12.5px] hover:bg-state-hover" onClick={() => onOpen(href, "App")}>Open</button>
      </div>
    );
  }
  if (!content) return null;
  const { nodes, dropped } = content;
  return (
    <div data-testid="feed-custom-html">
      <div className="text-[13.5px] leading-relaxed [&_h1]:text-base [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold [&_h4]:font-medium [&_li]:ml-5 [&_ol]:list-decimal [&_p+p]:mt-2 [&_pre]:overflow-x-auto [&_pre]:rounded [&_pre]:bg-muted/50 [&_pre]:p-2 [&_table]:w-full [&_td]:border-t [&_td]:border-border [&_td]:py-1 [&_th]:text-left [&_th]:font-medium [&_ul]:list-disc">
        {nodes}
      </div>
      {dropped ? <p className="mt-2 text-[12px] text-muted-foreground" data-testid="feed-custom-dropped">Part of this card isn't shown. {summary}</p> : null}
    </div>
  );
}
