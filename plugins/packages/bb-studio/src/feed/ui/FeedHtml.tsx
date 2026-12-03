// A text card's HTML body on the desktop. Studio cleaned it at publish; it is
// cleaned again here (src/feed/html.ts) and rebuilt as React elements from
// the allowlist, so nothing else can reach the page: no raw HTML is ever
// set. Links open in the browser through the card's `open`. The feed's one
// stylesheet (src/feed/html-style.ts) is put in the page once and reads the
// app's theme tokens, so light and dark follow the app.
//
// Images are off until the user asks: a remote image tells its server the
// card was read (a tracking pixel). Each shows "Image from <host>" instead,
// and Load images loads this card's images (this card, this time: nothing
// is remembered).
import { createElement, useInsertionEffect, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { cleanFeedHtml, feedHtmlImageHost, type FeedHtmlNode } from "../html";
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

/** Cleaned nodes as React elements; links call `open`. An image is its placeholder unless `images`. */
export function feedHtmlElements(nodes: FeedHtmlNode[], open: (href: string, title: string) => void, images = false, key = ""): ReactNode[] {
  return nodes.map((node, index) => {
    if (typeof node === "string") return node;
    const id = `${key}${index}`;
    const { tag, attrs } = node;
    if (tag === "img" && !images) {
      return <span key={id} className="img-off" data-testid="feed-html-image-off" title={attrs.alt || undefined}>Image from {feedHtmlImageHost(attrs.src ?? "")}</span>;
    }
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
    return createElement(tag, props, ...feedHtmlElements(node.children, open, images, `${id}.`));
  });
}

const hasImage = (nodes: FeedHtmlNode[]): boolean => nodes.some((node) => typeof node !== "string" && (node.tag === "img" || hasImage(node.children)));

export function FeedHtml({ html, open }: { html: string; open(href: string, title: string): void }) {
  useFeedHtmlStyle();
  // Cleaned once per HTML, not on every render of the card.
  const nodes = useMemo(() => cleanFeedHtml(html).nodes, [html]);
  const withImages = useMemo(() => hasImage(nodes), [nodes]);
  // Whether the user loaded this HTML's images: any new HTML starts with them off again.
  const [shown, setShown] = useState({ html, images: false });
  if (shown.html !== html) setShown({ html, images: false });
  const images = shown.html === html && shown.images;
  return (
    <div>
      {withImages && !images ? (
        <div className="mb-2 flex items-center gap-2 text-xs text-muted-foreground" data-testid="feed-html-images">
          <span>Images are off.</span>
          <button type="button" className="font-medium text-foreground underline underline-offset-2 hover:text-primary" data-testid="feed-html-load-images" onClick={() => setShown({ html, images: true })}>Load images</button>
        </div>
      ) : null}
      <div className="feed-html select-text" data-testid="feed-html">{feedHtmlElements(nodes, open, images)}</div>
    </div>
  );
}
