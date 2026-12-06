// Capability & Usage Model Router service.
// Merges live BB provider catalog data, AccountsService / provider-usage.v1
// telemetry, in-memory overload cooldowns, and SQLite user overrides.
import type { AccountsStatus, AccountView, QuotaWindow } from "../accounts/contract";
import { providerFamily } from "../auth/detect";
import { isLocalModel } from "../context-lean";
import { isAcpAgent } from "../provider-family";
import type {
  CandidateState,
  CandidateStatusView,
  ResolvedCandidate,
  RoleStatusView,
  RouterRequirements,
  RouterResolveInput,
  RouterResolveOutput,
  RouterStatusOutput,
  SkippedCandidate,
  ThreadRouterStateView,
} from "./contract";
import { CooldownTracker } from "./cooldown";
import { classifyTurn1Role, type FastModelClassifier, type Turn1Classification } from "./classify";
import {
  BUILTIN_CANDIDATES,
  candidateKey,
  DEFAULT_ROLE_ROSTER,
  inferFamily,
  parseCandidateKey,
  PERMISSION_MODES,
  ROLE_LABELS,
  ROUTER_ROLES,
  type CandidateCapabilities,
  type ModelFamily,
  type PermissionMode,
  type RouterRole,
} from "./shared";
import type { RouterStore, RoutingLogEntry, ThreadRouterState } from "./store";

export const NEW_ASSIGNMENT_HIGH_USAGE_PERCENT = 80;

function toThreadStateView(state: ThreadRouterState): ThreadRouterStateView {
  return {
    threadId: state.threadId,
    role: state.role,
    pinned: state.pinned,
    lastQuotaMigrationAt: state.lastQuotaMigrationAt,
    refusalTurnKey: state.refusalTurnKey,
    refusalRotations: state.refusalRotations,
    updatedAt: state.updatedAt,
  };
}

export interface LiveProviderModel {
  model: string;
  displayName?: string | null;
}

export interface LiveProviderInfo {
  id: string;
  displayName?: string | null;
  available?: boolean;
  capabilities?: {
    permissionModes?: readonly string[];
    supportsFork?: boolean;
    fork?: boolean;
    vision?: boolean;
    web?: boolean;
    tools?: boolean;
  };
  models: readonly LiveProviderModel[];
}

export interface ModelRouterDeps {
  store: RouterStore;
  cooldowns?: CooldownTracker;
  providers(refresh?: boolean): Promise<readonly LiveProviderInfo[]>;
  accounts(refresh?: boolean): Promise<AccountsStatus>;
  checkLocalReachable?(providerId: string): Promise<boolean>;
  /** Optional pluggable fast-model Turn-1 classifier (raced against a 1500 ms default timeout). */
  classifyTurn1?: FastModelClassifier | null;
  changed?(): void;
  now?(): number;
}

interface EvaluatedCandidate {
  view: CandidateStatusView;
  priority: number;
}

function validPermissionModes(raw: readonly string[] | undefined, providerId: string): PermissionMode[] {
  if (Array.isArray(raw) && raw.length > 0) {
    const out: PermissionMode[] = [];
    for (const mode of raw) {
      if ((PERMISSION_MODES as readonly string[]).includes(mode) && !out.includes(mode as PermissionMode)) {
        out.push(mode as PermissionMode);
      }
    }
    return out;
  }
  // Never assume "auto" when a provider does not advertise it.
  if (isAcpAgent(providerId)) return ["accept-edits"];
  return [];
}

function usageRank(percent: number | null): [number, number] {
  if (percent === null) return [1, 0];
  if (percent < NEW_ASSIGNMENT_HIGH_USAGE_PERCENT) return [0, percent];
  return [2, percent];
}

function isBetterAccountUsage(candidate: number | null, current: number | null): boolean {
  const [cb, cv] = usageRank(candidate);
  const [kb, kv] = usageRank(current);
  return cb < kb || (cb === kb && cv < kv);
}

function modelMatchesWindow(model: string, windowId: string): boolean {
  const m = model.toLowerCase();
  const w = windowId.toLowerCase();
  if (w === "other") return false;
  return m.includes(w);
}

function accountUsageForModel(account: AccountView, model: string): { exhausted: boolean; percent: number | null; resetAt: number | null } {
  const relevant: QuotaWindow[] = [...account.windows];
  for (const mw of account.models) {
    if (modelMatchesWindow(model, mw.id)) relevant.push(mw);
  }
  let maxPercent: number | null = null;
  let resetAt: number | null = null;
  let exhausted = false;
  for (const w of relevant) {
    if (w.rejected || (w.percent !== null && w.percent >= 100)) {
      exhausted = true;
      maxPercent = 100;
      if (w.resetAt !== null && (resetAt === null || w.resetAt < resetAt)) resetAt = w.resetAt;
      continue;
    }
    if (w.percent !== null) {
      if (maxPercent === null || w.percent > maxPercent) {
        maxPercent = w.percent;
        resetAt = w.resetAt;
      }
    }
  }
  return { exhausted, percent: maxPercent, resetAt };
}

function matchLiveProvider(
  key: string,
  liveProviders: readonly LiveProviderInfo[],
): { provider: LiveProviderInfo; model: LiveProviderModel } | null {
  const builtin = BUILTIN_CANDIDATES[key];
  const parsed = parseCandidateKey(key);
  if (!parsed) return null;
  const providerIds = builtin
    ? [builtin.providerId, ...(builtin.providerAliases ?? [])]
    : [parsed.providerId];
  for (const pid of providerIds) {
    const provider = liveProviders.find((p) => p.id === pid);
    if (!provider) continue;
    const exact = provider.models.find((m) => m.model === parsed.model);
    if (exact) return { provider, model: exact };
    const suffixed = provider.models.find((m) => m.model.endsWith(`/${parsed.model}`));
    if (suffixed) return { provider, model: suffixed };
  }
  return null;
}

function capabilitiesFor(key: string, liveProvider: LiveProviderInfo | null): CandidateCapabilities {
  const builtin = BUILTIN_CANDIDATES[key];
  const parsed = parseCandidateKey(key);
  const base = builtin?.capabilities ?? {
    fork: false,
    vision: false,
    web: false,
    tools: true,
    local: parsed ? isLocalModel(parsed.model) : false,
  };
  const liveCaps = liveProvider?.capabilities;
  const fork = typeof liveCaps?.supportsFork === "boolean"
    ? liveCaps.supportsFork
    : typeof liveCaps?.fork === "boolean"
      ? liveCaps.fork
      : base.fork;
  return {
    permissionModes: liveProvider ? validPermissionModes(liveCaps?.permissionModes, liveProvider.id) : [],
    fork,
    vision: typeof liveCaps?.vision === "boolean" ? liveCaps.vision : base.vision,
    web: typeof liveCaps?.web === "boolean" ? liveCaps.web : base.web,
    tools: typeof liveCaps?.tools === "boolean" ? liveCaps.tools : base.tools,
    local: base.local,
  };
}

function requirementFailure(view: CandidateStatusView, requires: RouterRequirements | undefined): string | null {
  if (!requires) return null;
  if (requires.allowedProviders?.length) {
    const allowed = new Set(requires.allowedProviders);
    const liveOk = view.liveProviderId !== null && allowed.has(view.liveProviderId);
    const canonOk = allowed.has(view.providerId);
    if (!liveOk && !canonOk) return "provider_not_allowed";
  }
  if (requires.permissionMode) {
    const modes = view.capabilities.permissionModes;
    if (requires.permissionMode === "auto") {
      // Hard rule: requiring "auto" NEVER falls back to "full" or "accept-edits".
      if (!modes.includes("auto")) return "missing_permission_mode:auto";
    } else if (requires.permissionMode === "accept-edits") {
      if (!modes.includes("accept-edits") && !modes.includes("auto")) return "missing_permission_mode:accept-edits";
    } else if (requires.permissionMode === "full") {
      if (!modes.includes("full")) return "missing_permission_mode:full";
    }
  }
  if (requires.fork && !view.capabilities.fork) return "missing_capability:fork";
  if (requires.vision && !view.capabilities.vision) return "missing_capability:vision";
  if (requires.web && !view.capabilities.web) return "missing_capability:web";
  if (requires.tools && !view.capabilities.tools) return "missing_capability:tools";
  if (requires.local && !view.capabilities.local) return "missing_capability:local";
  return null;
}

function stateSkipReason(state: CandidateState): string | null {
  switch (state) {
    case "ready":
    case "high_usage":
      return null;
    case "disabled":
      return "disabled";
    case "not_installed":
      return "not_installed";
    case "signed_out":
      return "signed_out";
    case "error":
      return "provider_error";
    case "limited":
      return "quota_exhausted";
    case "cooldown":
      return "cooldown";
    case "unreachable":
      return "unreachable";
  }
}

export class ModelRouterService {
  readonly cooldowns: CooldownTracker;

  constructor(private readonly deps: ModelRouterDeps) {
    this.cooldowns = deps.cooldowns ?? new CooldownTracker(deps.now);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Records an overload / 429 on a (providerId, model) pair (or provider-wide when model is null/empty) so new assignments steer away. */
  recordOverload(providerId: string, model: string | null | undefined, reason?: string | null): void {
    const cleanedModel = model?.trim() ?? "";
    const key = cleanedModel ? candidateKey(providerId, cleanedModel) : providerId.trim();
    if (!key) return;
    this.cooldowns.record(key, reason);
    this.deps.changed?.();
  }

  /** Clears a cooldown for a (providerId, model) pair or provider-level key. */
  clearCooldown(providerId: string, model?: string | null): void {
    const cleanedModel = model?.trim() ?? "";
    const key = cleanedModel ? candidateKey(providerId, cleanedModel) : providerId.trim();
    if (!key) return;
    this.cooldowns.clear(key);
    this.deps.changed?.();
  }

  /** Ordered candidate keys for a role (custom override if set, else built-in defaults). */
  roleCandidates(role: RouterRole): { candidates: string[]; customized: boolean } {
    const custom = this.deps.store.getRoleOrder(role);
    if (custom && custom.length > 0) return { candidates: custom, customized: true };
    return { candidates: [...DEFAULT_ROLE_ROSTER[role]], customized: false };
  }

  setRoleOrder(role: RouterRole, candidates: readonly string[]): { role: RouterRole; candidates: string[] } {
    const saved = this.deps.store.setRoleOrder(role, candidates);
    this.deps.changed?.();
    return {
      role,
      candidates: saved.length > 0 ? saved : [...DEFAULT_ROLE_ROSTER[role]],
    };
  }

  setProviderEnabled(target: string, enabled: boolean): { target: string; enabled: boolean } {
    const cleaned = target.trim();
    this.deps.store.setEnabled(cleaned, enabled);
    this.deps.changed?.();
    return { target: cleaned, enabled };
  }

  log(options: { limit?: number; role?: RouterRole } = {}): { entries: RoutingLogEntry[] } {
    return { entries: this.deps.store.listLog(options) };
  }

  getThreadState(threadId: string): ThreadRouterStateView {
    const existing = this.deps.store.getThreadState(threadId);
    if (existing) return toThreadStateView(existing);
    // Untracked threads without an explicit router_thread_state row are treated as pinned/unmanaged.
    return {
      threadId: threadId.trim(),
      role: "primary",
      pinned: true,
      lastQuotaMigrationAt: null,
      refusalTurnKey: null,
      refusalRotations: 0,
      updatedAt: 0,
    };
  }

  setThreadPinned(threadId: string, pinned: boolean, role?: RouterRole): ThreadRouterStateView {
    const next = this.deps.store.setThreadPinned(threadId, pinned, role);
    this.deps.changed?.();
    return toThreadStateView(next);
  }

  setThreadRole(threadId: string, role: RouterRole): ThreadRouterStateView {
    const next = this.deps.store.setThreadRole(threadId, role);
    this.deps.changed?.();
    return toThreadStateView(next);
  }

  /** Evaluates live quota usage for an active thread's (providerId, model) pair. */
  async candidateUsage(
    providerId: string,
    model: string,
    refresh = false,
  ): Promise<{ state: CandidateState; usagePercent: number | null; resetAt: number | null }> {
    const accounts = await this.deps.accounts(refresh).catch(
      () => ({ checkedAt: this.now(), sources: [], accounts: [], warnings: [], dismissed: [] } as AccountsStatus),
    );
    return this.evaluateAccountHealth(providerId, model, accounts);
  }

  private async evaluateCandidate(
    key: string,
    liveProviders: readonly LiveProviderInfo[],
    accounts: AccountsStatus,
  ): Promise<CandidateStatusView> {
    const builtin = BUILTIN_CANDIDATES[key];
    const parsed = parseCandidateKey(key);
    const providerId = builtin?.providerId ?? parsed?.providerId ?? key;
    const model = builtin?.model ?? parsed?.model ?? key;
    const family: ModelFamily = builtin?.family ?? inferFamily(providerId, model);

    const match = matchLiveProvider(key, liveProviders);
    const liveProvider = match?.provider ?? null;
    const liveModel = match?.model.model ?? null;
    const label = builtin?.label ?? match?.model.displayName ?? model;

    const providerEnabled =
      this.deps.store.isEnabled(providerId) &&
      (liveProvider ? this.deps.store.isEnabled(liveProvider.id) : true);
    const candidateEnabled = this.deps.store.isEnabled(key) &&
      (liveProvider && liveModel ? this.deps.store.isEnabled(candidateKey(liveProvider.id, liveModel)) : true);
    const enabled = providerEnabled && candidateEnabled;

    const capabilities = capabilitiesFor(key, liveProvider);

    const cooldown =
      this.cooldowns.active(key) ??
      this.cooldowns.active(providerId) ??
      (liveProvider ? this.cooldowns.active(liveProvider.id) : null) ??
      (liveProvider && liveModel ? this.cooldowns.active(candidateKey(liveProvider.id, liveModel)) : null);

    let state: CandidateState = "ready";
    let usagePercent: number | null = null;
    let resetAt: number | null = null;

    if (!enabled) {
      state = "disabled";
    } else if (!liveProvider || !liveModel) {
      state = "not_installed";
    } else if (liveProvider.available === false) {
      state = capabilities.local ? "unreachable" : "error";
    } else if (cooldown) {
      state = "cooldown";
    } else if (capabilities.local) {
      if (this.deps.checkLocalReachable) {
        const reachable = await this.deps.checkLocalReachable(liveProvider.id).catch(() => false);
        state = reachable ? "ready" : "unreachable";
      } else {
        state = "ready";
      }
    } else {
      const accountHealth = this.evaluateAccountHealth(liveProvider.id, liveModel, accounts);
      state = accountHealth.state;
      usagePercent = accountHealth.usagePercent;
      resetAt = accountHealth.resetAt;
    }

    return {
      key,
      providerId,
      liveProviderId: liveProvider?.id ?? null,
      model,
      liveModel,
      label,
      family,
      enabled,
      providerEnabled,
      state,
      usagePercent,
      resetAt,
      cooldownUntil: cooldown?.until ?? null,
      cooldownReason: cooldown?.reason ?? null,
      capabilities,
    };
  }

  private evaluateAccountHealth(
    liveProviderId: string,
    liveModel: string,
    accounts: AccountsStatus,
  ): { state: CandidateState; usagePercent: number | null; resetAt: number | null } {
    const family = providerFamily(liveProviderId);
    const local = accounts.accounts.find((a) => a.source === "local" && a.id === liveProviderId);
    const pooled = accounts.accounts.filter((a) => (a.source === "studio" || a.source === "bb") && a.provider === family && a.state !== "disabled");
    const isProxiedLocal = local?.label === "Account Pooler";

    if (pooled.length > 0 && (isProxiedLocal || !local)) {
      const ready = pooled.filter((a) => a.state === "ready");
      if (ready.length === 0) {
        if (pooled.some((a) => a.state === "limited")) return { state: "limited", usagePercent: 100, resetAt: null };
        if (pooled.some((a) => a.state === "signed_out")) return { state: "signed_out", usagePercent: null, resetAt: null };
        if (pooled.some((a) => a.state === "error")) return { state: "error", usagePercent: null, resetAt: null };
        return { state: "signed_out", usagePercent: null, resetAt: null };
      }
      // Choose the best ready pooled account: known <80% (lowest first) > unknown (null) > known >=80% (lowest first).
      let best: { percent: number | null; resetAt: number | null } | null = null;
      for (const acc of ready) {
        const usage = accountUsageForModel(acc, liveModel);
        if (usage.exhausted) continue;
        if (!best || isBetterAccountUsage(usage.percent, best.percent)) {
          best = { percent: usage.percent, resetAt: usage.resetAt };
        }
      }
      if (!best) return { state: "limited", usagePercent: 100, resetAt: null };
      const state: CandidateState =
        best.percent !== null && best.percent >= NEW_ASSIGNMENT_HIGH_USAGE_PERCENT ? "high_usage" : "ready";
      return { state, usagePercent: best.percent, resetAt: best.resetAt };
    }

    if (local) {
      if (local.state === "signed_out") return { state: "signed_out", usagePercent: null, resetAt: null };
      if (local.state === "error") return { state: "error", usagePercent: null, resetAt: null };
      if (local.state === "disabled") return { state: "disabled", usagePercent: null, resetAt: null };
      if (local.state === "limited") return { state: "limited", usagePercent: 100, resetAt: null };
      const usage = accountUsageForModel(local, liveModel);
      if (usage.exhausted) return { state: "limited", usagePercent: 100, resetAt: usage.resetAt };
      const state: CandidateState =
        usage.percent !== null && usage.percent >= NEW_ASSIGNMENT_HIGH_USAGE_PERCENT ? "high_usage" : "ready";
      return { state, usagePercent: usage.percent, resetAt: usage.resetAt };
    }

    // Provider is installed and available in live catalog without a failing account entry.
    return { state: "ready", usagePercent: null, resetAt: null };
  }

  /** Fast Turn-1 role classifier for Auto threads (1500 ms default latency budget, falls back to medium heuristic or primary). */
  async classifyTurn1(prompt: string): Promise<Turn1Classification> {
    return classifyTurn1Role(prompt, {
      modelClassifier: this.deps.classifyTurn1,
      now: this.deps.now,
    });
  }

  async resolve(rawInput: RouterResolveInput = {}): Promise<RouterResolveOutput> {
    let classification: Turn1Classification | null = null;
    let role: RouterRole;
    if (rawInput.role) {
      role = rawInput.role;
    } else if (rawInput.prompt && rawInput.prompt.trim().length > 0) {
      classification = await this.classifyTurn1(rawInput.prompt);
      role = classification.role;
    } else {
      role = "primary";
    }
    const caller = rawInput.caller?.trim() || "router";
    const [liveProviders, accounts] = await Promise.all([
      this.deps.providers(false).catch(() => [] as LiveProviderInfo[]),
      this.deps.accounts(false).catch(() => ({ checkedAt: this.now(), sources: [], accounts: [], warnings: [], dismissed: [] } as AccountsStatus)),
    ]);

    const { candidates: orderedKeys } = this.roleCandidates(role);
    const evaluated: EvaluatedCandidate[] = await Promise.all(
      orderedKeys.map(async (key, priority) => ({
        view: await this.evaluateCandidate(key, liveProviders, accounts),
        priority,
      })),
    );

    const skipped: SkippedCandidate[] = [];
    const eligible: EvaluatedCandidate[] = [];

    for (const item of evaluated) {
      const stateReason = stateSkipReason(item.view.state);
      if (stateReason) {
        skipped.push({
          key: item.view.key,
          providerId: item.view.liveProviderId ?? item.view.providerId,
          model: item.view.liveModel ?? item.view.model,
          reason: stateReason,
        });
        continue;
      }
      const reqReason = requirementFailure(item.view, rawInput.requires);
      if (reqReason) {
        skipped.push({
          key: item.view.key,
          providerId: item.view.liveProviderId ?? item.view.providerId,
          model: item.view.liveModel ?? item.view.model,
          reason: reqReason,
        });
        continue;
      }
      eligible.push(item);
    }

    let pool = eligible;
    let familyNote: string | null = null;
    const excludedFamilies = new Set<ModelFamily>();
    if (rawInput.excludeFamily) excludedFamilies.add(rawInput.excludeFamily);
    if (rawInput.excludeFamilies?.length) {
      for (const fam of rawInput.excludeFamilies) excludedFamilies.add(fam);
    }
    if (excludedFamilies.size > 0) {
      const differentFamily = eligible.filter((item) => !excludedFamilies.has(item.view.family));
      const sameFamily = eligible.filter((item) => excludedFamilies.has(item.view.family));
      if (differentFamily.length > 0) {
        for (const item of sameFamily) {
          skipped.push({
            key: item.view.key,
            providerId: item.view.liveProviderId ?? item.view.providerId,
            model: item.view.liveModel ?? item.view.model,
            reason: `excluded_family:${item.view.family}`,
          });
        }
        pool = differentFamily;
        familyNote = "cross_family";
      } else if (rawInput.strictExcludeFamily) {
        for (const item of sameFamily) {
          skipped.push({
            key: item.view.key,
            providerId: item.view.liveProviderId ?? item.view.providerId,
            model: item.view.liveModel ?? item.view.model,
            reason: `excluded_family:${item.view.family}`,
          });
        }
        pool = [];
      } else if (sameFamily.length > 0) {
        familyNote = "same_family_fallback";
      }
    }

    if (pool.length === 0) {
      const reason = "no_eligible_candidate";
      if (!rawInput.dryRun) {
        this.deps.store.appendLog({
          caller,
          role,
          providerId: null,
          model: null,
          family: null,
          reason,
          detail: {
            excludeFamily: rawInput.excludeFamily ?? null,
            requires: rawInput.requires ?? null,
            skippedCount: skipped.length,
            ...(classification ? { classified: { role: classification.role, source: classification.source, reason: classification.reason, elapsedMs: classification.elapsedMs, timedOut: classification.timedOut } } : {}),
          },
        });
        this.deps.changed?.();
      }
      return { ok: false, role, candidate: null, reason, skipped };
    }

    const withHeadroom = pool.filter(
      (item) => item.view.usagePercent === null || item.view.usagePercent < NEW_ASSIGNMENT_HIGH_USAGE_PERCENT,
    );
    const chosenPool = withHeadroom.length > 0 ? withHeadroom : pool;
    const winner = chosenPool[0]!;
    const steeredAwayFromHighUsage = withHeadroom.length > 0 && winner.priority !== pool[0]!.priority;
    const providerId = winner.view.liveProviderId ?? winner.view.providerId;
    const model = winner.view.liveModel ?? winner.view.model;

    const reason = steeredAwayFromHighUsage
      ? "headroom_steered"
      : withHeadroom.length === 0
        ? "high_usage_fallback"
        : familyNote ?? "role_priority";

    const candidate: ResolvedCandidate = {
      key: winner.view.key,
      providerId,
      model,
      label: winner.view.label,
      family: winner.view.family,
      usagePercent: winner.view.usagePercent,
      capabilities: winner.view.capabilities,
    };

    if (!rawInput.dryRun) {
      this.deps.store.appendLog({
        caller,
        role,
        providerId,
        model,
        family: candidate.family,
        reason,
        detail: {
          usagePercent: candidate.usagePercent,
          excludeFamily: rawInput.excludeFamily ?? null,
          skippedCount: skipped.length,
          ...(classification ? { classified: { role: classification.role, source: classification.source, reason: classification.reason, elapsedMs: classification.elapsedMs, timedOut: classification.timedOut } } : {}),
        },
      });
      this.deps.changed?.();
    }

    return { ok: true, role, candidate, reason, skipped };
  }

  async status(refresh = false): Promise<RouterStatusOutput> {
    const [liveProviders, accounts] = await Promise.all([
      this.deps.providers(refresh).catch(() => [] as LiveProviderInfo[]),
      this.deps.accounts(refresh).catch(() => ({ checkedAt: this.now(), sources: [], accounts: [], warnings: [], dismissed: [] } as AccountsStatus)),
    ]);

    const roles: RoleStatusView[] = [];
    for (const role of ROUTER_ROLES) {
      const { candidates: orderedKeys, customized } = this.roleCandidates(role);
      const candidates = await Promise.all(
        orderedKeys.map((key) => this.evaluateCandidate(key, liveProviders, accounts)),
      );
      roles.push({
        role,
        label: ROLE_LABELS[role],
        customized,
        candidates,
      });
    }

    return {
      checkedAt: this.now(),
      roles,
      disabledTargets: this.deps.store.listDisabledTargets(),
      log: this.deps.store.listLog({ limit: 30 }),
    };
  }
}
