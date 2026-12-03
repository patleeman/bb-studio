// The brief kind's words, shared by the server and the clients: Home's row
// line ("8 items across 3 sections"), the inline Markdown a summary may use
// (bold, italic, code, https links; nothing else), and the brief as page
// Markdown that Save as page writes.
// Pure: no React, no server state.
import type { z } from "zod";
import { feedPayloadSchemas } from "./contract";

/** A brief's Save as page: Studio runs it itself (src/feed/service.ts saveAsPage). */
export const BRIEF_SAVE_PAGE = "save_page";

export type FeedBriefPayload = z.output<(typeof feedPayloadSchemas)["brief"]>;

/** How many items and sections a brief holds. */
export function briefCounts(payload: Pick<FeedBriefPayload, "sections">): { items: number; sections: number } {
  const sections = Array.isArray(payload.sections) ? payload.sections : [];
  return { items: sections.reduce((sum, section) => sum + (Array.isArray(section?.items) ? section.items.length : 0), 0), sections: sections.length };
}

/** Home's second line for a brief: "8 items across 3 sections", "1 item in 1 section". */
export function briefLine(payload: Pick<FeedBriefPayload, "sections">): string {
  const { items, sections } = briefCounts(payload);
  const words = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  return `${words(items, "item")} ${sections === 1 ? "in" : "across"} ${words(sections, "section")}`;
}

/** One piece of a summary's inline Markdown. */
export type BriefInline =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "strong" | "em"; children: BriefInline[] }
  | { type: "link"; href: string; children: BriefInline[] };

const HTTPS = /^https:\/\/[^\s<>]+$/i;
const PUNCTUATION = /[\\`*_[\]()#+\-.!>|~<]/;
const WORD = /[\p{L}\p{N}]/u;

/**
 * A summary's inline Markdown: **bold**, *italic* (or _italic_ between
 * words), `code` and [label](https://…). A link to anything but https keeps
 * its label as text. Everything else, block syntax included, is text.
 */
export function parseInline(source: string): BriefInline[] {
  return parse(source, true);
}

function parse(source: string, links: boolean): BriefInline[] {
  const out: BriefInline[] = [];
  let text = "";
  const flush = () => { if (text) { out.push({ type: "text", text }); text = ""; } };
  let i = 0;
  while (i < source.length) {
    const char = source[i]!;
    if (char === "\\" && i + 1 < source.length && PUNCTUATION.test(source[i + 1]!)) { text += source[i + 1]; i += 2; continue; }
    if (char === "`") {
      const end = source.indexOf("`", i + 1);
      if (end > i + 1) { flush(); out.push({ type: "code", text: source.slice(i + 1, end) }); i = end + 1; continue; }
    }
    if (char === "[" && links) {
      const link = linkAt(source, i);
      if (link) {
        flush();
        const children = parse(link.label, false);
        if (HTTPS.test(link.href)) out.push({ type: "link", href: link.href, children });
        else out.push(...children);
        i = link.end;
        continue;
      }
    }
    if ((char === "*" || char === "_") && source[i + 1] === char) {
      const end = closing(source, i + 2, char + char);
      if (end > i + 2) { flush(); out.push({ type: "strong", children: parse(source.slice(i + 2, end), links) }); i = end + 2; continue; }
    }
    if (char === "*" || (char === "_" && !WORD.test(source[i - 1] ?? ""))) {
      const end = closing(source, i + 1, char);
      if (end > i + 1 && (char === "*" || !WORD.test(source[end + 1] ?? ""))) {
        flush(); out.push({ type: "em", children: parse(source.slice(i + 1, end), links) }); i = end + 1; continue;
      }
    }
    text += char;
    i += 1;
  }
  flush();
  return out;
}

/** Where a delimiter closes: not escaped, not right after whitespace, and (for one * or _) not half of a pair. */
function closing(source: string, from: number, mark: string): number {
  if (/\s/.test(source[from] ?? " ")) return -1;
  for (let at = source.indexOf(mark, from); at >= 0; at = source.indexOf(mark, at + 1)) {
    if (source[at - 1] === "\\" || /\s/.test(source[at - 1]!)) continue;
    if (mark.length === 1 && (source[at + 1] === mark || source[at - 1] === mark)) continue;
    return at;
  }
  return -1;
}

/** `[label](href)` at `start`: brackets may nest in the label; no spaces in href. */
function linkAt(source: string, start: number): { label: string; href: string; end: number } | null {
  let depth = 0;
  for (let at = start; at < source.length; at++) {
    const char = source[at];
    if (char === "\\") { at++; continue; }
    if (char === "[") depth++;
    else if (char === "]" && --depth === 0) {
      if (source[at + 1] !== "(") return null;
      // The href ends at its balanced ")" (a Wikipedia URL may hold parentheses).
      let open = 0;
      for (let end = at + 2; end < source.length; end++) {
        const each = source[end]!;
        if (/\s/.test(each)) return null;
        if (each === "(") open++;
        else if (each === ")" && open-- === 0) return { label: source.slice(start + 1, at), href: source.slice(at + 2, end), end: end + 1 };
      }
      return null;
    }
  }
  return null;
}

/** A summary as plain text: the inline marks dropped, links as their labels. */
export function inlinePlain(source: string): string {
  const walk = (nodes: BriefInline[]): string => nodes.map((node) => ("children" in node ? walk(node.children) : node.text)).join("");
  return walk(parseInline(source));
}

/** Text made safe for Markdown: its whitespace one space, its marks (and `<`, so no raw HTML) escaped. */
export const markdownText = (words: string) => words.replace(/\s+/g, " ").replace(/([\\`*_[\]<>#|!~])/g, "\\$1");
const escapeText = markdownText;
/** Plain words made safe for Markdown, on one line. */
const escape = (words: string) => escapeText(words.trim());
/** An https URL as a link target: its parentheses encoded so none ends it early. */
export const markdownTarget = (url: string) => url.replaceAll("(", "%28").replaceAll(")", "%29").replaceAll(" ", "%20");
const target = markdownTarget;

/** Parsed inline Markdown written back: only these nodes, so only https links and escaped text. */
function writeInline(nodes: BriefInline[]): string {
  return nodes.map((node) => {
    switch (node.type) {
      case "text": return escapeText(node.text);
      case "code": return `\`${node.text.replace(/\s+/g, " ")}\``;
      case "strong": return `**${writeInline(node.children)}**`;
      case "em": return `*${writeInline(node.children)}*`;
      case "link": return `[${writeInline(node.children)}](${target(node.href)})`;
    }
  }).join("");
}

/** A summary for a page: parsed, then written back as one paragraph, a leading block mark escaped so it stays text. */
const inlineParagraph = (summary: string) => writeInline(parseInline(summary)).trim()
  .replace(/^([+\-=])/, "\\$1").replace(/^(\d+)([.)])(?=\s|$)/, "$1\\$2");

/**
 * The brief as page Markdown: the lead, then a `##` heading per section and
 * a `###` heading per item, its summary, and a line with the source and the
 * links. What Save as page writes: Studio's own action (src/feed/service.ts).
 */
export function briefMarkdown(payload: FeedBriefPayload): string {
  const blocks: string[] = [];
  if (payload.lead?.trim()) blocks.push(`**${escape(payload.lead)}**`);
  for (const section of payload.sections) {
    blocks.push(`## ${escape(section.label)}`);
    for (const item of section.items) {
      blocks.push(`### ${escape(item.title)}`, inlineParagraph(item.summary));
      const foot = [
        ...(item.source?.trim() ? [`*${escape(item.source)}*`] : []),
        ...(item.links ?? []).filter((link) => HTTPS.test(link.url)).map((link) => `[${escape(link.label)}](${target(link.url)})`),
      ];
      if (foot.length) blocks.push(foot.join(" · "));
    }
  }
  return `${blocks.join("\n\n")}\n`;
}

/** A brief item's page Markdown, for Save as page; undefined for other kinds or a payload that doesn't parse. */
export function briefPageOf(item: { kind: string; payload: unknown }): string | undefined {
  if (item.kind !== "brief") return undefined;
  const parsed = feedPayloadSchemas.brief.safeParse(item.payload);
  return parsed.success ? briefMarkdown(parsed.data) : undefined;
}
