import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { APNS_TOKEN_PREFIX, normalizeDeviceKey, type ExpoMessage } from "./apns.js";
import { triggerOf, turnPushAllowed, type TurnTrigger } from "./notifications.js";
import type { NeedsYouQuiet } from "./needs-you-quiet.js";
import type { StudioApprovals } from "./studio-approvals.js";
import { redactedErrorMessage } from "./utils.js";

/** Option buttons on a question notification; iOS shows about this many before it gets cramped. */
const MAX_CHOICES = 6;
const STUDIO_PLUGIN_ID = "studio";
/** A BB reply push already checked against its turn. Copies ({ ...message }) keep it; JSON (the APNs payload) never carries it. */
const CHECKED = Symbol("reply-push-checked");
type CheckedMessage = ExpoMessage & { [CHECKED]?: true };

const pushIdsOutput = z.looseObject({ botId: z.string().optional(), conversationId: z.string().optional(), workerId: z.string().optional() });
type EventRow = { type?: string; turnId?: string | null; scope?: { turnId?: string | null } | null; data?: Record<string, unknown>; createdAt?: number; seq?: number };
const feedReplyOutput = z.object({ feedReply: z.boolean() });

export type Lookups = Map<string, Promise<Record<string, unknown> | null>>;
export type TurnLookup = {
  turns: Map<string, Promise<{ trigger: TurnTrigger; reply: string | null; startedAt: number | null } | null>>;
};

export type RelayFilters = {
  enrichInteractions: (messages: ExpoMessage[], lookups: Lookups) => Promise<ExpoMessage[]>;
  sentByStudio: (message: ExpoMessage, lookups: Lookups, owners: Map<string, Promise<boolean>>) => Promise<boolean>;
  quietTurn: (message: ExpoMessage, lookup: TurnLookup, needsYou: NeedsYouQuiet) => Promise<boolean>;
};

const turnOf = (event: EventRow) => event.scope?.turnId ?? event.turnId ?? null;

export function createRelayFilters(bb: BbPluginApi, studioApprovals: StudioApprovals): RelayFilters {
  /**
   * BB's pending-interaction pushes carry only the thread. Add the interaction
   * so the app can offer Approve/Deny or a reply box on the lock screen.
   */
  async function interactionDetails(lookups: Lookups, threadId: string, interactionId: string | undefined): Promise<Record<string, unknown> | null> {
    const key = `${threadId}\u0000${interactionId ?? ""}`;
    if (!lookups.has(key)) lookups.set(key, lookupInteraction(threadId, interactionId));
    return lookups.get(key)!;
  }

  async function lookupInteraction(threadId: string, interactionId: string | undefined): Promise<Record<string, unknown> | null> {
    try {
      const interactions = await bb.sdk.threads.interactions.list({ threadId });
      const pending = interactions.find((interaction) => interaction.status === "pending" && (interactionId === undefined || interaction.id === interactionId));
      if (!pending || !pending.payload || typeof pending.payload !== "object") return null;
      const payload = pending.payload as {
        kind?: unknown;
        subject?: unknown;
        availableDecisions?: unknown;
        questions?: unknown;
      };
      if (typeof payload.kind !== "string") return null;
      const subjectKind =
        payload.subject && typeof payload.subject === "object" && "kind" in payload.subject && typeof (payload.subject as { kind?: unknown }).kind === "string"
          ? (payload.subject as { kind: string }).kind
          : undefined;
      const decisions = Array.isArray(payload.availableDecisions)
        ? payload.availableDecisions.filter((decision): decision is string => typeof decision === "string")
        : undefined;
      // One single-select question gets a button per option (the app's notification extension builds them).
      const questions = Array.isArray(payload.questions) ? payload.questions : undefined;
      const rawQuestion = questions?.length === 1 ? questions[0] : undefined;
      const question = rawQuestion && typeof rawQuestion === "object"
        ? (rawQuestion as { multiSelect?: unknown; allowFreeText?: unknown; options?: unknown })
        : undefined;
      const rawOptions = question && !question.multiSelect && Array.isArray(question.options) ? question.options : [];
      const choices = rawOptions
        .slice(0, MAX_CHOICES)
        .flatMap((option) =>
          option && typeof option === "object" && "label" in option && typeof (option as { label?: unknown }).label === "string"
            ? [(option as { label: string }).label.slice(0, 40)]
            : [],
        );
      return {
        interactionId: pending.id,
        interactionKind: payload.kind,
        ...(subjectKind ? { subjectKind } : {}),
        ...(decisions ? { decisions } : {}),
        ...(choices.length > 0
          ? { choices, choiceFreeText: question?.allowFreeText === true }
          : {}),
      };
    } catch (error) {
      bb.log.warn(`interaction lookup failed for ${threadId}: ${redactedErrorMessage(error)}`);
      return null;
    }
  }

  async function enrichInteractions(messages: ExpoMessage[], lookups: Lookups): Promise<ExpoMessage[]> {
    return Promise.all(
      messages.map(async (message) => {
        const data = message.data;
        const threadId = typeof data?.workerId === "string" ? data.workerId : data?.threadId;
        if (data?.kind !== "pending-interaction" || typeof threadId !== "string") return message;
        const extra = await interactionDetails(lookups, threadId, typeof data.interactionId === "string" ? data.interactionId : undefined);
        return extra ? { ...message, data: { ...message.data, ...extra } } : message;
      }),
    );
  }

  async function sentByStudio(message: ExpoMessage, lookups: Lookups, owners: Map<string, Promise<boolean>>): Promise<boolean> {
    const data = message.data;
    const threadId = data?.threadId;
    if (data?.kind !== "pending-interaction" || typeof threadId !== "string" || data.workerId !== undefined) return false;
    const details = await interactionDetails(lookups, threadId, typeof data.interactionId === "string" ? data.interactionId : undefined);
    if (details?.interactionKind !== "approval" || details.subjectKind === "plan" || typeof details.interactionId !== "string") return false;
    const interactionId = details.interactionId;
    if (!owners.has(threadId)) {
      owners.set(threadId, bb.sdk.plugins.callRpc({
        pluginId: STUDIO_PLUGIN_ID, method: "bot_push_ids", input: { threadId } as never, outputSchema: pushIdsOutput,
        signal: AbortSignal.timeout(5_000),
      }).then((ids) => typeof ids.workerId === "string" && ids.workerId === threadId && typeof ids.conversationId === "string", () => false));
    }
    if (!(await owners.get(threadId)!)) return false;
    const device = message.to.startsWith(APNS_TOKEN_PREFIX) ? normalizeDeviceKey(message.to) : message.to;
    return studioApprovals.reached(interactionId, device);
  }

  /**
   * Text a plugin put in the thread reads as relayed; Studio's Feed action
   * carrying words the user typed into an item is theirs. Only Studio knows
   * (it records the requests it sent that way), so ask it; when it can't
   * answer, the turn stays relayed (no push).
   */
  async function feedReplyTrigger(threadId: string, request: EventRow | undefined, trigger: TurnTrigger): Promise<TurnTrigger> {
    if (trigger !== "relayed" || request?.data?.initiator !== "user" || typeof request.seq !== "number") return trigger;
    const sequence = request.seq;
    const answer = await bb.sdk.plugins.callRpc({
      pluginId: STUDIO_PLUGIN_ID, method: "needsYou.feedReply", input: { threadId, sequence } as never,
      outputSchema: feedReplyOutput, signal: AbortSignal.timeout(5_000),
    }).catch(() => null);
    return answer?.feedReply === true ? "user" : trigger;
  }

  /** The thread's latest turn: what started it and its final reply. Null when BB's events can't tell. */
  async function latestTurn(threadId: string): Promise<{ trigger: TurnTrigger; reply: string | null; startedAt: number | null } | null> {
    try {
      const list = (types: string[], limit: number) => bb.sdk.threads.events.list({ threadId, types, order: "desc", limit: String(limit) } as never) as Promise<EventRow[]>;
      const [started] = await list(["turn/started"], 1);
      const turnId = started ? turnOf(started) : null;
      if (!turnId) return null;
      const [accepted, requested, completed] = await Promise.all([list(["turn/input/accepted"], 5), list(["client/turn/requested"], 20), list(["item/completed"], 100)]);
      const requestId = accepted.find((event) => turnOf(event) === turnId)?.data?.clientRequestId;
      const asked = typeof requestId === "string" ? requested.find((event) => event.data?.requestId === requestId) : undefined;
      if (typeof requestId === "string" && !asked) return null;
      // A provider retry is BB's ("system"), whatever started the turn: judge the request it retries.
      const retried = asked?.data?.retryOfRequestId;
      const request = typeof retried === "string" ? requested.find((event) => event.data?.requestId === retried) ?? asked : asked;
      const items = completed.filter((event) => turnOf(event) === turnId);
      const message = items.map((event) => event.data?.item as { type?: string; text?: string } | undefined).find((item) => item?.type === "agentMessage");
      if (!message && completed.length >= 100 && items.length === completed.length) return null;
      const reply = typeof message?.text === "string" && message.text.trim() !== "" ? message.text : null;
      return { trigger: await feedReplyTrigger(threadId, request, triggerOf(request?.data ?? null, threadId)), reply, startedAt: typeof started.createdAt === "number" ? started.createdAt : null };
    } catch {
      return null;
    }
  }

  /**
   * BB's own push for a finished turn (push-notifications: it has a
   * subscription), checked against the turn it is about: a keepalive, a
   * quiet reply, a turn with nothing to say, or a turn another thread started
   * never pushes, nor the reply of a turn a needs-you push already spoke for
   * (needs-you-quiet.ts). True: drop it.
   */
  async function quietTurn(message: ExpoMessage, lookup: TurnLookup, needsYou: NeedsYouQuiet): Promise<boolean> {
    const data = message.data;
    if (data?.kind !== "turn-finished" || typeof data.subscriptionId !== "string" || typeof data.threadId !== "string" || data.botId !== undefined) return false;
    // Held and sent later (the conversation's window, the desk): decided on its first pass, about its own turn; its "N new" summary stays.
    if ((message as CheckedMessage)[CHECKED]) return false;
    const threadId = data.threadId;
    if (!lookup.turns.has(threadId)) lookup.turns.set(threadId, latestTurn(threadId));
    const turn = await lookup.turns.get(threadId)!;
    if (turn !== null && (!turnPushAllowed(turn) || needsYou.quiets(message, turn.startedAt))) return true;
    (message as CheckedMessage)[CHECKED] = true;
    return false;
  }

  return { enrichInteractions, sentByStudio, quietTurn };
}
