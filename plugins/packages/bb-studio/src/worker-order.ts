// One list of workers under each conversation (the sidebar and the phone,
// ios/Shared/BotWorkerNests.swift says the same). There is no lead or runner
// kind: a worker is working, scheduled, or done.
//   - Done: not running or waiting on the user, and no next run. Done
//     workers fold into "N done".
//   - A scheduled worker between runs stays in the list with its badge,
//     even when its last run finished.
//   - Order: needs you, then running, then everything else by its most
//     recent activity. A next run never reorders the list.
// Pure, so the server and the UI share it.

export type WorkerState = "running" | "needs-you" | "failed" | "done";

/** The schedule that wakes a worker's thread (a runner's, a watcher's, a project heartbeat, a bb automation that targets it). */
export interface WorkerSchedule {
  /** "weekly", "daily 1 PM", "every 2h" (src/schedule.ts scheduleBadge). */
  label: string;
  /** Its next run (ms); null when the scheduler doesn't know one yet. */
  nextRunAt: number | null;
}

type Ordered = { status: WorkerState; updatedAt: number; schedule?: WorkerSchedule | null };

export const workerWorking = (status: WorkerState): boolean => status === "running" || status === "needs-you";

/** Done: not working and no next run. */
export const workerDone = (row: Pick<Ordered, "status" | "schedule">): boolean => !workerWorking(row.status) && row.schedule?.nextRunAt == null;

const RANK: Record<WorkerState, number> = { "needs-you": 0, running: 1, failed: 2, done: 2 };

/** Needs you, then running, then the most recent activity first. */
export const compareWorkers = (a: Ordered, b: Ordered): number => RANK[a.status] - RANK[b.status] || b.updatedAt - a.updatedAt;

/** The soonest next run of the schedules that wake one thread, as its badge. */
export function soonestSchedule(schedules: readonly WorkerSchedule[]): WorkerSchedule | null {
  return schedules.reduce<WorkerSchedule | null>((best, each) => !best || (each.nextRunAt ?? Infinity) < (best.nextRunAt ?? Infinity) ? each : best, null);
}
