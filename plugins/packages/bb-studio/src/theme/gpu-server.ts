import { randomUUID } from "node:crypto";
import { ClaimedRequestRouter, type ClaimedRequestTiming } from "../kit/server/claimed-request-router";
import type { CheckLine } from "./checks";
import { GPU_CLAIM_MS, GPU_RESULT_MS, type GpuRequest } from "./gpu";
import type { ThemePackage } from "./schema";

export class ThemeGpuRouter extends ClaimedRequestRouter<GpuRequest, CheckLine> {
  constructor(
    publish: (request: GpuRequest) => void,
    timing: ClaimedRequestTiming = { claimMs: GPU_CLAIM_MS, resultMs: GPU_RESULT_MS },
    newId: () => string = randomUUID,
  ) {
    super(publish, timing, newId);
  }

  measure(theme: ThemePackage): Promise<CheckLine[] | null> {
    return this.request((requestId) => ({ requestId, theme }));
  }
}
