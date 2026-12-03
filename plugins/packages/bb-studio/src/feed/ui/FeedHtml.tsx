// A text card's HTML body on the desktop. Studio cleaned it at publish; it is
// cleaned again here (src/feed/html.ts) and rebuilt as React elements from
// the allowlist, so nothing else can reach the page: no raw HTML is ever
// set. Links open in the browser through the card's `open`. The feed's one
// stylesheet (src/feed/html-style.ts) is put in the page once and reads the
// app's theme tokens, so light and dark follow the app.
import { createElement, useInsertionEffect, useMemo, type MouseEvent, type ReactNode } from "react";
import { cleanFeedHtml, type FeedHtmlNode } from "../html";
import { FEED_HTML_CSS } from "../html-style";

const STYLE_ID = "studio-feed-html";

/** Puts the feed's stylesheet in the document once (and refreshes it if a reload changed it). */
function useFeedHtmlStyle() {
  useInsertionEffect(() => {
    let style = document.getElementById(STYLE_ID) as HTMLStyleElement | null;
    if (!style) {
      style = document.createElement("style");
      style.id = STYLE_ID;
      document.head.append(style);
    }
    if (style.textContent !== FEED_HTML_CSS) style.textContent = FEED_HTML_CSS;
  }, []);
}

/** Cleaned nodes as React elements; links call `open`. */
export function feedHtmlElements(nodes: FeedHtmlNode[], open: (href: string, title: string) => void, key = ""): ReactNode[] {
  return nodes.map((node, index) => {
    if (typeof node === "string") return node;
    const id = `${key}${index}`;
    const { tag, attrs } = node;
    const props: Record<string, unknown> = { key: id };
    if (attrs.class) props.className = attrs.class;
    if (tag === "a" && attrs.href) {
      const href = attrs.href;
      Object.assign(props, {
        href, target: "_blank", rel: "noopener noreferrer nofollow", title: href,
        onClick: (event: MouseEvent) => { event.preventDefault(); open(href, href); },
      });
    }
    if (tag === "img") Object.assign(props, { src: attrs.src, alt: attrs.alt ?? "", loading: "lazy", decoding: "async", referrerPolicy: "no-referrer" });
    if (attrs.colspan) props.colSpan = Number(attrs.colspan);
    if (attrs.rowspan) props.rowSpan = Number(attrs.rowspan);
    if (tag === "img" || tag === "br" || tag === "hr") return createElement(tag, props);
    return createElement(tag, props, ...feedHtmlElements(node.children, open, `${id}.`));
  });
}

export function FeedHtml({ html, open }: { html: string; open(href: string, title: string): void }) {
  useFeedHtmlStyle();
  // Cleaned once per HTML, not on every render of the card.
  const nodes = useMemo(() => cleanFeedHtml(html).nodes, [html]);
  return <div className="feed-html select-text" data-testid="feed-html">{feedHtmlElements(nodes, open)}</div>;
}
