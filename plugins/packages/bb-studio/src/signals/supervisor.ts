// One source's process: a push script kept running (restarted with back-off)
// or a poll script run on its interval. Its stdout lines go through a queue
// in order: events are handled in batches, and a cursor is saved only after
// every event before it has been handled.
import { join } from "node:path";
import { EX_CONFIG, logsDir, readCursor, scriptPath, type SourceConfig } from "./config";
import { LineSplitter, parseLine, type SignalEvent } from "./events";
import { BoundedLog, scriptEnv, spawnScript, type ScriptHandle } from "./process";

export const POLL_MAX_STDOUT = 4 * 1024 * 1024;
/** Poll failures in a row that count as down. */
export const POLL_DOWN_AFTER = 3;
const QUEUE_HIGH = 2000;
/** Events over the rate limit logged per minute as samples; the rest are counted only. */
export const LIMITED_SAMPLES = 10;

export interface Timing {
  /** First push restart delay; doubles each failure. */
  backoffBaseMs: number;
  backoffMaxMs: number;
  /** A push script that ran this long starts its back-off over. */
  resetAfterMs: number;
  /** A push burst within this is one rules batch. */
  batchMs: number;
  /** Poll interval override for tests (else the config's). */
  pollMs?: number;
}
export const DEFAULT_TIMING: Timing = { backoffBaseMs: 1000, backoffMaxMs: 5 * 60_000, resetAfterMs: 10 * 60_000, batchMs: 1000 };

export type RunStatus = "off" | "error" | "starting" | "running" | "waiting" | "backoff" | "stopped";
export interface RunState {
  status: RunStatus;
  connected: boolean;
  note: string | null;
  startedAt: number | null;
  lastLineAt: number | null;
  lastExit: string | null;
  /** Failures in a row (push restarts, failed poll runs). */
  failures: number;
  nextRunAt: number | null;
  /** Events over the rate limit in the current minute. */
  limited: number;
}

export interface SupervisorDeps {
  root: string;
  now(): number;
  /** Handles new events (log, rules, results); resolves once each is handled or durably queued. */
  handle(events: SignalEvent[]): Promise<void>;
  saveCursor(cursor: string): void;
  /** An event over the rate limit (logged only). */
  limited(event: SignalEvent): void;
  changed(): void;
  /** Just before the script starts (each poll run, each push start): Signals writes cards.json then. */
  beforeRun?(): void;
  timing?: Timing;
  env?: NodeJS.ProcessEnv;
}

type Queued = { type: "event"; event: SignalEvent } | { type: "cursor"; cursor: string };

export class SourceSupervisor {
  readonly log: BoundedLog;
  state: RunState = { status: "off", connected: false, note: null, startedAt: null, lastLineAt: null, lastExit: null, failures: 0, nextRunAt: null, limited: 0 };
  private handle: ScriptHandle | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private queue: Queued[] = [];
  private chain: Promise<void> = Promise.resolve();
  private stopped = true;
  private window = { start: 0, count: 0 };
  private readonly timing: Timing;

  constructor(readonly id: string, readonly dir: string, readonly config: SourceConfig, private readonly deps: SupervisorDeps) {
    this.log = new BoundedLog(join(logsDir(deps.root), `${id}.log`));
    this.timing = deps.timing ?? DEFAULT_TIMING;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.state = { ...this.state, failures: 0, note: null, status: "starting" };
    this.spawn();
  }

  /** Stops the script (kill on dispose) and waits for the queue to settle. */
  async stop(status: RunStatus = "off"): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const handle = this.handle;
    // The exit handler (spawn) queues the last flush and afterExit on the chain before this resumes.
    if (handle) await handle.kill();
    this.scheduleFlush(0);
    // The real chain, as it is after the last flush was queued: it settles once every event read is handled.
    await this.chain;
    this.setState({ status, connected: false, nextRunAt: null });
  }

  get running(): boolean { return !this.stopped; }

  /** Runs a poll source now (the page's Run now), or restarts a waiting push source. */
  kick(): void {
    if (this.stopped || this.handle) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.spawn();
  }

  private setState(patch: Partial<RunState>): void {
    this.state = { ...this.state, ...patch };
    this.deps.changed();
  }

  private spawn(): void {
    if (this.stopped) return;
    const script = scriptPath(this.dir, this.config.command[0]!);
    if (typeof script !== "string") { this.stopped = true; this.setState({ status: "error", note: script.error, connected: false }); return; }
    try { this.deps.beforeRun?.(); } catch (error) { this.log.note(`before the run: ${(error as Error)?.message ?? error}`, this.deps.now()); }
    const cursor = readCursor(this.dir);
    const env = scriptEnv({ SIGNALS_SOURCE: this.id, SIGNALS_MODE: this.config.mode, SIGNALS_CURSOR: cursor ?? "", SIGNALS_DIR: this.dir }, this.deps.env);
    const push = this.config.mode === "push";
    const startedAt = this.deps.now();
    let handle: ScriptHandle;
    try {
      handle = spawnScript({ path: script, args: this.config.command.slice(1), cwd: this.dir, env, ...(push ? { stdin: "hold" as const } : { timeoutMs: this.config.timeout * 1000 }) });
    } catch (error) {
      this.afterExit({ code: null, signal: null, timedOut: false, error: (error as Error).message }, startedAt);
      return;
    }
    this.handle = handle;
    this.setState({ status: "running", startedAt, nextRunAt: null, connected: push ? false : this.state.connected });
    let bytes = 0;
    let overflowed = false;
    const splitter = new LineSplitter((line) => this.accept(line), () => this.log.note("skipped a line over 64 KB", this.deps.now()));
    handle.child.stdout?.setEncoding("utf8");
    handle.child.stdout?.on("data", (chunk: string) => {
      if (overflowed) return;
      bytes += chunk.length;
      if (!push && bytes > POLL_MAX_STDOUT) { overflowed = true; this.log.note("stdout over 4 MB; killed", this.deps.now()); void handle.kill(); return; }
      splitter.push(chunk);
      if (this.queue.length >= QUEUE_HIGH) handle.child.stdout?.pause();
    });
    handle.child.stderr?.setEncoding("utf8");
    handle.child.stderr?.on("data", (chunk: string) => this.log.write(chunk));
    void handle.done.then((exit) => {
      splitter.end();
      if (this.handle === handle) this.handle = null;
      // The last flush, then afterExit, on the chain in that order: a poll run is over once its
      // events are handled and its cursor saved, and the next run is timed from then.
      this.scheduleFlush(0);
      this.chain = this.chain.then(() => this.afterExit(exit, startedAt));
    });
  }

  private afterExit(exit: { code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; error: string | null }, startedAt: number): void {
    const now = this.deps.now();
    const how = exit.error ? `couldn't start: ${exit.error}` : exit.timedOut ? "timed out" : exit.signal ? `killed (${exit.signal})` : `exit ${exit.code}`;
    if (this.stopped) { this.setState({ lastExit: how }); return; }
    this.log.note(`${this.config.mode === "push" ? "stopped" : "run ended"}: ${how}`, now);
    if (exit.code === EX_CONFIG) {
      this.stopped = true;
      this.setState({ status: "stopped", connected: false, lastExit: how, note: "Stopped with exit 78 (config or credentials)", nextRunAt: null, failures: this.state.failures + 1 });
      return;
    }
    if (this.config.mode === "poll") {
      const ok = exit.code === 0 && !exit.timedOut && !exit.error;
      const next = now + (this.timing.pollMs ?? this.config.interval * 1000);
      this.setState({ status: "waiting", lastExit: how, connected: ok, failures: ok ? 0 : this.state.failures + 1, note: ok ? null : `Last run: ${how}`, nextRunAt: next });
      this.timer = setTimeout(() => { this.timer = null; this.spawn(); }, next - now);
      return;
    }
    const failures = now - startedAt >= this.timing.resetAfterMs ? 1 : this.state.failures + 1;
    const delay = Math.min(this.timing.backoffBaseMs * 2 ** (failures - 1), this.timing.backoffMaxMs);
    this.setState({ status: "backoff", connected: false, lastExit: how, failures, note: `Restarting: ${how}`, nextRunAt: now + delay });
    this.timer = setTimeout(() => { this.timer = null; this.spawn(); }, delay);
  }

  /** One stdout line: status now; events (within the rate) and cursors in order. */
  private accept(line: string): void {
    const now = this.deps.now();
    const parsed = parseLine(this.id, line, now);
    if (this.config.mode === "push" && !this.state.connected && parsed.type !== "bad" && !(parsed.type === "status" && parsed.status === "connecting")) {
      this.setState({ connected: true, note: null });
    }
    this.state.lastLineAt = now;
    switch (parsed.type) {
      case "bad": this.log.note(`skipped a line: ${parsed.reason}`, now); return;
      case "status": this.setState({ connected: parsed.status === "connected", note: parsed.note }); return;
      case "cursor": this.queue.push(parsed); break;
      case "event": {
        this.expireWindow(now);
        this.window.count++;
        if (this.window.count > this.config.maxEventsPerMinute) {
          // The first few are logged as samples; the rest are only counted, so a flood can't flood the database too.
          if (this.state.limited < LIMITED_SAMPLES) this.deps.limited(parsed.event);
          this.state.limited++;
          return;
        }
        this.queue.push(parsed);
      }
    }
    if (this.config.mode === "push") this.scheduleFlush(this.queue.length >= 100 ? 0 : this.timing.batchMs);
  }

  /** Ends the rate window once a minute has passed (also when no event comes to end it), clearing the limited count. */
  expireWindow(now = this.deps.now()): void {
    if (now - this.window.start < 60_000) return;
    this.window = { start: now, count: 0 };
    if (this.state.limited) { this.log.note(`${this.state.limited} events over the rate limit in the last minute`, now); this.setState({ limited: 0 }); }
  }

  /** Queues a flush on the chain: at once (synchronously) for 0, else after the batch window. */
  private scheduleFlush(ms: number): void {
    if (ms <= 0) {
      if (this.flushTimer) clearTimeout(this.flushTimer);
      this.flushTimer = null;
      this.chain = this.chain.then(() => this.flush());
      return;
    }
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = null; this.chain = this.chain.then(() => this.flush()); }, ms);
  }

  /** Handles the queue in order: each run of events, then the cursor after it. */
  private async flush(): Promise<void> {
    while (this.queue.length) {
      const events: SignalEvent[] = [];
      while (this.queue[0]?.type === "event") events.push((this.queue.shift() as { event: SignalEvent }).event);
      if (events.length) {
        try {
          await this.deps.handle(events);
        } catch (error) {
          // Not handled: no cursor after them may be saved, so the source sends them again after a restart.
          this.log.note(`couldn't handle ${events.length} events: ${(error as Error)?.message ?? error}`, this.deps.now());
          while (this.queue[0]?.type === "cursor") this.queue.shift();
          continue;
        }
      }
      const next = this.queue[0];
      if (next?.type === "cursor") {
        this.queue.shift();
        try { this.deps.saveCursor(next.cursor); } catch (error) { this.log.note(`couldn't save the cursor: ${(error as Error)?.message ?? error}`, this.deps.now()); }
      }
    }
    if (this.handle?.child.stdout?.isPaused()) this.handle.child.stdout.resume();
  }
}
