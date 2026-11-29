import type {
  ExperimentalDeleteSource,
  ExperimentalKeptDelete,
  ExperimentalRecoverableThreadDelete,
} from "@get-bb/plugin-sdk";
import type { Hono } from "hono";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import {
  resolveRequestSource,
  type RequestHeaderReader,
  type ResolvePluginRpcCaller,
} from "../../request-context.js";
import type { AppDeps } from "../../types.js";
import { requirePublicThread } from "../lib/entity-lookup.js";

// Recently deleted: a plugin may keep a deleted thread instead of bb deleting
// it for good (Studio archives it and lists it in Recently deleted). The
// thread delete route asks keepDeletedThread first, unless the request says
// `permanent`. No provider, or one that answers null: bb deletes it as before.
// A provider that fails or does not answer in time refuses the delete with a
// 409 `recoverable_delete_failed`, and deletes nothing: the caller asks the
// person again and sends `permanent` (a recoverable delete never silently
// becomes a permanent one).
//   POST /fork/threads/delete-plan          { threadIds } -> which would be kept
//   POST /fork/threads/:id/restore-deleted  bring a kept thread back

const ANSWER_TIMEOUT_MS = 30_000;
const PLAN_TIMEOUT_MS = 5_000;
export const RECOVERABLE_DELETE_FAILED = "recoverable_delete_failed";

const providers = new Map<string, ExperimentalRecoverableThreadDelete>();
let resolveCaller: ResolvePluginRpcCaller | null = null;

export function registerRecoverableThreadDelete(
  pluginId: string,
  provider: ExperimentalRecoverableThreadDelete,
): () => void {
  providers.set(pluginId, provider);
  return () => {
    if (providers.get(pluginId) === provider) providers.delete(pluginId);
  };
}

async function within<T>(
  work: () => T | Promise<T>,
  ms: number,
  pluginId: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(work),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${pluginId} did not answer in time`)),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const reason = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

function sourceOf(
  context: RequestHeaderReader | undefined,
): ExperimentalDeleteSource {
  if (!context || !resolveCaller) return { kind: "api" };
  const source = resolveRequestSource(context, resolveCaller);
  if (source.kind === "plugin")
    return { kind: "plugin", pluginId: source.pluginId };
  return { kind: source.kind };
}

/**
 * Before bb deletes `threadId` (and what goes with it): a provider may keep
 * it instead. The kept answer, or null to delete it for good.
 */
export async function keepDeletedThread(
  threadId: string,
  options: { permanent?: boolean | undefined; context?: RequestHeaderReader },
): Promise<ExperimentalKeptDelete | null> {
  if (options.permanent === true) return null;
  const source = sourceOf(options.context);
  for (const [pluginId, provider] of providers) {
    let kept: ExperimentalKeptDelete | null;
    try {
      kept = await within(
        () => provider.delete({ threadId, source }),
        ANSWER_TIMEOUT_MS,
        pluginId,
      );
    } catch (error) {
      throw new ApiError(
        409,
        RECOVERABLE_DELETE_FAILED,
        `It couldn't be moved to Recently deleted: ${reason(error)}`,
        { details: { pluginId } },
      );
    }
    if (kept) return kept;
  }
  return null;
}

/** Per thread, how many days a delete would keep it, or null: deleted for good. */
export async function planThreadDeletes(
  threadIds: readonly string[],
  source: ExperimentalDeleteSource,
): Promise<{ threadId: string; keepDays: number | null }[]> {
  const keep = new Map<string, number>();
  for (const [pluginId, provider] of providers) {
    const left = threadIds.filter((id) => !keep.has(id));
    if (!left.length) break;
    try {
      const answer = await within(
        () => provider.plan({ threadIds: left, source }),
        PLAN_TIMEOUT_MS,
        pluginId,
      );
      for (const each of answer)
        if (left.includes(each.threadId) && each.keepDays !== null)
          keep.set(each.threadId, each.keepDays);
    } catch {
      // No answer: the confirm says it is deleted for good.
    }
  }
  return threadIds.map((threadId) => ({
    threadId,
    keepDays: keep.get(threadId) ?? null,
  }));
}

export async function restoreDeletedThread(threadId: string): Promise<void> {
  if (!providers.size)
    throw new ApiError(404, "not_found", "Nothing keeps deleted threads.");
  let lastError: unknown = null;
  for (const [pluginId, provider] of providers) {
    try {
      const restored = await within(
        () => provider.restore({ threadId }),
        ANSWER_TIMEOUT_MS,
        pluginId,
      );
      if (restored) return;
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError !== null)
    throw new ApiError(409, "restore_failed", reason(lastError));
  throw new ApiError(404, "not_found", "It isn't in Recently deleted.");
}

const planBody = z
  .object({ threadIds: z.array(z.string().min(1)).min(1).max(500) })
  .strict();

export function registerForkRecentlyDeletedRoutes(
  app: Hono,
  deps: AppDeps,
  plugins: { resolveRpcCaller: ResolvePluginRpcCaller },
): void {
  resolveCaller = plugins.resolveRpcCaller;

  app.post("/fork/threads/delete-plan", async (context) => {
    const parsed = planBody.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success)
      throw new ApiError(400, "invalid_request", "threadIds: a list of ids");
    return context.json({
      threads: await planThreadDeletes(
        parsed.data.threadIds,
        sourceOf(context),
      ),
    });
  });

  app.post("/fork/threads/:id/restore-deleted", async (context) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    await restoreDeletedThread(thread.id);
    return context.json({ ok: true as const });
  });
}
