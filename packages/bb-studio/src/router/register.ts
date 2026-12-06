// Wires ModelRouterService & RouterMigrationService to BB's live provider catalog,
// AccountsService, MoveProviderService, SQLite persistence, thread events, realtime
// notifications, and Studio RPCs.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import type { AccountsService } from "../accounts/service";
import { isPingRequest } from "../bot/cache";
import { STUDIO_REALTIME_CHANNEL } from "../kit/contract";
import { isPermissionMode } from "../provider-move/core";
import { realTurnInput } from "../provider-move/register";
import type { MoveProviderService } from "../provider-move/service";
import { createJevTurn1Classifier, type JevClassifierDecisions } from "./jev-classifier";
import { routerContract } from "./contract";
import {
  normalizeTurnKey,
  RouterMigrationService,
  type MigrationThreadSnapshot,
  type MigrationTrigger,
  type MoveExecutionResult,
  type TurnInspection,
} from "./migration";
import { registerRouterTools } from "./tools";
import { isRouterRole, ROUTER_CHANGED_CHANNEL, ROUTER_NOTICE_CHANNEL, type PermissionMode, type RouterRole } from "./shared";
import { ModelRouterService, type LiveProviderInfo, type LiveProviderModel } from "./service";
import { RouterStore } from "./store";

const CATALOG_CACHE_MS = 30_000;

/** Matches relayed/automated headers (same list as src/main-push.ts). */
const RELAYED_HEADER =
  /^\s*\[(?:bb system|bb studio|bb signals|bb feed[^\]\n]*|bb automation due:[^\]\n]*|bb message from thread:[^\]\n]*)\]/u;

const ROUTER_REPLAY_TAG = "[Model Router] ";

const TOOL_CALL_ITEM_TYPES = new Set([
  "toolCall",
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "fileRead",
  "search",
  "webSearch",
  "webFetch",
  "imageView",
  "imageGeneration",
]);

export interface AttachMigrationOptions {
  moveProvider: MoveProviderService;
  shouldSkipThread?: (thread: MigrationThreadSnapshot) => boolean;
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

function extractUserInput(input: unknown): { text: string | null; parts: Record<string, unknown>[] } {
  if (!Array.isArray(input)) return { text: null, parts: [] };
  const textParts: string[] = [];
  const parts: Record<string, unknown>[] = [];
  for (const each of input) {
    if (!each || typeof each !== "object" || Array.isArray(each)) continue;
    const rec = each as Record<string, unknown>;
    if (rec.visibility === "agent-only") continue;
    parts.push({ ...rec });
    if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
      textParts.push(rec.text.trim());
    }
  }
  return {
    text: textParts.length > 0 ? textParts.join("\n") : null,
    parts,
  };
}

function hasRouterReplayTag(input: unknown): boolean {
  if (!Array.isArray(input)) return false;
  return input.some((each) => {
    const rec = asRecord(each);
    return (
      rec.visibility === "agent-only" &&
      rec.type === "text" &&
      typeof rec.text === "string" &&
      rec.text.startsWith(ROUTER_REPLAY_TAG)
    );
  });
}

/**
 * Determines whether a `client/turn/requested` or `client/thread/start` payload represents
 * a genuine user-initiated turn safe to replay after an in-place provider move.
 * Never replays inter-thread (`senderThreadId`), automation, system, ping, or `/compact` turns.
 */
export function isReplayableUserTurn(data: Record<string, unknown>): boolean {
  if (isPingRequest(data)) return false;
  if (data.senderThreadId) return false;
  if (!realTurnInput(data.input)) return false;

  const initiator = typeof data.initiator === "string" ? data.initiator : undefined;
  const subject = asRecord(data.systemMessageSubject ?? data.subject);
  const isRouterOwnReplay =
    initiator === "system" &&
    subject.kind === "automation" &&
    subject.source === "handoff" &&
    hasRouterReplayTag(data.input);

  if (initiator !== undefined && initiator !== "user" && !isRouterOwnReplay) {
    return false;
  }

  const { text, parts } = extractUserInput(data.input);
  if (parts.length === 0) return false;
  if (text !== null && RELAYED_HEADER.test(text)) return false;
  return true;
}

/**
 * Extracts the latest turn's user prompt, non-agent-only input parts, replayability,
 * assistant reply, tool call count, stop reason, and error from a descending list of thread events.
 */
export function inspectLatestTurnFromEvents(descEvents: readonly RawThreadEvent[]): TurnInspection | null {
  if (descEvents.length === 0) return null;
  let lastEventSeq: number | null = null;
  let turnStartSeq: number | null = null;
  let userText: string | null = null;
  let userInput: Record<string, unknown>[] | null = null;
  let replayable = false;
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
      if (seq !== null && Number.isFinite(seq)) turnStartSeq = seq;
      const extracted = extractUserInput(data.input);
      userText = extracted.text;
      userInput = extracted.parts.length > 0 ? extracted.parts : null;
      replayable = isReplayableUserTurn(data);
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
      } else if (TOOL_CALL_ITEM_TYPES.has(itemType) || itemType.endsWith("Call")) {
        toolCallCount += 1;
      }
    }
  }

  return {
    turnKey: normalizeTurnKey(userText, lastEventSeq),
    turnStartSeq,
    userText,
    userInput,
    replayable,
    assistantText,
    toolCallCount,
    stopReason,
    errorText,
    lastEventSeq,
  };
}

/**
 * Looks up whether a thread is explicitly managed by a Bot, Runner, or Studio Automation
 * with a configured `router_role` in SQLite. Returns null for untracked/manual threads.
 */
function lookupManagedRouterRole(db: Database.Database, threadId: string): RouterRole | null {
  try {
    const bot = db
      .prepare("SELECT router_role FROM bots WHERE thread_id = ? AND router_role IS NOT NULL LIMIT 1")
      .get(threadId) as { router_role?: string } | undefined;
    if (bot?.router_role && isRouterRole(bot.router_role)) return bot.router_role;

    const runner = db
      .prepare("SELECT router_role FROM bot_runners WHERE thread_id = ? AND cleanup_pending = 0 AND router_role IS NOT NULL LIMIT 1")
      .get(threadId) as { router_role?: string } | undefined;
    if (runner?.router_role && isRouterRole(runner.router_role)) return runner.router_role;

    const automation = db
      .prepare("SELECT router_role FROM bot_automations WHERE target_thread_id = ? AND cleanup_pending = 0 AND router_role IS NOT NULL LIMIT 1")
      .get(threadId) as { router_role?: string } | undefined;
    if (automation?.router_role && isRouterRole(automation.router_role)) return automation.router_role;
  } catch {
    // Ignore schema lookup issues in partial/test DBs.
  }
  return null;
}

export function registerRouter(
  bb: BbPluginApi,
  db: Database.Database,
  accounts: AccountsService,
  decisions?: JevClassifierDecisions | null,
): RouterRuntime {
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
    ...(decisions ? { classifyTurn1: createJevTurn1Classifier(decisions) } : {}),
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

  let activeMigration: RouterMigrationService | null = null;

  const getThreadModel = async (threadId: string): Promise<{ providerId: string | null; model: string | null } | null> => {
    const thread = await bb.sdk.threads.get({ threadId }).catch(() => null) as { providerId?: string | null } | null;
    if (!thread) return null;
    const opts = await bb.sdk.threads.defaultExecutionOptions({ threadId }).catch(() => null) as { model?: string | null } | null;
    return { providerId: thread.providerId ?? null, model: opts?.model ?? null };
  };

  if (typeof (bb.agents as { registerTool?: unknown } | undefined)?.registerTool === "function") {
    registerRouterTools(bb, {
      router: service,
      getMigration: () => activeMigration,
      getThreadModel,
    });
  }

  const attachMigration = (options: AttachMigrationOptions) => {
    const sdk = bb.sdk;
    let disposed = false;

    const getThread = async (threadId: string): Promise<MigrationThreadSnapshot | null> => {
      const thread = await sdk.threads.get({ threadId }).catch(() => null) as {
        id: string;
        title?: string | null;
        titleFallback?: string | null;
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
        title: thread.title ?? thread.titleFallback ?? null,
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

    const updateThreadModel = async (input: {
      threadId: string;
      model: string;
    }): Promise<{ ok: boolean; reason?: string; detail?: string }> => {
      try {
        await sdk.threads.update({ threadId: input.threadId, model: input.model } as never);
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          reason: "update_failed",
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    };

    const moveThreadInPlace = async (input: {
      threadId: string;
      toProviderId: string;
      toModel: string;
      permissionMode?: PermissionMode | null;
    }): Promise<MoveExecutionResult> => {
      // Pass noDefer: true so MoveProviderService never writes a duplicate deferred entry into its
      // own KV ledger; RouterMigrationService is the single owner of deferred router moves.
      const report = await options.moveProvider.move(
        { ids: [input.threadId], includeArchived: false, runners: false },
        {
          to: input.toProviderId,
          model: input.toModel,
          ...(input.permissionMode ? { permission: input.permissionMode } : {}),
          dryRun: false,
          noDefer: true,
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
      if (item.result === "deferred" || (item.result === "skipped" && (item.reason === "running" || item.reason === "busy"))) {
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
      userInput?: readonly Record<string, unknown>[] | null;
      notice: string;
      reason: "quota_429" | "refusal";
    }): Promise<void> => {
      const userParts =
        input.userInput && input.userInput.length > 0
          ? input.userInput
          : [{ type: "text", text: input.userText, mentions: [] }];
      await sdk.threads.send({
        threadId: input.threadId,
        mode: "auto",
        input: [
          ...userParts,
          { type: "text", text: `${ROUTER_REPLAY_TAG}${input.notice}`, mentions: [], visibility: "agent-only" },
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
      reason: MigrationTrigger;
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
      updateThreadModel,
      moveThreadInPlace,
      replayTurn,
      postNotice,
      shouldSkipThread: options.shouldSkipThread,
      resolveManagedRole: (threadId) => lookupManagedRouterRole(db, threadId),
      changed: notifyChanged,
      log: (msg) => bb.log.info(msg),
    });
    activeMigration = migration;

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
      migration.forgetThread(thread.id);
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
        if (activeMigration === migration) activeMigration = null;
        for (const off of unsubs) off();
      },
    };
  };

  return { service, store, attachMigration };
}
