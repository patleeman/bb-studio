import { useEffect } from "react";

export const FORK_CARDS_ATTRIBUTE = "data-fork-cards";
export const OVERLAY_SCROLL_ATTRIBUTE = "data-fork-overlay-scroll";
export const SCROLL_THUMB_ATTRIBUTE = "data-fork-scroll-thumb";
export const OVERLAY_SCROLLBAR_STYLE_ID = "studio-overlay-scrollbar-css";
export const OVERLAY_SCROLLERS = [
  "[data-page-scroll-viewport]",
  "[data-resource-collection-viewport]",
  `[${OVERLAY_SCROLL_ATTRIBUTE}]`,
  '[data-sidebar="inset"] .relative.h-full.overflow-hidden > .h-full.overflow-y-auto',
].join(", ");

export const OVERLAY_SCROLLBAR_CSS = `
html[${FORK_CARDS_ATTRIBUTE}]
  :is(
    [data-page-scroll-viewport],
    [data-resource-collection-viewport],
    [${OVERLAY_SCROLL_ATTRIBUTE}],
    [data-sidebar="inset"]
      .relative.h-full.overflow-hidden
      > .h-full.overflow-y-auto
  ) {
  scrollbar-width: none;
}

[${SCROLL_THUMB_ATTRIBUTE}] {
  position: fixed;
  z-index: 40;
  width: 5px;
  border-radius: 3px;
  background: color-mix(in oklab, var(--ink) 26%, transparent);
  opacity: 0;
  pointer-events: none;
  transition: opacity 160ms ease;
}

[${SCROLL_THUMB_ATTRIBUTE}][data-visible] {
  opacity: 1;
  pointer-events: auto;
}

[${SCROLL_THUMB_ATTRIBUTE}]:is(:hover, [data-dragging]) {
  background: color-mix(in oklab, var(--ink) 52%, transparent);
}
`.trim();

const EDGE_INSET = 2;
const MIN_THUMB = 28;
const IDLE_MS = 900;

export interface ScrollThumbBox {
  top: number;
  left: number;
  height: number;
  travel: number;
  range: number;
}

const CARD = '[data-fork-card="main"]';
const PSEUDO_CARD_HOSTS =
  ".box-border.h-full.w-full, .relative.h-full.overflow-hidden";

export function scrollCardRight(
  scroller: HTMLElement,
  edge?: number,
): number {
  const scrollerRight = edge ?? scroller.getBoundingClientRect().right;
  const card = scroller.querySelector(CARD) ?? scroller.closest(CARD);
  if (card !== null)
    return Math.min(scrollerRight, card.getBoundingClientRect().right);
  const view = scroller.ownerDocument.defaultView;
  if (view === null) return scrollerRight;
  for (const host of [
    scroller.firstElementChild,
    scroller.closest(PSEUDO_CARD_HOSTS),
  ]) {
    if (!(host instanceof HTMLElement)) continue;
    const backing = view.getComputedStyle(host, "::before");
    if (backing.content === "none" || backing.content === "normal") continue;
    const width = Number.parseFloat(backing.width);
    if (!Number.isFinite(width) || width <= 0) continue;
    const box = host.getBoundingClientRect();
    return Math.min(scrollerRight, box.left + (box.width + width) / 2);
  }
  return scrollerRight;
}

export function scrollThumbBox(
  scroller: Pick<
    HTMLElement,
    "scrollTop" | "scrollHeight" | "clientHeight" | "getBoundingClientRect"
  >,
  thumbWidth: number,
  right?: number,
  scrollerRect?: Pick<DOMRect, "top" | "right" | "height">,
): ScrollThumbBox | null {
  const range = scroller.scrollHeight - scroller.clientHeight;
  if (range <= 1 || scroller.clientHeight <= 0) return null;
  const rect = scrollerRect ?? scroller.getBoundingClientRect();
  const track = rect.height - 2 * EDGE_INSET;
  if (track <= MIN_THUMB) return null;
  const height = Math.max(
    MIN_THUMB,
    Math.round((track * scroller.clientHeight) / scroller.scrollHeight),
  );
  const travel = track - height;
  const progress = Math.min(1, Math.max(0, scroller.scrollTop / range));
  return {
    top: rect.top + EDGE_INSET + travel * progress,
    left: (right ?? rect.right) - EDGE_INSET - thumbWidth,
    height,
    travel,
    range,
  };
}

function overlayScroller(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  const scroller = target.closest(OVERLAY_SCROLLERS);
  return scroller instanceof HTMLElement ? scroller : null;
}

export function mountOverlayScrollbar(doc: Document): () => void {
  const view = doc.defaultView;
  if (view === null) return () => {};
  let injectedStyle: HTMLStyleElement | null = null;
  if (!doc.getElementById(OVERLAY_SCROLLBAR_STYLE_ID)) {
    injectedStyle = doc.createElement("style");
    injectedStyle.id = OVERLAY_SCROLLBAR_STYLE_ID;
    injectedStyle.textContent = OVERLAY_SCROLLBAR_CSS;
    doc.head.appendChild(injectedStyle);
  }
  const thumb = doc.createElement("div");
  thumb.setAttribute(SCROLL_THUMB_ATTRIBUTE, "");
  thumb.setAttribute("aria-hidden", "true");
  doc.body.appendChild(thumb);
  let current: HTMLElement | null = null;
  let hovered: HTMLElement | null = null;
  let lastPointerTarget: EventTarget | null = null;
  let cachedScrollerRect: Pick<DOMRect, "top" | "right" | "height"> | null = null;
  let cachedCardRight: number | null = null;
  let cachedThumbWidth: number | null = null;
  let lastTop = "";
  let lastLeft = "";
  let lastHeight = "";
  let visible = false;
  let timer: number | null = null;
  let drag: { y: number; scrollTop: number; scale: number } | null = null;

  const invalidateLayout = () => {
    cachedScrollerRect = null;
    cachedCardRight = null;
    cachedThumbWidth = null;
  };

  const resized =
    typeof view.ResizeObserver === "function"
      ? new view.ResizeObserver(() => {
          if (current === null) return;
          invalidateLayout();
          if (current.isConnected) show(current);
          else hide();
        })
      : null;
  const follow = (scroller: HTMLElement | null) => {
    if (scroller === current) return;
    resized?.disconnect();
    current = scroller;
    invalidateLayout();
    if (scroller !== null) resized?.observe(scroller);
  };
  const hide = () => {
    if (visible) {
      visible = false;
      thumb.removeAttribute("data-visible");
    }
    follow(null);
  };
  const idle = () => {
    if (timer !== null) view.clearTimeout(timer);
    timer = view.setTimeout(() => {
      timer = null;
      if (drag === null && (current === null || current !== hovered)) hide();
    }, IDLE_MS);
  };
  const show = (scroller: HTMLElement) => {
    if (!doc.documentElement.hasAttribute(FORK_CARDS_ATTRIBUTE)) return hide();
    if (scroller !== current) follow(scroller);
    if (cachedScrollerRect === null) {
      const rect = scroller.getBoundingClientRect();
      cachedScrollerRect = {
        top: rect.top,
        right: rect.right,
        height: rect.height,
      };
    }
    if (cachedThumbWidth === null) cachedThumbWidth = thumb.offsetWidth || 6;
    if (cachedCardRight === null)
      cachedCardRight = scrollCardRight(scroller, cachedScrollerRect.right);
    const box = scrollThumbBox(
      scroller,
      cachedThumbWidth,
      cachedCardRight,
      cachedScrollerRect,
    );
    if (box === null) {
      if (current === scroller) hide();
      return;
    }
    const top = `${box.top}px`;
    const left = `${box.left}px`;
    const height = `${box.height}px`;
    if (top !== lastTop) {
      lastTop = top;
      thumb.style.top = top;
    }
    if (left !== lastLeft) {
      lastLeft = left;
      thumb.style.left = left;
    }
    if (height !== lastHeight) {
      lastHeight = height;
      thumb.style.height = height;
    }
    if (!visible) {
      visible = true;
      thumb.setAttribute("data-visible", "");
    }
    idle();
  };
  const onScroll = (event: Event) => {
    if (event.target instanceof HTMLElement) {
      if (event.target === current) {
        show(event.target);
      } else if (event.target.matches(OVERLAY_SCROLLERS)) {
        show(event.target);
      } else if (current !== null && event.target.contains(current)) {
        invalidateLayout();
        show(current);
      }
    }
  };
  const onPointerMove = (event: PointerEvent) => {
    if (drag !== null && current !== null) {
      current.scrollTop =
        drag.scrollTop + (event.clientY - drag.y) * drag.scale;
      return;
    }
    if (event.target === thumb || event.target === lastPointerTarget) return;
    lastPointerTarget = event.target;
    const scroller = overlayScroller(event.target);
    if (scroller === hovered) return;
    hovered = scroller;
    if (scroller !== null) show(scroller);
    else idle();
  };
  const onPointerLeave = () => {
    lastPointerTarget = null;
    hovered = null;
    idle();
  };
  const onThumbDown = (event: PointerEvent) => {
    if (current === null || event.button !== 0) return;
    const box = scrollThumbBox(current, cachedThumbWidth ?? (thumb.offsetWidth || 6));
    if (box === null || box.travel <= 0) return;
    event.preventDefault();
    thumb.setPointerCapture(event.pointerId);
    thumb.setAttribute("data-dragging", "");
    drag = {
      y: event.clientY,
      scrollTop: current.scrollTop,
      scale: box.range / box.travel,
    };
  };
  const onThumbUp = () => {
    drag = null;
    thumb.removeAttribute("data-dragging");
    idle();
  };
  const onResize = () => {
    invalidateLayout();
    if (current !== null) show(current);
  };

  doc.addEventListener("scroll", onScroll, { capture: true, passive: true });
  doc.addEventListener("pointermove", onPointerMove, { passive: true });
  doc.documentElement.addEventListener("pointerleave", onPointerLeave);
  thumb.addEventListener("pointerdown", onThumbDown);
  thumb.addEventListener("pointerup", onThumbUp);
  thumb.addEventListener("pointercancel", onThumbUp);
  view.addEventListener("resize", onResize);
  return () => {
    if (timer !== null) view.clearTimeout(timer);
    resized?.disconnect();
    doc.removeEventListener("scroll", onScroll, { capture: true });
    doc.removeEventListener("pointermove", onPointerMove);
    doc.documentElement.removeEventListener("pointerleave", onPointerLeave);
    view.removeEventListener("resize", onResize);
    thumb.remove();
    injectedStyle?.remove();
  };
}

export function OverlayScrollbar() {
  useEffect(() => mountOverlayScrollbar(document), []);
  return null;
}
