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
} from "../../request-context.js";
import type { PluginRpcCallerResolution } from "../plugins/plugin-rpc-caller.js";

type ResolvePluginRpcCaller = (
  token: string | undefined,
) => PluginRpcCallerResolution;
import type { AppDeps } from "../../types.js";
import { requirePublicThread } from "../lib/entity-lookup.js";

// Recently deleted: a plugin may keep a deleted thread instead of bb deleting
// it for good (Studio archives it and lists it in Recently deleted). The
// thread delete route asks keepDeletedThread first, unless the request says
// `permanent`. `permanent` has three values:
//   true      delete for good; no provider is asked;
//   false     the caller told the person it goes to Recently deleted: if no
//             provider keeps it (none loaded any more, or it says null), 409
//             `recoverable_delete_failed` and nothing is deleted;
//   absent    an older client: kept when a provider keeps it, else deleted
//             for good as before.
// A provider that fails or does not answer in time refuses the delete with a
// 409 `recoverable_delete_failed`, and deletes nothing: the caller asks the
// person again and sends `permanent: true` (a recoverable delete never
// silently becomes a permanent one). A plugin's own deletes (retention,
// clean-ups) are never asked. Only BB Studio's plugin may provide.
//   POST /fork/threads/delete-plan          { threadIds } -> which would be kept
//   POST /fork/threads/:id/restore-deleted  bring a kept thread back

const ANSWER_TIMEOUT_MS = 30_000;
const PLAN_TIMEOUT_MS = 5_000;
export const RECOVERABLE_DELETE_FAILED = "recoverable_delete_failed";

const providers = new Map<string, ExperimentalRecoverableThreadDelete>();
/** Who may keep deleted threads: BB Studio's own plugin. Any other plugin is refused. */
export const RECOVERABLE_DELETE_PROVIDERS: ReadonlySet<string> = new Set([
  "studio",
]);
let resolveCaller: ResolvePluginRpcCaller | null = null;

export function registerRecoverableThreadDelete(
  pluginId: string,
  provider: ExperimentalRecoverableThreadDelete,
): () => void {
  if (!RECOVERABLE_DELETE_PROVIDERS.has(pluginId))
    throw new Error(
      `experimental_recoverableThreadDelete is BB Studio's; ${pluginId} may not keep deleted threads`,
    );
  providers.set(pluginId, provider);
  return () => {
    if (providers.get(pluginId) === provider) providers.delete(pluginId);
  };
}

class AnswerTimeout extends Error {}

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
          () => reject(new AnswerTimeout(`${pluginId} did not answer in time`)),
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

const days = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

function keptAnswer(value: unknown): ExperimentalKeptDelete | null {
  if (value === null || value === undefined) return null;
  const answer = value as Partial<ExperimentalKeptDelete>;
  if (
    typeof value !== "object" ||
    !days(answer.keepDays) ||
    typeof answer.purgeAt !== "number" ||
    !Number.isFinite(answer.purgeAt)
  )
    throw new Error("it answered something that isn't a kept delete");
  return { keepDays: answer.keepDays, purgeAt: answer.purgeAt };
}

const failed = (message: string, pluginId: string | null) =>
  new ApiError(409, RECOVERABLE_DELETE_FAILED, message, {
    details: { pluginId },
  });

function sourceOf(
  context: RequestHeaderReader | undefined,
): ExperimentalDeleteSource {
  if (!context || !resolveCaller) return { kind: "api" };
  const source = resolveRequestSource(context, {
    resolvePluginCaller: resolveCaller,
    threadTokens: { verify: () => false },
  });
  if (source.kind === "plugin")
    return { kind: "plugin", pluginId: source.pluginId };
  if (source.kind === "agent") return { kind: "cli" };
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
  // A plugin's own deletes (retention, clean-ups) are deleted for good, as asked.
  if (source.kind === "plugin") {
    if (options.permanent === false)
      throw failed("A plugin's delete isn't kept in Recently deleted.", null);
    return null;
  }
  for (const [pluginId, provider] of providers) {
    let kept: ExperimentalKeptDelete | null;
    try {
      kept = keptAnswer(
        await within(
          () => provider.delete({ threadId, source }),
          ANSWER_TIMEOUT_MS,
          pluginId,
        ),
      );
    } catch (error) {
      throw failed(
        error instanceof AnswerTimeout
          ? "It couldn't be moved to Recently deleted in time. It may still appear there."
          : `It couldn't be moved to Recently deleted: ${reason(error)}`,
        pluginId,
      );
    }
    if (kept) return kept;
  }
  // The person was told it goes to Recently deleted: never delete it for good instead.
  if (options.permanent === false)
    throw failed(
      "It couldn't be moved to Recently deleted: nothing is keeping deleted threads now.",
      null,
    );
  return null;
}

/** Per thread, how many days a delete would keep it, or null: deleted for good. */
export async function planThreadDeletes(
  threadIds: readonly string[],
  source: ExperimentalDeleteSource,
): Promise<{ threadId: string; keepDays: number | null }[]> {
  const keep = new Map<string, number>();
  if (source.kind === "plugin")
    return threadIds.map((threadId) => ({ threadId, keepDays: null }));
  for (const [pluginId, provider] of providers) {
    const left = threadIds.filter((id) => !keep.has(id));
    if (!left.length) break;
    try {
      const answer = await within(
        () => provider.plan({ threadIds: left, source }),
        PLAN_TIMEOUT_MS,
        pluginId,
      );
      for (const each of Array.isArray(answer) ? answer : [])
        if (left.includes(each?.threadId) && days(each.keepDays))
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
