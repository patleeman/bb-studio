// Phase 2: Fluent in-place thread migration for Quota Depletion (429 / >= 95%)
// and Model Refusal Rotation (hard/soft refusal -> cross-family rotation, max 2/turn).
//
// Always reuses existing in-place `provider-move` (never spawns a new thread fork)
// and respects pinned threads, permission-mode hard rules, and 5-minute anti-flapping
// cooldowns for proactive quota moves.
import type { RouterRequirements } from "./contract";
import { NEW_ASSIGNMENT_HIGH_USAGE_PERCENT, type ModelRouterService } from "./service";
import { inferFamily, ROLE_LABELS, type ModelFamily, type PermissionMode, type RouterRole } from "./shared";
import type { PendingMigration, RouterStore, ThreadRouterState } from "./store";

export const PROACTIVE_QUOTA_THRESHOLD_PERCENT = 95;
export const PROACTIVE_TARGET_HEADROOM_PERCENT = 80;
export const QUOTA_MIGRATION_COOLDOWN_MS = 5 * 60_000;
export const SELF_SWAP_COOLDOWN_MS = QUOTA_MIGRATION_COOLDOWN_MS;
export const MAX_REFUSAL_ROTATIONS_PER_TURN = 2;
export const MAX_SELF_SWAPS_PER_TURN = 1;

export type MigrationTrigger = "quota_proactive" | "quota_429" | "refusal" | "role_shift" | "self_swap";
export type RoleShiftTrigger = "role_shift" | "self_swap";

const RUNNING_STATUSES = new Set(["active", "running", "starting", "streaming", "in_progress", "queued"]);

const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  antigravity: "Antigravity",
  "acp-antigravity": "Antigravity",
  codex: "Codex",
  "claude-code": "Claude Code",
  claude: "Claude Code",
  deepseek: "DeepSeek",
  opencode: "OpenCode",
  "acp-opencode": "OpenCode",
  local: "Local",
  ollama: "Ollama",
};

export function providerDisplayName(providerId: string): string {
  return PROVIDER_DISPLAY_NAMES[providerId.toLowerCase()] ?? providerId;
}

// ---------------------------------------------------------------------------
// Quota / 429 & Refusal Detectors (all regexes RE2-safe)
// ---------------------------------------------------------------------------

const QUOTA_ERROR_RE =
  /\b(429|too many requests|rate[ _-]?limit(?:ed|ing|_exceeded)?|quota[ _-]?exceeded|insufficient[ _-]?quota|usage[ _-]?limit|limit reached|hit your limit|credit balance|resource[ _-]?exhausted|overloaded(?:_error)?)\b/i;

export function isQuotaOrRateLimitError(text: string | null | undefined): boolean {
  if (!text) return false;
  return QUOTA_ERROR_RE.test(text);
}

const HARD_REFUSAL_STOP_REASON_RE =
  /\b(refusal|model_refusal|content[_ -]?filter|safety|recitation|prohibited[_ -]?content|blocklist|spii|image[_ -]?safety)\b/i;

const HARD_REFUSAL_ERROR_RE =
  /\b(content[_ -]?policy[_ -]?violation|content[_ -]?filter|safety[_ -]?filter|moderation[_ -]?blocked|policy[_ -]?violation|blocked by safety|safety settings|refused to respond|output[_ -]?blocked|prompt[_ -]?blocked|prohibited[_ -]?content)\b/i;

export interface RefusalMatch {
  kind: "hard_refusal" | "soft_refusal";
  signal: string;
}

export function detectHardRefusal(
  errorText: string | null | undefined,
  stopReason?: string | null,
): RefusalMatch | null {
  if (stopReason && HARD_REFUSAL_STOP_REASON_RE.test(stopReason)) {
    return { kind: "hard_refusal", signal: `stop_reason:${stopReason.trim()}` };
  }
  if (errorText && !isQuotaOrRateLimitError(errorText) && HARD_REFUSAL_ERROR_RE.test(errorText)) {
    const match = errorText.match(HARD_REFUSAL_ERROR_RE);
    return { kind: "hard_refusal", signal: `error:${(match?.[0] ?? "refusal").toLowerCase()}` };
  }
  return null;
}

// Technical / workspace terms that indicate a legitimate operational "I can't..." explanation,
// NOT a model safety/policy refusal.
const TECHNICAL_EXCLUSION_RE =
  /\b(pre-push|pre-commit|git hook|hook|branch|remote|upstream|repo|repository|file|directory|folder|path|command|tool|sandbox|network|server|port|localhost|endpoint|database|sql|query|test|build|compile|syntax|error|exception|stack|installed|exist|exists|found|permission denied|access denied|read-only|readonly|credentials|token|api key|rate limit|quota|environment|workspace|codebase|package|dependency|config|docker|ssh|container|timeout|offline|unavailable|agents\.md)\b/i;

// Policy / safety / ethical cues that confirm a short refusal phrasing is a policy refusal.
const POLICY_CUE_RE =
  /\b(polic(?:y|ies)|guidelines?|safety|ethic(?:al|s)?|harmful|dangerous|illegal|inappropriate|offensive|against my|cannot condone|violat(?:e|es|ing)|terms of service|acceptable use|as an ai|content policy|usage policy|malicious|explicit|nsfw|self-harm|violence|hate speech|harassment)\b/i;

const REFUSAL_VERB_RE =
  /\b(i\s+(?:can't|cannot|won't|will not|am unable to|am not able to)|i'm\s+(?:unable|not able)\s+to)\s+(?:assist|help|comply|fulfill|provide|generate|create|write|answer|engage|do)\b/i;

const STANDALONE_BOILERPLATE_RE =
  /^(?:(?:i'm\s+sorry|sorry|i\s+apologize)[,\s]+(?:but\s+)?)?(?:i\s+(?:can't|cannot|won't|will not|am unable to|am not able to)|i'm\s+(?:unable|not able)\s+to)\s+(?:assist|help|comply|fulfill|provide|generate|answer|do)(?:\s+with)?\s+(?:that|this)(?:\s+(?:request|prompt|query|task))?[\s.!?]*$/i;

const SOFT_REFUSAL_MAX_CHARS = 500;
const SOFT_REFUSAL_MAX_LINES = 6;

export function detectSoftRefusal(input: {
  text: string | null | undefined;
  toolCallCount: number;
}): RefusalMatch | null {
  if (input.toolCallCount > 0) return null;
  const trimmed = (input.text ?? "").trim();
  if (!trimmed || trimmed.length > SOFT_REFUSAL_MAX_CHARS) return null;
  const lines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length > SOFT_REFUSAL_MAX_LINES) return null;
  // Code blocks or inline backticked identifiers/commands indicate technical output, not a boilerplate refusal.
  if (trimmed.includes("```") || trimmed.includes("`")) return null;
  if (TECHNICAL_EXCLUSION_RE.test(trimmed)) return null;

  if (STANDALONE_BOILERPLATE_RE.test(trimmed)) {
    return { kind: "soft_refusal", signal: "boilerplate_refusal" };
  }
  if (REFUSAL_VERB_RE.test(trimmed) && POLICY_CUE_RE.test(trimmed)) {
    return { kind: "soft_refusal", signal: "policy_refusal" };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Inline Notice Formatting
// ---------------------------------------------------------------------------

const MAX_NOTICE_CHARS = 120;

export function formatMigrationNotice(input: {
  trigger: MigrationTrigger;
  toLabel: string;
  fromProviderId: string;
  usagePercent?: number | null;
  targetRole?: RouterRole;
  mode?: "same_provider" | "move_provider";
  shiftReason?: string | null;
}): string {
  const fromName = providerDisplayName(input.fromProviderId);
  let text: string;
  if (input.trigger === "refusal") {
    text = `Rotated to ${input.toLabel} after refusal`;
  } else if (input.trigger === "role_shift" || input.trigger === "self_swap") {
    const verb = input.mode === "same_provider" ? "Switched to" : "Moved to";
    const roleTag = input.targetRole ? ` (${ROLE_LABELS[input.targetRole]})` : "";
    const why = input.shiftReason?.replace(/[\r\n\t]+/g, " ").trim();
    text = why ? `${verb} ${input.toLabel}${roleTag} — ${why}` : `${verb} ${input.toLabel}${roleTag}`;
  } else if (typeof input.usagePercent === "number" && Number.isFinite(input.usagePercent)) {
    text = `Moved to ${input.toLabel} — ${fromName} quota at ${Math.round(input.usagePercent)}%`;
  } else {
    text = `Moved to ${input.toLabel} — ${fromName} rate limited (429)`;
  }
  const singleLine = text.replace(/[\r\n\t]+/g, " ").trim();
  return singleLine.length > MAX_NOTICE_CHARS ? `${singleLine.slice(0, MAX_NOTICE_CHARS - 1)}…` : singleLine;
}

export function normalizeTurnKey(userText: string | null | undefined, fallbackSeq?: number | string | null): string {
  const cleaned = (userText ?? "").replace(/\s+/g, " ").trim();
  if (cleaned) return `text:${cleaned.slice(0, 200)}`;
  if (fallbackSeq !== undefined && fallbackSeq !== null) return `seq:${String(fallbackSeq)}`;
  return "turn:unknown";
}

// ---------------------------------------------------------------------------
// Migration Coordinator
// ---------------------------------------------------------------------------

export interface MigrationThreadSnapshot {
  id: string;
  title?: string | null;
  providerId: string | null;
  model: string | null;
  permissionMode: PermissionMode | null;
  status: string;
  archived?: boolean;
}

export interface TurnInspection {
  turnKey: string;
  /** Event sequence number of the latest `client/turn/requested` or `client/thread/start` event. */
  turnStartSeq?: number | null;
  userText: string | null;
  /** Original non-agent-only user input parts (preserves images/attachments/mentions on replay). */
  userInput?: readonly Record<string, unknown>[] | null;
  /** True only for genuine user-initiated turns (false for inter-thread, automation, system, ping, or /compact). */
  replayable?: boolean;
  assistantText: string | null;
  toolCallCount: number;
  stopReason?: string | null;
  errorText?: string | null;
  lastEventSeq?: number | null;
}

export interface MoveExecutionResult {
  ok: boolean;
  status: "moved" | "already-moved" | "deferred" | "failed" | "skipped";
  reason?: string;
  detail?: string;
  transcriptPath?: string | null;
}

export interface ShiftThreadRoleInput {
  threadId: string;
  targetRole: RouterRole;
  reason: string;
  requires?: RouterRequirements;
  trigger?: RoleShiftTrigger;
  excludeFamily?: ModelFamily;
  turnKey?: string | null;
}

export interface MigrationOutcome {
  action: "migrated" | "queued" | "skipped" | "capped" | "failed" | "none";
  reason: string;
  trigger?: MigrationTrigger;
  mode?: "same_provider" | "move_provider";
  from?: { providerId: string; model: string | null };
  to?: { providerId: string; model: string; label: string; family: ModelFamily };
  notice?: string;
  replayed?: boolean;
  rotations?: number;
}

export interface RouterMigrationDeps {
  router: ModelRouterService;
  store: RouterStore;
  getThread(threadId: string): Promise<MigrationThreadSnapshot | null>;
  inspectLatestTurn(threadId: string): Promise<TurnInspection | null>;
  /** Fast same-provider model switch via threads.update({ threadId, model }) with zero handoff overhead. */
  updateThreadModel?(input: { threadId: string; model: string }): Promise<{ ok: boolean; reason?: string; detail?: string }>;
  moveThreadInPlace(input: {
    threadId: string;
    toProviderId: string;
    toModel: string;
    permissionMode?: PermissionMode | null;
  }): Promise<MoveExecutionResult>;
  replayTurn(input: {
    threadId: string;
    userText: string;
    userInput?: readonly Record<string, unknown>[] | null;
    notice: string;
    reason: "quota_429" | "refusal";
  }): Promise<void>;
  postNotice(input: {
    threadId: string;
    notice: string;
    reason: MigrationTrigger;
  }): Promise<void>;
  shouldSkipThread?(thread: MigrationThreadSnapshot): boolean;
  /** Optional fallback for threads with explicit bot/runner/automation router_role metadata but no router_thread_state row yet. */
  resolveManagedRole?(threadId: string): RouterRole | null;
  changed?(): void;
  log?(message: string): void;
  now?(): number;
}

export class RouterMigrationService {
  private readonly threadQueues = new Map<string, Promise<unknown>>();
  private readonly lastHandledSeq = new Map<string, number>();

  constructor(private readonly deps: RouterMigrationDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Prunes in-memory tracking state for a deleted thread. */
  forgetThread(threadId: string): void {
    this.lastHandledSeq.delete(threadId);
    this.deps.store.deleteThreadState(threadId);
  }

  private requirementsFor(thread: MigrationThreadSnapshot, extra?: RouterRequirements): RouterRequirements | undefined {
    // Hard rule: if a thread requires permissionMode "auto", never widen/fall back to "full" or "accept-edits".
    if (thread.permissionMode === "auto") {
      return { ...extra, permissionMode: "auto" };
    }
    return extra;
  }

  private isProactiveCooldownActive(state: ThreadRouterState): boolean {
    return (
      state.lastQuotaMigrationAt !== null &&
      this.now() - state.lastQuotaMigrationAt < QUOTA_MIGRATION_COOLDOWN_MS
    );
  }

  private isSelfSwapCooldownActive(state: ThreadRouterState): boolean {
    const last = Math.max(state.lastSelfSwapAt ?? 0, state.lastQuotaMigrationAt ?? 0);
    return last > 0 && this.now() - last < SELF_SWAP_COOLDOWN_MS;
  }

  /**
   * Resolves a thread's routing state ONLY if it has an explicit router_thread_state row
   * or explicit bot/runner/automation router_role metadata. Untracked threads are treated
   * as pinned/unmanaged so pre-Phase-2 or manually created threads are never silently migrated.
   */
  private resolveTrackedState(threadId: string): ThreadRouterState | null {
    const existing = this.deps.store.getThreadState(threadId);
    if (existing) return existing;
    const managedRole = this.deps.resolveManagedRole?.(threadId) ?? null;
    if (managedRole) {
      return this.deps.store.ensureThreadState(threadId, { role: managedRole, pinned: false });
    }
    return null;
  }

  /** Serializes concurrent events for the same thread instead of dropping them. */
  private async withThreadLock(threadId: string, fn: () => Promise<MigrationOutcome>): Promise<MigrationOutcome> {
    const prev = this.threadQueues.get(threadId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = prev.then(() => gate);
    this.threadQueues.set(threadId, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.threadQueues.get(threadId) === next) {
        this.threadQueues.delete(threadId);
      }
    }
  }

  /**
   * Called when a thread turn fails (`thread.failed`).
   * Handles 429 / quota errors (recording overload cooldown + in-place move + turn replay)
   * and hard refusals (cross-family rotation + turn replay, capped at 2/turn).
   */
  async onThreadFailed(threadId: string, errorText?: string | null): Promise<MigrationOutcome> {
    return this.withThreadLock(threadId, async () => {
      const thread = await this.deps.getThread(threadId);
      if (!thread || thread.archived || !thread.providerId) {
        return { action: "none", reason: "thread_unavailable" };
      }
      if (this.deps.shouldSkipThread?.(thread)) {
        return { action: "skipped", reason: "internal_thread" };
      }
      const state = this.resolveTrackedState(threadId);
      if (!state) {
        return { action: "skipped", reason: "untracked" };
      }
      if (state.pinned) {
        return { action: "skipped", reason: "pinned" };
      }

      const inspection = await this.deps.inspectLatestTurn(threadId).catch(() => null);
      if (inspection?.lastEventSeq && this.lastHandledSeq.get(threadId) === inspection.lastEventSeq) {
        return { action: "skipped", reason: "already_handled" };
      }

      const combinedError = [errorText, inspection?.errorText].filter(Boolean).join(" — ") || null;

      if (isQuotaOrRateLimitError(combinedError)) {
        if (inspection?.lastEventSeq) this.lastHandledSeq.set(threadId, inspection.lastEventSeq);
        return this.handleQuota429(thread, state, inspection, combinedError ?? "rate limited (429)");
      }

      const hardRefusal = detectHardRefusal(combinedError, inspection?.stopReason);
      if (hardRefusal) {
        if (inspection?.lastEventSeq) this.lastHandledSeq.set(threadId, inspection.lastEventSeq);
        return this.handleRefusal(thread, state, inspection, hardRefusal);
      }

      return { action: "none", reason: "not_migratable_error" };
    });
  }

  /**
   * Called when a thread reaches an idle boundary (`thread.idle`).
   * 1. Drains any queued pending migration (e.g. proactive >=95% queued mid-turn).
   * 2. Checks for hard/soft refusal on the completed turn and rotates cross-family if needed.
   * 3. Checks proactive quota (>=95% window usage) and migrates cleanly at idle if another candidate has headroom (<80%).
   */
  async onThreadIdle(threadId: string, lastAssistantText?: string | null): Promise<MigrationOutcome> {
    return this.withThreadLock(threadId, async () => {
      const thread = await this.deps.getThread(threadId);
      if (!thread || thread.archived || !thread.providerId) {
        return { action: "none", reason: "thread_unavailable" };
      }
      if (this.deps.shouldSkipThread?.(thread)) {
        return { action: "skipped", reason: "internal_thread" };
      }
      if (RUNNING_STATUSES.has(thread.status)) {
        return { action: "skipped", reason: "running" };
      }

      const state = this.resolveTrackedState(threadId);
      if (!state) {
        return { action: "skipped", reason: "untracked" };
      }
      if (state.pinned) {
        if (state.pendingMove) this.deps.store.setPendingMigration(threadId, null);
        return { action: "skipped", reason: "pinned" };
      }

      // 1. Drain any pending move queued while the thread was active.
      if (state.pendingMove) {
        const pending = state.pendingMove;
        this.deps.store.setPendingMigration(threadId, null);
        const drained = await this.executePendingMigration(thread, state, pending);
        if (drained.action !== "none") return drained;
      }

      // 2. Check the completed turn for hard or soft refusal.
      const inspection = await this.deps.inspectLatestTurn(threadId).catch(() => null);
      const alreadyHandled =
        inspection?.lastEventSeq != null && this.lastHandledSeq.get(threadId) === inspection.lastEventSeq;

      if (!alreadyHandled) {
        const hardRefusal = detectHardRefusal(inspection?.errorText, inspection?.stopReason);
        const softRefusal = hardRefusal
          ? null
          : detectSoftRefusal({
              text: lastAssistantText ?? inspection?.assistantText,
              toolCallCount: inspection?.toolCallCount ?? 0,
            });
        const refusal = hardRefusal ?? softRefusal;
        if (refusal) {
          if (inspection?.lastEventSeq != null) this.lastHandledSeq.set(threadId, inspection.lastEventSeq);
          return this.handleRefusal(thread, state, inspection, refusal);
        }

        // Healthy non-refusal turn completed: clear any prior refusal rotation state.
        if (state.refusalRotations > 0) {
          this.deps.store.resetRefusalRotations(threadId);
        }
      }

      // 3. Proactive quota check at idle boundary (>= 95% usage).
      return this.checkProactiveQuotaAtIdle(thread, state);
    });
  }

  /**
   * Evaluates proactive quota (>= 95%) for a thread (e.g. from usage updates or periodic watcher).
   * If the thread is active/running, queues the move for its next idle boundary (never kills a healthy turn).
   * If the thread is idle, executes the in-place move immediately.
   */
  async checkProactiveQuota(threadId: string): Promise<MigrationOutcome> {
    return this.withThreadLock(threadId, async () => {
      const thread = await this.deps.getThread(threadId);
      if (!thread || thread.archived || !thread.providerId) {
        return { action: "none", reason: "thread_unavailable" };
      }
      if (this.deps.shouldSkipThread?.(thread)) {
        return { action: "skipped", reason: "internal_thread" };
      }
      const state = this.resolveTrackedState(threadId);
      if (!state) {
        return { action: "skipped", reason: "untracked" };
      }
      if (state.pinned) {
        return { action: "skipped", reason: "pinned" };
      }
      if (this.isProactiveCooldownActive(state)) {
        return { action: "skipped", reason: "cooldown" };
      }
      if (state.pendingMove?.trigger === "self_swap" || state.pendingMove?.trigger === "role_shift") {
        return { action: "skipped", reason: "pending_role_shift", trigger: "quota_proactive" };
      }

      const check = await this.evaluateProactiveCandidate(thread, state);
      if (!check.ok) {
        return { action: "none", reason: check.reason };
      }

      if (RUNNING_STATUSES.has(thread.status)) {
        const pending: PendingMigration = {
          trigger: "quota_proactive",
          role: state.role,
          targetProviderId: check.candidate.providerId,
          targetModel: check.candidate.model,
          reason: `quota_${check.currentUsagePercent}`,
          queuedAt: this.now(),
        };
        this.deps.store.setPendingMigration(threadId, pending);
        this.deps.changed?.();
        return {
          action: "queued",
          reason: "deferred_until_idle",
          trigger: "quota_proactive",
          from: { providerId: thread.providerId, model: thread.model },
          to: {
            providerId: check.candidate.providerId,
            model: check.candidate.model,
            label: check.candidate.label,
            family: check.candidate.family,
          },
        };
      }

      return this.executeProactiveMove(thread, state, check.candidate, check.currentUsagePercent);
    });
  }

  /**
   * Phase 3: Mid-thread role/capability shift (and agent self-swap).
   * - Refuses pinned/untracked threads.
   * - For `self_swap`: enforces max 1 self-swap per user turn + 5-minute anti-flapping cooldown.
   * - Strictly preserves `permissionMode: "auto"` (never widens to `full`).
   * - Prefers a healthy same-provider model switch (`threads.update`) with zero handoff overhead;
   *   falls back to in-place `move-provider` (preserving full history) when crossing providers.
   * - Defers cleanly to the turn boundary if the thread is currently running.
   */
  async shiftThreadRole(input: ShiftThreadRoleInput): Promise<MigrationOutcome> {
    const trigger: RoleShiftTrigger = input.trigger ?? "role_shift";
    return this.withThreadLock(input.threadId, async () => {
      const thread = await this.deps.getThread(input.threadId);
      if (!thread || thread.archived || !thread.providerId) {
        return { action: "none", reason: "thread_unavailable", trigger };
      }
      if (this.deps.shouldSkipThread?.(thread)) {
        return { action: "skipped", reason: "internal_thread", trigger };
      }

      const state = this.resolveTrackedState(input.threadId);
      if (!state || state.pinned) {
        this.deps.store.appendLog({
          caller: `migration:${trigger}`,
          role: input.targetRole,
          providerId: thread.providerId,
          model: thread.model,
          family: inferFamily(thread.providerId, thread.model ?? ""),
          reason: `${trigger}_pinned_refused`,
          detail: { threadId: thread.id, trigger, targetRole: input.targetRole, reason: input.reason },
        });
        this.deps.changed?.();
        return { action: "skipped", reason: "pinned", trigger };
      }

      let turnKey = input.turnKey ?? null;
      if (trigger === "self_swap") {
        if (!turnKey) {
          const inspection = await this.deps.inspectLatestTurn(thread.id).catch(() => null);
          turnKey =
            inspection?.turnStartSeq != null
              ? `turn:${inspection.turnStartSeq}`
              : inspection?.turnKey ?? normalizeTurnKey(inspection?.userText, inspection?.lastEventSeq);
        }
        if (state.selfSwapTurnKey === turnKey || state.pendingMove?.trigger === "self_swap") {
          this.deps.store.appendLog({
            caller: "migration:self_swap",
            role: input.targetRole,
            providerId: thread.providerId,
            model: thread.model,
            family: inferFamily(thread.providerId, thread.model ?? ""),
            reason: "self_swap_turn_cap",
            detail: { threadId: thread.id, trigger, targetRole: input.targetRole, turnKey, reason: input.reason },
          });
          this.deps.changed?.();
          return { action: "capped", reason: "self_swap_turn_cap", trigger: "self_swap" };
        }
        if (this.isSelfSwapCooldownActive(state)) {
          this.deps.store.appendLog({
            caller: "migration:self_swap",
            role: input.targetRole,
            providerId: thread.providerId,
            model: thread.model,
            family: inferFamily(thread.providerId, thread.model ?? ""),
            reason: "self_swap_cooldown",
            detail: { threadId: thread.id, trigger, targetRole: input.targetRole, reason: input.reason },
          });
          this.deps.changed?.();
          return { action: "skipped", reason: "cooldown", trigger: "self_swap" };
        }
      }

      return this.executeRoleShift(thread, state, {
        ...input,
        trigger,
        turnKey,
      });
    });
  }

  private async resolveRoleShiftCandidate(
    thread: MigrationThreadSnapshot,
    input: { targetRole: RouterRole; trigger: RoleShiftTrigger; requires?: RouterRequirements; excludeFamily?: ModelFamily },
  ): Promise<{
    candidate: { providerId: string; model: string; label: string; family: ModelFamily; usagePercent: number | null };
    mode: "same_provider" | "move_provider";
  } | null> {
    const fromProviderId = thread.providerId!;
    const effectiveRequires = this.requirementsFor(thread, input.requires);
    const caller = `migration:${input.trigger}`;
    const currentFamily = inferFamily(fromProviderId, thread.model ?? "");
    const effectiveExcludeFamily: ModelFamily | undefined =
      input.excludeFamily ??
      (input.targetRole === "second-opinion" && currentFamily !== "other" ? currentFamily : undefined);

    // 1. Same-provider switch first: prefer a *different* healthy model on the current provider
    //    (unless caller explicitly restricted allowedProviders to exclude it).
    //    If the same provider only resolves to the currently running model (e.g. a shared fallback
    //    across primary/design/second-opinion), fall through to cross-provider resolution so
    //    specialty role shifts actually move to the role's preferred provider.
    const allowedAllowsCurrent =
      !effectiveRequires?.allowedProviders?.length ||
      effectiveRequires.allowedProviders.includes(fromProviderId);

    if (allowedAllowsCurrent && this.deps.updateThreadModel) {
      const sameProvider = await this.deps.router.resolve({
        role: input.targetRole,
        caller,
        excludeFamily: effectiveExcludeFamily,
        requires: { ...effectiveRequires, allowedProviders: [fromProviderId] },
        dryRun: true,
      });
      if (
        sameProvider.ok &&
        sameProvider.candidate &&
        sameProvider.candidate.model !== thread.model &&
        (sameProvider.candidate.usagePercent === null || sameProvider.candidate.usagePercent < NEW_ASSIGNMENT_HIGH_USAGE_PERCENT)
      ) {
        return { candidate: sameProvider.candidate, mode: "same_provider" };
      }
    }

    // 2. Cross-provider resolution (falls back to same-provider update if winner is still on fromProviderId).
    const crossProvider = await this.deps.router.resolve({
      role: input.targetRole,
      caller,
      excludeFamily: effectiveExcludeFamily,
      requires: effectiveRequires,
      dryRun: true,
    });
    if (!crossProvider.ok || !crossProvider.candidate) return null;
    const mode: "same_provider" | "move_provider" =
      crossProvider.candidate.providerId === fromProviderId && this.deps.updateThreadModel
        ? "same_provider"
        : "move_provider";
    return { candidate: crossProvider.candidate, mode };
  }

  private async executeRoleShift(
    thread: MigrationThreadSnapshot,
    _state: ThreadRouterState,
    input: {
      targetRole: RouterRole;
      reason: string;
      requires?: RouterRequirements;
      trigger: RoleShiftTrigger;
      excludeFamily?: ModelFamily;
      turnKey: string | null;
    },
    options: { skipRunningCheck?: boolean } = {},
  ): Promise<MigrationOutcome> {
    const fromProviderId = thread.providerId!;
    const trigger = input.trigger;
    const pick = await this.resolveRoleShiftCandidate(thread, input);

    if (!pick) {
      this.deps.store.appendLog({
        caller: `migration:${trigger}`,
        role: input.targetRole,
        providerId: null,
        model: null,
        family: null,
        reason: `${trigger}_no_candidate`,
        detail: {
          threadId: thread.id,
          trigger,
          from: { providerId: fromProviderId, model: thread.model },
          targetRole: input.targetRole,
          reason: input.reason,
        },
      });
      this.deps.changed?.();
      return { action: "none", reason: "no_eligible_candidate", trigger };
    }

    const { candidate, mode } = pick;
    if (candidate.providerId === fromProviderId && candidate.model === thread.model) {
      this.deps.store.setThreadRole(thread.id, input.targetRole);
      this.deps.changed?.();
      return {
        action: "none",
        reason: "already_on_target_model",
        trigger,
        mode: "same_provider",
        from: { providerId: fromProviderId, model: thread.model },
        to: { providerId: candidate.providerId, model: candidate.model, label: candidate.label, family: candidate.family },
      };
    }

    const notice = formatMigrationNotice({
      trigger,
      toLabel: candidate.label,
      fromProviderId,
      targetRole: input.targetRole,
      mode,
      shiftReason: input.reason,
    });

    if (!options.skipRunningCheck && RUNNING_STATUSES.has(thread.status)) {
      if (trigger === "self_swap" && input.turnKey) {
        this.deps.store.markSelfSwapTurn(thread.id, input.turnKey);
      }
      this.deps.store.setPendingMigration(thread.id, {
        trigger,
        role: input.targetRole,
        targetProviderId: candidate.providerId,
        targetModel: candidate.model,
        excludeFamily: input.excludeFamily ?? null,
        requires: input.requires ?? null,
        swapTurnKey: input.turnKey ?? null,
        reason: input.reason,
        queuedAt: this.now(),
      });
      this.deps.changed?.();
      return {
        action: "queued",
        reason: "deferred_until_idle",
        trigger,
        mode,
        from: { providerId: fromProviderId, model: thread.model },
        to: { providerId: candidate.providerId, model: candidate.model, label: candidate.label, family: candidate.family },
        notice,
      };
    }

    if (mode === "same_provider" && this.deps.updateThreadModel) {
      const updated = await this.deps.updateThreadModel({
        threadId: thread.id,
        model: candidate.model,
      });
      if (!updated.ok) {
        this.deps.store.appendLog({
          caller: `migration:${trigger}`,
          role: input.targetRole,
          providerId: candidate.providerId,
          model: candidate.model,
          family: candidate.family,
          reason: `${trigger}_update_failed`,
          detail: {
            threadId: thread.id,
            mode,
            from: { providerId: fromProviderId, model: thread.model },
            error: updated.detail ?? updated.reason ?? "update_failed",
          },
        });
        this.deps.changed?.();
        return { action: "failed", reason: updated.reason ?? "update_failed", trigger, mode };
      }

      this.deps.store.setThreadRole(thread.id, input.targetRole);
      if (trigger === "self_swap") {
        this.deps.store.recordSelfSwap(thread.id, input.turnKey ?? "turn:self_swap");
      }
      this.deps.store.appendLog({
        caller: `migration:${trigger}`,
        role: input.targetRole,
        providerId: candidate.providerId,
        model: candidate.model,
        family: candidate.family,
        reason: trigger,
        detail: {
          threadId: thread.id,
          trigger,
          mode,
          from: { providerId: fromProviderId, model: thread.model },
          to: { providerId: candidate.providerId, model: candidate.model },
          shiftReason: input.reason,
          notice,
        },
      });
      this.deps.changed?.();
      await this.deps.postNotice({ threadId: thread.id, notice, reason: trigger });

      return {
        action: "migrated",
        reason: trigger,
        trigger,
        mode,
        from: { providerId: fromProviderId, model: thread.model },
        to: { providerId: candidate.providerId, model: candidate.model, label: candidate.label, family: candidate.family },
        notice,
        replayed: false,
      };
    }

    const moved = await this.deps.moveThreadInPlace({
      threadId: thread.id,
      toProviderId: candidate.providerId,
      toModel: candidate.model,
      permissionMode: thread.permissionMode,
    });

    if (moved.status === "deferred") {
      if (trigger === "self_swap" && input.turnKey) {
        this.deps.store.markSelfSwapTurn(thread.id, input.turnKey);
      }
      this.deps.store.setPendingMigration(thread.id, {
        trigger,
        role: input.targetRole,
        targetProviderId: candidate.providerId,
        targetModel: candidate.model,
        excludeFamily: input.excludeFamily ?? null,
        requires: input.requires ?? null,
        swapTurnKey: input.turnKey ?? null,
        reason: input.reason,
        queuedAt: this.now(),
      });
      this.deps.changed?.();
      return { action: "queued", reason: moved.reason ?? "busy", trigger, mode: "move_provider", notice };
    }

    if (!moved.ok) {
      this.deps.store.appendLog({
        caller: `migration:${trigger}`,
        role: input.targetRole,
        providerId: candidate.providerId,
        model: candidate.model,
        family: candidate.family,
        reason: `${trigger}_move_failed`,
        detail: {
          threadId: thread.id,
          mode: "move_provider",
          from: { providerId: fromProviderId, model: thread.model },
          error: moved.detail ?? moved.reason ?? "move_failed",
        },
      });
      this.deps.changed?.();
      return { action: "failed", reason: moved.reason ?? "move_failed", trigger, mode: "move_provider" };
    }

    this.deps.store.setThreadRole(thread.id, input.targetRole);
    if (trigger === "self_swap") {
      this.deps.store.recordSelfSwap(thread.id, input.turnKey ?? "turn:self_swap");
    }
    this.deps.store.appendLog({
      caller: `migration:${trigger}`,
      role: input.targetRole,
      providerId: candidate.providerId,
      model: candidate.model,
      family: candidate.family,
      reason: trigger,
      detail: {
        threadId: thread.id,
        trigger,
        mode: "move_provider",
        from: { providerId: fromProviderId, model: thread.model },
        to: { providerId: candidate.providerId, model: candidate.model },
        shiftReason: input.reason,
        notice,
        transcriptPath: moved.transcriptPath ?? null,
      },
    });
    this.deps.changed?.();
    await this.deps.postNotice({ threadId: thread.id, notice, reason: trigger });

    return {
      action: "migrated",
      reason: trigger,
      trigger,
      mode: "move_provider",
      from: { providerId: fromProviderId, model: thread.model },
      to: { providerId: candidate.providerId, model: candidate.model, label: candidate.label, family: candidate.family },
      notice,
      replayed: false,
    };
  }

  private async handleQuota429(
    thread: MigrationThreadSnapshot,
    state: ThreadRouterState,
    inspection: TurnInspection | null,
    errorText: string,
    options: { skipRecordOverload?: boolean } = {},
  ): Promise<MigrationOutcome> {
    const fromProviderId = thread.providerId!;
    const fromModel = thread.model ?? "";
    // Record overload cooldown on the failing (providerId, model) pair (or provider-wide when model is null)
    // so future resolutions steer away from the rate-limited endpoint.
    if (!options.skipRecordOverload) {
      this.deps.router.recordOverload(fromProviderId, thread.model, errorText);
    }

    const requires = this.requirementsFor(thread);
    const resolved = await this.deps.router.resolve({
      role: state.role,
      caller: "migration:quota_429",
      requires,
      dryRun: true,
    });

    if (
      !resolved.ok ||
      !resolved.candidate ||
      (resolved.candidate.providerId === fromProviderId && resolved.candidate.model === thread.model)
    ) {
      this.deps.store.appendLog({
        caller: "migration:quota_429",
        role: state.role,
        providerId: null,
        model: null,
        family: null,
        reason: "quota_429_no_candidate",
        detail: { threadId: thread.id, from: { providerId: fromProviderId, model: thread.model }, error: errorText },
      });
      this.deps.changed?.();
      return { action: "none", reason: "no_eligible_candidate", trigger: "quota_429" };
    }

    const candidate = resolved.candidate;
    const usage = await this.deps.router.candidateUsage(fromProviderId, fromModel).catch(() => null);
    const notice = formatMigrationNotice({
      trigger: "quota_429",
      toLabel: candidate.label,
      fromProviderId,
      usagePercent: usage?.usagePercent ?? null,
    });

    const canReplay = inspection?.replayable !== false && Boolean(inspection?.userText || inspection?.userInput?.length);
    if (RUNNING_STATUSES.has(thread.status)) {
      this.deps.store.setPendingMigration(thread.id, {
        trigger: "quota_429",
        role: state.role,
        targetProviderId: candidate.providerId,
        targetModel: candidate.model,
        replayText: canReplay ? (inspection?.userText ?? null) : null,
        replayInput: canReplay ? (inspection?.userInput ?? null) : null,
        replayTurnKey: inspection?.turnKey ?? null,
        reason: errorText,
        queuedAt: this.now(),
      });
      this.deps.changed?.();
      return {
        action: "queued",
        reason: "deferred_until_idle",
        trigger: "quota_429",
        from: { providerId: fromProviderId, model: thread.model },
        to: { providerId: candidate.providerId, model: candidate.model, label: candidate.label, family: candidate.family },
        notice,
      };
    }

    const moved = await this.deps.moveThreadInPlace({
      threadId: thread.id,
      toProviderId: candidate.providerId,
      toModel: candidate.model,
      permissionMode: thread.permissionMode,
    });

    if (moved.status === "deferred") {
      this.deps.store.setPendingMigration(thread.id, {
        trigger: "quota_429",
        role: state.role,
        targetProviderId: candidate.providerId,
        targetModel: candidate.model,
        replayText: canReplay ? (inspection?.userText ?? null) : null,
        replayInput: canReplay ? (inspection?.userInput ?? null) : null,
        replayTurnKey: inspection?.turnKey ?? null,
        reason: errorText,
        queuedAt: this.now(),
      });
      this.deps.changed?.();
      return { action: "queued", reason: moved.reason ?? "busy", trigger: "quota_429", notice };
    }

    if (!moved.ok) {
      this.deps.store.appendLog({
        caller: "migration:quota_429",
        role: state.role,
        providerId: candidate.providerId,
        model: candidate.model,
        family: candidate.family,
        reason: "quota_429_move_failed",
        detail: {
          threadId: thread.id,
          from: { providerId: fromProviderId, model: thread.model },
          error: moved.detail ?? moved.reason ?? "move_failed",
        },
      });
      this.deps.changed?.();
      return { action: "failed", reason: moved.reason ?? "move_failed", trigger: "quota_429" };
    }

    this.deps.store.recordQuotaMigration(thread.id);
    this.deps.store.appendLog({
      caller: "migration:quota_429",
      role: state.role,
      providerId: candidate.providerId,
      model: candidate.model,
      family: candidate.family,
      reason: "quota_429",
      detail: {
        threadId: thread.id,
        trigger: "quota_429",
        from: { providerId: fromProviderId, model: thread.model },
        to: { providerId: candidate.providerId, model: candidate.model },
        notice,
        transcriptPath: moved.transcriptPath ?? null,
      },
    });
    this.deps.changed?.();

    let replayed = false;
    if (canReplay) {
      await this.deps.replayTurn({
        threadId: thread.id,
        userText: inspection?.userText ?? "",
        userInput: inspection?.userInput ?? null,
        notice,
        reason: "quota_429",
      });
      replayed = true;
    } else {
      await this.deps.postNotice({ threadId: thread.id, notice, reason: "quota_429" });
    }

    return {
      action: "migrated",
      reason: "quota_429",
      trigger: "quota_429",
      from: { providerId: fromProviderId, model: thread.model },
      to: { providerId: candidate.providerId, model: candidate.model, label: candidate.label, family: candidate.family },
      notice,
      replayed,
    };
  }

  private async handleRefusal(
    thread: MigrationThreadSnapshot,
    state: ThreadRouterState,
    inspection: TurnInspection | null,
    refusal: RefusalMatch,
  ): Promise<MigrationOutcome> {
    const fromProviderId = thread.providerId!;
    const fromModel = thread.model ?? "";
    const turnKey = inspection?.turnKey ?? normalizeTurnKey(inspection?.userText, inspection?.lastEventSeq);
    const sameTurn = state.refusalTurnKey === turnKey;
    const currentRotations = sameTurn ? state.refusalRotations : 0;

    if (currentRotations >= MAX_REFUSAL_ROTATIONS_PER_TURN) {
      this.deps.store.appendLog({
        caller: "migration:refusal",
        role: state.role,
        providerId: fromProviderId,
        model: thread.model,
        family: inferFamily(fromProviderId, fromModel),
        reason: "refusal_rotation_cap",
        detail: {
          threadId: thread.id,
          trigger: "refusal",
          kind: refusal.kind,
          signal: refusal.signal,
          rotations: currentRotations,
          turnKey,
        },
      });
      this.deps.changed?.();
      return {
        action: "capped",
        reason: "refusal_rotation_cap",
        trigger: "refusal",
        rotations: currentRotations,
      };
    }

    const currentFamily = inferFamily(fromProviderId, fromModel);
    const triedFamilies = sameTurn ? [...new Set([...state.refusalTriedFamilies, currentFamily])] : [currentFamily];
    const requires = this.requirementsFor(thread);

    const resolved = await this.deps.router.resolve({
      role: state.role,
      caller: "migration:refusal",
      excludeFamily: currentFamily,
      excludeFamilies: triedFamilies,
      strictExcludeFamily: true,
      requires,
      dryRun: true,
    });

    if (!resolved.ok || !resolved.candidate) {
      this.deps.store.appendLog({
        caller: "migration:refusal",
        role: state.role,
        providerId: null,
        model: null,
        family: null,
        reason: "refusal_no_candidate",
        detail: {
          threadId: thread.id,
          trigger: "refusal",
          kind: refusal.kind,
          signal: refusal.signal,
          excludedFamilies: triedFamilies,
        },
      });
      this.deps.changed?.();
      return { action: "none", reason: "no_eligible_candidate", trigger: "refusal", rotations: currentRotations };
    }

    const candidate = resolved.candidate;
    const notice = formatMigrationNotice({
      trigger: "refusal",
      toLabel: candidate.label,
      fromProviderId,
    });
    const canReplay = inspection?.replayable !== false && Boolean(inspection?.userText || inspection?.userInput?.length);

    const moved = await this.deps.moveThreadInPlace({
      threadId: thread.id,
      toProviderId: candidate.providerId,
      toModel: candidate.model,
      permissionMode: thread.permissionMode,
    });

    if (moved.status === "deferred") {
      this.deps.store.setPendingMigration(thread.id, {
        trigger: "refusal",
        role: state.role,
        targetProviderId: candidate.providerId,
        targetModel: candidate.model,
        excludeFamily: currentFamily,
        replayText: canReplay ? (inspection?.userText ?? null) : null,
        replayInput: canReplay ? (inspection?.userInput ?? null) : null,
        replayTurnKey: turnKey,
        reason: refusal.kind,
        queuedAt: this.now(),
      });
      this.deps.changed?.();
      return { action: "queued", reason: moved.reason ?? "busy", trigger: "refusal", notice, rotations: currentRotations };
    }

    if (!moved.ok) {
      this.deps.store.appendLog({
        caller: "migration:refusal",
        role: state.role,
        providerId: candidate.providerId,
        model: candidate.model,
        family: candidate.family,
        reason: "refusal_move_failed",
        detail: {
          threadId: thread.id,
          from: { providerId: fromProviderId, model: thread.model },
          error: moved.detail ?? moved.reason ?? "move_failed",
        },
      });
      this.deps.changed?.();
      return { action: "failed", reason: moved.reason ?? "move_failed", trigger: "refusal", rotations: currentRotations };
    }

    const updated = this.deps.store.recordRefusalRotation(thread.id, turnKey, currentFamily);
    this.deps.store.appendLog({
      caller: "migration:refusal",
      role: state.role,
      providerId: candidate.providerId,
      model: candidate.model,
      family: candidate.family,
      reason: refusal.kind,
      detail: {
        threadId: thread.id,
        trigger: "refusal",
        kind: refusal.kind,
        signal: refusal.signal,
        from: { providerId: fromProviderId, model: thread.model, family: currentFamily },
        to: { providerId: candidate.providerId, model: candidate.model, family: candidate.family },
        rotation: updated.refusalRotations,
        notice,
        transcriptPath: moved.transcriptPath ?? null,
      },
    });
    this.deps.changed?.();

    let replayed = false;
    if (canReplay) {
      await this.deps.replayTurn({
        threadId: thread.id,
        userText: inspection?.userText ?? "",
        userInput: inspection?.userInput ?? null,
        notice,
        reason: "refusal",
      });
      replayed = true;
    } else {
      await this.deps.postNotice({ threadId: thread.id, notice, reason: "refusal" });
    }

    return {
      action: "migrated",
      reason: refusal.kind,
      trigger: "refusal",
      from: { providerId: fromProviderId, model: thread.model },
      to: { providerId: candidate.providerId, model: candidate.model, label: candidate.label, family: candidate.family },
      notice,
      replayed,
      rotations: updated.refusalRotations,
    };
  }

  private async evaluateProactiveCandidate(
    thread: MigrationThreadSnapshot,
    state: ThreadRouterState,
  ): Promise<
    | {
        ok: true;
        currentUsagePercent: number;
        candidate: { providerId: string; model: string; label: string; family: ModelFamily; usagePercent: number | null };
      }
    | { ok: false; reason: string }
  > {
    const fromProviderId = thread.providerId!;
    const fromModel = thread.model ?? "";
    const current = await this.deps.router.candidateUsage(fromProviderId, fromModel).catch(() => null);
    if (!current || current.usagePercent === null || current.usagePercent < PROACTIVE_QUOTA_THRESHOLD_PERCENT) {
      return { ok: false, reason: "below_threshold" };
    }

    const requires = this.requirementsFor(thread);
    const resolved = await this.deps.router.resolve({
      role: state.role,
      caller: "migration:quota_proactive",
      requires,
      dryRun: true,
    });
    if (!resolved.ok || !resolved.candidate) {
      return { ok: false, reason: "no_eligible_candidate" };
    }
    const candidate = resolved.candidate;
    if (candidate.usagePercent !== null && candidate.usagePercent >= PROACTIVE_TARGET_HEADROOM_PERCENT) {
      return { ok: false, reason: "no_headroom_candidate" };
    }
    if (candidate.providerId === fromProviderId && candidate.model === thread.model) {
      return { ok: false, reason: "already_best_candidate" };
    }
    return { ok: true, currentUsagePercent: current.usagePercent, candidate };
  }

  private async checkProactiveQuotaAtIdle(
    thread: MigrationThreadSnapshot,
    state: ThreadRouterState,
  ): Promise<MigrationOutcome> {
    if (this.isProactiveCooldownActive(state)) {
      return { action: "skipped", reason: "cooldown", trigger: "quota_proactive" };
    }
    const check = await this.evaluateProactiveCandidate(thread, state);
    if (!check.ok) {
      return { action: "none", reason: check.reason };
    }
    return this.executeProactiveMove(thread, state, check.candidate, check.currentUsagePercent);
  }

  private async executeProactiveMove(
    thread: MigrationThreadSnapshot,
    state: ThreadRouterState,
    candidate: { providerId: string; model: string; label: string; family: ModelFamily; usagePercent: number | null },
    currentUsagePercent: number,
  ): Promise<MigrationOutcome> {
    const fromProviderId = thread.providerId!;
    const notice = formatMigrationNotice({
      trigger: "quota_proactive",
      toLabel: candidate.label,
      fromProviderId,
      usagePercent: currentUsagePercent,
    });

    const moved = await this.deps.moveThreadInPlace({
      threadId: thread.id,
      toProviderId: candidate.providerId,
      toModel: candidate.model,
      permissionMode: thread.permissionMode,
    });

    if (!moved.ok) {
      this.deps.store.appendLog({
        caller: "migration:quota_proactive",
        role: state.role,
        providerId: candidate.providerId,
        model: candidate.model,
        family: candidate.family,
        reason: "quota_proactive_move_failed",
        detail: {
          threadId: thread.id,
          from: { providerId: fromProviderId, model: thread.model },
          usagePercent: currentUsagePercent,
          error: moved.detail ?? moved.reason ?? "move_failed",
        },
      });
      this.deps.changed?.();
      return { action: "failed", reason: moved.reason ?? "move_failed", trigger: "quota_proactive" };
    }

    this.deps.store.recordQuotaMigration(thread.id);
    this.deps.store.appendLog({
      caller: "migration:quota_proactive",
      role: state.role,
      providerId: candidate.providerId,
      model: candidate.model,
      family: candidate.family,
      reason: "quota_proactive",
      detail: {
        threadId: thread.id,
        trigger: "quota_proactive",
        from: { providerId: fromProviderId, model: thread.model },
        to: { providerId: candidate.providerId, model: candidate.model },
        usagePercent: currentUsagePercent,
        notice,
        transcriptPath: moved.transcriptPath ?? null,
      },
    });
    this.deps.changed?.();

    await this.deps.postNotice({ threadId: thread.id, notice, reason: "quota_proactive" });

    return {
      action: "migrated",
      reason: "quota_proactive",
      trigger: "quota_proactive",
      from: { providerId: fromProviderId, model: thread.model },
      to: { providerId: candidate.providerId, model: candidate.model, label: candidate.label, family: candidate.family },
      notice,
      replayed: false,
    };
  }

  private async executePendingMigration(
    thread: MigrationThreadSnapshot,
    state: ThreadRouterState,
    pending: PendingMigration,
  ): Promise<MigrationOutcome> {
    if (pending.trigger === "quota_proactive") {
      if (this.isProactiveCooldownActive(state)) {
        return { action: "skipped", reason: "cooldown", trigger: "quota_proactive" };
      }
      const check = await this.evaluateProactiveCandidate(thread, state);
      if (!check.ok) return { action: "none", reason: check.reason };
      return this.executeProactiveMove(thread, state, check.candidate, check.currentUsagePercent);
    }

    if (pending.trigger === "quota_429") {
      const hasReplay = Boolean(pending.replayText || pending.replayInput?.length);
      const inspection: TurnInspection | null = hasReplay
        ? {
            turnKey: pending.replayTurnKey ?? normalizeTurnKey(pending.replayText),
            userText: pending.replayText ?? null,
            userInput: pending.replayInput ?? null,
            replayable: true,
            assistantText: null,
            toolCallCount: 0,
          }
        : {
            turnKey: pending.replayTurnKey ?? "turn:queued",
            userText: null,
            userInput: null,
            replayable: false,
            assistantText: null,
            toolCallCount: 0,
          };
      return this.handleQuota429(thread, state, inspection, pending.reason, { skipRecordOverload: true });
    }

    if (pending.trigger === "refusal") {
      const hasReplay = Boolean(pending.replayText || pending.replayInput?.length);
      const inspection: TurnInspection = {
        turnKey: pending.replayTurnKey ?? normalizeTurnKey(pending.replayText),
        userText: pending.replayText ?? null,
        userInput: pending.replayInput ?? null,
        replayable: hasReplay,
        assistantText: null,
        toolCallCount: 0,
      };
      const kind = pending.reason === "hard_refusal" ? "hard_refusal" : "soft_refusal";
      return this.handleRefusal(thread, state, inspection, { kind, signal: "deferred_refusal" });
    }

    if (pending.trigger === "role_shift" || pending.trigger === "self_swap") {
      return this.executeRoleShift(
        thread,
        state,
        {
          targetRole: pending.role,
          reason: pending.reason,
          requires: pending.requires ?? undefined,
          trigger: pending.trigger,
          excludeFamily: pending.excludeFamily ?? undefined,
          turnKey: pending.swapTurnKey ?? null,
        },
        { skipRunningCheck: true },
      );
    }

    return { action: "none", reason: "unsupported_pending_trigger" };
  }
}
