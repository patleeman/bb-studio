// Running Signals' scripts: spawned directly with an argument array (never a
// shell), in their source folder, with a small fixed environment, as the
// user Studio runs as. Each script gets its own process group so a kill
// reaches anything it started.
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";

export const KILL_GRACE_MS = 5_000;
export const LOG_CAP = 256 * 1024;

/** The only environment a script gets: no inherited secrets. */
export function scriptEnv(extra: Record<string, string>, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "USER", "LANG", "TZ", "TMPDIR"]) { const value = base[key]; if (value) env[key] = value; }
  return { ...env, ...extra };
}

export interface Exit { code: number | null; signal: NodeJS.Signals | null; timedOut: boolean; error: string | null }

export interface ScriptHandle {
  child: ChildProcess;
  done: Promise<Exit>;
  /** SIGTERM to its group, then SIGKILL after the grace. Resolves when it has exited. */
  kill(): Promise<Exit>;
}

/** Every script running now: Studio's exit kills their groups (they run detached, in their own groups). */
const live = new Set<ChildProcess>();
let exitHook = false;
function killAllOnExit(): void {
  if (exitHook) return;
  exitHook = true;
  process.once("exit", () => { for (const child of live) if (child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } } });
}

/**
 * Starts a script. `stdin: "hold"` (push scripts) gives it a pipe Signals
 * never writes or closes: the OS closes it when Studio's process ends, even
 * when it is killed, so the script sees stdin end and can exit.
 */
export function spawnScript(options: { path: string; args: string[]; cwd: string; env: Record<string, string>; timeoutMs?: number; stdin?: "ignore" | "pipe" | "hold" }): ScriptHandle {
  killAllOnExit();
  const child = spawn(options.path, options.args, {
    cwd: options.cwd, env: options.env, shell: false, detached: true, windowsHide: true,
    stdio: [options.stdin === "hold" ? "pipe" : options.stdin ?? "ignore", "pipe", "pipe"],
  });
  live.add(child);
  child.stdin?.on("error", () => { /* the script closed its stdin */ });
  let timedOut = false;
  let exited = false;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  const signalGroup = (signal: NodeJS.Signals) => {
    if (exited || !child.pid) return;
    try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* gone */ } }
  };
  const done = new Promise<Exit>((resolve) => {
    let spawnError: string | null = null;
    child.once("error", (error) => {
      spawnError = error.message;
      // A spawn failure (ENOENT, EACCES) emits no exit on some platforms.
      if (child.pid === undefined) { exited = true; live.delete(child); resolve({ code: null, signal: null, timedOut, error: spawnError }); }
    });
    child.once("close", (code, signal) => {
      exited = true;
      live.delete(child);
      if (graceTimer) clearTimeout(graceTimer);
      if (timer) clearTimeout(timer);
      resolve({ code, signal, timedOut, error: spawnError });
    });
  });
  const kill = () => {
    signalGroup("SIGTERM");
    graceTimer ??= setTimeout(() => signalGroup("SIGKILL"), KILL_GRACE_MS);
    graceTimer.unref?.();
    return done;
  };
  const timer = options.timeoutMs ? setTimeout(() => { timedOut = true; void kill(); }, options.timeoutMs) : null;
  timer?.unref?.();
  return { child, done, kill };
}

export interface RunResult extends Exit { stdout: string; overflow: boolean; stderrTail: string }

/**
 * Runs a script to its end with JSON on stdin (the rules and action
 * scripts): stdout up to `maxStdout` (more kills it), stderr to `onStderr`.
 */
export async function runToEnd(options: {
  path: string; args: string[]; cwd: string; env: Record<string, string>; input: string; timeoutMs: number; maxStdout: number;
  onStderr?: (text: string) => void; register?: (handle: ScriptHandle) => () => void;
}): Promise<RunResult> {
  const handle = spawnScript({ ...options, stdin: "pipe" });
  const unregister = options.register?.(handle);
  let stdout = "";
  let overflow = false;
  let stderrTail = "";
  handle.child.stdout?.setEncoding("utf8");
  handle.child.stdout?.on("data", (chunk: string) => {
    if (overflow) return;
    stdout += chunk;
    if (stdout.length > options.maxStdout) { overflow = true; stdout = ""; void handle.kill(); }
  });
  handle.child.stderr?.setEncoding("utf8");
  handle.child.stderr?.on("data", (chunk: string) => { stderrTail = (stderrTail + chunk).slice(-2000); options.onStderr?.(chunk); });
  handle.child.stdin?.on("error", () => { /* the script closed stdin early */ });
  handle.child.stdin?.end(options.input);
  try { return { ...(await handle.done), stdout, overflow, stderrTail }; } finally { unregister?.(); }
}

/** The last non-empty line of a script's stderr, for a note. */
export const lastLine = (text: string) => text.trim().split("\n").filter(Boolean).pop()?.slice(0, 300) ?? "";

/** A source's stderr log, capped: past LOG_CAP it moves to .1 (replacing the older copy). */
export class BoundedLog {
  constructor(private readonly file: string, private readonly cap = LOG_CAP) {}

  write(text: string): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      if (existsSync(this.file) && statSync(this.file).size + text.length > this.cap) renameSync(this.file, `${this.file}.1`);
      appendFileSync(this.file, text.length > this.cap ? text.slice(-this.cap) : text);
    } catch { /* a log that can't be written mustn't stop the source */ }
  }

  note(text: string, now = Date.now()): void {
    this.write(`[signals ${new Date(now).toISOString()}] ${text}\n`);
  }
}
