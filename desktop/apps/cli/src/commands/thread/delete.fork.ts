import {
  CALLER_THREAD_HEADER_NAME,
  CLI_REQUEST_HEADER_NAME,
} from "@bb/config/app-surface";
import { cliFetch } from "../../client.js";
import { resolveContextThreadId } from "../../context-env.js";
import { STUDIO_CLI_NAME } from "../../studio-cli-env.fork.js";

// `bb thread delete` with Recently deleted (server:
// services/threads/thread-recently-deleted.fork.ts). The prompt says what the
// delete will do: kept in Recently deleted for N days, or gone for good.

const PLAN_TIMEOUT_MS = 3_000;

/** How many days a delete keeps the thread, or null: it is deleted for good. */
export async function readDeleteKeepDays(
  getUrl: () => string,
  threadId: string,
): Promise<number | null> {
  try {
    const headers = new Headers({
      [CLI_REQUEST_HEADER_NAME]: "1",
      "content-type": "application/json",
    });
    const caller = resolveContextThreadId();
    if (caller !== undefined) headers.set(CALLER_THREAD_HEADER_NAME, caller);
    const response = await cliFetch(
      `${getUrl().replace(/\/$/u, "")}/api/v1/fork/threads/delete-plan`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ threadIds: [threadId] }),
        signal: AbortSignal.timeout(PLAN_TIMEOUT_MS),
      },
    );
    if (!response.ok) return null;
    const body = (await response.json()) as {
      threads?: { threadId: string; keepDays: number | null }[];
    };
    const days = body.threads?.find(
      (each) => each.threadId === threadId,
    )?.keepDays;
    return typeof days === "number" ? days : null;
  } catch {
    return null;
  }
}

export function deletePrompt(label: string, keepDays: number | null): string {
  return keepDays === null
    ? `Delete thread "${label}" permanently? This cannot be undone.`
    : `Delete thread "${label}"? It moves to Recently deleted for ${keepDays} days.`;
}

export function deletedLine(
  threadId: string,
  kept: { keepDays: number } | undefined,
): string {
  return kept
    ? `Thread ${threadId} moved to Recently deleted for ${kept.keepDays} days (${STUDIO_CLI_NAME} thread delete ${threadId} --permanent deletes it for good)`
    : `Thread ${threadId} deleted`;
}

export function softDeleteFailedHint(threadId: string): string {
  return `Run ${STUDIO_CLI_NAME} thread delete ${threadId} --permanent to delete it for good.`;
}

/** The delete's error, with the way to delete for good when keeping it failed. */
export function deleteFailure(threadId: string, error: unknown): unknown {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code: unknown }).code
      : null;
  if (code !== "recoverable_delete_failed" || !(error instanceof Error))
    return error;
  error.message = `${error.message}. ${softDeleteFailedHint(threadId)}`;
  return error;
}

/**
 * The delete's `permanent`: true with --permanent; false when the prompt
 * promised Recently deleted (the server then never deletes it for good
 * instead); absent otherwise (--yes, or nothing keeps deleted threads).
 */
export function deletePermanentFlag(
  permanent: boolean,
  promisedKeepDays: number | null,
): { permanent?: boolean } {
  if (permanent) return { permanent: true };
  return promisedKeepDays === null ? {} : { permanent: false };
}
