import { expect, it } from "vitest";
import { scheduleBadge } from "./schedule";
import { bbThreadSchedule, workerSchedules } from "./worker-schedules";

it("says a schedule as a short badge", () => {
  expect(scheduleBadge({ type: "times", days: [1], times: ["09:00"] })).toBe("weekly");
  expect(scheduleBadge({ type: "times", days: [0, 1, 2, 3, 4, 5, 6], times: ["13:00"] })).toBe("daily 1 PM");
  expect(scheduleBadge({ type: "times", days: [1, 2, 3, 4, 5], times: ["09:30"] })).toBe("weekdays 9:30 AM");
  expect(scheduleBadge({ type: "times", days: [0, 1, 2, 3, 4, 5, 6], times: ["08:00", "18:00"] })).toBe("2× daily");
  expect(scheduleBadge({ type: "times", days: [1, 3], times: ["08:00"] })).toBe("2× weekly");
  expect(scheduleBadge({ type: "interval", every: 2, unit: "hours", days: [0, 1, 2, 3, 4, 5, 6] })).toBe("every 2h");
  expect(scheduleBadge({ type: "interval", every: 1, unit: "hours", days: [0, 1, 2, 3, 4, 5, 6] })).toBe("hourly");
  expect(scheduleBadge({ type: "interval", every: 15, unit: "minutes", days: [0, 1, 2, 3, 4, 5, 6] })).toBe("every 15m");
  expect(scheduleBadge({ type: "once", at: 1 })).toBe("once");
  expect(scheduleBadge({ type: "cron", cron: "0 13 * * *" })).toBe("daily 1 PM");
  expect(scheduleBadge({ type: "cron", cron: "15 */2 * * *" })).toBe("every 2h");
  expect(scheduleBadge({ type: "cron", cron: "*/30 * * * *" })).toBe("every 30m");
  expect(scheduleBadge({ type: "cron", cron: "0 * * * *" })).toBe("hourly");
  expect(scheduleBadge({ type: "cron", cron: "0 9 * * 1" })).toBe("weekly");
  expect(scheduleBadge({ type: "cron", cron: "0 9 * * 1-5" })).toBe("weekdays 9 AM");
  expect(scheduleBadge({ type: "cron", cron: "0 9 1 * *" })).toBe("scheduled");
});

it("links a bb automation to the thread it reuses, only while it's on", () => {
  const entry = { enabled: true, targetThreadId: "thr_lead", cron: "0 13 * * *", runAt: null, nextRunAt: 50 };
  expect(bbThreadSchedule(entry)).toEqual({ threadId: "thr_lead", schedule: { type: "cron", cron: "0 13 * * *" }, nextRunAt: 50 });
  expect(bbThreadSchedule({ ...entry, enabled: false })).toBeNull();
  // A new thread per run links none.
  expect(bbThreadSchedule({ ...entry, targetThreadId: null })).toBeNull();
  expect(bbThreadSchedule({ ...entry, cron: null, runAt: 70 })).toEqual({ threadId: "thr_lead", schedule: { type: "once", at: 70 }, nextRunAt: 50 });
});

it("gives each thread the badge of the schedule that wakes it soonest", () => {
  const map = workerSchedules([
    { threadId: "thr_runner", schedule: { type: "times", days: [1], times: ["09:00"] }, nextRunAt: 300 },
    { threadId: "thr_runner", schedule: { type: "interval", every: 2, unit: "hours", days: [0, 1, 2, 3, 4, 5, 6] }, nextRunAt: 100 },
    { threadId: "thr_lead", schedule: { type: "cron", cron: "0 13 * * *" }, nextRunAt: null },
  ]);
  expect(Object.fromEntries(map)).toEqual({ thr_runner: { label: "every 2h", nextRunAt: 100 }, thr_lead: { label: "daily 1 PM", nextRunAt: null } });
});
