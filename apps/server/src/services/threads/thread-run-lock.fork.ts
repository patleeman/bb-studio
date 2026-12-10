import { getThread, getThreadPluginMetadata } from "@bb/db";
import { permissionModeRank, type PermissionMode } from "@bb/domain";
import { ApiError } from "../../errors.js";
import {
  resolveRequestSource,
  type RequestHeaderReader,
} from "../../request-context.js";
import type { PluginRpcCallerResolution } from "../plugins/plugin-rpc-caller.js";

export type ResolvePluginRpcCaller = (
  token: string | undefined,
) => PluginRpcCallerResolution;
import type { AppDeps } from "../../types.js";
import { loadThreadExecutionDefaults } from "./project-execution-defaults.js";
import { getLastExecutionOptions } from "./thread-events.js";
import {
  currentThreadModel,
  currentThreadPermissionMode,
} from "./thread-provider-move.fork.js";

// BB Studio's thread-run-lock seam. The plugin that started a thread
// (thread.originPluginId) locks how it runs by setting
// `experimental_lockedRunSettings: true` in its own metadata on it (Studio's
// Instant chats do, beside the read-only sandbox flags). The key counts only
// there; no other plugin can hold or set it.
//
// While it is set, the server refuses, from every caller, the owner too:
//   - a turn (send, edit, queued message, queued edit) on another model,
//     reasoning level or service tier, or with a permission mode above the
//     thread's current one;
//   - PATCH /threads/:id with another model, reasoning level, visibility,
//     parent or parent notifications, or any session option;
//   - forking it (POST /threads/fork, or create with sourceThreadId).
// And from every caller but the owner:
//   - a provider move (POST /threads/:id/move-provider and
//     bb.experimental_hooks.experimental_moveThreadProvider). The owner's
//     move passes only when it says `asRunLockOwner: true`, so the owner's
//     other move paths (a bulk move) are refused too;
//   - any change to the owner's metadata on the thread.
// The owner lifts the lock by removing the key; then everything is normal.
// A disabled or uninstalled owner can't lift it: the thread stays locked.
// The owner's metadata that can't be read (corrupt) counts as locked too,
// until the owner writes it again.
// Refusals are 409 thread_run_settings_locked, or 403 run_lock_owner_only for
// a caller that sets or removes the key it may not.

export const RUN_LOCK_METADATA_KEY = "experimental_lockedRunSettings";
export const THREAD_RUN_SETTINGS_LOCKED_CODE = "thread_run_settings_locked";
export const RUN_LOCK_OWNER_ONLY_CODE = "run_lock_owner_only";

type ThreadRow = NonNullable<ReturnType<typeof getThread>>;
type RunLockDeps = Pick<AppDeps, "db" | "providerRegistry">;

let resolveCaller: ResolvePluginRpcCaller | null = null;

/**
 * Called once with the server's plugin caller resolver (from the fork's
 * provider-move route registration). Without it no caller is a plugin, so
 * the owner can't move or unlock its thread: the lock fails closed.
 */
export function registerForkRunLockCallers(
  resolver: ResolvePluginRpcCaller | null,
): void {
  resolveCaller = resolver;
}

/** The plugin making this request, or null for the app, the CLI and the API. */
export function runLockCallerOf(context: RequestHeaderReader): string | null {
  if (resolveCaller === null) return null;
  const source = resolveRequestSource(context, {
    resolvePluginCaller: resolveCaller,
    threadTokens: { verify: () => false },
  });
  return source.kind === "plugin" ? source.pluginId : null;
}

/** The plugin id in a provider move's `by` ("plugin:<id>"), else null. */
export function runLockCallerOfMoveBy(by: string): string | null {
  return by.startsWith("plugin:") ? by.slice("plugin:".length) : null;
}

/**
 * The plugin holding the thread's lock: its origin plugin, when that
 * plugin's metadata sets the key, or when that metadata can't be read
 * (corrupt: it may have set it, so the thread stays locked until the owner
 * writes its metadata again).
 */
export function threadRunLockOwner(
  db: AppDeps["db"],
  thread: Pick<ThreadRow, "id" | "originPluginId">,
): string | null {
  const owner = thread.originPluginId;
  if (owner === null || owner === "") return null;
  const { metadata, corrupt } = getThreadPluginMetadata(db, thread.id, owner);
  return corrupt || metadata[RUN_LOCK_METADATA_KEY] === true ? owner : null;
}

/**
 * The plugin-metadata list's corrupt threads, which it leaves out of
 * `threads`, so a plugin can tell them from threads with no metadata (and
 * treat its own locked threads as locked).
 */
export function corruptMetadataIds(corruptThreadIds: readonly string[]): {
  experimental_corruptThreadIds?: string[];
} {
  return corruptThreadIds.length > 0
    ? { experimental_corruptThreadIds: [...corruptThreadIds] }
    : {};
}

function lockedThread(
  db: AppDeps["db"],
  threadId: string,
): { thread: ThreadRow; owner: string } | null {
  const thread = getThread(db, threadId);
  if (!thread) return null;
  const owner = threadRunLockOwner(db, thread);
  return owner === null ? null : { thread, owner };
}

function refuseLocked(
  threadId: string,
  owner: string,
  change: string,
  what: string,
): never {
  throw new ApiError(
    409,
    THREAD_RUN_SETTINGS_LOCKED_CODE,
    `This chat's settings are locked, so ${what}.`,
    { details: { threadId, lockedBy: owner, change } },
  );
}

/**
 * A provider move of a locked thread: only its owner, and only when the
 * owner says it moves its own locked thread on purpose.
 */
export function assertRunLockAllowsMove(
  db: AppDeps["db"],
  threadId: string,
  caller: string | null,
  asRunLockOwner: boolean,
): void {
  const locked = lockedThread(db, threadId);
  if (locked === null) return;
  if (caller === locked.owner && asRunLockOwner) return;
  refuseLocked(
    threadId,
    locked.owner,
    "provider",
    "it can't move to another provider",
  );
}

function given(value: string | null | undefined): string | null {
  return value === undefined || value === null || value === "" ? null : value;
}

/** What the thread's next turn runs on when the turn names nothing. */
function currentExecution(deps: RunLockDeps, thread: ThreadRow) {
  const last = getLastExecutionOptions(deps, thread.id);
  const defaults = loadThreadExecutionDefaults(deps, thread);
  return {
    model: currentThreadModel(deps, thread),
    reasoningLevel:
      thread.reasoningLevelOverride ??
      last?.reasoningLevel ??
      defaults.reasoningLevel,
    serviceTier: last?.serviceTier ?? defaults.serviceTier,
    permissionMode: currentThreadPermissionMode(deps, thread),
  };
}

/**
 * A turn on a locked thread (send, edit, queued message or its edit), from
 * anyone: the thread's model, reasoning level and service tier, and no
 * permission above its current one.
 */
export function assertRunLockAllowsTurn(
  deps: RunLockDeps,
  thread: ThreadRow,
  request: {
    model?: string | null | undefined;
    reasoningLevel?: string | null | undefined;
    serviceTier?: string | null | undefined;
    permissionMode?: PermissionMode | undefined;
  },
): void {
  const owner = threadRunLockOwner(deps.db, thread);
  if (owner === null) return;
  const current = currentExecution(deps, thread);
  const model = given(request.model);
  if (model !== null && model !== current.model) {
    refuseLocked(thread.id, owner, "model", "its model can't change");
  }
  const reasoningLevel = given(request.reasoningLevel);
  if (reasoningLevel !== null && reasoningLevel !== current.reasoningLevel) {
    refuseLocked(
      thread.id,
      owner,
      "reasoningLevel",
      "its reasoning level can't change",
    );
  }
  const serviceTier = given(request.serviceTier);
  if (serviceTier !== null && serviceTier !== current.serviceTier) {
    refuseLocked(
      thread.id,
      owner,
      "serviceTier",
      "its service tier can't change",
    );
  }
  if (
    request.permissionMode !== undefined &&
    permissionModeRank(request.permissionMode) >
      permissionModeRank(current.permissionMode)
  ) {
    refuseLocked(
      thread.id,
      owner,
      "permissionMode",
      `it can't run with a permission above ${current.permissionMode}`,
    );
  }
}

/**
 * PATCH /threads/:id on a locked thread, from anyone: no other model,
 * reasoning level, visibility, parent or parent notifications, and no session
 * options. The title and section still change.
 */
export function assertRunLockAllowsUpdate(
  deps: RunLockDeps,
  thread: ThreadRow,
  payload: {
    model?: string | null;
    reasoningLevel?: string | null;
    sessionOptions?: unknown;
    visibility?: string;
    parentThreadId?: string | null;
    parentNotifications?: string;
  },
): void {
  const owner = threadRunLockOwner(deps.db, thread);
  if (owner === null) return;
  const current = currentExecution(deps, thread);
  if (payload.model !== undefined && given(payload.model) !== current.model) {
    refuseLocked(thread.id, owner, "model", "its model can't change");
  }
  if (
    payload.reasoningLevel !== undefined &&
    given(payload.reasoningLevel) !== current.reasoningLevel
  ) {
    refuseLocked(
      thread.id,
      owner,
      "reasoningLevel",
      "its reasoning level can't change",
    );
  }
  if (payload.sessionOptions !== undefined) {
    refuseLocked(
      thread.id,
      owner,
      "sessionOptions",
      "its session options can't change",
    );
  }
  if (
    payload.visibility !== undefined &&
    payload.visibility !== thread.visibility
  ) {
    refuseLocked(
      thread.id,
      owner,
      "visibility",
      `it stays ${thread.visibility}`,
    );
  }
  if (
    payload.parentThreadId !== undefined &&
    payload.parentThreadId !== thread.parentThreadId
  ) {
    refuseLocked(thread.id, owner, "parentThreadId", "its parent can't change");
  }
  if (
    payload.parentNotifications !== undefined &&
    payload.parentNotifications !== thread.parentNotifications
  ) {
    refuseLocked(
      thread.id,
      owner,
      "parentNotifications",
      "its parent notifications can't change",
    );
  }
}

function touchesLockKey(metadata: unknown): boolean {
  return (
    typeof metadata === "object" &&
    metadata !== null &&
    Object.prototype.hasOwnProperty.call(metadata, RUN_LOCK_METADATA_KEY)
  );
}

function refuseOwnerOnly(): never {
  throw new ApiError(
    403,
    RUN_LOCK_OWNER_ONLY_CODE,
    `Only the plugin that started a thread can set or remove ${RUN_LOCK_METADATA_KEY}, in its own metadata.`,
  );
}

/**
 * Creating or forking a thread: a locked source can't be forked by anyone
 * (the fork would run without the lock), and only the plugin starting the
 * thread may seed the lock, in its own metadata.
 */
export function assertRunLockAllowsCreate(
  deps: RunLockDeps,
  context: RequestHeaderReader,
  request: {
    sourceThreadId?: string | undefined;
    originPluginId?: string | undefined;
    pluginMetadata?: unknown;
  },
): void {
  if (touchesLockKey(request.pluginMetadata)) {
    const caller = runLockCallerOf(context);
    if (caller === null || caller !== request.originPluginId) {
      refuseOwnerOnly();
    }
  }
  if (request.sourceThreadId === undefined) return;
  const locked = lockedThread(deps.db, request.sourceThreadId);
  if (locked !== null) {
    refuseLocked(
      request.sourceThreadId,
      locked.owner,
      "fork",
      "it can't be forked",
    );
  }
}

/**
 * PATCH /threads/:id/plugin-metadata: the lock key only by the thread's
 * origin plugin, in its own metadata; and while it holds the lock, only it
 * changes its metadata on the thread (its other flags are what the lock
 * keeps).
 */
export function assertRunLockAllowsMetadataPatch(
  deps: RunLockDeps,
  context: RequestHeaderReader,
  thread: ThreadRow,
  payload: {
    pluginId: string;
    set?: Record<string, unknown> | undefined;
    remove?: readonly string[] | undefined;
  },
): void {
  const caller = runLockCallerOf(context);
  const keyTouched =
    touchesLockKey(payload.set) ||
    (payload.remove ?? []).includes(RUN_LOCK_METADATA_KEY);
  if (
    keyTouched &&
    (caller !== payload.pluginId || payload.pluginId !== thread.originPluginId)
  ) {
    refuseOwnerOnly();
  }
  const owner = threadRunLockOwner(deps.db, thread);
  if (owner !== null && payload.pluginId === owner && caller !== owner) {
    refuseLocked(
      thread.id,
      owner,
      "pluginMetadata",
      `only plugin ${owner} can change its settings on it`,
    );
  }
}
