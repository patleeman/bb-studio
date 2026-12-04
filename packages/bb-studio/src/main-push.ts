// Phone pushes for a Bot's Main. Main is hidden in BB, and BB's
// push-notifications sends nothing for a hidden thread, so Studio pushes
// Main's reply itself, and only when the user started that turn: they sent a
// message and are waiting for the answer. A turn an automation, a check-in, a
// runner, Signals, another thread, Studio or the Feed started never pushes
// its reply (what must reach the user goes through Needs you, bot_needs_you).
// Not a quiet pass, an approval card alone, a reply the user already read, a
// Main whose own BB level is input-only or muted, or the reply of a turn
// that was already running when the agent's own Needs you mark pushed about
// Main (src/needs-you/push.ts): the mark says it. A later turn the user
// starts (their answer) pushes its reply as usual. Studio
// Mobile groups them: one push per conversation per few minutes
// (push-window.ts there).
import { isPassOutput } from "./kit/silent";
import { isPingRequest } from "./bot/cache";

export const MAIN_PUSH_DELAY_MS = 2_000;
export const FEED_PUSH_QUIET_MS = 3 * 60_000;
const APPROVAL_CARD = /^(?:\s*::approval\{[^}\n]*\}\s*)+$/u;
const DIRECTIVE_LINE = /^\s{0,3}::[A-Za-z][\w-]*(?:\[[^\]]*\])?(?:\{.*\})?\s*$/u;
const PREVIEW_MAX = 300;

/** A final reply with something for the user to read. */
export function isUserFacing(text: string | null | undefined): text is string {
  return typeof text === "string" && text.trim() !== "" && !isPassOutput(text) && !APPROVAL_CARD.test(text);
}

/** The push body: the reply's first lines as plain text; a card stands in for a reply that is only cards. */
export function previewOf(text: string): string {
  const joined = plainPreview(text);
  if (joined) return joined;
  if (/::loop\{/u.test(text)) return "New on your list";
  if (/::work\{/u.test(text)) return "A work card needs you";
  return "New message";
}

function plainPreview(text: string): string {
  const lines: string[] = [];
  let fenced = false;
  for (const raw of text.split(/\r?\n/u)) {
    if (/^\s*(```|~~~)/u.test(raw)) { fenced = !fenced; continue; }
    if (fenced || DIRECTIVE_LINE.test(raw) || /^\s{0,3}\|/u.test(raw) || /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/u.test(raw)) continue;
    const line = raw
      .replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/u, "")
      .replace(/!?\[([^\]\n]*)\]\([^)\s]*\)/gu, "$1")
      .replace(/(\*\*|__|`|~~)/gu, "")
      .trim();
    if (line) lines.push(line);
    if (lines.join(" · ").length >= PREVIEW_MAX) break;
  }
  const joined = lines.join(" · ");
  return joined.length > PREVIEW_MAX ? `${joined.slice(0, PREVIEW_MAX - 1).trimEnd()}…` : joined;
}

/** Headers of text BB, Studio, Signals, the Feed, an automation or another thread puts in a thread (bb-studio-mobile's notifications.ts has the same list). */
const RELAYED_HEADER = /^\s*\[(?:bb system|bb studio|bb signals|bb feed[^\]\n]*|bb automation due:[^\]\n]*|bb message from thread:[^\]\n]*)\]/u;

type Request = { initiator?: string; senderThreadId?: string | null; systemMessageKind?: string; input?: { type?: string; text?: string; visibility?: string }[] };

/**
 * The request a turn answers, from the thread's newest client/turn/requested
 * rows (newest first): the newest, or, when it is BB's provider retry (BB
 * stamps a retry "system" whatever started it), the request it retries.
 * `at`: when the newest was made (the turn running now); `seq`: the thread
 * sequence of the request it answers (a Feed reply is recorded by it).
 */
export function turnRequest(rows: readonly { data?: unknown; createdAt?: number; seq?: number }[]): TurnRequest | null {
  const [newest] = rows;
  if (!newest) return null;
  const retried = (newest.data as { retryOfRequestId?: unknown } | undefined)?.retryOfRequestId;
  const original = (typeof retried === "string" ? rows.find((row) => (row.data as { requestId?: unknown } | undefined)?.requestId === retried) : undefined) ?? newest;
  return { data: original.data ?? null, at: typeof newest.createdAt === "number" ? newest.createdAt : null, seq: typeof original.seq === "number" ? original.seq : null };
}

export type TurnRequest = { data: unknown; at: number | null; seq: number | null };

/**
 * Whether the user started the turn: a message they sent, not another
 * thread's, BB's, or text Studio, Signals, the Feed or an automation put in
 * the thread (a plugin's send counts as the user's to BB, so its header
 * tells), and not an agent-only note. `feedReply`: Studio's own record says
 * this request is a Feed action carrying words the user typed (FeedStore
 * isReply): theirs, whatever its header. `threadId`: the thread the request
 * is in. A message its own agent sent it (`bb thread tell` to itself, such as
 * a `--send-at` reminder) is the agent's turn to BB, with the thread as its
 * sender, but counts here as the user's, as it did before BB recorded it so.
 */
export function userStarted(request: unknown, feedReply = false, threadId?: string): boolean {
  if (isPingRequest(request) || !request || typeof request !== "object") return false;
  const data = request as Request;
  const selfSent = threadId !== undefined && data.initiator === "agent" && data.senderThreadId === threadId;
  // BB stores every request with a systemMessageKind ("unlabeled" for a person's); the initiator tells.
  if (!selfSent && (data.senderThreadId || data.initiator !== "user")) return false;
  if (feedReply) return true;
  const shown = (Array.isArray(data.input) ? data.input : []).filter((part) => part.visibility !== "agent-only");
  const text = shown.find((part) => part.type === "text" && typeof part.text === "string")?.text;
  if (text === undefined) return shown.length > 0;
  return !RELAYED_HEADER.test(text);
}

type Thread = { id: string; visibility?: string; projectId?: string | null; lastReadAt?: number | null; latestAttentionAt?: number };
export type MainPushInput = { title: string; body: string; kind: "turn-finished"; threadId: string; projectId: string; botId: string; conversationId: string };

export interface MainPushDeps {
  /** The Bot whose Main this thread is, or null. */
  mainOf(threadId: string): { botId: string; name: string } | null;
  thread(threadId: string): Promise<Thread | null>;
  /** The request the thread's newest turn answers (turnRequest): its data, when the turn was asked for, and its sequence. */
  lastRequest(threadId: string): Promise<TurnRequest | null>;
  /** Studio's record that the thread's request at `sequence` is a Feed action carrying words the user typed (FeedStore isReply). */
  feedReply?(threadId: string, sequence: number): boolean;
  /** Whether BB's level for the thread lets a finished turn through (src/push-levels.ts). */
  allowed(threadId: string): Promise<boolean>;
  notify(input: MainPushInput): Promise<void>;
  /** When the agent's own Needs you mark last pushed about this conversation, or null. */
  needsYouPushedAt?(conversationId: string): number | null;
  defaultProjectId: string;
  delayMs?: number;
  log?(message: string): void;
}

export class MainPushes {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: MainPushDeps) {}

  /** BB's thread.idle. */
  idle(event: { thread: Thread; lastAssistantText: string | null; experimental_quiet?: boolean }): void {
    const { thread, lastAssistantText } = event;
    if (event.experimental_quiet === true || thread.visibility !== "hidden" || !isUserFacing(lastAssistantText)) return;
    const bot = this.deps.mainOf(thread.id);
    if (!bot) return;
    const pending = this.timers.get(thread.id);
    if (pending) clearTimeout(pending);
    const timer = setTimeout(() => {
      this.timers.delete(thread.id);
      void this.send(thread.id, bot, lastAssistantText).catch((error: unknown) => this.deps.log?.(`Main push failed: ${error instanceof Error ? error.message : String(error)}`));
    }, this.deps.delayMs ?? MAIN_PUSH_DELAY_MS);
    timer.unref?.();
    this.timers.set(thread.id, timer);
  }

  async send(threadId: string, bot: { botId: string; name: string }, reply: string): Promise<boolean> {
    const [thread, request] = await Promise.all([this.deps.thread(threadId), this.deps.lastRequest(threadId).catch(() => null)]);
    const read = !thread || ((thread.lastReadAt ?? 0) >= (thread.latestAttentionAt ?? 0) && thread.latestAttentionAt !== undefined);
    const feedReply = request?.seq != null && (this.deps.feedReply?.(threadId, request.seq) ?? false);
    if (!thread || !userStarted(request?.data, feedReply, threadId) || read || !(await this.deps.allowed(threadId))) return false;
    // Checked last, just before the push: a Needs you push that went out meanwhile, while this turn ran, keeps it quiet.
    const pushedAt = this.deps.needsYouPushedAt?.(threadId) ?? null;
    if (pushedAt !== null && Date.now() - pushedAt < FEED_PUSH_QUIET_MS && request?.at != null && request.at <= pushedAt) return false;
    await this.deps.notify({
      title: bot.name, body: previewOf(reply), kind: "turn-finished", threadId,
      projectId: thread.projectId || this.deps.defaultProjectId, botId: bot.botId, conversationId: threadId,
    });
    return true;
  }

  dispose(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
