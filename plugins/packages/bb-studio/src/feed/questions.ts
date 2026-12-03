// Approvals, decisions and questions don't go in the feed: the feed is for
// information. They stay in the conversation that needs them, as a question
// there (src/needs-you/plugin-asks.ts), which marks the conversation and
// pushes once.
//
// - feed_publish (an agent) refuses a decision: it asks in its own chat
//   (FEED_DECISION_REFUSAL).
// - A plugin's feed.publish of a decision is the grace path for plugins
//   written before this: it is accepted with a deprecation warning and asked
//   in the conversation the item links to (else the Bot's Main). The answer
//   comes back through the plugin's feed callback as the decision's primary
//   action would have: `{ actionId, edits: { choice, note? } }`.
//   It keeps the feed's semantics: its key is the plugin's on one Bot; once
//   answered, dismissed or resolved, a republish asks nothing ("closed"); a
//   feed.resolve or its expiry withdraws it without a callback; only the
//   user's Dismiss is a close (`notifyOnClose`).
// - The feed's own probation question is asked in the Bot's Main.
import type { ApprovalAskAnswer, ApprovalAskSpec } from "../needs-you/contract";
import { APPROVAL_ASK_MAX_MS } from "../needs-you/contract";
import { linkedThread } from "../needs-you/push";
import type { FeedCallbackInput, FeedItem, FeedPublisher } from "./contract";
import type { CheckedPublish } from "./validate";

export const FEED_DECISION_REFUSAL = "approvals and decisions stay in your conversation; ask there, and raise bot_needs_you if the user isn't watching";
export const FEED_DECISION_DEPRECATED = "feed.publish with kind \"decision\" is deprecated: approvals and decisions stay in a conversation. This one was asked there instead of the feed; call needsYou.ask (docs/needs-you.md).";
/** Askers whose answers the feed takes: a plugin's routed decision (`feed-decision:<botId>:<pluginId>`) and the probation question. */
export const DECISION_ASKER = "feed-decision:";
export const PROBATION_ASKER = "feed-probation:";

/** Where the feed sends a question instead (src/needs-you/plugin-asks.ts). */
export interface FeedQuestions {
  ask(askerId: string, spec: ApprovalAskSpec, meta?: Record<string, unknown>): { askId: string; threadId: string; created: boolean; closed?: ApprovalAskAnswer };
  answers(prefix: string, deliver: (askerId: string, spec: ApprovalAskSpec, meta: Record<string, unknown>, answer: ApprovalAskAnswer) => Promise<void>, options?: { final?: boolean }): void;
  /** Ends an open ask without telling its asker. */
  withdraw(askerId: string, key: string): Promise<boolean>;
}

/** The asker a plugin's routed decision is asked as: its keys are the plugin's on one Bot. */
export const decisionAsker = (botId: string, pluginId: string) => `${DECISION_ASKER}${botId}:${pluginId}`;
/** The plugin a routed decision's asker stands for (plugin ids have no ":"). */
export const decisionPlugin = (askerId: string) => askerId.slice(askerId.lastIndexOf(":") + 1);

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

type DecisionPayload = { question: string; context?: string; options: { id: string; label: string; detail?: string }[]; recommended?: string; allowOther?: boolean };

/** A decision as a question in a conversation: its options, the item's link as the conversation, the action its answer runs. */
export function decisionAsk(spec: CheckedPublish, botId: string, callback: string, now: number): { ask: ApprovalAskSpec; actionId: string } {
  const payload = spec.payload as DecisionPayload;
  const recommended = payload.recommended;
  const options = payload.options.map((option) => ({
    id: option.id,
    label: clip(option.label, 120),
    ...(option.detail || option.id === recommended ? { description: clip([option.id === recommended ? "Recommended." : "", option.detail ?? ""].filter(Boolean).join(" "), 500) } : {}),
  }));
  const threadId = linkedThread(spec.link?.href) ?? undefined;
  // It ends when the item would have expired; one with no expiry waits as long as a form may (a feed decision waited for good).
  const timeoutMs = spec.expiresAt ? Math.min(APPROVAL_ASK_MAX_MS, Math.max(60_000, spec.expiresAt - now)) : APPROVAL_ASK_MAX_MS;
  const detail = [spec.summary !== payload.question ? spec.summary : "", payload.context ?? ""].filter(Boolean).join("\n\n");
  const actionId = spec.resolved.actions.find((action) => action.type === "agent")?.id ?? "answer";
  return {
    actionId,
    ask: {
      key: spec.key, title: clip(spec.title, 120), question: clip(payload.question, 1000), options, botId, callback, timeoutMs,
      ...(threadId ? { threadId } : {}), ...(detail ? { detail: clip(detail, 4000) } : {}), ...(payload.allowOther ? { allowText: true } : {}),
    },
  };
}

/**
 * What the plugin's feed callback hears for its routed decision's answer, or
 * null when nothing is told: only an answer, and the user's own Dismiss when
 * the item asked to hear of closes (`notifyOnClose`). Its expiry, a
 * feed.resolve and a thread gone tell nothing.
 */
export function decisionCallback(answer: ApprovalAskAnswer, meta: { actionId?: unknown; notifyOnClose?: unknown }): FeedCallbackInput | null {
  if (answer.outcome === "answered") {
    const edits = { choice: answer.optionId ?? "other", ...(answer.text ? { note: answer.text } : {}) };
    return { itemId: answer.askId, key: answer.key, actionId: typeof meta.actionId === "string" ? meta.actionId : "answer", edits };
  }
  if (answer.reason !== "user" || meta.notifyOnClose !== true) return null;
  return { itemId: answer.askId, key: answer.key, actionId: "closed", edits: {}, closed: { kind: "decision", how: "dismissed" } };
}

/**
 * The item feed.publish answers for a routed decision: it never enters the
 * feed (`closedAs` "asked_in_conversation", linked to the conversation), so a
 * plugin that reads the answer keeps working.
 */
export function routedItem(spec: CheckedPublish, publisher: FeedPublisher, botId: string, asked: { askId: string; threadId: string; closed?: ApprovalAskAnswer }, now: number): FeedItem {
  const closed = asked.closed;
  const first = spec.resolved.actions[0];
  return {
    id: asked.askId, botId, publisher, key: spec.key, kind: spec.kind, title: spec.title, summary: spec.summary, reason: spec.reason ?? null,
    payload: spec.payload, actions: spec.resolved.actions, finish: null, swipe: [],
    primary: { id: first?.id ?? "answer", label: first?.label ?? "Answer" }, secondary: [], doneLabel: null,
    link: { label: "Open conversation", href: `/threads/${encodeURIComponent(asked.threadId)}` },
    priority: spec.priority ?? "normal", state: !closed ? "new" : closed.outcome === "cancelled" && closed.reason === "user" ? "dismissed" : "done", snoozeUntil: null, expiresAt: spec.expiresAt ?? null, createdAt: now, updatedAt: now,
    feedback: null, edits: {}, working: null, outcome: null, closeReason: null, closedAs: "asked_in_conversation", anchor: null, tags: [], filters: [],
    unread: false, surfacedAt: now,
  };
}
