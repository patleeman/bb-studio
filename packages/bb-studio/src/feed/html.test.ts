import { describe, expect, it } from "vitest";
import { FEED_BRIEF_ACCENTS, FEED_HTML_TONES } from "./contract";
import { cleanFeedHtml, FEED_HTML_CLASSES, FEED_HTML_MAX_DEPTH, FEED_HTML_TAGS, feedHtmlImageHost, feedHtmlMarkdown, sanitizeFeedHtml } from "./html";
import { FEED_HTML_CSS } from "./html-style";
import { STATUS_UPDATE_HTML } from "./test/update";

const clean = (html: string) => sanitizeFeedHtml(html).html;
/** Every tag name the output holds. */
const tags = (html: string) => [...new Set([...html.matchAll(/<([a-z0-9]+)/gi)].map((match) => match[1]!.toLowerCase()))].sort();
/** Every attribute name the output holds. */
const attributes = (html: string) => [...new Set([...html.matchAll(/\s([a-z-]+)="/gi)].map((match) => match[1]!.toLowerCase()))].sort();

describe("the feed's HTML allowlist", () => {
  it("keeps every allowed element and Studio's classes as they are", () => {
    const html = [
      "<h2>A</h2><h3>B</h3><h4>C</h4><p>p <strong>s</strong> <em>e</em> <b>b</b> <i>i</i> <code>c</code><br>after</p><hr>",
      "<ul><li>u</li></ul><ol><li>o</li></ol><pre>pre</pre><blockquote>q</blockquote>",
      "<p><a href=\"https://example.com/a\">link</a></p>",
      "<table><thead><tr><th colspan=\"2\">h</th></tr></thead><tbody><tr><td rowspan=\"2\">d</td><td>e</td></tr></tbody></table>",
      "<figure><img src=\"https://example.com/i.png\" alt=\"chart\"><figcaption>cap</figcaption></figure>",
      "<div class=\"callout warn\">w</div><span class=\"badge violet\">v</span><div class=\"stats\"><div class=\"stat\"><span class=\"label\">L</span><span class=\"value red\">1</span></div></div>",
      "<div class=\"kv\"><span>k</span><span>v</span></div><div class=\"cols\"><div>1</div><div>2</div></div><span class=\"muted\">m</span>",
    ].join("");
    const out = sanitizeFeedHtml(html);
    expect(out.removed).toEqual([]);
    expect(tags(out.html)).toEqual([...FEED_HTML_TAGS].sort());
    expect(out.html).toContain("<a href=\"https://example.com/a\" target=\"_blank\" rel=\"noopener noreferrer nofollow\">link</a>");
    expect(out.html).toContain("<img src=\"https://example.com/i.png\" alt=\"chart\" loading=\"lazy\" decoding=\"async\" referrerpolicy=\"no-referrer\">");
    expect(out.html).toContain("<th colspan=\"2\">h</th>");
    expect(out.html).toContain("<td rowspan=\"2\">d</td>");
    expect(out.html).toContain("<div class=\"callout warn\">w</div>");
    expect(out.html).toContain("<span class=\"value red\">1</span>");
    expect(attributes(out.html)).toEqual(["alt", "class", "colspan", "decoding", "href", "loading", "referrerpolicy", "rel", "rowspan", "src", "target"]);
  });

  it("names its classes: callout tones, badge accents, stats, kv, cols, muted", () => {
    expect(FEED_HTML_CLASSES.div).toEqual(["callout", ...FEED_HTML_TONES, "stats", "stat", "label", "value", "kv", "cols", "muted"]);
    expect(FEED_HTML_CLASSES.span).toEqual(["badge", ...FEED_BRIEF_ACCENTS, "muted", "label", "value"]);
    // The stylesheet styles each of them.
    for (const name of ["callout", "warn", "success", "danger", "badge", "stats", "stat", "label", "value", "kv", "cols", "muted", ...FEED_BRIEF_ACCENTS]) {
      expect(FEED_HTML_CSS, name).toMatch(new RegExp(`\\.${name}\\b`));
    }
  });

  it("drops any other class, and classes on other elements", () => {
    const out = sanitizeFeedHtml("<div class=\"callout fancy\">a</div><span class=\"badge text-red-500\">b</span><p class=\"callout\">c</p><span class=\"callout\">d</span>");
    expect(out.html).toBe("<div class=\"callout\">a</div><span class=\"badge\">b</span><p>c</p><span>d</span>");
    expect(out.removed).toEqual(["class \"fancy\"", "class \"text-red-500\"", "class attribute", "class \"callout\""]);
  });

  it("reads h1 as h2, h5 and h6 as h4, and plain block containers as div", () => {
    expect(clean("<h1>a</h1><h5>b</h5><h6>c</h6><section><p>d</p></section><article>e</article>")).toBe("<h2>a</h2><h4>b</h4><h4>c</h4><div><p>d</p></div><div>e</div>");
  });

  it("unwraps unknown elements, keeping their text", () => {
    const out = sanitizeFeedHtml("<p><font color=red>big</font> <u>news</u> <marquee>now</marquee></p>");
    expect(out.html).toBe("<p>big news now</p>");
    expect(out.removed).toEqual(["<font>", "<u>", "<marquee>"]);
  });

  it("escapes text, and decodes then re-escapes character references", () => {
    expect(clean("<p>1 &lt; 2 &amp;&amp; 3 > 2 &quot;q&quot; &#x1F600; &nbsp;x</p>")).toBe("<p>1 &lt; 2 &amp;&amp; 3 &gt; 2 \"q\" 😀  x</p>");
    expect(clean("<p>a &bogus; b</p>")).toBe("<p>a &amp;bogus; b</p>");
  });

  it("is stable: cleaning its own output changes nothing", () => {
    for (const html of [STATUS_UPDATE_HTML, "<p>a<p>b<ul><li>x<li>y</ul>", "<table><tr><td>a</td></tr></table>", "<p>&lt;script&gt; &amp;amp;</p>"]) {
      const once = sanitizeFeedHtml(html);
      const twice = sanitizeFeedHtml(once.html);
      expect(twice.html).toBe(once.html);
      expect(twice.removed).toEqual([]);
    }
  });

  it("closes what a browser closes: paragraphs, list items, cells, nested links", () => {
    expect(clean("<p>a<p>b<div>c</div>")).toBe("<p>a</p><p>b</p><div>c</div>");
    expect(clean("<ul><li>a<li>b<ul><li>c</ul><li>d</ul>")).toBe("<ul><li>a</li><li>b<ul><li>c</li></ul></li><li>d</li></ul>");
    expect(clean("<table><tr><td>a<td>b<tr><td>c</table>")).toBe("<table><tbody><tr><td>a</td><td>b</td></tr><tr><td>c</td></tr></tbody></table>");
    expect(clean("<a href=\"https://a.example\">a<a href=\"https://b.example\">b</a>")).toBe(
      "<a href=\"https://a.example\" target=\"_blank\" rel=\"noopener noreferrer nofollow\">a</a><a href=\"https://b.example\" target=\"_blank\" rel=\"noopener noreferrer nofollow\">b</a>");
  });

  it("puts a table in order: rows in a body, stray cells in a row, anything else before it", () => {
    const out = sanitizeFeedHtml("<table>x<td>1</td><p>para</p><tr><td>2</td></tr></table>");
    expect(out.html).toBe("<p>para</p><table><tbody><tr><td>1</td></tr><tr><td>2</td></tr></tbody></table>");
    expect(out.removed).toEqual(["text outside a table cell"]);
    // Table parts outside a table are their contents.
    expect(clean("<div><tr><td>a</td></tr></div><td>b</td>")).toBe("<div>a</div>b");
  });

  it("leaves nothing when nothing would show", () => {
    expect(sanitizeFeedHtml("<script>alert(1)</script>").html).toBe("");
    expect(sanitizeFeedHtml("<p>  </p><div></div>").html).toBe("");
    expect(sanitizeFeedHtml("<hr>").html).toBe("<hr>");
  });

  it("stops at its depth and size, and says so", () => {
    const deep = sanitizeFeedHtml(`${"<div>".repeat(200)}deep${"</div>".repeat(200)}`);
    expect(deep.html.match(/<div>/g)!.length).toBe(FEED_HTML_MAX_DEPTH);
    expect(deep.html).toContain("deep");
    expect(deep.removed).toContain("the rest (too long or too deep)");
    const many = cleanFeedHtml("<b>x</b>".repeat(10_000));
    expect(many.truncated).toBe(true);
  });

  it("names an image's host for its placeholder", () => {
    expect(feedHtmlImageHost("https://cdn.example.org/a.png?x=1&y=2")).toBe("cdn.example.org");
    expect(feedHtmlImageHost("https://example.com/a.png")).toBe("example.com");
    expect(feedHtmlImageHost("not a url")).toBe("the web");
    // The placeholder's text is React text on the desktop and escaped on the phone, whatever the host says.
    expect(feedHtmlImageHost("https://ex<b>ample.com/")).not.toContain("<");
  });

  it("reads a large hostile input in linear time", () => {
    const started = performance.now();
    sanitizeFeedHtml("<script>".repeat(8_000));
    sanitizeFeedHtml(`<a ${"x=\"1\" ".repeat(8_000)}>`);
    sanitizeFeedHtml(`<!--${"-".repeat(60_000)}`);
    sanitizeFeedHtml("<p>".repeat(16_000));
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("the feed's HTML against XSS", () => {
  const safe = (html: string) => {
    const out = clean(html);
    expect(out, html).not.toMatch(/<(script|style|svg|math|iframe|object|embed|form|input|button|textarea|template|link|meta|base)\b/i);
    expect(out, html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(out, html).not.toMatch(/\sstyle\s*=/i);
    expect(out, html).not.toMatch(/javascript:|vbscript:|data:/i);
    // Every attribute value is quoted and every quote inside one is escaped: nothing breaks out.
    for (const [, value] of out.matchAll(/="([^"]*)"/g)) expect(value).not.toMatch(/[<>]/);
    return out;
  };

  it("drops javascript:, data:, http: and protocol-relative links, keeping their words", () => {
    for (const href of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "java\tscript:alert(1)", "&#106;avascript:alert(1)",
      "&#x6A;avascript:alert(1)", "javascript&colon;alert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:msgbox(1)",
      "http://example.com", "//example.com", "/local", "https:alert(1)", "https://", "https://exa mple.com"]) {
      expect(safe(`<a href="${href}">go</a>`), href).toBe("go");
    }
    expect(safe("<a href='https://example.com/?q=\"><script>'>go</a>")).toBe("go");
    // A quote ends the value: what follows is another attribute, and it goes.
    expect(safe("<a href=\"https://example.com\"onmouseover=\"alert(1)\">go</a>")).toBe("<a href=\"https://example.com\" target=\"_blank\" rel=\"noopener noreferrer nofollow\">go</a>");
  });

  it("drops images that aren't https, and every event handler", () => {
    expect(safe("<img src=x onerror=alert(1)>")).toBe("");
    expect(safe("<img src=\"data:image/png;base64,iVBORw0KGgo=\">")).toBe("");
    expect(safe("<img src=\"data:image/svg+xml,<svg onload=alert(1)>\">")).toBe("");
    expect(safe("<img src=\"http://example.com/a.png\">")).toBe("");
    expect(safe("<img src=\"https://example.com/a.png\" onerror=\"alert(1)\" onload=alert(2)>")).toBe(
      "<img src=\"https://example.com/a.png\" loading=\"lazy\" decoding=\"async\" referrerpolicy=\"no-referrer\">");
    expect(safe("<p onclick=alert(1) onmouseover='x'>hi</p>")).toBe("<p>hi</p>");
    expect(sanitizeFeedHtml("<p onclick=alert(1)>hi</p>").removed).toEqual(["on… attribute"]);
  });

  it("drops svg, math, style and script whole, with what's inside", () => {
    expect(safe("<svg><script>alert(1)</script><text>t</text></svg>after")).toBe("after");
    expect(safe("<svg onload=alert(1)>")).toBe("");
    expect(safe("<math><mi xlink:href=\"javascript:alert(1)\">x</mi></math>")).toBe("");
    expect(safe("<style>body{display:none}</style><p>a</p>")).toBe("<p>a</p>");
    expect(safe("<script>alert(1)</script>ok")).toBe("ok");
    expect(safe("<script src=\"https://evil.example/x.js\"></script>")).toBe("");
    expect(safe("<iframe src=\"https://evil.example\"></iframe><object data=x></object><embed src=x>")).toBe("");
    expect(safe("<form action=\"https://evil.example\"><input name=p><button>Go</button></form>")).toBe("");
    expect(safe("<p style=\"position:fixed;inset:0\">a</p>")).toBe("<p>a</p>");
  });

  it("holds against nested and broken tricks", () => {
    expect(safe("<scr<script>ipt>alert(1)</script>")).not.toContain("<script");
    expect(safe("<<script>script>alert(1)<</script>/script>")).not.toContain("<script");
    expect(safe("<scRipt>alert(1)</SCRIPT >after")).toBe("after");
    expect(safe("<script>a</script x>b")).toBe("b");
    // An unclosed script runs to the end, as in a browser: all of it goes.
    expect(safe("<div><script>alert(1)</div><p>gone</p>")).toBe("");
    expect(safe("<style><img src=x onerror=alert(1)></style>")).toBe("");
    expect(safe("<textarea><img src=x onerror=alert(1)></textarea>")).toBe("");
    expect(safe("<noscript><p title=\"</noscript><img src=x onerror=alert(1)>\"></noscript>")).not.toContain("<img");
    expect(safe("<!--><img src=x onerror=alert(1)>-->")).not.toMatch(/onerror/);
    expect(safe("<![CDATA[<img src=x onerror=alert(1)>]]>")).not.toMatch(/onerror/);
    expect(safe("<a href=\"https://ok.example\" title=\"&quot;><script>alert(1)</script>\">x</a>")).toBe(
      "<a href=\"https://ok.example\" target=\"_blank\" rel=\"noopener noreferrer nofollow\">x</a>");
    expect(safe("<img/src=\"https://ok.example/i.png\"/onerror=alert(1)>")).toBe(
      "<img src=\"https://ok.example/i.png\" loading=\"lazy\" decoding=\"async\" referrerpolicy=\"no-referrer\">");
    expect(safe("<div class=\"callout\" class=\"x\" style=\"x\">a</div>")).toBe("<div class=\"callout\">a</div>");
    expect(safe("<span class=\"badge\\\" onmouseover=alert(1)\">a</span>")).toBe("<span>a</span>");
    // A NUL reads as U+FFFD: still an https link to the same host, its path text.
    expect(clean("<a href=\"https://ok.example/\u0000javascript:alert(1)\">x</a>")).toMatch(/^<a href="https:\/\/ok\.example\/\ufffdjavascript:alert\(1\)" target="_blank"/);
    expect(safe("<template><img src=x onerror=alert(1)></template>")).toBe("");
    expect(safe("<base href=\"https://evil.example/\"><link rel=stylesheet href=x><meta http-equiv=refresh content=0>")).toBe("");
    expect(safe("&lt;script&gt;alert(1)&lt;/script&gt;")).toBe("&lt;script&gt;alert(1)&lt;/script&gt;");
  });
});

describe("the feed's HTML as page Markdown", () => {
  it("writes headings, paragraphs, marks, links, lists, quotes, code and tables", () => {
    const page = feedHtmlMarkdown([
      "<h2>Release</h2><p>All <strong>good</strong>, <em>mostly</em>; see <a href=\"https://example.com/notes(1)\">the notes</a>.<br>Next line</p>",
      "<h3>Changes</h3><ul><li>One</li><li>Two<ul><li>Nested</li></ul></li></ul><ol><li>First</li><li>Second</li></ol>",
      "<blockquote><p>Quoted</p></blockquote><pre><code>npm run `build`\n  done</code></pre><p>Run <code>make</code> now.</p>",
      "<table><thead><tr><th>Suite</th><th>Status</th></tr></thead><tbody><tr><td>Unit | fast</td><td><span class=\"badge green\">Passed</span></td></tr><tr><td colspan=\"2\">Spans</td></tr></tbody></table>",
      "<figure><img src=\"https://example.com/c.png\" alt=\"Chart\"><figcaption>Latency</figcaption></figure><hr><h4>End</h4>",
    ].join(""));
    expect(page).toBe([
      "## Release",
      "All **good**, *mostly*; see [the notes](https://example.com/notes%281%29).\\\nNext line",
      "### Changes",
      "- One\n- Two\n  - Nested",
      "1. First\n2. Second",
      "> Quoted",
      "```\nnpm run `build`\n  done\n```",
      "Run `make` now.",
      "| Suite | Status |\n| --- | --- |\n| Unit \\| fast | `Passed` |\n| Spans |  |",
      "![Chart](https://example.com/c.png)",
      "*Latency*",
      "---",
      "#### End",
    ].join("\n\n") + "\n");
  });

  it("writes Studio's classes as plain Markdown: a callout as a quote, stats and kv as lists, cols in order", () => {
    expect(feedHtmlMarkdown("<div class=\"callout warn\"><p><strong>Risk:</strong> a freeze.</p></div>")).toBe("> **Risk:** a freeze.\n");
    expect(feedHtmlMarkdown("<div class=\"stats\"><div class=\"stat\"><span class=\"label\">Tests</span><span class=\"value green\">1,284</span></div><div class=\"stat\"><span class=\"label\">Failing</span><span class=\"value\">2</span></div></div>"))
      .toBe("- Tests: **1,284**\n- Failing: **2**\n");
    expect(feedHtmlMarkdown("<div class=\"kv\"><span>Owner</span><span>Release team</span><span>Due</span><span><em>Friday</em></span></div>")).toBe("- **Owner**: Release team\n- **Due**: *Friday*\n");
    expect(feedHtmlMarkdown("<div class=\"cols\"><div><p>Left</p></div><div><p>Right</p></div></div>")).toBe("Left\n\nRight\n");
  });

  it("keeps its words text: Markdown marks, raw HTML and leading block marks are escaped", () => {
    expect(feedHtmlMarkdown("<p># not a heading *x* [y](z) &lt;b&gt;</p><p>- not a list</p><p>1. not a list</p>")).toBe(
      "\\# not a heading \\*x\\* \\[y\\](z) \\<b\\>\n\n\\- not a list\n\n1\\. not a list\n");
    expect(feedHtmlMarkdown("<p>a<br>- b</p>")).toBe("a\\\n\\- b\n");
    // A link that isn't https was dropped at cleaning, so it is its words.
    expect(feedHtmlMarkdown("<a href=\"javascript:alert(1)\">x</a>")).toBe("x\n");
  });

  it("writes the sample status update with its headings, table and links", () => {
    const page = feedHtmlMarkdown(STATUS_UPDATE_HTML);
    expect(page).toContain("## Where it stands\n");
    expect(page).toContain("- Tests passing: **1,284**\n- Failing: **2**");
    expect(page).toContain("> **Risk:** the payments migration");
    expect(page).toContain("| Suite | Status | Time |\n| --- | --- | --- |\n| Unit | `Passed` | 4m 12s |");
    expect(page).toContain("- [Release notes](https://example.com/atlas/releases/2.4)");
    expect(page).toContain("- **Release**: Release team");
  });
});
