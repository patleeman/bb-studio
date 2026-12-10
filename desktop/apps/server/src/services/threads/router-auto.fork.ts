import type { PromptInput } from "@bb/domain";
import type { LoggedPendingInteractionWorkSessionDeps } from "../../types.js";
import { getOwnerUserId, type DbConnection } from "@bb/db";
import type { PluginService } from "../plugins/plugin-service.js";
import type { ThreadCreateServiceRequestInput } from "./thread-create-request.js";

export const AUTO_PROVIDER_ID = "auto";
const STUDIO_PLUGIN_ID = "studio";
const ROUTER_RESOLVE_METHOD = "router.resolve";
const ROUTER_SET_THREAD_PINNED_METHOD = "router.setThreadPinned";
const ROUTER_CALLER = "composer:auto";
const DEFAULT_ROUTER_RPC_TIMEOUT_MS = 5_000;
const MAX_ROUTER_PROMPT_CHARS = 100_000;

const ROUTER_PERMISSION_MODES = new Set(["auto", "accept-edits", "full"]);

export type AutoRouterPluginRpc = Pick<
  PluginService,
  "getRpcHandler" | "invokeRpcHandler"
>;

export interface AutoRouteDecision {
  role: string;
  providerId: string;
  model: string;
}

const pluginRpcByDb = new WeakMap<object, AutoRouterPluginRpc>();
let rpcTimeoutMs = DEFAULT_ROUTER_RPC_TIMEOUT_MS;

export function setAutoRouterPluginRpc(
  db: object,
  plugins: AutoRouterPluginRpc | null,
): void {
  if (plugins === null) {
    pluginRpcByDb.delete(db);
  } else {
    pluginRpcByDb.set(db, plugins);
  }
}

export function setAutoRouterTimeoutMsForTest(timeoutMs: number | null): void {
  rpcTimeoutMs = timeoutMs ?? DEFAULT_ROUTER_RPC_TIMEOUT_MS;
}

function extractInitialPromptText(input: readonly PromptInput[]): string {
  const parts: string[] = [];
  for (const item of input) {
    if (item.visibility === "agent-only") continue;
    if (item.type === "text" && item.text.trim().length > 0) {
      parts.push(item.text.trim());
    }
  }
  return parts.join("\n").slice(0, MAX_ROUTER_PROMPT_CHARS);
}

async function invokeStudioRouterRpc(
  db: object,
  method: string,
  input: Record<string, unknown>,
): Promise<{ ok: true; result: unknown } | { ok: false; reason: string }> {
  const plugins = pluginRpcByDb.get(db) ?? null;
  if (plugins === null) {
    return { ok: false, reason: "plugin_service_unavailable" };
  }
  const lookup = plugins.getRpcHandler(STUDIO_PLUGIN_ID, method);
  if (lookup.outcome !== "found") {
    return { ok: false, reason: lookup.outcome };
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<{ ok: false; reason: string }>(
    (resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve({ ok: false, reason: "timeout" });
      }, rpcTimeoutMs);
    },
  );
  try {
    const rpcPromise = plugins
      .invokeRpcHandler(
        lookup.owner,
        method,
        lookup.value,
        input,
        { kind: "client" },
        {
          id:
            typeof (db as Partial<DbConnection>).select === "function"
              ? getOwnerUserId(db as DbConnection)
              : "owner",
        },
        controller.signal,
      )
      .then(
        (
          outcome,
        ): { ok: true; result: unknown } | { ok: false; reason: string } =>
          outcome.ok
            ? { ok: true, result: outcome.result }
            : {
                ok: false,
                reason: outcome.error.message || outcome.error.code,
              },
        (error: unknown): { ok: false; reason: string } => ({
          ok: false,
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
    return await Promise.race([rpcPromise, timeoutPromise]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function parseResolvedDecision(raw: unknown): AutoRouteDecision | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.ok !== true) return null;
  const role =
    typeof record.role === "string" && record.role.trim().length > 0
      ? record.role.trim()
      : null;
  const candidate = record.candidate;
  if (
    !role ||
    !candidate ||
    typeof candidate !== "object" ||
    Array.isArray(candidate)
  ) {
    return null;
  }
  const candidateRecord = candidate as Record<string, unknown>;
  const providerId =
    typeof candidateRecord.providerId === "string" &&
    candidateRecord.providerId.trim().length > 0
      ? candidateRecord.providerId.trim()
      : null;
  const model =
    typeof candidateRecord.model === "string" &&
    candidateRecord.model.trim().length > 0
      ? candidateRecord.model.trim()
      : null;
  if (!providerId || !model || providerId === AUTO_PROVIDER_ID) return null;
  return { role, providerId, model };
}

function clearAutoSentinel(
  requestInput: ThreadCreateServiceRequestInput,
  permissionMode: string | undefined,
): void {
  requestInput.providerId = undefined;
  requestInput.model = undefined;
  if (requestInput.executionInputSources !== undefined) {
    const {
      providerId: _providerSource,
      model: _modelSource,
      ...rest
    } = requestInput.executionInputSources;
    requestInput.executionInputSources = {
      ...rest,
      ...(permissionMode !== undefined ? { permissionMode: "explicit" } : {}),
    };
  }
}

export async function resolveAutoRouterForCreate(
  deps: Pick<
    LoggedPendingInteractionWorkSessionDeps,
    "db" | "logger" | "providerRegistry"
  >,
  requestInput: ThreadCreateServiceRequestInput,
): Promise<AutoRouteDecision | null> {
  if (requestInput.providerId !== AUTO_PROVIDER_ID) {
    return null;
  }
  const prompt = extractInitialPromptText(requestInput.input);
  const permissionMode =
    typeof requestInput.permissionMode === "string" &&
    ROUTER_PERMISSION_MODES.has(requestInput.permissionMode)
      ? requestInput.permissionMode
      : undefined;
  const rpcInput: Record<string, unknown> = {
    caller: ROUTER_CALLER,
    ...(prompt.length > 0 ? { prompt } : {}),
    ...(permissionMode !== undefined ? { requires: { permissionMode } } : {}),
  };

  const outcome = await invokeStudioRouterRpc(
    deps.db,
    ROUTER_RESOLVE_METHOD,
    rpcInput,
  );
  if (!outcome.ok) {
    deps.logger.debug(
      `Auto router fallback: ${ROUTER_RESOLVE_METHOD} unavailable (${outcome.reason})`,
    );
    clearAutoSentinel(requestInput, permissionMode);
    return null;
  }

  const decision = parseResolvedDecision(outcome.result);
  if (decision === null) {
    deps.logger.debug(
      `Auto router fallback: ${ROUTER_RESOLVE_METHOD} returned no candidate`,
    );
    clearAutoSentinel(requestInput, permissionMode);
    return null;
  }

  const registration = deps.providerRegistry.get(decision.providerId);
  const providerAvailable =
    !deps.providerRegistry.disabledProviderIds().has(decision.providerId) &&
    registration !== null &&
    registration.info.available === true;
  if (!providerAvailable) {
    deps.logger.warn(
      `Auto router fallback: resolved provider "${decision.providerId}" is unavailable`,
    );
    clearAutoSentinel(requestInput, permissionMode);
    return null;
  }

  requestInput.providerId = decision.providerId;
  requestInput.model = decision.model;
  if (requestInput.executionInputSources !== undefined) {
    requestInput.executionInputSources = {
      ...requestInput.executionInputSources,
      providerId: "explicit",
      model: "explicit",
      ...(permissionMode !== undefined ? { permissionMode: "explicit" } : {}),
    };
  }
  return decision;
}

export async function recordAutoRouterThread(
  deps: Pick<LoggedPendingInteractionWorkSessionDeps, "db" | "logger">,
  threadId: string,
  decision: AutoRouteDecision | null,
): Promise<void> {
  if (decision === null) return;
  const outcome = await invokeStudioRouterRpc(
    deps.db,
    ROUTER_SET_THREAD_PINNED_METHOD,
    {
      threadId,
      pinned: false,
      role: decision.role,
    },
  );
  if (!outcome.ok) {
    deps.logger.warn(
      `Auto router state update failed for thread ${threadId}: ${outcome.reason}`,
    );
  }
}
