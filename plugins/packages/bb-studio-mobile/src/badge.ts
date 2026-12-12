import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

type ThreadBadgeRow = {
  id: string;
  archivedAt?: number | null;
  parentThreadId?: string | null;
  hasPendingInteraction?: boolean | null;
  lastReadAt?: number | null;
  latestAttentionAt?: number | null;
};

/**
 * Pure badge count: unique non-archived threads that either have a pending
 * interaction (approval/question) or are top-level unread, floored by
 * Studio's `needsYou.count`. Matches iOS `AppBadge.computeBadgeCount`.
 */
export function countAttentionBadge(
  threads: readonly ThreadBadgeRow[],
  studioNeedsYou: number,
): number {
  const attentionIds = new Set<string>();
  for (const thread of threads) {
    if (thread.archivedAt != null) continue;
    if (thread.hasPendingInteraction === true) {
      attentionIds.add(thread.id);
    } else if (
      thread.parentThreadId == null &&
      typeof thread.latestAttentionAt === "number" &&
      (thread.lastReadAt ?? 0) < thread.latestAttentionAt
    ) {
      attentionIds.add(thread.id);
    }
  }
  return Math.max(attentionIds.size, Math.max(0, studioNeedsYou));
}

/**
 * Queries BB threads and Studio's `needsYou.count` in parallel to compute the
 * unified iOS app icon badge. Returns `undefined` if neither source answers so
 * callers can leave any existing badge untouched.
 */
export async function computeBadgeCount(bb: BbPluginApi): Promise<number | undefined> {
  const threadsPromise: Promise<ThreadBadgeRow[] | null> = Promise.resolve()
    .then(() =>
      typeof bb.sdk.threads?.list === "function"
        ? bb.sdk.threads.list({ archived: false, limit: 200 } as never)
        : null,
    )
    .then(
      (rows) => (Array.isArray(rows) ? (rows as ThreadBadgeRow[]) : null),
      () => null,
    );

  const needsYouPromise: Promise<number | null> = Promise.resolve()
    .then(() =>
      typeof bb.sdk.plugins?.callRpc === "function"
        ? bb.sdk.plugins.callRpc({
            pluginId: "studio",
            method: "needsYou.count",
            input: {} as never,
            outputSchema: z.object({ count: z.number().int().min(0) }),
            signal: AbortSignal.timeout(5_000),
          })
        : null,
    )
    .then(
      (answer) => (answer && typeof answer.count === "number" ? answer.count : null),
      () => null,
    );

  const [threads, needsYou] = await Promise.all([threadsPromise, needsYouPromise]);
  if (threads === null && needsYou === null) return undefined;
  return countAttentionBadge(threads ?? [], needsYou ?? 0);
}
