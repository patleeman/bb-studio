// Scripts the design server runs in a headless browser (src/design/server/browser.ts):
// a picture of a screen with a sketch's marks drawn over it, for the agent;
// and a live Studio page captured as a starting screen, as its rendered HTML
// and the CSS it uses, or as a picture when that's too large.
import type { Size } from "../pins";
import { marksSvg, pictureScroll, type Mark } from "../sketch";

/** Pictures stay within what one browser run may return (JPEG, 500 KB). */
const PICTURE_EDGE = 1600;

/** Loads a screen at its frame size, scrolls to the marks, draws them and takes a picture. */
export function sketchPictureScript(input: { url: string; frame: Size; marks: Mark[] }): string {
  const scroll = pictureScroll(input.marks, input.frame);
  const svg = marksSvg(input.marks, input.frame);
  return `const page = await browser.getPage("sketch");
await page.setViewport(${JSON.stringify(input.frame)});
await page.goto("about:blank");
await page.goto(${JSON.stringify(input.url)}, { waitUntil: "networkidle2", timeout: 20000 }).catch(() => undefined);
await new Promise((resolve) => setTimeout(resolve, 400));
await page.evaluate(${JSON.stringify(`(() => {
  const holder = document.createElement("div");
  holder.innerHTML = ${JSON.stringify(svg)};
  document.documentElement.appendChild(holder.firstChild);
  window.scrollTo(0, ${scroll});
  return true;
})()`)});
await new Promise((resolve) => setTimeout(resolve, 150));
await page.shot({ name: "sketch.jpg", type: "jpeg", maxEdge: ${Math.min(PICTURE_EDGE, Math.max(input.frame.width, input.frame.height))}, quality: 80 });
console.log(JSON.stringify({ ok: true }));`;
}

/**
 * Runs in the captured page: a copy of the document as it renders now,
 * without scripts, with the CSS rules that apply to it, and its pictures and
 * fonts inlined, since a screen loads nothing from this server (its CSP
 * allows data: and https: only). Kept in `window.__bbCapture`; returns its
 * size and what was left out.
 */
const SERIALIZE = String.raw`async (maxChars) => {
  const origin = location.origin;
  const left = [];
  let budget = Math.floor(maxChars * 0.45);
  const toData = async (url, most) => {
    try {
      const response = await fetch(url, { credentials: "same-origin" });
      if (!response.ok) return null;
      const blob = await response.blob();
      if (blob.size > most || blob.size * 1.37 > budget) return null;
      const data = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = reject; reader.readAsDataURL(blob); });
      budget -= data.length;
      return data;
    } catch (error) { return null; }
  };
  // Only this server's own files are fetched and inlined; nothing on other hosts.
  const local = (url) => { try { const parsed = new URL(url, location.href); return parsed.origin === origin ? parsed.href : null; } catch (error) { return null; } };

  // CSS: the rules that match something on the page, and the at-rules they need.
  const STATE = /::?(before|after|placeholder|selection|marker|backdrop|first-line|first-letter|file-selector-button|-webkit-[\w-]+|-moz-[\w-]+)|:(hover|focus-visible|focus-within|focus|active|visited|target|link|any-link|checked|indeterminate|disabled|enabled|read-only|read-write|placeholder-shown|autofill|invalid|valid|open|popover-open|fullscreen|modal)(?![\w-])/g;
  const matches = (selector) => {
    const plain = selector.replace(STATE, "").trim();
    if (!plain) return true;
    try { return document.querySelector(plain) !== null; } catch (error) { return true; }
  };
  // A font comes in subsets by unicode-range (latin, cyrillic, greek...); the
  // browser loads only those the page's text needs, so only those are kept.
  const family = (name) => (name || "").replace(/^["']|["']$/g, "").trim();
  const ranges = (text) => (text || "U+0-10FFFF").split(",").map((part) => {
    const [from, to] = part.trim().replace(/^u\+/i, "").split("-");
    const start = parseInt(from.replace(/\?/g, "0"), 16);
    const end = parseInt((to || from).replace(/\?/g, "F"), 16);
    return start + "-" + end;
  }).join(",");
  const used = new Set();
  for (const face of document.fonts) if (face.status === "loaded") used.add(family(face.family) + "|" + ranges(face.unicodeRange));
  const fontFaces = [];
  const keep = (rules, base) => {
    const out = [];
    for (const rule of rules) {
      const text = rule.cssText;
      if (rule.selectorText !== undefined && rule.style) { if (matches(rule.selectorText)) out.push(text.replace(/url\((['"]?)([^'")]+)\1\)/g, (all, quote, url) => "url(" + JSON.stringify(new URL(url, base).href) + ")")); continue; }
      if (rule.constructor.name === "CSSFontFaceRule") {
        if (used.has(family(rule.style.getPropertyValue("font-family")) + "|" + ranges(rule.style.getPropertyValue("unicode-range")))) fontFaces.push({ rule, base });
        continue;
      }
      if (rule.styleSheet) { out.push(...keep(rule.styleSheet.cssRules, rule.styleSheet.href || base)); continue; }
      // Tailwind's defaults for its variables sit behind an @supports that is
      // false where the page registers them in script; a screen runs none of
      // that script, so the defaults are kept unconditionally.
      if (rule.conditionText !== undefined && /^@supports/.test(text) && !CSS.supports(rule.conditionText)
        && [...rule.cssRules].every((inner) => inner.style && [...inner.style].every((name) => name.startsWith("--")))) {
        out.push(...keep(rule.cssRules, base));
        continue;
      }
      if (rule.cssRules && /^@(media|supports|layer|container|document|scope)/.test(text)) {
        const inner = keep(rule.cssRules, base);
        if (inner.length) out.push(text.slice(0, text.indexOf("{")) + "{\n" + inner.join("\n") + "\n}");
        continue;
      }
      out.push(text);
    }
    return out;
  };
  const rules = [];
  const sheets = [...document.styleSheets, ...(document.adoptedStyleSheets || [])];
  for (const sheet of sheets) {
    try { rules.push(...keep(sheet.cssRules, sheet.href || location.href)); } catch (error) { left.push("a stylesheet the page can't read"); }
  }
  // Fonts the page uses, inlined while there's room; past that, the font's fallbacks show.
  const faces = [];
  for (const { rule, base } of fontFaces) {
    let text = rule.cssText;
    const urls = [...text.matchAll(/url\((['"]?)([^'")]+)\1\)/g)].map((match) => match[2]);
    const woff2 = urls.find((url) => /woff2/.test(url)) || urls[0];
    if (!woff2) { faces.push(text); continue; }
    const absolute = new URL(woff2, base).href;
    const data = absolute.startsWith("data:") ? absolute : local(absolute) ? await toData(absolute, 400000) : absolute;
    if (!data) { left.push("the font " + rule.style.getPropertyValue("font-family")); continue; }
    text = text.replace(/src\s*:[^;]+;?/, "src: url(" + JSON.stringify(data) + ") format(\"woff2\");");
    faces.push(text);
  }

  // The document: as it shows now, with no scripts and nothing loaded from this server.
  const live = document.documentElement;
  const copy = live.cloneNode(true);
  const pairs = (selector) => { const a = [...live.querySelectorAll(selector)]; const b = [...copy.querySelectorAll(selector)]; return a.map((element, index) => [element, b[index]]).filter((pair) => pair[1]); };
  for (const [element, clone] of pairs("canvas")) {
    try {
      const data = element.toDataURL("image/png");
      if (data.length < budget) {
        budget -= data.length;
        const img = document.createElement("img");
        img.src = data;
        img.setAttribute("style", element.getAttribute("style") || "");
        img.className = element.className;
        img.width = element.width; img.height = element.height;
        clone.replaceWith(img);
      } else clone.remove();
    } catch (error) { clone.remove(); }
  }
  for (const [element, clone] of pairs("input, textarea, select")) {
    if (element.tagName === "TEXTAREA") clone.textContent = element.value;
    else if (element.tagName === "SELECT") [...clone.options].forEach((option, index) => { if (element.options[index] && element.options[index].selected) option.setAttribute("selected", ""); });
    else if (/^(checkbox|radio)$/i.test(element.type)) { if (element.checked) clone.setAttribute("checked", ""); }
    else clone.setAttribute("value", element.value);
  }
  for (const [element, clone] of pairs("iframe, object, embed, video")) {
    const box = element.getBoundingClientRect();
    const stand = document.createElement("div");
    stand.setAttribute("style", (element.getAttribute("style") || "") + ";width:" + box.width + "px;height:" + box.height + "px;background:rgba(127,127,127,.15)");
    stand.className = typeof element.className === "string" ? element.className : "";
    clone.replaceWith(stand);
  }
  for (const element of copy.querySelectorAll("script, noscript, template, link, style, meta[http-equiv], base")) element.remove();
  for (const element of copy.querySelectorAll("*")) {
    for (const attribute of [...element.attributes]) if (/^on/i.test(attribute.name)) element.removeAttribute(attribute.name);
    if (element.hasAttribute("srcset")) element.removeAttribute("srcset");
  }
  for (const [element, clone] of pairs("img")) {
    const src = element.currentSrc || element.src;
    if (!src || src.startsWith("data:")) continue;
    if (!local(src)) continue;
    const data = await toData(src, 300000);
    if (data) clone.setAttribute("src", data);
    else { clone.removeAttribute("src"); left.push("an image"); }
  }
  // Pictures in CSS from this server can't load in a screen: inline small ones, drop the rest.
  const inlined = new Map();
  const inline = async (url) => { if (!inlined.has(url)) inlined.set(url, await toData(url, 100000)); return inlined.get(url); };
  // Icons drawn as masks or backgrounds in style attributes.
  for (const element of copy.querySelectorAll("[style*='url(']")) {
    let text = element.getAttribute("style");
    for (const match of [...text.matchAll(/url\((['"]?)([^'")]+)\1\)/g)]) {
      const url = local(match[2]);
      if (!url) continue;
      const data = await inline(url);
      text = text.split(match[0]).join(data ? "url(" + JSON.stringify(data) + ")" : "none");
    }
    element.setAttribute("style", text);
  }
  let css = rules.join("\n");
  const cssUrls = [...new Set([...css.matchAll(/url\("([^"]+)"\)/g)].map((match) => match[1]).filter((url) => !url.startsWith("data:") && local(url)))];
  for (const url of cssUrls) {
    const data = await inline(url);
    css = css.split("url(" + JSON.stringify(url) + ")").join(data ? "url(" + JSON.stringify(data) + ")" : "none");
  }
  const head = copy.querySelector("head") || copy.insertBefore(document.createElement("head"), copy.firstChild);
  const style = document.createElement("style");
  style.textContent = faces.join("\n") + "\n" + css;
  head.insertBefore(style, head.firstChild);
  const html = "<!doctype html>\n" + copy.outerHTML;
  window.__bbCapture = html;
  return { chars: html.length, left: [...new Set(left)].slice(0, 12) };
}`;

/** Loads a route of this server headless at a size and color scheme, and captures it (see SERIALIZE). */
export function captureScript(input: { url: string; frame: Size; colorScheme: "dark" | "light"; maxChars: number }): string {
  return `const page = await browser.getPage("capture");
await page.setViewport(${JSON.stringify(input.frame)});
if (page.emulateMediaFeatures) await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: ${JSON.stringify(input.colorScheme)} }]).catch(() => undefined);
await page.goto("about:blank");
await page.goto(${JSON.stringify(input.url)}, { waitUntil: "networkidle2", timeout: 30000 }).catch(() => undefined);
await new Promise((resolve) => setTimeout(resolve, 2500));
await page.evaluate("document.fonts.ready.then(() => true)").catch(() => undefined);
const result = await page.evaluate(${JSON.stringify(`(${SERIALIZE})(${input.maxChars})`)});
console.log(JSON.stringify(result));`;
}

/** Part of the captured HTML: a run prints at most MAX_RUN_TEXT. */
export function captureChunkScript(start: number, end: number): string {
  return `const page = await browser.getPage("capture");
const part = await page.evaluate(${JSON.stringify(`window.__bbCapture.slice(${start}, ${end})`)});
console.log(JSON.stringify({ part }));`;
}

/** The captured page as a picture, at its full frame size where the run allows. */
export function captureShotScript(frame: Size): string {
  return `const page = await browser.getPage("capture");
await page.evaluate("window.scrollTo(0, 0)");
await page.shot({ name: "capture.jpg", type: "jpeg", maxEdge: ${Math.min(PICTURE_EDGE, Math.max(frame.width, frame.height))}, quality: 72 });
console.log(JSON.stringify({ ok: true }));`;
}

/** A screen that shows a picture of a page, for when its HTML is too large to keep. */
export function pictureScreen(input: { dataUrl: string; route: string; frame: Size }): string {
  return [
    "<!doctype html>",
    `<html><head><meta charset="utf-8"><meta name="viewport" content="width=${input.frame.width}"><title>${input.route.replace(/[<&]/g, "")}</title>`,
    "<style>html,body{margin:0;background:#111}img{display:block;width:100%;height:auto}</style></head>",
    `<body><img alt="Captured from ${input.route.replace(/["<&]/g, "")}" src="${input.dataUrl}"></body></html>`,
  ].join("\n");
}
