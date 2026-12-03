import { describe, expect, it } from "vitest";
import { briefCounts, briefLine, briefMarkdown, briefPageOf, inlinePlain, parseInline, type FeedBriefPayload } from "./brief";
import { feedPayloadSchemas } from "./contract";
import { LONG_BRIEF } from "./test/brief";

const long = LONG_BRIEF.payload as FeedBriefPayload;

describe("a brief's row line", () => {
  it("counts items across sections", () => {
    expect(briefCounts(long)).toEqual({ items: 14, sections: 6 });
    expect(briefLine(long)).toBe("14 items across 6 sections");
    expect(briefLine({ sections: [{ label: "A", items: [{ title: "t", summary: "s" }] }] })).toBe("1 item in 1 section");
  });
});

describe("a summary's inline Markdown", () => {
  it("reads bold, italic, code and https links", () => {
    expect(parseInline("a **b** *c* _d_ `e` [f](https://x.example/y)")).toEqual([
      { type: "text", text: "a " }, { type: "strong", children: [{ type: "text", text: "b" }] }, { type: "text", text: " " },
      { type: "em", children: [{ type: "text", text: "c" }] }, { type: "text", text: " " },
      { type: "em", children: [{ type: "text", text: "d" }] }, { type: "text", text: " " },
      { type: "code", text: "e" }, { type: "text", text: " " },
      { type: "link", href: "https://x.example/y", children: [{ type: "text", text: "f" }] },
    ]);
  });

  it("nests marks, and links inside bold", () => {
    expect(parseInline("**see [the *post*](https://x.example)**")).toEqual([{ type: "strong", children: [
      { type: "text", text: "see " },
      { type: "link", href: "https://x.example", children: [{ type: "text", text: "the " }, { type: "em", children: [{ type: "text", text: "post" }] }] },
    ] }]);
  });

  it("keeps a link to anything but https as its label", () => {
    expect(parseInline("[a](http://x.example) [b](javascript:alert(1)) [c](/local)")).toEqual([
      { type: "text", text: "a" }, { type: "text", text: " " }, { type: "text", text: "b" }, { type: "text", text: " " }, { type: "text", text: "c" },
    ]);
    expect(parseInline("[Foo](https://wiki.example/Foo_(bar)).")).toEqual([
      { type: "link", href: "https://wiki.example/Foo_(bar)", children: [{ type: "text", text: "Foo" }] }, { type: "text", text: "." },
    ]);
  });

  it("leaves block syntax, snake_case, lone marks and escapes as text", () => {
    expect(inlinePlain("# Not a heading\n- not a list")).toBe("# Not a heading\n- not a list");
    expect(parseInline("snake_case_name")).toEqual([{ type: "text", text: "snake_case_name" }]);
    expect(parseInline("2 * 3 * 4")).toEqual([{ type: "text", text: "2 * 3 * 4" }]);
    expect(parseInline("\\*not em\\*")).toEqual([{ type: "text", text: "*not em*" }]);
    expect(parseInline("an `unclosed tick")).toEqual([{ type: "text", text: "an `unclosed tick" }]);
  });

  it("reads as plain text with the marks dropped", () => {
    expect(inlinePlain("It beats **three of four** suites; see [the report](https://x.example).")).toBe("It beats three of four suites; see the report.");
  });
});

describe("a brief as page Markdown", () => {
  it("has the lead, a heading per section and per item, the summary, the source and the links", () => {
    const page = briefMarkdown({
      lead: "Big day",
      sections: [{ label: "AI labs", accent: "violet", items: [
        { title: "Model *ships*", summary: "It **wins**.\n# not a heading", source: "Blog", links: [{ label: "Post [1]", url: "https://x.example/a(b)" }] },
        { title: "Second", summary: "- stays text" },
      ] }],
    });
    expect(page).toBe([
      "**Big day**", "## AI labs", "### Model \\*ships\\*", "It **wins**. \\# not a heading",
      "*Blog* · [Post \\[1\\]](https://x.example/a%28b%29)", "### Second", "\\- stays text",
    ].join("\n\n") + "\n");
  });

  it("keeps only escaped text and https links from a summary: no other link, no raw HTML", () => {
    const page = briefMarkdown({ sections: [{ label: "S", items: [{
      title: "<b>T</b>",
      summary: "See [x](javascript:alert(1)) and [y](data:text/html,hi) <script>alert(1)</script> <https://auto.example> ![img](https://x.example/i.png) [ok](https://x.example/a)",
    }] }] });
    const summary = page.split("\n\n")[2]!.trimEnd();
    expect(summary).toBe("See x and y \\<script\\>alert(1)\\</script\\> \\<https://auto.example\\> \\![img](https://x.example/i.png) [ok](https://x.example/a)");
    expect(page).toContain("### \\<b\\>T\\</b\\>");
    expect(page).not.toMatch(/javascript:|data:text/);
    // A summary starting with a list or a numbered line stays a paragraph.
    expect(briefMarkdown({ sections: [{ label: "S", items: [{ title: "T", summary: "1. one" }] }] }).split("\n\n")[2]!.trimEnd()).toBe("1\\. one");
  });

  it("is what Save as page writes, and nothing for other kinds", () => {
    expect(briefPageOf({ kind: "brief", payload: long })).toBe(briefMarkdown(long));
    expect(briefPageOf({ kind: "text", payload: { markdown: "x" } })).toBeUndefined();
    expect(briefPageOf({ kind: "brief", payload: { sections: "no" } })).toBeUndefined();
  });

  it("covers the long fixture, which the schema takes", () => {
    expect(feedPayloadSchemas.brief.safeParse(long).success).toBe(true);
    const page = briefMarkdown(long);
    expect(page.match(/^## /gm)).toHaveLength(6);
    expect(page.match(/^### /gm)).toHaveLength(14);
  });
});
