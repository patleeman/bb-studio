// Two-phase request router for server -> browser-client checks: the server
// publishes a request with a short claim window, one client claims it (which
// switches to a longer result window), and replies with its results.
import { randomUUID } from "node:crypto";

export interface ClaimedRequestTiming {
  claimMs: number;
  resultMs: number;
}

interface Pending<TResult> {
  claimed: boolean;
  timer: ReturnType<typeof setTimeout>;
  finish(results: TResult[] | null): void;
}

export class ClaimedRequestRouter<TRequest, TResult> {
  private readonly pending = new Map<string, Pending<TResult>>();

  constructor(
    private readonly publish: (request: TRequest) => void,
    private readonly timing: ClaimedRequestTiming,
    private readonly newId: () => string = randomUUID,
  ) {}

  request(build: (requestId: string) => TRequest): Promise<TResult[] | null> {
    const requestId = this.newId();
    return new Promise((resolve) => {
      const finish = (results: TResult[] | null) => {
        const entry = this.pending.get(requestId);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(requestId);
        resolve(results?.length ? results : null);
      };
      this.pending.set(requestId, {
        claimed: false,
        timer: setTimeout(() => finish(null), this.timing.claimMs),
        finish,
      });
      try {
        this.publish(build(requestId));
      } catch {
        finish(null);
      }
    });
  }

  claim(requestId: string): boolean {
    const entry = this.pending.get(requestId);
    if (!entry || entry.claimed) return false;
    entry.claimed = true;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => entry.finish(null), this.timing.resultMs);
    return true;
  }

  reply(requestId: string, results: TResult[]): boolean {
    const entry = this.pending.get(requestId);
    if (!entry?.claimed) return false;
    entry.finish(results);
    return true;
  }

  dispose(): void {
    for (const entry of [...this.pending.values()]) entry.finish(null);
  }
}
