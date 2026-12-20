// Low prompt-cache hit monitor for any BB thread (Claude, Codex, Pi/llmgw, bb-harness).
// Watches `thread.idle` and evaluates the last two `thread/tokenUsage/updated` events:
// only warns on warm follow-up turns (Turn 2+, not right after /compact, within the
// provider's cache TTL, prompt >= 8k tokens) whose cache hit ratio drops below 50%.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Sdk = BbPluginApi["sdk"];

export const LOW_CACHE_HIT_MIN_TOKENS = 8_000;
export const LOW_CACHE_HIT_RATIO = 0.5;
const CLAUDE_TTL_MS = 55 * 60_000;
const SHORT_TTL_MS = 5 * 60_000;
const MAX_CACHED_THREADS = 200;

export interface TokenUsageLast {
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
  totalTokens?: number;
}

export interface CacheHitStats {
  cachedTokens: number;
  totalTokens: number;
  hitRatio: number;
  hitPct: number;
}

export interface CacheHitStatus {
  low: boolean;
  hitPct: number | null;
  cachedTokens: number | null;
  totalTokens: number | null;
  gapMs: number | null;
  at: number | null;
  providerId: string | null;
}

const EMPTY_STATUS: CacheHitStatus = {
  low: false,
  hitPct: null,
  cachedTokens: null,
  totalTokens: null,
  gapMs: null,
  at: null,
  providerId: null,
};

/**
 * Extracts cached read tokens and total prompt tokens from a `thread/tokenUsage/updated`
 * `.last` payload, normalizing both Anthropic/Claude/Antigravity (`cacheReadInputTokens` +
 * `cacheWriteInputTokens` + uncached `inputTokens`) and OpenAI/Codex/Pi (`cachedInputTokens`
 * subset of `inputTokens`).
 */
export function computeCacheHit(last: TokenUsageLast | null | undefined): CacheHitStats | null {
  if (!last || typeof last !== "object") return null;
  const input = typeof last.inputTokens === "number" && last.inputTokens >= 0 ? last.inputTokens : 0;
  const cacheRead = typeof last.cacheReadInputTokens === "number" && last.cacheReadInputTokens >= 0 ? last.cacheReadInputTokens : null;
  const cacheWrite = typeof last.cacheWriteInputTokens === "number" && last.cacheWriteInputTokens >= 0 ? last.cacheWriteInputTokens : null;
  const cachedInput = typeof last.cachedInputTokens === "number" && last.cachedInputTokens >= 0 ? last.cachedInputTokens : null;

  let cachedTokens = 0;
  let totalTokens = 0;

  if (cacheRead !== null || cacheWrite !== null) {
    cachedTokens = cacheRead ?? 0;
    totalTokens = input + (cacheRead ?? 0) + (cacheWrite ?? 0);
  } else if (cachedInput !== null) {
    cachedTokens = cachedInput;
    // OpenAI/Codex report `inputTokens` inclusive of `cachedInputTokens`; some bridges report them separately.
    totalTokens = input >= cachedInput ? input : input + cachedInput;
  } else {
    return null;
  }

  if (totalTokens <= 0) return null;
  const clampedCached = Math.min(cachedTokens, totalTokens);
  const hitRatio = clampedCached / totalTokens;
  return {
    cachedTokens: clampedCached,
    totalTokens,
    hitRatio,
    hitPct: Math.round(hitRatio * 100),
  };
}

export function cacheTtlForProvider(providerId: string | null | undefined): number {
  return providerId === "claude-code" ? CLAUDE_TTL_MS : SHORT_TTL_MS;
}

export function evaluateCacheHit(input: {
  last: TokenUsageLast | null | undefined;
  lastAt: number;
  prevAt: number | null;
  compactedAt: number | null;
  providerId: string | null;
  minTokens?: number;
  thresholdRatio?: number;
}): CacheHitStatus {
  const stats = computeCacheHit(input.last);
  if (!stats) return EMPTY_STATUS;
  const minTokens = input.minTokens ?? LOW_CACHE_HIT_MIN_TOKENS;
  const threshold = input.thresholdRatio ?? LOW_CACHE_HIT_RATIO;
  const gapMs = input.prevAt != null && input.lastAt >= input.prevAt ? input.lastAt - input.prevAt : null;
  const ttlMs = cacheTtlForProvider(input.providerId);
  const afterCompact = input.compactedAt != null && input.prevAt != null && input.compactedAt >= input.prevAt;
  const isWarmFollowUp = gapMs !== null && gapMs <= ttlMs && !afterCompact;
  const low = isWarmFollowUp && stats.totalTokens >= minTokens && stats.hitRatio < threshold;
  return {
    low,
    hitPct: stats.hitPct,
    cachedTokens: stats.cachedTokens,
    totalTokens: stats.totalTokens,
    gapMs,
    at: input.lastAt,
    providerId: input.providerId,
  };
}

interface UsageEventRow {
  createdAt?: number;
  data?: { tokenUsage?: { last?: TokenUsageLast } };
}

export class CacheHitMonitor {
  private readonly cache = new Map<string, CacheHitStatus>();
  private readonly dismissedAt = new Map<string, number>();

  constructor(
    private readonly deps: {
      sdk: Sdk;
      log?: (message: string) => void;
      changed?: () => void;
    },
  ) {}

  private remember(threadId: string, status: CacheHitStatus): CacheHitStatus {
    this.cache.delete(threadId);
    this.cache.set(threadId, status);
    if (this.cache.size > MAX_CACHED_THREADS) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    return status;
  }

  dismiss(threadId: string): void {
    const cur = this.cache.get(threadId);
    this.dismissedAt.set(threadId, cur?.at ?? Date.now());
    this.deps.changed?.();
  }

  private applyDismiss(threadId: string, status: CacheHitStatus): CacheHitStatus {
    const dismissed = this.dismissedAt.get(threadId);
    if (dismissed != null && status.at != null && status.at <= dismissed) {
      return { ...status, low: false };
    }
    return status;
  }

  /** Evaluates a thread's latest turn usage (typically on `thread.idle`) and logs a warning if low. */
  async check(threadId: string, providerId?: string | null): Promise<CacheHitStatus> {
    const [usageRows, compactRows, thread] = await Promise.all([
      this.deps.sdk.threads.events.list({ threadId, types: ["thread/tokenUsage/updated"], order: "desc", limit: "2" }).catch(() => [] as UsageEventRow[]),
      this.deps.sdk.threads.events.list({ threadId, types: ["thread/compacted"], order: "desc", limit: "1" }).catch(() => [] as UsageEventRow[]),
      providerId === undefined ? this.deps.sdk.threads.get({ threadId }).catch(() => null) : Promise.resolve(null),
    ]);
    const latest = (usageRows as UsageEventRow[])[0];
    const prev = (usageRows as UsageEventRow[])[1];
    const compacted = (compactRows as UsageEventRow[])[0];
    if (!latest || typeof latest.createdAt !== "number") {
      return this.remember(threadId, EMPTY_STATUS);
    }
    const resolvedProvider = providerId ?? (thread as { providerId?: string | null } | null)?.providerId ?? null;
    const prevCached = this.cache.get(threadId);
    const status = evaluateCacheHit({
      last: latest.data?.tokenUsage?.last,
      lastAt: latest.createdAt,
      prevAt: typeof prev?.createdAt === "number" ? prev.createdAt : null,
      compactedAt: typeof compacted?.createdAt === "number" ? compacted.createdAt : null,
      providerId: resolvedProvider,
    });
    this.remember(threadId, status);
    if (status.low && prevCached?.at !== status.at) {
      const gapSec = status.gapMs != null ? Math.round(status.gapMs / 1000) : 0;
      const cachedK = ((status.cachedTokens ?? 0) / 1000).toFixed(1);
      const totalK = ((status.totalTokens ?? 0) / 1000).toFixed(1);
      this.deps.log?.(
        `Low prompt cache hit on ${threadId} (${resolvedProvider ?? "unknown"}): ${status.hitPct}% (${cachedK}k/${totalK}k cached, ${gapSec}s after prior turn)`,
      );
      this.deps.changed?.();
    } else if (!status.low && prevCached?.low) {
      this.deps.changed?.();
    }
    return this.applyDismiss(threadId, status);
  }

  /** Fast read for the composer footer chip (in-memory hit, lazy 1-time check on cold thread). */
  async get(threadId: string): Promise<CacheHitStatus> {
    const cached = this.cache.get(threadId);
    if (cached) return this.applyDismiss(threadId, cached);
    return this.check(threadId);
  }
}
