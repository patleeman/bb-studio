// The script the screen route adds to every screen. Screens run sandboxed
// with an opaque origin, so the canvas can't look inside them; this script
// answers it over postMessage instead. A right-click (or a click in
// comment mode) reports the spot and the element under it, so the canvas
// can open a comment there; on request, and again as the screen scrolls, it
// reports where pinned elements are, so the canvas can place their pins; and
// it names the elements under the marks of a sketch.
// Messages carry `bbDesign` so the screen's own messages pass untouched.
// Bump SCREEN_SCRIPT_VERSION (src/shared.ts) whenever this script changes.

/**
 * Runs inside the screen. Plain JavaScript in a string, not a compiled
 * function, so bundler helpers never leak into the page.
 */
const SCREEN_AGENT = String.raw`(() => {
  const MARK = "data-bb-design-ui";
  let commenting = false;
  /** Edit mode: click an element's text to type over it. */
  let editing = false;
  let outline = null;
  const post = (message) => window.parent.postMessage(Object.assign({ bbDesign: true }, message), "*");

  // Its id when unique, else a tag path from the nearest unique id or the body.
  function selectorFor(element) {
    const parts = [];
    let node = element;
    while (node && node !== document.body && node !== document.documentElement) {
      if (node.id && document.querySelectorAll("#" + CSS.escape(node.id)).length === 1) {
        parts.unshift("#" + CSS.escape(node.id));
        return parts.join(" > ");
      }
      const tag = node.tagName.toLowerCase();
      const parent = node.parentElement;
      const siblings = parent ? Array.from(parent.children).filter((child) => child.tagName === node.tagName) : [];
      parts.unshift(siblings.length > 1 ? tag + ":nth-of-type(" + (siblings.indexOf(node) + 1) + ")" : tag);
      node = parent;
    }
    return parts.length ? "body > " + parts.join(" > ") : "body";
  }

  // Viewport (frame) pixels: what pins are placed in.
  function clientRectOf(element) {
    const rect = element.getBoundingClientRect();
    return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
  }
  const frameSize = () => ({ width: window.innerWidth, height: window.innerHeight });

  // A click on an icon's path or a button's label means the icon or the button;
  // on formatted words (an <em> in a heading), their heading. A span is kept: it often holds a value.
  const FORMATTING = /^(BR|EM|STRONG|B|I|U|S|SMALL|MARK|SUB|SUP)$/;
  const CONTROL = "button, a[href], input, select, textarea, label, summary, [role='button'], [role='link'], [role='tab'], [role='menuitem'], [role='checkbox'], [role='switch'], [role='radio'], [role='option']";
  function subjectOf(element) {
    const svg = element.closest("svg");
    if (svg) element = svg;
    const control = element.closest(CONTROL);
    if (control) return control;
    while (FORMATTING.test(element.tagName) && !element.id && element.parentElement && element.parentElement !== document.body) element = element.parentElement;
    return element;
  }

  // Keep in step with ROLE_WORDS in src/design/pins.ts, which words them for the agent.
  const ROLES = { NAV: "navigation", HEADER: "banner", FOOTER: "contentinfo", MAIN: "main", ASIDE: "complementary", FORM: "form", UL: "list", OL: "list", LI: "listitem", TABLE: "table", TR: "row", TD: "cell", TH: "columnheader", DIALOG: "dialog", P: "paragraph", SECTION: "region", ARTICLE: "article", IMG: "img", PICTURE: "img", VIDEO: "video", SELECT: "combobox", TEXTAREA: "textbox", SUMMARY: "button", BUTTON: "button", LABEL: "label", PROGRESS: "progressbar" };
  function roleOf(element) {
    const explicit = (element.getAttribute("role") || "").trim().split(/\s+/)[0];
    if (explicit) return explicit;
    const tag = element.tagName.toUpperCase();
    if (tag === "A") return element.hasAttribute("href") ? "link" : "";
    if (/^H[1-6]$/.test(tag)) return "heading";
    if (tag === "SVG") return element.querySelector("title") || element.getAttribute("aria-label") ? "img" : "icon";
    if (tag === "INPUT") {
      const type = (element.getAttribute("type") || "text").toLowerCase();
      return { button: "button", submit: "button", reset: "button", checkbox: "checkbox", radio: "radio", range: "slider", search: "searchbox", image: "button" }[type] || "textbox";
    }
    return ROLES[tag] || "";
  }
  function nameOf(element) {
    const attr = (name) => (element.getAttribute(name) || "").trim();
    const labelledBy = attr("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy.split(/\s+/).map((id) => (document.getElementById(id) || {}).textContent || "").join(" ").replace(/\s+/g, " ").trim();
      if (text) return text;
    }
    const direct = attr("aria-label") || attr("alt") || attr("title");
    if (direct) return direct;
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(element.tagName)) {
      const label = (element.id && document.querySelector("label[for='" + CSS.escape(element.id) + "']")) || element.closest("label");
      const text = label ? (label.textContent || "").replace(/\s+/g, " ").trim() : "";
      return text || attr("placeholder") || (/^(submit|button|reset)$/i.test(element.type) ? element.value : "");
    }
    if (element.tagName.toUpperCase() === "SVG") return ((element.querySelector("title") || {}).textContent || "").trim();
    return "";
  }

  const scrollOf = () => ({ x: window.scrollX, y: window.scrollY });
  /** A rendered element's box, or null when it shows nothing (display: none, an empty box). */
  function shownRectOf(element) {
    const rect = clientRectOf(element);
    return element.getClientRects().length && (rect.width || rect.height) ? rect : null;
  }

  /** Reports a spot to comment on: the point (the box's centre when the menu came from the keyboard), and the element under it. */
  function pick(event, element, fromKeyboard) {
    const html = element.outerHTML;
    const rect = clientRectOf(element);
    post({
      type: "pick",
      selector: selectorFor(element),
      html: html.length > 4000 ? html.slice(0, 4000) + "…" : html,
      text: (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim().slice(0, 300),
      role: roleOf(element).slice(0, 40),
      name: nameOf(element).replace(/\s+/g, " ").slice(0, 200),
      point: fromKeyboard ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } : { x: event.clientX, y: event.clientY },
      rect: rect,
      frame: frameSize(),
      scroll: scrollOf(),
    });
  }

  function rectOf(element) {
    const rect = element.getBoundingClientRect();
    return { x: rect.left + window.scrollX, y: rect.top + window.scrollY, width: rect.width, height: rect.height };
  }

  function target(event) {
    const element = event.target instanceof Element ? event.target : null;
    return element && !element.closest("[" + MARK + "]") && element !== document.documentElement ? element : null;
  }

  function showOutline(element) {
    if (!outline) {
      outline = document.createElement("div");
      outline.setAttribute(MARK, "");
      outline.style.cssText = "position:absolute;pointer-events:none;z-index:2147483647;border:2px solid #4f7cff;border-radius:3px;background:rgba(79,124,255,.08);transition:all .06s";
      document.body.appendChild(outline);
    }
    if (!element) { outline.style.display = "none"; return; }
    const rect = rectOf(element);
    Object.assign(outline.style, { display: "block", left: (rect.x - 2) + "px", top: (rect.y - 2) + "px", width: (rect.width + 4) + "px", height: (rect.height + 4) + "px" });
  }

  // Text with simple inline formatting can be edited in place; anything else takes a comment.
  // Keep INLINE in step with INLINE_TAGS in src/server/text-edit.ts.
  const INLINE = /^(BR|EM|STRONG|B|I|U|S|SPAN|A|SMALL|MARK|CODE|SUB|SUP)$/;
  const inlineOnly = (element) => Array.from(element.querySelectorAll("*")).every((child) => INLINE.test(child.tagName));
  function editable(element) {
    if (!element || element.closest("script, style, textarea, select, [" + MARK + "]")) return null;
    // A click on formatted words (an <em> in a heading) edits the whole heading.
    while (INLINE.test(element.tagName) && element.parentElement && element.parentElement !== document.body && inlineOnly(element.parentElement)) element = element.parentElement;
    if (!inlineOnly(element)) return null;
    return (element.textContent || "").trim() ? element : null;
  }

  function startEdit(element, event) {
    const before = element.innerHTML;
    post({ type: "edit-start", before: before });
    showOutline(null);
    element.setAttribute("contenteditable", element.children.length ? "true" : "plaintext-only");
    element.focus();
    // The caret goes where the user clicked; double-click selects a word as usual.
    const caret = document.caretRangeFromPoint ? document.caretRangeFromPoint(event.clientX, event.clientY) : null;
    if (caret && element.contains(caret.startContainer)) {
      getSelection().removeAllRanges();
      getSelection().addRange(caret);
    }
    let finished = false;
    const finish = (save) => {
      if (finished) return;
      finished = true;
      element.removeAttribute("contenteditable");
      element.removeEventListener("keydown", onKey, true);
      if (!save) element.innerHTML = before;
      else if (element.innerHTML !== before) post({ type: "text", before: before, text: element.innerHTML });
    };
    const onKey = (event) => {
      event.stopPropagation();
      if (event.key === "Escape") { event.preventDefault(); finish(false); element.blur(); }
      if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); element.blur(); }
    };
    element.addEventListener("keydown", onKey, true);
    element.addEventListener("blur", () => finish(true), { once: true });
  }

  document.addEventListener("mouseover", (event) => {
    if (commenting) showOutline(target(event));
    else if (editing && !document.activeElement?.isContentEditable) showOutline(editable(target(event)));
  }, true);
  document.addEventListener("click", (event) => {
    if (editing) {
      const element = editable(target(event));
      if (element?.isContentEditable) return;
      event.preventDefault();
      event.stopPropagation();
      if (element) startEdit(element, event);
      else post({ type: "not-editable" });
      return;
    }
    if (!commenting) return;
    const element = target(event);
    if (!element) return;
    event.preventDefault();
    event.stopPropagation();
    showOutline(null);
    pick(event, subjectOf(element));
  }, true);

  // Right-click comments on the spot, in any mode. The browser's menu stays for Shift+right-click,
  // for text fields (paste, spelling) and for selected text (copy).
  // Inputs that take no typed text comment like buttons.
  const NOT_TEXT = /^(button|submit|reset|checkbox|radio|range|image|color|file)$/i;
  function selected(element) {
    const selection = window.getSelection();
    return Boolean(selection && !selection.isCollapsed && selection.containsNode(element, true));
  }
  document.addEventListener("contextmenu", (event) => {
    if (event.shiftKey) return;
    const element = target(event);
    if (!element || (field(element) && !NOT_TEXT.test(element.type || "")) || selected(element)) return;
    event.preventDefault();
    event.stopPropagation();
    showOutline(null);
    // The menu key (or Shift+F10) opens it with no pointer: comment on the focused element's centre.
    pick(event, subjectOf(element), event.button !== 2);
  }, true);

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const data = event.data;
    if (!data || !data.bbDesign) return;
    if (data.type === "mode") {
      commenting = Boolean(data.on);
      editing = !commenting && Boolean(data.edit);
      document.documentElement.style.cursor = commenting ? "crosshair" : editing ? "text" : "";
      if (!commenting && !editing) showOutline(null);
    }
    if (data.type === "locate") {
      located = data.selectors || [];
      locate();
    }
    if (data.type === "describe") describe(data);
  });

  // A sketch's marks, in frame pixels: the element under an arrow's ends or a text's point, and the
  // element a box or a pen stroke goes around (the one whose box overlaps the mark's box most).
  function info(element) {
    if (!element) return null;
    const html = element.outerHTML;
    return {
      selector: selectorFor(element),
      html: html.length > 600 ? html.slice(0, 600) + "…" : html,
      text: (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim().slice(0, 300),
      role: roleOf(element).slice(0, 40),
      name: nameOf(element).replace(/\s+/g, " ").slice(0, 200),
      rect: clientRectOf(element),
    };
  }
  function under(point) {
    if (!point || point.x < 0 || point.y < 0 || point.x > window.innerWidth || point.y > window.innerHeight) return null;
    const element = document.elementFromPoint(point.x, point.y);
    return element && !element.closest("[" + MARK + "]") && element !== document.documentElement ? subjectOf(element) : null;
  }
  function around(points) {
    const xs = points.map((point) => point.x);
    const ys = points.map((point) => point.y);
    const box = { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
    const area = Math.max(1, (box.right - box.left) * (box.bottom - box.top));
    let best = null;
    let bestScore = 0.25;
    const all = document.body ? document.body.querySelectorAll("*") : [];
    for (let index = 0; index < all.length && index < 5000; index++) {
      const element = all[index];
      if (element.closest("[" + MARK + "]") || /^(SCRIPT|STYLE|BR)$/.test(element.tagName)) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) continue;
      const overlap = Math.max(0, Math.min(box.right, rect.right) - Math.max(box.left, rect.left)) * Math.max(0, Math.min(box.bottom, rect.bottom) - Math.max(box.top, rect.top));
      if (!overlap) continue;
      const score = overlap / (area + rect.width * rect.height - overlap);
      if (score > bestScore) { best = element; bestScore = score; }
    }
    return best ? subjectOf(best) : null;
  }
  function describe(data) {
    const hits = (data.marks || []).map((mark) => {
      const points = mark.points || [];
      if (mark.kind === "arrow") return { start: info(under(points[0])), end: info(under(points[points.length - 1])) };
      if (mark.kind === "text") return { start: info(under(points[0])) };
      return { inside: info(around(points)) };
    });
    const first = (data.marks || [])[0];
    // The comment pins to the element under the first mark's start; the page itself when there's none.
    const anchor = first ? under(first.points[0]) || (first.kind === "rect" || first.kind === "pen" ? around(first.points) : null) || document.body : null;
    post({ type: "described", id: data.id, hits: hits, anchor: anchor ? Object.assign(info(anchor), { html: anchor.outerHTML.length > 4000 ? anchor.outerHTML.slice(0, 4000) + "…" : anchor.outerHTML }) : null, frame: frameSize(), scroll: scrollOf() });
  }

  // Where pinned elements are now, in frame pixels; again whenever the screen scrolls or resizes.
  let located = [];
  let pending = false;
  function locate() {
    const rects = {};
    for (const selector of located) {
      let found = null;
      try { found = document.querySelector(selector); } catch (error) { /* A stale selector finds nothing. */ }
      rects[selector] = found ? shownRectOf(found) : null;
    }
    post({ type: "rects", rects, frame: frameSize(), scroll: scrollOf() });
  }
  // Always: the canvas also needs the scroll to place a sketch's marks.
  const relocate = () => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => { pending = false; locate(); });
  };
  window.addEventListener("scroll", relocate, true);
  window.addEventListener("resize", relocate);

  // Live screens sit on a pan-and-zoom canvas. Gestures the screen can't use
  // itself (pinch, ⌘/Ctrl-scroll, scrolling past an edge) go to the canvas.
  function canScroll(node, dx, dy) {
    for (let element = node instanceof Element ? node : null; element; element = element.parentElement) {
      const style = getComputedStyle(element);
      const scrollable = (overflow) => /(auto|scroll|overlay)/.test(overflow) || element === document.scrollingElement;
      if (dy && scrollable(style.overflowY) && element.scrollHeight > element.clientHeight + 1 &&
        ((dy < 0 && element.scrollTop > 0) || (dy > 0 && element.scrollTop + element.clientHeight < element.scrollHeight - 1))) return true;
      if (dx && scrollable(style.overflowX) && element.scrollWidth > element.clientWidth + 1 &&
        ((dx < 0 && element.scrollLeft > 0) || (dx > 0 && element.scrollLeft + element.clientWidth < element.scrollWidth - 1))) return true;
    }
    return false;
  }
  window.addEventListener("wheel", (event) => {
    const zoom = event.ctrlKey || event.metaKey;
    if (!zoom && canScroll(event.target, event.deltaX, event.deltaY)) return;
    event.preventDefault();
    post({ type: "wheel", deltaX: event.deltaX, deltaY: event.deltaY, zoom: zoom, x: event.clientX, y: event.clientY });
  }, { passive: false });

  // Space held outside a text field lets the canvas pan by dragging.
  // Same rule as isTypingTarget in src/ui/typing-target.ts.
  const field = (node) => node instanceof Element && Boolean((node instanceof HTMLElement && node.isContentEditable) || node.closest("input, textarea, select, [role='textbox'], [role='combobox'], [role='searchbox'], [contenteditable]:not([contenteditable='false'])"));
  const typing = (event) => event.isComposing || event.keyCode === 229 || field(event.target) || field(document.activeElement);
  window.addEventListener("keydown", (event) => {
    if (event.code === "Space" && !event.repeat && !typing(event)) { event.preventDefault(); post({ type: "space", down: true }); }
  });
  window.addEventListener("keyup", (event) => { if (event.code === "Space") post({ type: "space", down: false }); });
  // C comments on the next click, as it does on the canvas; Escape leaves that.
  window.addEventListener("keydown", (event) => {
    // The screen's own keys come first: one it handled isn't a shortcut.
    if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey || typing(event)) return;
    if (event.key === "c" || event.key === "C") post({ type: "comment-key" });
    else if (event.key === "Escape") post({ type: "escape" });
  });

  post({ type: "ready" });
})();`;

/**
 * Prints backgrounds as designed, so Export PDF keeps them even with the
 * dialog's "Background graphics" off. In a sandboxed frame Chrome prints an
 * element's background only with print-color-adjust: exact, and never the
 * body's when it passes to the page canvas; a background image on html keeps
 * it on the body, which then fills the page. flow-root stops a heading's top
 * margin from leaving an unpainted strip above the body.
 */
const PRINT_STYLE = "<style data-bb-design-ui>@media print { * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; } html { background-image: linear-gradient(transparent, transparent) !important; } body { min-height: 100vh; box-sizing: border-box; display: flow-root; } }</style>";
const SCRIPT = `${PRINT_STYLE}<script data-bb-design-ui>${SCREEN_AGENT}</script>`;

/** The screen's HTML with the canvas script added before `</body>`, or at the end. */
export function withScreenScript(html: string): string {
  const close = html.toLowerCase().lastIndexOf("</body>");
  return close === -1 ? `${html}\n${SCRIPT}` : `${html.slice(0, close)}${SCRIPT}${html.slice(close)}`;
}
