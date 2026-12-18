// Renders a crisp Vim Normal-mode block cursor over both ContentEditable editors
// (Studio Pages / BlockNote / ProseMirror composer) and <textarea> / <input> fields.
// Zero DOM/layout cost when hidden (Insert/Visual/browse modes or Vim off).

const BLOCK_CARET_ID = "studio-vim-block-caret";
const MIRROR_ID = "studio-vim-caret-mirror";

const MIRROR_STYLE_PROPS = [
  "boxSizing",
  "width",
  "fontFamily",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "fontVariant",
  "letterSpacing",
  "lineHeight",
  "textTransform",
  "textIndent",
  "textRendering",
  "tabSize",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "whiteSpace",
  "wordWrap",
  "overflowWrap",
  "wordBreak",
] as const;

export interface CaretBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

let caretEl: HTMLDivElement | null = null;
let mirrorEl: HTMLDivElement | null = null;
let pendingRaf: number | null = null;
let activeTarget: HTMLElement | null = null;

function ensureCaretEl(): HTMLDivElement | null {
  if (typeof document === "undefined" || !document.body) return null;
  if (caretEl && caretEl.isConnected) return caretEl;
  const existing = document.getElementById(BLOCK_CARET_ID);
  if (existing instanceof HTMLDivElement) {
    caretEl = existing;
    return caretEl;
  }
  const el = document.createElement("div");
  el.id = BLOCK_CARET_ID;
  el.setAttribute("data-testid", "studio-vim-block-caret");
  el.setAttribute("aria-hidden", "true");
  el.style.cssText = [
    "position: fixed",
    "top: 0",
    "left: 0",
    "pointer-events: none",
    "z-index: 9999",
    "border-radius: 2px",
    "background: rgba(245, 158, 11, 0.55)",
    "outline: 1px solid rgba(245, 158, 11, 0.9)",
    "outline-offset: -1px",
    "display: none",
    "will-change: transform",
  ].join("; ");
  document.body.appendChild(el);
  caretEl = el;
  return el;
}

function ensureMirrorEl(): HTMLDivElement | null {
  if (typeof document === "undefined" || !document.body) return null;
  if (mirrorEl && mirrorEl.isConnected) return mirrorEl;
  const el = document.createElement("div");
  el.id = MIRROR_ID;
  el.setAttribute("aria-hidden", "true");
  el.style.cssText =
    "position: fixed; top: -9999px; left: -9999px; visibility: hidden; pointer-events: none; overflow: hidden;";
  document.body.appendChild(el);
  mirrorEl = el;
  return el;
}

function fallbackWidth(el: HTMLElement): number {
  const fontSize = parseFloat(window.getComputedStyle(el).fontSize || "14");
  return Math.max(7, Math.round((Number.isFinite(fontSize) ? fontSize : 14) * 0.6));
}

function fallbackHeight(el: HTMLElement): number {
  const cs = window.getComputedStyle(el);
  const lh = parseFloat(cs.lineHeight);
  if (Number.isFinite(lh) && lh > 0) return Math.round(lh);
  const fs = parseFloat(cs.fontSize || "14");
  return Math.max(14, Math.round((Number.isFinite(fs) ? fs : 14) * 1.35));
}

/** Measures the viewport rectangle of the character at the current selection in a contenteditable editor. */
export function measureContentEditableCaret(el: HTMLElement): CaretBox | null {
  if (typeof window === "undefined") return null;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!el.contains(range.startContainer) && range.startContainer !== el) return null;

  const node = range.startContainer;
  const offset = range.startOffset;

  // Prefer measuring the exact character under the cursor (works for headings, bold, code, proportional fonts).
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.nodeValue ?? "";
    if (offset < text.length && text[offset] !== "\n") {
      try {
        const charRange = document.createRange();
        charRange.setStart(node, offset);
        charRange.setEnd(node, offset + 1);
        const rect = charRange.getBoundingClientRect();
        if (rect.height > 0) {
          return {
            left: rect.left,
            top: rect.top,
            width: Math.max(6, rect.width || fallbackWidth(el)),
            height: rect.height,
          };
        }
      } catch {
        // fall through to collapsed range measurement
      }
    }
  }

  // End-of-line or empty block: measure collapsed caret rect (or client rects).
  const rects = range.getClientRects?.();
  const collapsedRect = rects && rects.length > 0 ? rects[0]! : range.getBoundingClientRect?.();
  if (collapsedRect && (collapsedRect.height > 0 || collapsedRect.left > 0 || collapsedRect.top > 0)) {
    const anchorEl = node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement ?? el;
    return {
      left: collapsedRect.left,
      top: collapsedRect.top,
      width: fallbackWidth(anchorEl),
      height: collapsedRect.height > 0 ? collapsedRect.height : fallbackHeight(anchorEl),
    };
  }

  // Empty element block fallback (e.g. blank BlockNote paragraph).
  const anchorEl = node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement ?? el;
  const box = anchorEl.getBoundingClientRect();
  if (box.width === 0 && box.height === 0) return null;
  const cs = window.getComputedStyle(anchorEl);
  const padLeft = parseFloat(cs.paddingLeft || "0") || 0;
  const padTop = parseFloat(cs.paddingTop || "0") || 0;
  return {
    left: box.left + padLeft,
    top: box.top + padTop,
    width: fallbackWidth(anchorEl),
    height: fallbackHeight(anchorEl),
  };
}

/** Measures the viewport rectangle of the character at `selectionStart` in a <textarea> or <input>. */
export function measureInputCaret(el: HTMLTextAreaElement | HTMLInputElement): CaretBox | null {
  if (typeof window === "undefined") return null;
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;
  const mirror = ensureMirrorEl();
  if (!mirror) return null;

  const cs = window.getComputedStyle(el);
  for (const prop of MIRROR_STYLE_PROPS) {
    mirror.style[prop] = cs[prop];
  }
  if (el.tagName === "INPUT") {
    mirror.style.whiteSpace = "pre";
  } else {
    mirror.style.whiteSpace = "pre-wrap";
  }

  const pos = el.selectionStart ?? 0;
  const value = el.value ?? "";
  const before = value.slice(0, pos);
  const ch = value[pos] && value[pos] !== "\n" ? value[pos]! : " ";

  mirror.textContent = before;
  const marker = document.createElement("span");
  marker.textContent = ch;
  mirror.appendChild(marker);

  const markerLeft = marker.offsetLeft;
  const markerTop = marker.offsetTop;
  const markerWidth = marker.offsetWidth || fallbackWidth(el);
  const markerHeight = marker.offsetHeight || fallbackHeight(el);

  return {
    left: rect.left + markerLeft - el.scrollLeft,
    top: rect.top + markerTop - el.scrollTop,
    width: Math.max(6, markerWidth),
    height: Math.max(12, markerHeight),
  };
}

function isBoxVisibleInEditor(box: CaretBox, el: HTMLElement): boolean {
  const editorRect = el.getBoundingClientRect();
  if (editorRect.width === 0 && editorRect.height === 0) return true; // layoutless test env
  return (
    box.top + box.height >= editorRect.top - 2 &&
    box.top <= editorRect.bottom + 2 &&
    box.left + box.width >= editorRect.left - 2 &&
    box.left <= editorRect.right + 2
  );
}

/** Immediately updates the block-caret overlay for `el` (or hides it if `el` is null). */
export function updateBlockCaret(el: HTMLElement | null): void {
  activeTarget = el;
  if (!el || typeof document === "undefined") {
    hideBlockCaret();
    return;
  }
  const box =
    el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement
      ? measureInputCaret(el)
      : el.isContentEditable
        ? measureContentEditableCaret(el)
        : null;

  if (!box || !isBoxVisibleInEditor(box, el)) {
    if (caretEl) caretEl.style.display = "none";
    return;
  }

  const overlay = ensureCaretEl();
  if (!overlay) return;
  overlay.style.display = "block";
  overlay.style.width = `${Math.round(box.width)}px`;
  overlay.style.height = `${Math.round(box.height)}px`;
  overlay.style.transform = `translate3d(${Math.round(box.left)}px, ${Math.round(box.top)}px, 0)`;
}

/** Schedules a single rAF-coalesced update for the currently active Normal-mode editor. */
export function scheduleBlockCaretUpdate(el?: HTMLElement | null): void {
  if (el !== undefined) activeTarget = el;
  if (!activeTarget) {
    hideBlockCaret();
    return;
  }
  if (pendingRaf !== null || typeof requestAnimationFrame !== "function") {
    if (typeof requestAnimationFrame !== "function") updateBlockCaret(activeTarget);
    return;
  }
  pendingRaf = requestAnimationFrame(() => {
    pendingRaf = null;
    updateBlockCaret(activeTarget);
  });
}

/** Hides the block-caret overlay and cancels any pending animation frame. */
export function hideBlockCaret(): void {
  activeTarget = null;
  if (pendingRaf !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(pendingRaf);
    pendingRaf = null;
  }
  if (caretEl) {
    caretEl.style.display = "none";
  }
}
