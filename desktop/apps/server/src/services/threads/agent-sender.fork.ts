import { getThread, type DbQueryConnection } from "@bb/db";
import type {
  StartedOnBehalfOf,
  Thread,
  ThreadTurnInitiator,
} from "@bb/domain";
import type {
  EditMessageRequest,
  SendMessageRequest,
} from "@bb/server-contract";
import type { RequestSource } from "../../request-context.js";
import type { DispatchAuthor } from "./dispatch-author.js";

/**
 * bb's CLI leaves `senderThreadId` out when an agent tells its own thread, so
 * the message would be the user's. Its caller header still names the thread:
 * the send records that thread as its sender. A send without the header (a
 * person at a terminal) is unchanged.
 */
export function withCallerSender(
  payload: SendMessageRequest,
  thread: Pick<Thread, "id">,
  source: RequestSource,
): SendMessageRequest {
  const callerThreadId =
    source.kind === "agent"
      ? source.threadId
      : source.kind === "cli"
        ? source.unverifiedThreadId
        : null;
  if (payload.senderThreadId !== undefined || callerThreadId !== thread.id) {
    return payload;
  }
  return { ...payload, senderThreadId: thread.id };
}

/**
 * A thread created with `senderThreadId` (`bb thread spawn` from an agent's
 * shell) runs its first turn on that thread's behalf, so the turn is the
 * agent's. Only the dispatch is told: the start context keeps the request's
 * own `startedOnBehalfOf`, which is what makes a fork seed without running.
 * A sender that is missing or deleted leaves the turn the user's, as before.
 */
export function spawnedOnBehalfOf(
  db: DbQueryConnection,
  request: {
    senderThreadId?: string;
    startedOnBehalfOf: StartedOnBehalfOf | null;
  },
): StartedOnBehalfOf | null {
  if (request.startedOnBehalfOf !== null) return request.startedOnBehalfOf;
  if (request.senderThreadId === undefined) return null;
  const sender = getThread(db, request.senderThreadId);
  if (!sender || sender.deletedAt !== null) return null;
  return { initiator: "agent", senderThreadId: sender.id };
}

/**
 * The escalation a pending thread's first turn starts with. A spawn's first
 * turn, the agent's only because the dispatch was told whose behalf it runs on
 * (no sender in the message, none in the start context), still asks the user,
 * as when it was recorded as the user's. Another thread's message (its sender
 * in the message) and a fork's seed (its start context's) keep upstream's.
 */
export function spawnFirstTurnEscalation(
  author: DispatchAuthor,
  payload: { senderThreadId?: string },
  startContext: { startedOnBehalfOf: StartedOnBehalfOf | null },
): { escalationInitiator?: ThreadTurnInitiator } {
  return author.initiator === "agent" &&
    payload.senderThreadId === undefined &&
    startContext.startedOnBehalfOf === null
    ? { escalationInitiator: "user" }
    : {};
}

/**
 * An edit that names its own thread as sender is the user's edit, as before
 * the target thread could be its own sender.
 */
export function withoutSelfSender(
  payload: EditMessageRequest,
  thread: Pick<Thread, "id">,
): EditMessageRequest {
  if (payload.senderThreadId !== thread.id) return payload;
  const { senderThreadId: _self, ...rest } = payload;
  return rest;
}
