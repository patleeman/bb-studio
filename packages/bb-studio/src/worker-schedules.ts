// Which schedule wakes each thread, for the sidebar's worker badges and the
// done rule (src/worker-order.ts). A thread is linked to a schedule when the
// schedule wakes that thread on each run:
//   - a runner's own schedule, and a check-in, reminder or watcher that
//     targets a runner's thread (Studio's scheduler);
//   - a project lead's heartbeat (Studio's scheduler);
//   - a bb core automation whose execution targets the thread.
// An automation that starts a new thread per run links none: its past runs
// are done, and its next run is a new worker.
//
// The sidebar polls bot_threads_view, so this never waits on anything:
// Studio's own schedules are read from its tables and its trigger table
// (a few indexed reads, no RPC), and bb's from the last answer of its
// automations plugin (`automations_overview`, one global read), refreshed
// in the background when stale (WorkerSchedules). When the plugin doesn't
// answer, bb runs no schedules: none link.
import type Database from "better-sqlite3";
import { bbFromOverview, type BbEntry } from "./automation-table";
import { fromHeartbeat, scheduleBadge, type Schedule } from "./schedule";
import { isScheduleId, scheduleId } from "./triggers/scheduler";
import { soonestSchedule, type WorkerSchedule } from "./worker-order";

/** One schedule that wakes one thread. Only active ones are given. */
export interface ThreadSchedule { threadId: string; schedule: Schedule; nextRunAt: number | null }

/** A bb automation as a ThreadSchedule: on, reusing a thread, with a cron or a time. */
export function bbThreadSchedule(entry: Pick<BbEntry, "enabled" | "targetThreadId" | "cron" | "runAt" | "nextRunAt">): ThreadSchedule | null {
  if (!entry.enabled || !entry.targetThreadId) return null;
  const schedule: Schedule | null = entry.cron ? { type: "cron", cron: entry.cron } : entry.runAt !== null ? { type: "once", at: entry.runAt } : null;
  return schedule ? { threadId: entry.targetThreadId, schedule, nextRunAt: entry.nextRunAt } : null;
}

type RunnerRow = { id: string; thread_id: string; state: string; adopted: number | null; machine_offline: number | null; machine_suspended: number | null; cadence: string; time: string; cron: string | null; timezone: string | null };
type AutomationRow = { target: string; schedule_json: string; resources: string | null; bb_ids: string | null };
type HeartbeatRow = { lead_thread_id: string; cadence: string; time: string; cron: string | null; automation_id: string | null };

function parse<T>(text: string | null, fallback: T): T {
  if (!text) return fallback;
  try { return JSON.parse(text) as T; } catch { return fallback; }
}

/** A Studio automation's schedule ids (`trg_…`) from its resources, else its bb_ids. */
function scheduleIds(row: AutomationRow): string[] {
  const resources = parse<unknown>(row.resources, null);
  const ids = Array.isArray(resources) ? resources.map((each) => (each as { id?: unknown })?.id) : parse<unknown[]>(row.bb_ids, []);
  return ids.filter((id): id is string => typeof id === "string" && isScheduleId(id));
}

/**
 * The schedules on Studio's own scheduler that wake a thread: active
 * runners (not adopted: an adopted runner's bb automation is bb's),
 * automations that target a runner, and project heartbeats. `nextRuns` is
 * the scheduler's (EngineScheduler.nextRuns): a schedule missing from it is
 * off.
 */
export function studioThreadSchedules(db: Database.Database, nextRuns: ReadonlyMap<string, number | null>): ThreadSchedule[] {
  const out: ThreadSchedule[] = [];
  const add = (threadId: string | null | undefined, schedule: Schedule | null, ids: readonly string[]) => {
    const on = ids.filter((id) => nextRuns.has(id));
    if (!threadId || !schedule || !on.length) return;
    const next = on.map((id) => nextRuns.get(id) ?? null).filter((at): at is number => at !== null);
    out.push({ threadId, schedule, nextRunAt: next.length ? Math.min(...next) : null });
  };
  const runners = db.prepare("SELECT id, thread_id, state, adopted, machine_offline, machine_suspended, cadence, time, cron, timezone FROM bot_runners WHERE thread_id IS NOT NULL").all() as RunnerRow[];
  for (const row of runners) {
    if (row.state !== "active" || row.adopted || row.machine_offline || row.machine_suspended) continue;
    add(row.thread_id, fromHeartbeat({ cadence: row.cadence, time: row.time, ...(row.cron ? { cron: row.cron } : {}) }, row.timezone ?? undefined), [scheduleId({ owner: "runner", ownerId: row.id })]);
  }
  const runnerThread = new Map(runners.map((row) => [row.id, row.thread_id]));
  for (const row of db.prepare("SELECT target, schedule_json, resources, bb_ids FROM bot_automations WHERE state = 'active' AND target != 'main'").all() as AutomationRow[]) {
    add(runnerThread.get(row.target), parse<Schedule | null>(row.schedule_json, null), scheduleIds(row));
  }
  for (const row of db.prepare("SELECT lead_thread_id, cadence, time, cron, automation_id FROM project_runs WHERE enabled = 1 AND lead_thread_id IS NOT NULL").all() as HeartbeatRow[]) {
    add(row.lead_thread_id, fromHeartbeat({ cadence: row.cadence, time: row.time, ...(row.cron ? { cron: row.cron } : {}) }), row.automation_id ? [row.automation_id] : []);
  }
  return out;
}

/** Each thread's badge: of the schedules that wake it, the one that runs soonest. */
export function workerSchedules(schedules: readonly ThreadSchedule[]): Map<string, WorkerSchedule> {
  const byThread = new Map<string, WorkerSchedule[]>();
  for (const each of schedules) {
    const list = byThread.get(each.threadId) ?? [];
    list.push({ label: scheduleBadge(each.schedule), nextRunAt: each.nextRunAt });
    byThread.set(each.threadId, list);
  }
  return new Map([...byThread].map(([threadId, list]) => [threadId, soonestSchedule(list)!]));
}

export interface WorkerSchedulesDeps {
  /** Studio's own (studioThreadSchedules): read on each call. */
  studio(): ThreadSchedule[];
  /** bb's automations plugin's `automations_overview`; a rejection means bb runs no schedules. */
  bbOverview(): Promise<unknown>;
  /** bb's schedules changed in the background: the sidebar reads again. */
  changed(): void;
  now?(): number;
}

/** How old bb's answer may be before a call refreshes it in the background. */
export const BB_SCHEDULES_MAX_AGE_MS = 30_000;

/**
 * The schedules that wake threads, for every Bot (they're keyed by thread).
 * `current()` answers at once: Studio's read now, with bb's last answer
 * (stale-while-revalidate). A stale or missing bb answer starts one
 * background refresh; when what it links changes, `changed()` tells the
 * sidebar.
 */
export class WorkerSchedules {
  private bb: ThreadSchedule[] = [];
  private bbKey = "[]";
  private readAt: number | null = null;
  private refreshing: Promise<void> | null = null;

  constructor(private readonly deps: WorkerSchedulesDeps) {}

  current(): Map<string, WorkerSchedule> {
    const now = this.deps.now?.() ?? Date.now();
    if (this.readAt === null || now - this.readAt >= BB_SCHEDULES_MAX_AGE_MS) void this.refresh();
    return workerSchedules([...this.deps.studio(), ...this.bb]);
  }

  /** Reads bb's schedules again (one at a time). Exposed for startup and tests. */
  refresh(): Promise<void> {
    // A throw before the read answers counts as no answer.
    this.refreshing ??= Promise.resolve().then(() => this.deps.bbOverview())
      .then((overview) => bbFromOverview(overview).flatMap((entry) => bbThreadSchedule(entry) ?? []), () => [])
      .then((next) => {
        this.readAt = this.deps.now?.() ?? Date.now();
        const key = JSON.stringify(next);
        if (key === this.bbKey) return;
        this.bb = next;
        this.bbKey = key;
        this.deps.changed();
      })
      .finally(() => { this.refreshing = null; });
    return this.refreshing;
  }
}
