// Script actions: a feed card's action that runs one of the publishing
// Signals source's own action scripts, right away, with no agent turn
// (the feed's card actions design, "Script actions").
//
// The folder comes only from who published the card: Studio's Signals
// publisher, with a key Signals gave it (signals:<source>:<event>). Nothing
// else in the card names a folder. The script is a plain file name in that
// source's actions/ folder; a link out of it is refused (config.ts,
// scriptPath). What the user typed goes on stdin as JSON, never in arguments
// or the environment.
import { FEED_SCRIPT_NAME, type FeedLookupCall, type FeedLookupResult, type FeedScriptCall, type FeedScriptResult, type FeedScriptRunner } from "../feed/contract";

export type { FeedLookupCall, FeedLookupResult, FeedScriptCall, FeedScriptResult, FeedScriptRunner };

/** A recipients lookup's limit: it runs as the user types. */
export const LOOKUP_TIMEOUT_MS = 10_000;
/** Lookups running at once on one card; a faster typist's extra ones are refused (the client asks again). */
export const LOOKUPS_PER_CARD = 2;

/** The feed publisher id Signals uses: Studio's own, not an installed plugin's. */
export const SIGNALS_PUBLISHER_ID = "studio-signals";

/** A script action's file name: plain, no paths (the feed's contract checks it first). */
export const SCRIPT_NAME = FEED_SCRIPT_NAME;

/** The key a script gets for its own idempotency: stable per card and action. */
export const idempotencyKey = (call: Pick<FeedScriptCall, "item" | "actionId">) => `${call.item.key}:${call.actionId}`;

const OUTCOME = /^[a-z][a-z0-9_]{0,39}$/;

/**
 * A script's answer read from its run: the first non-empty stdout line as
 * {ok, note, outcome}. Exit 0 and ok not false is success; a run that timed
 * out, failed to start or exited non-zero is a failure, with the script's
 * note, else the reason.
 */
export function readAnswer(run: { code: number | null; signal: string | null; timedOut: boolean; error: string | null; overflow?: boolean; stdout: string; stderrTail: string }, lastLine: (text: string) => string): FeedScriptResult {
  let said: { ok?: unknown; note?: unknown; outcome?: unknown } = {};
  const line = run.stdout.split("\n").find((each) => each.trim());
  try { if (line) said = JSON.parse(line) as typeof said; } catch { /* plain output: no note */ }
  if (typeof said !== "object" || said === null) said = {};
  const note = typeof said.note === "string" && said.note.trim() ? said.note.replace(/\s+/g, " ").trim().slice(0, 1000) : null;
  const outcome = typeof said.outcome === "string" && OUTCOME.test(said.outcome) ? said.outcome : null;
  if (run.code === 0 && !run.timedOut && !run.overflow && said.ok !== false) return { ok: true, note, outcome };
  const why = run.timedOut ? "The action timed out." : run.overflow ? "The action printed too much." : run.error ? `The action couldn't start: ${run.error}` : null;
  return { ok: false, note: why ?? note ?? (lastLine(run.stderrTail) || `The action failed (exit ${run.code ?? run.signal}).`), outcome: null };
}

/**
 * A lookup's answer read from its run: the first non-empty stdout line as
 * {ok, available, people, note}. The people are passed on unchecked (the
 * feed checks each); a failed run answers none, with the script's note or
 * the reason.
 */
export function readLookup(run: { code: number | null; signal: string | null; timedOut: boolean; error: string | null; overflow?: boolean; stdout: string; stderrTail: string }, lastLine: (text: string) => string): FeedLookupResult {
  let said: { ok?: unknown; available?: unknown; people?: unknown; note?: unknown } = {};
  const line = run.stdout.split("\n").find((each) => each.trim());
  try { if (line) said = JSON.parse(line) as typeof said; } catch { /* plain output: nothing found */ }
  if (typeof said !== "object" || said === null) said = {};
  const note = typeof said.note === "string" && said.note.trim() ? said.note.replace(/\s+/g, " ").trim().slice(0, 300) : null;
  if (run.code === 0 && !run.timedOut && !run.overflow && said.ok !== false) {
    return { people: Array.isArray(said.people) ? said.people : [], available: said.available !== false, note };
  }
  const why = run.timedOut ? "The lookup timed out." : run.overflow ? "The lookup printed too much." : run.error ? `The lookup couldn't start: ${run.error}` : null;
  return { people: [], available: true, note: why ?? note ?? (lastLine(run.stderrTail) || `The lookup failed (exit ${run.code ?? run.signal}).`) };
}
