// Reading an ask's answer (Ask v1): the "Used: …" line it starts with when it
// read personal context, the one-line summary the history list shows, the
// rich blocks (```ask fences: product cards and sources) the UI renders, and
// short labels for the tools it called ("web", "Memex", "mail"…), shown on
// the source line. /btw parsing for a thread's composer is here too.
//
// The frontend imports this file: keep it free of server imports.

/** The fence language of a rich block. */
export const ASK_FENCE = "ask";

export interface AskCard {
  title: string;
  url?: string;
  image?: string;
  price?: string;
  /** Short facts: "186 g", "waterproof". */
  specs?: string[];
  note?: string;
}

export interface AskSource { title: string; url: string }

export interface AskBlock { cards: AskCard[]; sources: AskSource[] }

export type AskSegment = { kind: "markdown"; text: string } | { kind: "block"; block: AskBlock | null; raw: string; open: boolean };

const USED = /^\s*(?:\*\*|__)?Used:?(?:\*\*|__)?:?\s*(.+?)\s*$/i;

/** The answer without its leading "Used:" line, and that line's text (null when it has none). */
export function splitUsed(answer: string): { used: string | null; body: string } {
  const text = answer.replace(/^\s+/, "");
  const newline = text.indexOf("\n");
  const first = newline < 0 ? text : text.slice(0, newline);
  const match = USED.exec(first);
  if (!match) return { used: null, body: answer.trim() };
  const used = match[1]!.replace(/(?:\*\*|__)$/, "").replace(/^[*_]+|[*_]+$/g, "").trim();
  return { used: used || null, body: (newline < 0 ? "" : text.slice(newline + 1)).trim() };
}

const str = (value: unknown, max: number): string | undefined => typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
const httpUrl = (value: unknown): string | undefined => {
  const text = str(value, 2000);
  if (!text) return undefined;
  try { const url = new URL(text); return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : undefined; } catch { return undefined; }
};

/** A rich block's JSON, kept to the fields the UI draws; null when it isn't one. */
export function parseAskBlock(raw: string): AskBlock | null {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const cards = (Array.isArray(record.cards) ? record.cards : []).slice(0, 12).flatMap((card): AskCard[] => {
    if (!card || typeof card !== "object") return [];
    const each = card as Record<string, unknown>;
    const title = str(each.title, 160);
    if (!title) return [];
    const specs = Array.isArray(each.specs) ? each.specs.map((spec) => str(spec, 60)).filter((spec): spec is string => !!spec).slice(0, 6) : [];
    const url = httpUrl(each.url);
    const image = httpUrl(each.image);
    const price = str(each.price, 40);
    const note = str(each.note, 200);
    return [{ title, ...(url ? { url } : {}), ...(image ? { image } : {}), ...(price ? { price } : {}), ...(specs.length ? { specs } : {}), ...(note ? { note } : {}) }];
  });
  const sources = (Array.isArray(record.sources) ? record.sources : []).slice(0, 20).flatMap((source): AskSource[] => {
    if (!source || typeof source !== "object") return [];
    const each = source as Record<string, unknown>;
    const url = httpUrl(each.url);
    if (!url) return [];
    return [{ title: str(each.title, 120) ?? hostOf(url), url }];
  });
  if (!cards.length && !sources.length) return null;
  return { cards, sources };
}

/** The answer as Markdown runs and rich blocks, in order. A block still streaming is `open`. */
export function segmentsOf(body: string): AskSegment[] {
  const segments: AskSegment[] = [];
  const fence = /^```ask[ \t]*\n([\s\S]*?)(?:^```[ \t]*$|$(?![\s\S]))/gm;
  let last = 0;
  for (let match = fence.exec(body); match; match = fence.exec(body)) {
    const before = body.slice(last, match.index);
    if (before.trim()) segments.push({ kind: "markdown", text: before.trim() });
    const closed = /\n?```[ \t]*$/.test(match[0]);
    const raw = match[1] ?? "";
    segments.push({ kind: "block", raw, open: !closed, block: closed ? parseAskBlock(raw) : null });
    last = match.index + match[0].length;
    if (match[0].length === 0) fence.lastIndex += 1;
  }
  const rest = body.slice(last);
  if (rest.trim()) segments.push({ kind: "markdown", text: rest.trim() });
  return segments;
}

export function hostOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; }
}

/** Every link in the answer (Markdown links and blocks' sources), once each, in order. */
export function sourcesOf(body: string): AskSource[] {
  const seen = new Set<string>();
  const out: AskSource[] = [];
  const add = (title: string, url: string) => {
    const clean = httpUrl(url);
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push({ title: title.trim() || hostOf(clean), url: clean });
  };
  for (const segment of segmentsOf(body)) {
    if (segment.kind === "block") { for (const source of segment.block?.sources ?? []) add(source.title, source.url); continue; }
    for (const match of segment.text.matchAll(/\[([^\]]{1,200})\]\((https?:\/\/[^\s)]+)\)/g)) add(match[1]!, match[2]!);
  }
  return out;
}

/** Markdown reduced to plain text for one line. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*\|.*\|\s*$/gm, " ")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/(\*\*|__|\*|_|`|~~)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** One line for the history list: the answer's first sentence, after any Used line. */
export function summaryOf(answer: string, max = 100): string {
  const { body } = splitUsed(answer);
  const text = plainText(body);
  if (!text) return "";
  const sentence = /^(.+?[.!?])(\s|$)/.exec(text)?.[1] ?? text;
  return sentence.length > max ? `${sentence.slice(0, max - 1).trimEnd()}…` : sentence;
}

/** An ask's title: the question on one line, at most 80 characters. */
export function titleOf(question: string, max = 80): string {
  const line = question.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line || "Ask";
}

/** Short labels for tools an ask called, for its source line: "web", "Memex", "mail"… */
export function toolLabel(item: { type?: string | null; tool?: string | null; server?: string | null }): string | null {
  const type = item.type ?? "";
  // Codex reports webSearch; Antigravity its web search as a plain "search" item (an ask has no files to search).
  if (/websearch|web_search/i.test(type) || type === "search") return "web";
  if (type === "commandExecution") return "shell";
  if (type !== "toolCall" && type !== "mcpToolCall" && type !== "dynamicToolCall") return null;
  const name = `${item.server ?? ""} ${item.tool ?? ""}`.toLowerCase();
  if (!name.trim() || /toolsearch|tool_search|studio_tool_(search|describe)/.test(name)) return null;
  if (/web|search_web|fetch|browse|google/.test(name) && !/memex|mail|thread|page/.test(name)) return "web";
  if (/memex/.test(name)) return "Memex";
  if (/memory|profile/.test(name)) return "Memory";
  if (/mail|email|inbox/.test(name)) return "mail";
  if (/calendar|event/.test(name)) return "calendar";
  if (/thread|conversation/.test(name)) return "threads";
  if (/page|design|draw|library|item|artifact|mini/.test(name)) return "Studio";
  if (/browser/.test(name)) return "browser";
  return "tools";
}

/** The labels once each, in first-use order. */
export function toolLabels(items: readonly { type?: string | null; tool?: string | null; server?: string | null }[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    const label = toolLabel(item);
    if (label && !out.includes(label)) out.push(label);
  }
  return out;
}

/**
 * A thread composer's draft that asks on the side: "/btw <question>". The
 * question, or null when the draft isn't one (or has no question yet).
 */
export function parseBtw(draft: string): string | null {
  const match = /^\s*\/btw(?:\s+([\s\S]*))?$/i.exec(draft);
  if (!match) return null;
  const question = (match[1] ?? "").trim();
  return question || null;
}

/** True while a draft starts with /btw, even before the question. */
export function isBtwDraft(draft: string): boolean {
  return /^\s*\/btw(\s|$)/i.test(draft);
}
