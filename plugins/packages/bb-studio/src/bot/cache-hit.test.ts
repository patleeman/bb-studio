import { describe, expect, it, vi } from "vitest";
import { CacheHitMonitor, computeCacheHit, evaluateCacheHit } from "./cache-hit";

describe("computeCacheHit", () => {
  it("normalizes Anthropic/Claude cacheRead + cacheWrite + uncached input", () => {
    const hit = computeCacheHit({ inputTokens: 1_000, cacheReadInputTokens: 9_000, cacheWriteInputTokens: 10_000 });
    expect(hit).toEqual({ cachedTokens: 9_000, totalTokens: 20_000, hitRatio: 0.45, hitPct: 45 });
  });

  it("normalizes OpenAI/Codex/Pi cachedInputTokens subset of inputTokens", () => {
    const hit = computeCacheHit({ inputTokens: 40_000, cachedInputTokens: 36_000 });
    expect(hit).toEqual({ cachedTokens: 36_000, totalTokens: 40_000, hitRatio: 0.9, hitPct: 90 });
  });
});

describe("evaluateCacheHit", () => {
  const now = 1_700_000_000_000;

  it("flags warm follow-up turns >= 8k tokens with < 50% hit", () => {
    const res = evaluateCacheHit({
      last: { inputTokens: 30_000, cachedInputTokens: 3_000 },
      lastAt: now,
      prevAt: now - 60_000,
      compactedAt: null,
      providerId: "pi",
    });
    expect(res.low).toBe(true);
    expect(res.hitPct).toBe(10);
  });

  it("does not flag Turn 1, small prompts, expired TTL, or post-compaction turns", () => {
    expect(evaluateCacheHit({ last: { inputTokens: 30_000, cachedInputTokens: 0 }, lastAt: now, prevAt: null, compactedAt: null, providerId: "pi" }).low).toBe(false);
    expect(evaluateCacheHit({ last: { inputTokens: 4_000, cachedInputTokens: 0 }, lastAt: now, prevAt: now - 30_000, compactedAt: null, providerId: "pi" }).low).toBe(false);
    expect(evaluateCacheHit({ last: { inputTokens: 30_000, cachedInputTokens: 0 }, lastAt: now, prevAt: now - 10 * 60_000, compactedAt: null, providerId: "pi" }).low).toBe(false);
    expect(evaluateCacheHit({ last: { inputTokens: 30_000, cachedInputTokens: 0 }, lastAt: now, prevAt: now - 30_000, compactedAt: now - 15_000, providerId: "pi" }).low).toBe(false);
  });

  it("uses 55m TTL window for claude-code", () => {
    const res = evaluateCacheHit({
      last: { inputTokens: 500, cacheReadInputTokens: 2_000, cacheWriteInputTokens: 27_500 },
      lastAt: now,
      prevAt: now - 30 * 60_000,
      compactedAt: null,
      providerId: "claude-code",
    });
    expect(res.low).toBe(true);
    expect(res.hitPct).toBe(7);
  });
});

describe("CacheHitMonitor", () => {
  it("logs once on low hit, clears after dismiss, and recovers on high hit", async () => {
    let usageRows = [
      { createdAt: 200_000, data: { tokenUsage: { last: { inputTokens: 20_000, cachedInputTokens: 1_000 } } } },
      { createdAt: 150_000, data: { tokenUsage: { last: { inputTokens: 15_000, cachedInputTokens: 14_000 } } } },
    ];
    const log = vi.fn();
    const changed = vi.fn();
    const monitor = new CacheHitMonitor({
      sdk: {
        threads: {
          events: { list: vi.fn(async ({ types }: { types: string[] }) => (types.includes("thread/compacted") ? [] : usageRows)) },
          get: vi.fn(async () => ({ providerId: "pi" })),
        },
      } as never,
      log,
      changed,
    });

    const first = await monitor.check("thr_1");
    expect(first.low).toBe(true);
    expect(first.hitPct).toBe(5);
    expect(log).toHaveBeenCalledTimes(1);

    monitor.dismiss("thr_1");
    expect((await monitor.get("thr_1")).low).toBe(false);

    // Next turn recovers to 95%
    usageRows = [
      { createdAt: 240_000, data: { tokenUsage: { last: { inputTokens: 22_000, cachedInputTokens: 21_000 } } } },
      ...usageRows,
    ];
    const recovered = await monitor.check("thr_1");
    expect(recovered.low).toBe(false);
    expect(recovered.hitPct).toBe(95);
  });
});
