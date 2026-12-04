// Needs you's RPCs. A conversation that waits on the user carries a mark
// (src/bot/threads.ts setNeedsYou): the sidebar and the phone's Conversations
// tab show it on the row, the app badge counts the conversations, and one push
// goes out per ask (src/needs-you/marks.ts). Nothing about it is in the feed.
//
// - `needsYouClientContract`: the user's clients (the app, the phone): the
//   badge count, which conversations need the user (the desktop's thread
//   menus), and Handled and Snooze (the lock screen's on a needs-you push,
//   the desktop's sidebar row and thread header). Handled, Snooze and
//   itemHandled refuse other plugins' calls, and only those: the SDK can't
//   tell the app and the phone from the bb CLI, so an agent with a shell can
//   call them too. What Handled can close is bounded instead: a task the
//   user owns, tied to the area whose open item that needs the user lists it.
// - `needsYouPluginContract`: what other plugins call. `needsYou.ask` puts a
//   background approval or question into a conversation (a pending
//   interaction there), marks it, pushes once, and calls the plugin back with
//   the answer (src/needs-you/plugin-asks.ts). docs/needs-you.md.
// - `needsYouMobileContract`: what Studio Mobile asks before it sends a
//   needs-you push it held at the desk.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { AREA_TASK_CLOSE } from "../areas/contract";

const threadId = z.string().min(1).max(200);
const text = (max: number) => z.string().trim().min(1).max(max);

export { APPROVAL_ASK_QUESTION_ID, APPROVAL_ASK_RENDERER } from "./renderer";
export const APPROVAL_ASK_MAX_OPTIONS = 6;
/** How long an ask waits by default, and at most (BB's limit for a plugin form). */
export const APPROVAL_ASK_DEFAULT_MS = 24 * 60 * 60_000;
export const APPROVAL_ASK_MAX_MS = 7 * 24 * 60 * 60_000;

export const needsYouClientContract = defineRpcContract({
  /** How many conversations need the user across all their Bots: the app badge. */
  "needsYou.count": {
    input: z.object({}),
    output: z.object({ count: z.number().int().min(0) }),
  },
  /**
   * Which of these threads are conversations that need the user now, and
   * why, as the sidebar shows them (the desktop's thread menus offer Mark
   * handled and Snooze on those).
   */
  "needsYou.of": {
    input: z.object({ threadIds: z.array(threadId).max(100) }),
    output: z.object({ threads: z.array(z.object({ threadId: z.string(), reason: z.string(), at: z.number() })) }),
  },
  /**
   * Handled (the lock screen's on a needs-you push, the desktop's row and
   * header): the conversation's marks clear (the agent's and the user's; a
   * waiting question's or an area's is set aside until it asks again). Its
   * questions stay in the thread. The area items it handles are those the
   * user saw: the push's own (`askRef`, from the push's data) on the lock
   * screen, else the ones marked when they acted. Each one's task closes, as
   * the user, when it is the user's and tied to the area; the item stays off
   * the area's open list while the area lists it. There is no un-handle.
   * Refuses other plugins' calls (not the bb CLI's).
   */
  "needsYou.handled": {
    input: z.object({ threadId, askRef: z.string().min(1).max(100).optional() }),
    output: z.object({ ok: z.boolean() }),
  },
  /**
   * Handled on the area items behind one task, named by its id: the task
   * closes as the user closes a task ("done", closed by the user), the items
   * leave their areas' open lists, their marks clear and the threads that
   * keep those areas hear of it. `task` says what happened to the task; one
   * closed already or gone is ok. Refused (ok false, nothing changed) when
   * the task isn't the user's, isn't tied to the area that lists it, or is
   * behind no open item that needs the user. Refuses other plugins' calls
   * (not the bb CLI's).
   */
  "needsYou.itemHandled": {
    input: z.object({ taskId: z.string().min(1).max(200) }),
    output: z.object({ ok: z.boolean(), task: z.enum(AREA_TASK_CLOSE).nullable() }),
  },
  /** Snooze: the conversation leaves the badge and the sidebar until `until`, then its push comes again if it still needs the user. */
  "needsYou.snooze": {
    input: z.object({ threadId, until: z.number().int().min(0) }),
    output: z.object({ ok: z.boolean() }),
  },
});

/** One choice of an approval ask. */
export const approvalAskOption = z.object({
  id: text(120),
  label: text(120),
  description: z.string().trim().max(500).optional(),
});

/** What a plugin sends to ask the user something from the background. */
export const approvalAskSpec = z.object({
  /** The plugin's own id for the ask; asking again with the same key while it is open changes nothing, and once it is closed asks a new question. */
  key: text(200),
  /**
   * Where to ask: a conversation, or any thread one of the user's Bots owns
   * (a worker or a run asks in the conversation that owns it). Without it, or
   * when Studio doesn't know the thread, the Bot's Main conversation.
   */
  threadId: threadId.optional(),
  botId: z.string().min(1).max(100).optional(),
  /** A short title: the push's and the form's ("Memex: save a link"). */
  title: text(120),
  /** The question, in one or two sentences. */
  question: text(1000),
  /** What the user needs to decide well (Markdown; shown under the question). */
  detail: z.string().trim().max(4000).optional(),
  options: z.array(approvalAskOption).min(1).max(APPROVAL_ASK_MAX_OPTIONS),
  /** The user may write their own answer instead of a choice. */
  allowText: z.boolean().optional(),
  /** How long the ask waits (ms; default a day, at most 7 days). It is then cancelled with reason "timeout". */
  timeoutMs: z.number().int().min(60_000).max(APPROVAL_ASK_MAX_MS).optional(),
  /** The plugin's RPC method Studio calls with the answer (approvalAskAnswer). */
  callback: text(200),
});
export type ApprovalAskSpec = z.infer<typeof approvalAskSpec>;

/** What the plugin's callback receives once: the user's answer, or why it ended without one. */
export const approvalAskAnswer = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("answered"), key: z.string(), askId: z.string(), threadId: z.string(), optionId: z.string().nullable(), label: z.string().nullable(), text: z.string().nullable() }),
  z.object({ outcome: z.literal("cancelled"), key: z.string(), askId: z.string(), threadId: z.string(), reason: z.enum(["user", "timeout", "withdrawn", "thread-gone"]) }),
]);
export type ApprovalAskAnswer = z.infer<typeof approvalAskAnswer>;

const askStatus = z.enum(["open", "answered", "cancelled"]);

export const needsYouPluginContract = defineRpcContract({
  /**
   * Asks the user in a conversation: a form there with the options, the
   * conversation marked as needing them, one push. Returns at once; the
   * answer comes later through `callback` (approvalAskAnswer).
   */
  "needsYou.ask": {
    input: approvalAskSpec,
    output: z.object({ askId: z.string(), threadId: z.string(), created: z.boolean() }),
  },
  /** An ask's state, by key: after a restart, or to check before acting. */
  "needsYou.ask.status": {
    input: z.object({ key: text(200) }),
    output: z.object({ status: askStatus.nullable(), answer: approvalAskAnswer.nullable() }),
  },
  /** Withdraws an open ask (no longer needed): the form closes; the callback hears "withdrawn". */
  "needsYou.ask.cancel": {
    input: z.object({ key: text(200) }),
    output: z.object({ ok: z.boolean() }),
  },
});

/** What Studio Mobile asks Studio before it sends a needs-you push it held at the desk, and about a turn's request. */
export const needsYouMobileContract = defineRpcContract({
  /** Which of these conversations still need the user (a held push about one that doesn't is dropped). */
  "needsYou.open": {
    input: z.object({ threadIds: z.array(threadId).max(50) }),
    output: z.object({ open: z.array(z.string()) }),
  },
  /** Whether a turn's request is a Feed action carrying words the user typed (only Studio records those): its reply then pushes. */
  "needsYou.feedReply": {
    input: z.object({ threadId, sequence: z.number().int().min(0) }),
    output: z.object({ feedReply: z.boolean() }),
  },
});
