import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { errorMessage } from "../kit/format";
import { primaryHostId } from "../kit/server/project";
import type { StudioSettingValues } from "../settings/schema";
import type { Bots } from "./bot";
import { asReasoning, type WorkerModelChoice } from "./model";

export const WORKER_SPAWN_TOOLS = ["worker_spawn"] as const;
export const WORKER_COOLDOWN_MS = 60_000;
export const WORKER_FAILURE_THRESHOLD = 2;

export const workerSpawnParams = z.object({
  title: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe("Short title for the spawned worker thread."),
  prompt: z
    .string()
    .trim()
    .min(1)
    .max(50_000)
    .describe("Self-contained task brief for the worker thread."),
  tier: z
    .enum(["worker", "frontier"])
    .optional()
    .describe('Model tier: "worker" (default, uses the configured Worker model) or "frontier" (uses the orchestrator/parent model).'),
  projectId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe("Target project ID; defaults to the current thread's project."),
  environmentId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe("Existing environment ID to reuse."),
  baseBranch: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe("Base branch when creating a managed worktree."),
  newEnvironment: z
    .enum(["worktree", "personal"])
    .optional()
    .describe('Create a fresh environment: "worktree" (managed git worktree) or "personal".'),
});

type CooldownEntry = { failures: number; until: number };

/**
 * Lightweight in-memory endpoint cooldown: after `threshold` consecutive spawn
 * failures for a worker model, marks it offline for `cooldownMs` so subsequent
 * calls fail fast or immediately fall back to the frontier orchestrator model.
 */
export class WorkerCooldown {
  private readonly entries = new Map<string, CooldownEntry>();
  constructor(
    private readonly options: {
      cooldownMs?: number;
      threshold?: number;
      now?: () => number;
    } = {},
  ) {}

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private threshold(): number {
    return this.options.threshold ?? WORKER_FAILURE_THRESHOLD;
  }

  private cooldownMs(): number {
    return this.options.cooldownMs ?? WORKER_COOLDOWN_MS;
  }

  isCoolingDown(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry || entry.until === 0) return false;
    if (this.now() >= entry.until) {
      this.entries.delete(key);
      return false;
    }
    return true;
  }

  remainingMs(key: string): number {
    const entry = this.entries.get(key);
    if (!entry || entry.until === 0) return 0;
    const left = entry.until - this.now();
    if (left <= 0) {
      this.entries.delete(key);
      return 0;
    }
    return left;
  }

  recordSuccess(key: string): void {
    this.entries.delete(key);
  }

  recordFailure(key: string): { failures: number; cooledDown: boolean } {
    const now = this.now();
    const prev = this.entries.get(key);
    const failures = (prev && (prev.until === 0 || now < prev.until) ? prev.failures : 0) + 1;
    const cooledDown = failures >= this.threshold();
    this.entries.set(key, {
      failures,
      until: cooledDown ? now + this.cooldownMs() : 0,
    });
    return { failures, cooledDown };
  }
}

export type WorkerSpawnSettings = Pick<
  StudioSettingValues,
  "workerProviderId" | "workerModel" | "workerReasoning" | "workerOfflineFallback"
>;

export interface WorkerSpawnToolsDeps {
  bb: BbPluginApi;
  bots: Pick<Bots, "resolveWorkerModel" | "defaultModel">;
  getSettings: () => WorkerSpawnSettings;
  callerBotId: (threadId: string | undefined) => Promise<string | undefined> | string | undefined;
  cooldown?: WorkerCooldown;
}

function modelLabel(choice: WorkerModelChoice | null): string {
  return choice ? `${choice.providerId}/${choice.model}` : "default model";
}

function sameModel(a: WorkerModelChoice | null, b: WorkerModelChoice | null): boolean {
  return !!a && !!b && a.providerId === b.providerId && a.model === b.model;
}

/** Errors caused by caller/request parameters (not a worker model or endpoint outage). */
function isRequestValidationError(reason: string): boolean {
  return /personal folders? are only supported|project .*not found|environment .*not found|branch .*not found|invalid (?:input|argument|parameter)/i.test(
    reason,
  );
}

async function resolveEnvironment(
  bb: BbPluginApi,
  input: z.infer<typeof workerSpawnParams>,
  parent: { projectId?: string | null; environmentId?: string | null } | null,
) {
  if (input.environmentId) {
    return { type: "reuse" as const, environmentId: input.environmentId };
  }
  if (input.newEnvironment === "worktree" || (!input.newEnvironment && input.baseBranch)) {
    const hostId = await primaryHostId(bb);
    return {
      type: "host" as const,
      hostId,
      workspace: {
        type: "managed-worktree" as const,
        baseBranch: input.baseBranch
          ? { kind: "named" as const, name: input.baseBranch }
          : { kind: "default" as const },
      },
    };
  }
  if (input.newEnvironment === "personal") {
    return { type: "host" as const, workspace: { type: "personal" as const } };
  }
  if (parent?.environmentId && (!input.projectId || input.projectId === parent.projectId)) {
    return { type: "reuse" as const, environmentId: parent.environmentId };
  }
  return { type: "project-default" as const };
}

/** Registers the `worker_spawn` delegation tool with tier routing and offline cooldown fallback. */
export function registerWorkerSpawnTool({
  bb,
  bots,
  getSettings,
  callerBotId,
  cooldown = new WorkerCooldown(),
}: WorkerSpawnToolsDeps) {
  bb.agents.registerTool({
    name: "worker_spawn",
    description:
      "Spawn a parent-linked child thread for a bounded subtask. Defaults to tier 'worker' (the configured Worker model, falling back to the orchestrator model if unset or offline); pass tier 'frontier' to run on the orchestrator/parent model.",
    parameters: workerSpawnParams,
    execute: async (input, ctx) => {
      if (!ctx.threadId) {
        return "Refused: missing caller thread context.";
      }
      if (input.environmentId && input.newEnvironment) {
        return "Invalid arguments: pass either environmentId or newEnvironment, not both.";
      }
      if (input.newEnvironment === "personal" && input.baseBranch) {
        return 'Invalid arguments: baseBranch cannot be used with newEnvironment "personal".';
      }

      const [parent, parentOptions, botId] = await Promise.all([
        bb.sdk.threads.get({ threadId: ctx.threadId }).catch(() => null),
        bb.sdk.threads.defaultExecutionOptions({ threadId: ctx.threadId }).catch(() => null),
        Promise.resolve(callerBotId(ctx.threadId)).catch(() => undefined),
      ]);

      const projectId = input.projectId ?? parent?.projectId ?? (ctx as { projectId?: string }).projectId ?? null;
      if (!projectId) {
        return "Could not determine projectId for the worker thread. Pass projectId explicitly.";
      }

      let environment;
      try {
        environment = await resolveEnvironment(bb, input, parent);
      } catch (error) {
        return `Could not resolve worker environment: ${errorMessage(error)}`;
      }
      const frontierModel: WorkerModelChoice | null =
        parent?.providerId && parentOptions?.model
          ? {
              providerId: parent.providerId,
              model: parentOptions.model,
              reasoning: asReasoning(parentOptions.reasoningLevel),
            }
          : botId
            ? bots.defaultModel(botId)
            : null;

      const buildRequest = (chosen: WorkerModelChoice | null) => ({
        projectId,
        title: input.title,
        environment,
        parentThreadId: ctx.threadId,
        parentNotifications: "auto" as const,
        senderThreadId: ctx.threadId,
        ...(chosen
          ? {
              providerId: chosen.providerId,
              model: chosen.model,
              ...(chosen.reasoning ? { reasoningLevel: chosen.reasoning } : {}),
            }
          : {}),
        input: [{ type: "text" as const, text: input.prompt, mentions: [] }],
      });

      const tier = input.tier ?? "worker";
      const settings = getSettings();
      const workerModel = tier === "worker" ? bots.resolveWorkerModel(botId, settings) : null;
      const fallbackPolicy = settings.workerOfflineFallback === "fail" ? "fail" : "frontier";

      if (tier === "frontier" || !workerModel) {
        try {
          const spawned = await bb.sdk.threads.spawn(buildRequest(frontierModel) as never) as { id: string };
          const note = tier === "worker" ? "no worker model configured — using orchestrator model" : "tier: frontier";
          return `Spawned @thread:${spawned.id} (${JSON.stringify(input.title)}) on ${modelLabel(frontierModel)} (${note}).`;
        } catch (error) {
          return `Could not spawn worker thread: ${errorMessage(error)}`;
        }
      }

      const key = `${workerModel.providerId}:${workerModel.model}`;
      if (cooldown.isCoolingDown(key)) {
        const leftSec = Math.max(1, Math.ceil(cooldown.remainingMs(key) / 1000));
        if (fallbackPolicy === "fail") {
          return `Worker model ${modelLabel(workerModel)} is offline (cooling down for ${leftSec}s) and workerOfflineFallback is set to "fail".`;
        }
        try {
          const spawned = await bb.sdk.threads.spawn(buildRequest(frontierModel) as never) as { id: string };
          return `Spawned @thread:${spawned.id} (${JSON.stringify(input.title)}) on ${modelLabel(frontierModel)} (fallback: worker model ${modelLabel(workerModel)} is offline, cooling down for ${leftSec}s).`;
        } catch (error) {
          return `Worker model ${modelLabel(workerModel)} is offline (cooling down for ${leftSec}s), and orchestrator fallback failed: ${errorMessage(error)}`;
        }
      }

      const cooldownNote = (cooledDown: boolean) => {
        if (!cooledDown) return "";
        const secs = Math.max(1, Math.ceil(cooldown.remainingMs(key) / 1000));
        return `; endpoint marked offline for ${secs}s`;
      };

      try {
        const spawned = await bb.sdk.threads.spawn(buildRequest(workerModel) as never) as { id: string };
        cooldown.recordSuccess(key);
        return `Spawned @thread:${spawned.id} (${JSON.stringify(input.title)}) on ${modelLabel(workerModel)} (tier: worker).`;
      } catch (error) {
        const reason = errorMessage(error);
        if (isRequestValidationError(reason) || sameModel(workerModel, frontierModel)) {
          return `Could not spawn worker thread: ${reason}`;
        }
        if (fallbackPolicy === "fail") {
          const failure = cooldown.recordFailure(key);
          return `Worker model ${modelLabel(workerModel)} failed to spawn (${reason}${cooldownNote(failure.cooledDown)}).`;
        }
        try {
          const spawned = await bb.sdk.threads.spawn(buildRequest(frontierModel) as never) as { id: string };
          const failure = cooldown.recordFailure(key);
          return `Spawned @thread:${spawned.id} (${JSON.stringify(input.title)}) on ${modelLabel(frontierModel)} (fallback after worker model ${modelLabel(workerModel)} failed: ${reason}${cooldownNote(failure.cooledDown)}).`;
        } catch (fallbackError) {
          const fallbackReason = errorMessage(fallbackError);
          const failure = cooldown.recordFailure(key);
          return `Worker model ${modelLabel(workerModel)} failed (${reason}${cooldownNote(failure.cooledDown)}), and orchestrator fallback also failed: ${fallbackReason}`;
        }
      }
    },
  });
}
