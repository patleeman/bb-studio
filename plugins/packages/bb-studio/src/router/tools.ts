// Phase 3: Agent self-reassessment tools for the Capability & Usage Model Router.
// - `router_delegate`: delegation-first role resolution for spawning a specialist subagent/worker
//   (automatically excludes the caller's model family for `second-opinion`) without touching the primary thread.
// - `router_swap`: whole-thread self-swap when the current model is not the right fit for the entire thread
//   (same-provider switch first, else in-place move-provider at the turn boundary, with 1/turn cap, 5-min cooldown,
//   and pinned-thread refusal).
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { modelFamilySchema, routerRequirementsSchema, routerRoleSchema } from "./contract";
import type { RouterMigrationService } from "./migration";
import type { ModelRouterService } from "./service";
import { inferFamily, type ModelFamily } from "./shared";

export const ROUTER_DELEGATE_TOOL = "router_delegate";
export const ROUTER_SWAP_TOOL = "router_swap";
export const ROUTER_TOOLS = [ROUTER_DELEGATE_TOOL, ROUTER_SWAP_TOOL] as const;

export const routerDelegateInputSchema = z.object({
  role: routerRoleSchema.describe("Specialist role to delegate to: design, second-opinion, bulk-tokens, cheap-fast, or primary."),
  excludeFamily: modelFamilySchema.optional().describe("Model family to avoid. For second-opinion, defaults automatically to this thread's current model family."),
  requires: routerRequirementsSchema.optional().describe("Optional harness capability requirements (e.g. permissionMode, fork, vision, web, tools)."),
});
export type RouterDelegateInput = z.input<typeof routerDelegateInputSchema>;

export const routerSwapInputSchema = z.object({
  role: routerRoleSchema.describe("Target role for this entire thread: primary, design, second-opinion, cheap-fast, or bulk-tokens."),
  reason: z.string().trim().min(1).max(240).describe("Short reason why this thread as a whole needs a different model role."),
  requires: routerRequirementsSchema.optional().describe("Optional harness capability requirements (never widens auto permissions to full)."),
});
export type RouterSwapInput = z.input<typeof routerSwapInputSchema>;

export interface RouterToolsDeps {
  router: ModelRouterService;
  getMigration: () => RouterMigrationService | null;
  getThreadModel: (threadId: string) => Promise<{ providerId: string | null; model: string | null } | null>;
}

const DELEGATE_DESCRIPTION =
  "Pick the best provider and model for a specialist subagent or worker (design, second-opinion, bulk-tokens, cheap-fast, primary) without changing this thread. Prefer delegating bounded slices over calling router_swap. For second-opinion, automatically excludes this thread's current model family.";

const SWAP_DESCRIPTION =
  "Switch this entire thread to a better-fit model role at the turn boundary (same-provider model switch first, else in-place provider move with full history preserved). Use only when the whole thread needs a different specialty; use router_delegate for bounded slices. Max 1 self-swap per turn, 5-minute cooldown, and refused on pinned threads.";

export async function runRouterDelegate(
  deps: RouterToolsDeps,
  rawInput: RouterDelegateInput,
  threadId?: string,
): Promise<string> {
  const input = routerDelegateInputSchema.parse(rawInput);
  let excludeFamily: ModelFamily | undefined = input.excludeFamily;
  let callerFamily: ModelFamily | null = null;

  if (threadId) {
    const current = await deps.getThreadModel(threadId).catch(() => null);
    if (current?.providerId) {
      callerFamily = inferFamily(current.providerId, current.model ?? "");
    }
  }

  if (!excludeFamily && input.role === "second-opinion" && callerFamily && callerFamily !== "other") {
    excludeFamily = callerFamily;
  }

  const resolved = await deps.router.resolve({
    role: input.role,
    caller: "agent:router_delegate",
    excludeFamily,
    requires: input.requires,
  });

  if (!resolved.ok || !resolved.candidate) {
    return JSON.stringify({
      ok: false,
      role: input.role,
      excludedFamily: excludeFamily ?? null,
      reason: resolved.reason,
      skipped: resolved.skipped,
      message: `No eligible candidate for role "${input.role}" (${resolved.reason}).`,
    });
  }

  return JSON.stringify({
    ok: true,
    role: resolved.role,
    providerId: resolved.candidate.providerId,
    model: resolved.candidate.model,
    label: resolved.candidate.label,
    family: resolved.candidate.family,
    usagePercent: resolved.candidate.usagePercent,
    capabilities: resolved.candidate.capabilities,
    excludedFamily: excludeFamily ?? null,
    reason: resolved.reason,
  });
}

export async function runRouterSwap(
  deps: RouterToolsDeps,
  rawInput: RouterSwapInput,
  threadId?: string,
): Promise<string> {
  const input = routerSwapInputSchema.parse(rawInput);
  if (!threadId) {
    return JSON.stringify({
      ok: false,
      action: "skipped",
      reason: "missing_thread",
      message: "router_swap must be called from inside a thread.",
    });
  }
  const migration = deps.getMigration();
  if (!migration) {
    return JSON.stringify({
      ok: false,
      action: "failed",
      reason: "migration_unavailable",
      message: "Model Router migration is not active on this server.",
    });
  }

  const outcome = await migration.shiftThreadRole({
    threadId,
    targetRole: input.role,
    reason: input.reason,
    requires: input.requires,
    trigger: "self_swap",
  });

  if (outcome.action === "migrated" || outcome.action === "queued") {
    return JSON.stringify({
      ok: true,
      action: outcome.action,
      mode: outcome.mode ?? null,
      role: input.role,
      from: outcome.from ?? null,
      to: outcome.to ?? null,
      notice: outcome.notice ?? null,
      message:
        outcome.action === "queued"
          ? `Role shift to ${input.role} queued for the turn boundary (${outcome.mode ?? "move_provider"}). Wrap up this turn cleanly.`
          : `Thread switched to ${outcome.to?.label ?? input.role} (${outcome.mode ?? "same_provider"}).`,
    });
  }

  const refusalMessage =
    outcome.reason === "pinned"
      ? "Thread is pinned to its current provider/model; automatic or self swaps are refused."
      : outcome.reason === "self_swap_turn_cap"
        ? "Self-swap limit reached (max 1 self-swap per user turn)."
        : outcome.reason === "cooldown"
          ? "Anti-flapping cooldown active (5 minutes between automatic swaps)."
          : outcome.reason === "already_on_target_model"
            ? `Thread is already running the best candidate for role "${input.role}".`
            : `Could not swap thread to role "${input.role}" (${outcome.reason}).`;

  return JSON.stringify({
    ok: false,
    action: outcome.action,
    reason: outcome.reason,
    message: refusalMessage,
  });
}

export function registerRouterTools(bb: Pick<BbPluginApi, "agents">, deps: RouterToolsDeps): void {
  bb.agents.registerTool({
    name: ROUTER_DELEGATE_TOOL,
    description: DELEGATE_DESCRIPTION,
    parameters: routerDelegateInputSchema,
    execute: async (input, ctx) => runRouterDelegate(deps, input, ctx.threadId),
  });

  bb.agents.registerTool({
    name: ROUTER_SWAP_TOOL,
    description: SWAP_DESCRIPTION,
    parameters: routerSwapInputSchema,
    execute: async (input, ctx) => runRouterSwap(deps, input, ctx.threadId),
  });
}
