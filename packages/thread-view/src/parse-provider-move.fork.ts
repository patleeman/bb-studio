import type { ThreadEvent } from "@bb/domain";

type SystemOperationEvent = Extract<ThreadEvent, { type: "system/operation" }>;

const PROVIDER_MOVE_OPERATION = "thread/provider-move";

export interface ForkSystemOperationOverride {
  title: string;
  detail: string | undefined;
}

function readTargetModel(decoded: SystemOperationEvent): string | null {
  const meta = decoded.metadata;
  if (meta && typeof meta === "object") {
    const to = (meta as { to?: unknown }).to;
    if (to && typeof to === "object") {
      const model = (to as { model?: unknown }).model;
      if (typeof model === "string" && model.trim().length > 0) {
        return model.trim();
      }
    }
  }
  const match = /·\s*(.+)$/.exec(decoded.message.trim());
  if (match && match[1] && match[1].trim().length > 0) {
    return match[1].trim();
  }
  return null;
}

/**
 * Formats fork-owned system/operation events for timeline projection.
 * Returns undefined for upstream operations so core handles them unchanged.
 */
export function forkSystemOperationOverride(
  decoded: SystemOperationEvent,
): ForkSystemOperationOverride | undefined {
  if (decoded.operation !== PROVIDER_MOVE_OPERATION) {
    return undefined;
  }
  const model = readTargetModel(decoded);
  return {
    title: model ? `Switched to ${model}` : "Switched model",
    detail: undefined,
  };
}
