// In-memory overload cooldown tracker for (providerId, model) pairs.
// Exponential backoff: 2 min -> 5 min -> 15 min (capped at 15 min).

const COOLDOWN_STEPS_MS = [2 * 60_000, 5 * 60_000, 15 * 60_000] as const;
const RESET_AFTER_MS = 30 * 60_000;

export interface CooldownEntry {
  key: string;
  until: number;
  strikes: number;
  reason: string | null;
  recordedAt: number;
}

export class CooldownTracker {
  private readonly entries = new Map<string, CooldownEntry>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Records a 429 or provider overload, escalating cooldown duration exponentially. */
  record(key: string, reason?: string | null): CooldownEntry {
    const now = this.now();
    const prev = this.entries.get(key);
    const strikes = prev && now - prev.recordedAt < RESET_AFTER_MS ? prev.strikes + 1 : 1;
    const duration = COOLDOWN_STEPS_MS[Math.min(strikes - 1, COOLDOWN_STEPS_MS.length - 1)]!;
    const entry: CooldownEntry = {
      key,
      until: now + duration,
      strikes,
      reason: reason?.trim() || null,
      recordedAt: now,
    };
    this.entries.set(key, entry);
    return entry;
  }

  /** Clears a cooldown (e.g. after a successful turn or manual reset). */
  clear(key: string): void {
    this.entries.delete(key);
  }

  /** Active cooldown for `key`, or null if expired / absent. */
  active(key: string): CooldownEntry | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (this.now() >= entry.until) {
      if (this.now() - entry.recordedAt >= RESET_AFTER_MS) this.entries.delete(key);
      return null;
    }
    return entry;
  }

  /** Lists all currently active cooldowns. */
  listActive(): CooldownEntry[] {
    const now = this.now();
    const out: CooldownEntry[] = [];
    for (const entry of this.entries.values()) {
      if (now < entry.until) out.push(entry);
    }
    return out;
  }
}
