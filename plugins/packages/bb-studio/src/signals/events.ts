// A source's stdout: one JSON object per line, an event, a cursor or a status
// (docs/signals.md, "The source script"). The parser never throws on a bad
// line: it skips it and says why, and it caps every line and event.
import { z } from "zod";

export const MAX_LINE = 64 * 1024;
export const MAX_DATA = 16 * 1024;
export const MAX_CURSOR = 4096;

const httpUrl = z.string().max(2000).regex(/^https?:\/\//i);
/** Event ids Signals keeps for its own rows (a card's wake: service.ts wakeRowId); a source may not use them. */
export const RESERVED_ID_PREFIX = "signals-wake:";
export const eventSchema = z.object({
  kind: z.string().min(1).max(100).regex(/^[a-z0-9_.-]+$/i),
  id: z.string().min(1).max(200).refine((id) => !id.startsWith(RESERVED_ID_PREFIX), { message: `ids starting with ${RESERVED_ID_PREFIX} are Signals' own` }),
  at: z.number().int().min(0).optional(),
  from: z.object({ name: z.string().max(200), address: z.string().max(320).optional() }).nullish(),
  summary: z.string().trim().min(1).max(1000),
  link: httpUrl.nullish(),
  data: z.unknown().optional(),
  source: z.string().optional(),
});

/** An event as Signals keeps it: the source is the folder's id, `at` filled. */
export interface SignalEvent {
  source: string;
  kind: string;
  id: string;
  at: number;
  from: { name: string; address?: string } | null;
  summary: string;
  link: string | null;
  data: unknown;
}

export type Line =
  | { type: "event"; event: SignalEvent }
  | { type: "cursor"; cursor: string }
  | { type: "status"; status: "connected" | "connecting"; note: string | null }
  | { type: "bad"; reason: string };

/** One stdout line, read as data. */
export function parseLine(source: string, line: string, now: number): Line {
  if (line.length > MAX_LINE) return { type: "bad", reason: `a line over ${MAX_LINE} bytes` };
  let value: unknown;
  try { value = JSON.parse(line); } catch { return { type: "bad", reason: "not JSON" }; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { type: "bad", reason: "not a JSON object" };
  const record = value as Record<string, unknown>;
  if ("cursor" in record && !("kind" in record)) {
    if (typeof record.cursor !== "string" || record.cursor.length > MAX_CURSOR) return { type: "bad", reason: "a cursor must be a string up to 4096 characters" };
    return { type: "cursor", cursor: record.cursor };
  }
  if ("status" in record && !("kind" in record)) {
    if (record.status !== "connected" && record.status !== "connecting") return { type: "bad", reason: "status must be connected or connecting" };
    return { type: "status", status: record.status, note: typeof record.note === "string" ? record.note.slice(0, 200) : null };
  }
  const parsed = eventSchema.safeParse(record);
  if (!parsed.success) return { type: "bad", reason: `not an event: ${parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ").slice(0, 300)}` };
  const event = parsed.data;
  let data: unknown = event.data ?? null;
  if (data !== null && JSON.stringify(data).length > MAX_DATA) return { type: "bad", reason: `event ${event.id}: data over ${MAX_DATA} bytes` };
  if (data === undefined) data = null;
  return {
    type: "event",
    event: {
      source, kind: event.kind, id: event.id, at: event.at ?? now,
      from: event.from ? { name: event.from.name, ...(event.from.address ? { address: event.from.address } : {}) } : null,
      summary: event.summary, link: event.link ?? null, data,
    },
  };
}

/**
 * Splits a stream into lines. A line past MAX_LINE is cut off and reported
 * once as bad; the rest of it up to the next newline is skipped.
 */
export class LineSplitter {
  private buffer = "";
  private skipping = false;

  constructor(private readonly onLine: (line: string) => void, private readonly onTooLong: () => void) {}

  push(chunk: string): void {
    let text = chunk;
    while (text.length) {
      const newline = text.indexOf("\n");
      if (newline === -1) {
        if (!this.skipping) {
          this.buffer += text;
          if (this.buffer.length > MAX_LINE) { this.buffer = ""; this.skipping = true; this.onTooLong(); }
        }
        return;
      }
      const piece = text.slice(0, newline);
      text = text.slice(newline + 1);
      if (this.skipping) { this.skipping = false; continue; }
      const line = (this.buffer + piece).replace(/\r$/, "");
      this.buffer = "";
      if (line.length > MAX_LINE) { this.onTooLong(); continue; }
      if (line.trim()) this.onLine(line);
    }
  }

  /** The last line without a newline, at the end of the stream. */
  end(): void {
    const line = this.buffer;
    this.buffer = "";
    if (!this.skipping && line.trim()) this.onLine(line);
    this.skipping = false;
  }
}

/** The fields Jev sees: never `data` or `link`. */
export function jevView(event: SignalEvent): { source: string; kind: string; from: SignalEvent["from"]; summary: string; at: number } {
  return { source: event.source, kind: event.kind, from: event.from, summary: event.summary, at: event.at };
}
