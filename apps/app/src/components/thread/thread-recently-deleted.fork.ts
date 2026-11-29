import type { Thread } from "@bb/domain";
import type { QueryClient } from "@tanstack/react-query";
import { settleThreadListMembershipMutation } from "@/hooks/cache-owners/thread-state-cache-owner";
import { appToast } from "@/components/ui/app-toast";
import { showMutationErrorToast } from "@/lib/mutation-errors";
import { getThreadDisplayTitle } from "@/lib/thread-title";
import { formatChildThreadCount } from "@/lib/child-thread-copy";

// Recently deleted on the desktop (server: services/threads/
// thread-recently-deleted.fork.ts). Before the confirm, ask the server what a
// delete does: kept for N days (BB Studio's Recently deleted) or gone for
// good. After it, "Moved to Recently deleted" with Undo. When keeping fails,
// the confirm opens again to delete permanently: never silently.

const API = "/api/v1/fork/threads";
const PLAN_TIMEOUT_MS = 3_000;
const UNDO_TOAST_MS = 10_000;
export const RECOVERABLE_DELETE_FAILED = "recoverable_delete_failed";

/** What the delete confirm adds to core's target. */
export interface ForkDeleteTarget {
  /** Every root is kept this many days (Recently deleted). */
  keepDays?: number;
  /** Keeping failed with this reason: this delete is permanent. */
  permanentBecause?: string;
}

/** The days every root would be kept, or nothing: some go for good. */
export async function readForkDeleteKeep(
  roots: readonly Thread[],
): Promise<ForkDeleteTarget> {
  if (!roots.length) return {};
  try {
    const response = await fetch(`${API}/delete-plan`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadIds: roots.map((root) => root.id) }),
      signal: AbortSignal.timeout(PLAN_TIMEOUT_MS),
    });
    if (!response.ok) return {};
    const body = (await response.json()) as {
      threads?: { threadId: string; keepDays: number | null }[];
    };
    const days = roots.map(
      (root) =>
        body.threads?.find((each) => each.threadId === root.id)?.keepDays ??
        null,
    );
    const first = days[0];
    return typeof first === "number" && days.every((day) => day === first)
      ? { keepDays: first }
      : {};
  } catch {
    return {};
  }
}

/** The confirm's copy for a kept or a fallen-back delete; null: core's own. */
export function forkDeleteCopy(
  target: ForkDeleteTarget & { childThreadCount?: number },
  single: boolean,
  label: string,
): { title: string; description: string; confirmLabel: string } | null {
  const children = target.childThreadCount
    ? `${single ? "Its" : "Their"} ${formatChildThreadCount(target.childThreadCount)} ${target.permanentBecause ? "will be deleted too." : "go with " + (single ? "it." : "them.")} `
    : "";
  if (target.permanentBecause !== undefined)
    return {
      title: `Delete ${label} permanently?`,
      description: `${target.permanentBecause} ${children}This action cannot be undone.`,
      confirmLabel: "Delete permanently",
    };
  if (target.keepDays !== undefined)
    return {
      title: `Delete ${label}?`,
      description: `${children}${single ? "It moves" : "They move"} to Recently deleted for ${target.keepDays} days.`,
      confirmLabel: `Delete ${label}`,
    };
  return null;
}

/**
 * The delete request's `permanent`: true for a confirm that said "permanently"
 * after keeping failed; false when the confirm promised Recently deleted (the
 * server then refuses rather than delete it for good); absent otherwise.
 */
export function forkDeleteFlag(target: ForkDeleteTarget): {
  permanent?: boolean;
} {
  if (target.permanentBecause !== undefined) return { permanent: true };
  return target.keepDays !== undefined ? { permanent: false } : {};
}

/** The delete mutation's meta: its error toast is shown by showForkDeleteError. */
export const forkDeleteMutationMeta = {
  errorMessage: "Failed to delete thread.",
  showErrorToast: false,
} as const;

/** The delete's error toast, except when keeping failed: the confirm opens again instead. */
export function showForkDeleteError(error: unknown): void {
  if (errorCode(error) === RECOVERABLE_DELETE_FAILED) return;
  showMutationErrorToast({
    error,
    fallbackMessage: "Failed to delete thread.",
  });
}

function errorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

const reasonOf = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^HTTP \d+: /u, "");
};

async function restoreDeleted(threadId: string): Promise<void> {
  const response = await fetch(
    `${API}/${encodeURIComponent(threadId)}/restore-deleted`,
    { method: "POST", credentials: "same-origin" },
  );
  if (response.ok) return;
  const body = (await response.json().catch(() => null)) as {
    message?: string;
  } | null;
  throw new Error(body?.message ?? `Restore failed (${response.status})`);
}

type DeleteResult = PromiseSettledResult<
  { recentlyDeleted?: { keepDays: number } } | void | undefined
>;

/**
 * After the deletes: the toast with Undo for what was kept, and the roots
 * whose keeping failed (to confirm again as a permanent delete), with why.
 */
export function settleForkDeletes(
  roots: readonly Thread[],
  results: readonly DeleteResult[],
  queryClient?: QueryClient,
): { retry: Thread[]; because: string | null } {
  const kept: Thread[] = [];
  const retry: Thread[] = [];
  let because: string | null = null;
  results.forEach((result, index) => {
    const root = roots[index];
    if (!root) return;
    if (result.status === "fulfilled" && result.value?.recentlyDeleted)
      kept.push(root);
    if (
      result.status === "rejected" &&
      errorCode(result.reason) === RECOVERABLE_DELETE_FAILED
    ) {
      retry.push(root);
      because ??= reasonOf(result.reason);
    }
  });
  if (kept.length) {
    const only = kept.length === 1 ? kept[0] : undefined;
    appToast.success("Moved to Recently deleted", {
      description: only
        ? getThreadDisplayTitle(only)
        : `${kept.length} threads`,
      cancel: {
        label: "Undo",
        onClick: () => {
          void Promise.allSettled(
            kept.map((root) => restoreDeleted(root.id)),
          ).then((restored) => {
            // Back in the lists now, not at the next read.
            if (queryClient)
              for (const root of kept)
                settleThreadListMembershipMutation({
                  queryClient,
                  threadId: root.id,
                });
            const failure = restored.find(
              (each): each is PromiseRejectedResult =>
                each.status === "rejected",
            );
            if (failure)
              showMutationErrorToast({
                error: failure.reason,
                fallbackMessage: "Failed to restore.",
              });
          });
        },
      },
      duration: UNDO_TOAST_MS,
    });
  }
  return { retry, because };
}
