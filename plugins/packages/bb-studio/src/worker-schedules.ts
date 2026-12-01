// Which schedule wakes each thread, for the sidebar's worker badges and the
// done rule (src/worker-order.ts). A thread is linked to a schedule when the
// schedule wakes that thread on each run:
//   - a Bot's automations (src/automations.ts list): a runner's own schedule,
//     and a watcher, check-in or reminder that targets a runner's thread;
//   - a project lead's heartbeat (src/project-lead.ts ProjectRuns);
//   - a bb core automation whose execution targets the thread.
// An automation that starts a new thread per run links none: its past runs
// are done, and its next run is a new worker.
import type { BbEntry } from "./automation-table";
import { scheduleBadge, type Schedule } from "./schedule";
import { soonestSchedule, type WorkerSchedule } from "./worker-order";

/** One schedule that wakes one thread. Only active ones are given. */
export interface ThreadSchedule { threadId: string; schedule: Schedule; nextRunAt: number | null }

/** A bb automation as a ThreadSchedule: on, reusing a thread, with a cron or a time. */
export function bbThreadSchedule(entry: Pick<BbEntry, "enabled" | "targetThreadId" | "cron" | "runAt" | "nextRunAt">): ThreadSchedule | null {
  if (!entry.enabled || !entry.targetThreadId) return null;
  const schedule: Schedule | null = entry.cron ? { type: "cron", cron: entry.cron } : entry.runAt !== null ? { type: "once", at: entry.runAt } : null;
  return schedule ? { threadId: entry.targetThreadId, schedule, nextRunAt: entry.nextRunAt } : null;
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
