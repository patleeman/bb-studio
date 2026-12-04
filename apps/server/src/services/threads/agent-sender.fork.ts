import { getThread, type DbQueryConnection } from "@bb/db";
import type {
  StartedOnBehalfOf,
  Thread,
  ThreadTurnInitiator,
} from "@bb/domain";
import type { SendMessageRequest } from "@bb/server-contract";
import type { RequestSource } from "../../request-context.js";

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
  if (
    payload.senderThreadId !== undefined ||
    source.kind !== "cli" ||
    source.callerThreadId !== thread.id
  ) {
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
 * A thread's first turn asks the user for approvals and questions whoever
 * sent it, as it did when a spawned thread's first turn was the user's.
 */
export function firstTurnEscalationInitiator(
  initiator: ThreadTurnInitiator,
): ThreadTurnInitiator {
  return initiator === "agent" ? "user" : initiator;
}
