import { recordingHref } from "../shared/format";

const SELECTOR = '[data-prompt-mention="true"][data-prompt-mention-resource]';
const LINK = "data-talk-recording-link";

function hrefFor(element: HTMLElement): string | null {
  // Keep draft pills under the editor's control, and leave native links alone.
  if (element.closest('[contenteditable="true"], [data-promptbox], a, button')) return null;
  try {
    const resource = JSON.parse(element.getAttribute("data-prompt-mention-resource") ?? "null");
    // Studio registers the `recordings` provider now; pills from before the merge name Talk.
    if (resource?.kind !== "plugin" || (resource.pluginId !== "studio" && resource.pluginId !== "talk") || typeof resource.itemId !== "string") return null;
    const match = /^recordings:(rec_[a-z0-9]{8,32})$/.exec(resource.itemId);
    return match ? recordingHref(match[1]!) : null;
  } catch { return null; }
}

/** Stable BB has no plugin mention-link slot. Make its saved Talk pills navigable. */
export function linkRecordingMentions(open: (href: string) => void, signal: AbortSignal): void {
  const originals = new Map<HTMLElement, { role: string | null; tabIndex: string | null }>();
  const restore = (element: HTMLElement) => {
    const original = originals.get(element);
    if (!original) return;
    for (const [attribute, value] of [["role", original.role], ["tabindex", original.tabIndex]] as const) {
      if (value === null) element.removeAttribute(attribute);
      else element.setAttribute(attribute, value);
    }
    element.removeAttribute(LINK);
    originals.delete(element);
  };
  const syncElement = (element: HTMLElement) => {
    const href = hrefFor(element);
    if (!href) {
      restore(element);
      return;
    }
    if (!originals.has(element)) originals.set(element, { role: element.getAttribute("role"), tabIndex: element.getAttribute("tabindex") });
    if (element.getAttribute(LINK) !== href) element.setAttribute(LINK, href);
    if (element.getAttribute("role") !== "link") element.setAttribute("role", "link");
    if (element.tabIndex !== 0) element.tabIndex = 0;
  };
  const syncSubtree = (root: Element) => {
    if (root instanceof HTMLElement && root.matches(SELECTOR)) syncElement(root);
    if (root.firstElementChild !== null) {
      for (const element of root.querySelectorAll<HTMLElement>(SELECTOR)) syncElement(element);
    }
  };
  const prune = () => {
    if (originals.size === 0) return;
    for (const element of originals.keys()) if (!element.isConnected || !hrefFor(element)) restore(element);
  };
  const syncAll = () => {
    prune();
    for (const element of document.querySelectorAll<HTMLElement>(SELECTOR)) syncElement(element);
  };
  const activate = (event: MouseEvent | KeyboardEvent) => {
    if (event instanceof KeyboardEvent && event.key !== "Enter" && event.key !== " ") return;
    if (event instanceof MouseEvent && event.button !== 0) return;
    const element = event.target instanceof Element ? event.target.closest<HTMLElement>(SELECTOR) : null;
    const href = element && hrefFor(element);
    if (!href) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    open(href);
  };
  const style = document.createElement("style");
  style.textContent = `[${LINK}] { cursor: pointer !important; } [${LINK}]:hover { background: var(--state-hover); } [${LINK}]:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }`;
  document.head.append(style);
  let frame = 0;
  const pendingNodes = new Set<Element>();
  const pendingAttrTargets = new Set<HTMLElement>();
  let needFullPrune = false;
  const flush = () => {
    frame = 0;
    if (needFullPrune) {
      needFullPrune = false;
      prune();
    }
    for (const target of pendingAttrTargets) {
      if (!target.isConnected) { restore(target); continue; }
      if (target.matches(SELECTOR)) syncElement(target);
      else if (target.hasAttribute("contenteditable")) syncSubtree(target);
      else restore(target);
    }
    pendingAttrTargets.clear();
    for (const node of pendingNodes) {
      if (node.isConnected) syncSubtree(node);
    }
    pendingNodes.clear();
  };
  const scheduleFlush = () => {
    if (frame) return;
    frame = requestAnimationFrame(flush);
  };
  const observer = new MutationObserver((records) => {
    let dirty = false;
    for (const record of records) {
      if (record.type === "attributes") {
        if (record.target instanceof HTMLElement) {
          pendingAttrTargets.add(record.target);
          dirty = true;
        }
        continue;
      }
      if (!needFullPrune && record.removedNodes.length > 0 && originals.size > 0) {
        for (const node of record.removedNodes) {
          if (node instanceof HTMLElement) { needFullPrune = true; dirty = true; break; }
        }
      }
      for (const node of record.addedNodes) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.firstElementChild === null && !node.hasAttribute("data-prompt-mention")) continue;
        pendingNodes.add(node);
        dirty = true;
      }
    }
    if (dirty) scheduleFlush();
  });
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-prompt-mention-resource", "contenteditable"] });
  window.addEventListener("click", activate, { capture: true, signal });
  window.addEventListener("keydown", activate, { capture: true, signal });
  syncAll();
  signal.addEventListener("abort", () => {
    observer.disconnect();
    if (frame) cancelAnimationFrame(frame);
    pendingNodes.clear();
    pendingAttrTargets.clear();
    style.remove();
    for (const element of originals.keys()) restore(element);
  }, { once: true });
}
