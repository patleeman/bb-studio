// Wires ModelRouterService & RouterMigrationService to BB's live provider catalog,
// AccountsService, MoveProviderService, SQLite persistence, thread events, realtime
// notifications, and Studio RPCs.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import type { AccountsService } from "../accounts/service";
import { STUDIO_REALTIME_CHANNEL } from "../kit/contract";
import { isPermissionMode } from "../provider-move/core";
import type { MoveProviderService } from "../provider-move/service";
import { routerContract } from "./contract";
import {
  normalizeTurnKey,
  RouterMigrationService,
  type MigrationThreadSnapshot,
  type MoveExecutionResult,
  type TurnInspection,
} from "./migration";
import { ROUTER_CHANGED_CHANNEL, ROUTER_NOTICE_CHANNEL, type PermissionMode } from "./shared";
import { ModelRouterService, type LiveProviderInfo, type LiveProviderModel } from "./service";
import { RouterStore } from "./store";

const CATALOG_CACHE_MS = 30_000;

export interface AttachMigrationOptions {
  moveProvider: MoveProviderService;
  shouldSkipThread?: (threadId: string) => boolean;
}

export interface RouterRuntime {
  service: ModelRouterService;
  store: RouterStore;
  attachMigration(options: AttachMigrationOptions): {
    migration: RouterMigrationService;
    checkRunningThreadsQuota(): Promise<void>;
    dispose(): void;
  };
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

interface RawThreadEvent {
  seq?: number | string;
  type?: string;
  data?: unknown;
}

function extractInputText(input: unknown): string | null {
  if (!Array.isArray(input)) return null;
  const parts: string[] = [];
  for (const each of input) {
    const rec = asRecord(each);
    if (rec.type !== "text") continue;
    if (rec.visibility === "agent-only") continue;
    const text = typeof rec.text === "string" ? rec.text.trim() : "";
    if (text) parts.push(text);
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

/**
 * Extracts the latest turn's user prompt, assistant reply, tool call count,
 * stop reason, and error from a descending list of thread events.
 */
export function inspectLatestTurnFromEvents(descEvents: readonly RawThreadEvent[]): TurnInspection | null {
  if (descEvents.length === 0) return null;
  let lastEventSeq: number | null = null;
  let userText: string | null = null;
  let assistantText: string | null = null;
  let toolCallCount = 0;
  let stopReason: string | null = null;
  let errorText: string | null = null;

  for (const row of descEvents) {
    const seq = typeof row.seq === "number" ? row.seq : typeof row.seq === "string" ? Number(row.seq) : null;
    if (seq !== null && Number.isFinite(seq) && (lastEventSeq === null || seq > lastEventSeq)) {
      lastEventSeq = seq;
    }
    const data = asRecord(row.data);
    if (row.type === "client/turn/requested" || row.type === "client/thread/start") {
      userText = extractInputText(data.input);
      // Reached the start of the latest turn.
      break;
    }
    if (row.type === "turn/completed") {
      if (!stopReason) {
        const candidate = data.stopReason ?? data.finishReason ?? data.reason;
        if (typeof candidate === "string" && candidate.trim()) stopReason = candidate.trim();
      }
      if (!errorText && typeof data.error === "string" && data.error.trim()) {
        errorText = data.error.trim();
      }
      continue;
    }
    if (row.type === "system/error") {
      if (!errorText) {
        const msg = data.message ?? data.error ?? data.code;
        if (typeof msg === "string" && msg.trim()) errorText = msg.trim();
      }
      continue;
    }
    if (row.type === "item/completed") {
      const item = asRecord(data.item);
      const itemType = typeof item.type === "string" ? item.type : "";
      if (itemType === "agentMessage" || itemType === "assistantMessage" || itemType === "message") {
        if (assistantText === null && typeof item.text === "string" && item.text.trim()) {
          assistantText = item.text;
        }
      } else if (
        itemType === "toolCall" ||
        itemType === "commandExecution" ||
        itemType === "fileChange" ||
        itemType === "mcpToolCall" ||
        itemType.endsWith("Call")
      ) {
        toolCallCount += 1;
      }
    }
  }

  return {
    turnKey: normalizeTurnKey(userText, lastEventSeq),
    userText,
    assistantText,
    toolCallCount,
    stopReason,
    errorText,
    lastEventSeq,
  };
}

export function registerRouter(bb: BbPluginApi, db: Database.Database, accounts: AccountsService): RouterRuntime {
  const store = new RouterStore(db);
  let cachedCatalog: { at: number; providers: LiveProviderInfo[] } | null = null;
  let loadingCatalog: Promise<LiveProviderInfo[]> | null = null;

  const notifyChanged = () => {
    void bb.realtime.publish(ROUTER_CHANGED_CHANNEL, { ok: true });
    void bb.realtime.publish(STUDIO_REALTIME_CHANNEL, { pluginId: "studio" });
  };

  const loadProviders = async (refresh = false): Promise<LiveProviderInfo[]> => {
    if (!refresh && cachedCatalog && Date.now() - cachedCatalog.at < CATALOG_CACHE_MS) {
      return cachedCatalog.providers;
    }
    loadingCatalog ??= (async () => {
      const config = asRecord(await bb.sdk.system.config().catch(() => null));
      const hostId = typeof config.primaryHostId === "string" ? config.primaryHostId : undefined;
      let rawProviders: {
        id?: string;
        displayName?: string | null;
        available?: boolean;
        capabilities?: LiveProviderInfo["capabilities"];
      }[];
      try {
        const listed = await bb.sdk.providers.list(hostId ? { hostId } : undefined);
        rawProviders = Array.isArray(listed) ? (listed as typeof rawProviders) : [];
      } catch {
        // Do not cache failed provider fetches for 30s; return last known catalog or empty.
        return cachedCatalog?.providers ?? [];
      }
      const validProviders = rawProviders.filter((p): p is typeof p & { id: string } => typeof p?.id === "string" && p.id.length > 0);
      const out: LiveProviderInfo[] = await Promise.all(
        validProviders.map(async (provider) => {
          const rawModels = asRecord(
            await bb.sdk.providers.models({ providerId: provider.id }).catch(() => null),
          ).models;
          const models: LiveProviderModel[] = [];
          for (const each of Array.isArray(rawModels) ? (rawModels as { model?: string; id?: string; displayName?: string | null }[]) : []) {
            const model = each.model ?? each.id;
            if (!model) continue;
            models.push({ model, displayName: each.displayName ?? null });
          }
          return {
            id: provider.id,
            displayName: provider.displayName ?? null,
            available: provider.available,
            capabilities: provider.capabilities,
            models,
          };
        }),
      );
      cachedCatalog = { at: Date.now(), providers: out };
      return out;
    })().finally(() => {
      loadingCatalog = null;
    });
    return loadingCatalog;
  };

  const service = new ModelRouterService({
    store,
    providers: loadProviders,
    accounts: (refresh) => accounts.status(refresh),
    changed: notifyChanged,
  });

  bb.rpc.register(routerContract, {
    "router.resolve": (input) => service.resolve(input),
    "router.status": ({ refresh }) => service.status(refresh === true),
    "router.setRoleOrder": ({ role, candidates }) => service.setRoleOrder(role, candidates),
    "router.setProviderEnabled": ({ target, enabled }) => service.setProviderEnabled(target, enabled),
    "router.log": ({ limit, role }) => service.log({ limit, role }),
    "router.getThreadState": ({ threadId }) => service.getThreadState(threadId),
    "router.setThreadPinned": ({ threadId, pinned, role }) => service.setThreadPinned(threadId, pinned, role),
    "router.setThreadRole": ({ threadId, role }) => service.setThreadRole(threadId, role),
  });

  const attachMigration = (options: AttachMigrationOptions) => {
    const sdk = bb.sdk;
    let disposed = false;

    const getThread = async (threadId: string): Promise<MigrationThreadSnapshot | null> => {
      const thread = await sdk.threads.get({ threadId }).catch(() => null) as {
        id: string;
        providerId?: string | null;
        status?: string;
        archivedAt?: number | null;
      } | null;
      if (!thread) return null;
      const opts = await sdk.threads.defaultExecutionOptions({ threadId }).catch(() => null) as {
        model?: string | null;
        permissionMode?: string | null;
      } | null;
      const permissionMode: PermissionMode | null =
        opts?.permissionMode && isPermissionMode(opts.permissionMode) ? (opts.permissionMode as PermissionMode) : null;
      return {
        id: thread.id,
        providerId: thread.providerId ?? null,
        model: opts?.model ?? null,
        permissionMode,
        status: thread.status ?? "idle",
        archived: thread.archivedAt != null,
      };
    };

    const inspectLatestTurn = async (threadId: string): Promise<TurnInspection | null> => {
      const rows = await sdk.threads.events
        .list({
          threadId,
          order: "desc",
          limit: "50",
          types: ["client/turn/requested", "client/thread/start", "item/completed", "turn/completed", "system/error"],
        } as never)
        .catch(() => []) as RawThreadEvent[];
      return inspectLatestTurnFromEvents(rows);
    };

    const moveThreadInPlace = async (input: {
      threadId: string;
      toProviderId: string;
      toModel: string;
      permissionMode?: PermissionMode | null;
    }): Promise<MoveExecutionResult> => {
      const report = await options.moveProvider.move(
        { ids: [input.threadId], includeArchived: false, runners: false },
        {
          to: input.toProviderId,
          model: input.toModel,
          ...(input.permissionMode ? { permission: input.permissionMode } : {}),
          dryRun: false,
          automations: false,
          botDefaults: false,
        },
      );
      const item = report.threads[0];
      if (!item) return { ok: false, status: "failed", reason: "thread_not_found" };
      if (item.result === "moved" || item.result === "already-moved") {
        return {
          ok: true,
          status: item.result,
          transcriptPath: item.handoff?.transcriptPath ?? null,
        };
      }
      if (item.result === "deferred") {
        return { ok: false, status: "deferred", reason: item.reason, detail: item.detail };
      }
      return {
        ok: false,
        status: item.result === "skipped" ? "skipped" : "failed",
        reason: item.reason,
        detail: item.detail,
      };
    };

    const replayTurn = async (input: {
      threadId: string;
      userText: string;
      notice: string;
      reason: "quota_429" | "refusal";
    }): Promise<void> => {
      await sdk.threads.send({
        threadId: input.threadId,
        mode: "auto",
        input: [
          { type: "text", text: input.userText, mentions: [] },
          { type: "text", text: `[Model Router] ${input.notice}`, mentions: [], visibility: "agent-only" },
        ],
        experimental_notice: { source: "handoff", label: input.notice },
      } as never);
      void bb.realtime.publish(ROUTER_NOTICE_CHANNEL, {
        threadId: input.threadId,
        notice: input.notice,
        reason: input.reason,
      });
    };

    const postNotice = async (input: {
      threadId: string;
      notice: string;
      reason: "quota_proactive" | "quota_429" | "refusal";
    }): Promise<void> => {
      void bb.realtime.publish(ROUTER_NOTICE_CHANNEL, {
        threadId: input.threadId,
        notice: input.notice,
        reason: input.reason,
      });
    };

    const migration = new RouterMigrationService({
      router: service,
      store,
      getThread,
      inspectLatestTurn,
      moveThreadInPlace,
      replayTurn,
      postNotice,
      shouldSkipThread: options.shouldSkipThread,
      changed: notifyChanged,
      log: (msg) => bb.log.info(msg),
    });

    const unsubs: Array<() => void> = [];
    const safeOn = <T>(event: string, handler: (payload: T) => void) => {
      const off = (bb.events.on as (e: string, h: (p: T) => void) => (() => void) | void)(event, handler);
      if (typeof off === "function") unsubs.push(off);
    };

    safeOn<{ thread: { id: string }; error?: string | null }>("thread.failed", ({ thread, error }) => {
      if (disposed || !thread?.id) return;
      void migration.onThreadFailed(thread.id, error ?? null).catch((err) => {
        bb.log.warn(`Model router migration (failed) for ${thread.id}: ${err instanceof Error ? err.message : String(err)}`);
      });
    });

    safeOn<{ thread: { id: string }; lastAssistantText?: string | null }>("thread.idle", ({ thread, lastAssistantText }) => {
      if (disposed || !thread?.id) return;
      void migration.onThreadIdle(thread.id, lastAssistantText ?? null).catch((err) => {
        bb.log.warn(`Model router migration (idle) for ${thread.id}: ${err instanceof Error ? err.message : String(err)}`);
      });
    });

    safeOn<{ thread: { id: string } }>("thread.deleted", ({ thread }) => {
      if (disposed || !thread?.id) return;
      store.deleteThreadState(thread.id);
    });

    const checkRunningThreadsQuota = async () => {
      if (disposed) return;
      const running = await sdk.threads.listRunning().catch(() => []) as Array<{ id?: string }>;
      for (const each of running) {
        if (disposed) return;
        if (each?.id) {
          await migration.checkProactiveQuota(each.id).catch(() => null);
        }
      }
    };

    return {
      migration,
      checkRunningThreadsQuota,
      dispose: () => {
        disposed = true;
        for (const off of unsubs) off();
      },
    };
  };

  return { service, store, attachMigration };
}
