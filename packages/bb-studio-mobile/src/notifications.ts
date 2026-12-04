import type { ExpoMessage } from "./apns.js";

// Mobile has its own copy of Studio's silent-output rule; notifications.test.ts
// checks they agree. See docs/silent-output.md.
const SILENT = /^[\s`*_~]*(?:\[pass\][\s`*_~]*)?$/iu;
const APPROVAL_CARD = /^(?:\s*::approval\{[^}\n]*\}\s*)+$/u;

/** A finished turn whose text is empty or exactly [PASS] has nothing to say: no push. */
export function isQuietCompletion(message: Pick<ExpoMessage, "body" | "data">): boolean {
  if (message.data?.kind !== "turn-finished") return false;
  const body = message.body ?? "";
  return SILENT.test(body) || APPROVAL_CARD.test(body);
}

/** Studio's cache keepalive starts with this (bb-studio src/bot-cache.ts). */
export const KEEPALIVE_MARKER = "[studio:cache-keepalive]";
/** Headers of text BB, Studio, Signals, the Feed, an automation or another thread puts in a thread (bb-studio src/main-push.ts has the same list). */
const RELAYED_HEADER = /^\s*\[(?:bb system|bb studio|bb signals|bb feed[^\]\n]*|bb automation due:[^\]\n]*|bb message from thread:[^\]\n]*)\]/u;

/** A message from another thread (a worker's report or a peer). */
const THREAD_HEADER = /^\s*\[bb message from thread:[^\]\n]*\]/u;

/**
 * What started a turn: the user, another thread (a message from it, or BB's
 * notice that a child thread completed, failed or stopped), something else
 * relayed (BB, Studio or an automation), Studio's cache keepalive, or no
 * request at all (the provider went on by itself, e.g. after a background
 * task).
 */
export type TurnTrigger = "user" | "thread" | "relayed" | "keepalive" | "continuation";

type RequestPart = { type?: string; text?: string; visibility?: string };
type Request = { initiator?: string; senderThreadId?: string | null; systemMessageKind?: string; input?: RequestPart[]; pluginSubmission?: { data?: { kind?: string } } };

/**
 * A turn's trigger, from its client/turn/requested data (null: the turn had no
 * request). `threadId`: the thread the request is in. A message its own agent
 * sent it (`bb thread tell` to itself, such as a `--send-at` reminder) is the
 * agent's turn to BB, with the thread as its sender, but is judged here as the
 * user's, as it was before BB recorded it so.
 */
export function triggerOf(request: unknown, threadId?: string): TurnTrigger {
  if (!request || typeof request !== "object") return "continuation";
  const data = request as Request;
  const selfSent = threadId !== undefined && data.initiator === "agent" && data.senderThreadId === threadId;
  const parts = Array.isArray(data.input) ? data.input : [];
  if (data.pluginSubmission?.data?.kind === "cache-keepalive" || parts.some((part) => typeof part.text === "string" && part.text.trimStart().startsWith(KEEPALIVE_MARKER))) return "keepalive";
  const first = parts.find((part) => part.type === "text" && typeof part.text === "string")?.text ?? "";
  if ((data.senderThreadId && !selfSent) || (typeof data.systemMessageKind === "string" && data.systemMessageKind.startsWith("child-")) || THREAD_HEADER.test(first)) return "thread";
  if (data.initiator !== "user" && !selfSent) return "relayed";
  const shown = parts.filter((part) => part.visibility !== "agent-only");
  if (shown.length === 0) return parts.length > 0 ? "relayed" : "user";
  const text = shown.find((part) => part.type === "text" && typeof part.text === "string")?.text ?? "";
  return RELAYED_HEADER.test(text) ? "relayed" : "user";
}

/** A final reply that says something to the user: not empty, not [PASS], not only an approval card. */
function isUserFacingReply(text: string | null | undefined): boolean {
  return typeof text === "string" && !SILENT.test(text) && !APPROVAL_CARD.test(text);
}

/**
 * Whether BB's push for a finished turn reaches the phone: only when the user
 * started the turn (they sent a message and are waiting), and it ended with a
 * reply that says something, or with none (BB's "Finished and waiting for
 * you"). A turn an automation, a check-in, a runner, Signals, Studio, the Feed
 * or another thread started never pushes its reply: what must reach the user
 * comes as a needs-you push.
 */
export function turnPushAllowed(turn: { trigger: TurnTrigger; reply: string | null }): boolean {
  if (turn.trigger !== "user") return false;
  return turn.reply === null || isUserFacingReply(turn.reply);
}
