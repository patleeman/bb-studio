import { randomUUID } from "node:crypto";
import { ClaimedRequestRouter, type ClaimedRequestTiming } from "../kit/server/claimed-request-router";
import type { CheckLine } from "./checks";
import type { PresencePackage } from "./schema";
import { PRESENCE_CHECK_CHANNEL_NAME } from "./check-bridge";

export const PRESENCE_CHECK_CHANNEL = PRESENCE_CHECK_CHANNEL_NAME;
export const CHECK_CLAIM_MS = 1500;
export const CHECK_RESULT_MS = 20_000;

export interface CheckRequest { requestId: string; presence: PresencePackage }

export class PresenceCheckRouter extends ClaimedRequestRouter<CheckRequest, CheckLine> {
  constructor(
    publish: (request: CheckRequest) => void,
    timing: ClaimedRequestTiming = { claimMs: CHECK_CLAIM_MS, resultMs: CHECK_RESULT_MS },
    newId: () => string = randomUUID,
  ) {
    super(publish, timing, newId);
  }

  measure(presence: PresencePackage): Promise<CheckLine[] | null> {
    return this.request((requestId) => ({ requestId, presence }));
  }
}
