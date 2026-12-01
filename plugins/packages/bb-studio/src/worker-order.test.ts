import { expect, it } from "vitest";
import { compareWorkers, soonestSchedule, workerDone } from "./worker-order";

it("calls a worker done when it isn't working and has no next run", () => {
  expect(workerDone({ status: "done" })).toBe(true);
  expect(workerDone({ status: "failed", schedule: null })).toBe(true);
  expect(workerDone({ status: "done", schedule: { label: "weekly", nextRunAt: null } })).toBe(true);
  expect(workerDone({ status: "done", schedule: { label: "weekly", nextRunAt: 5 } })).toBe(false);
  expect(workerDone({ status: "failed", schedule: { label: "daily 1 PM", nextRunAt: 5 } })).toBe(false);
  expect(workerDone({ status: "running" })).toBe(false);
  expect(workerDone({ status: "needs-you" })).toBe(false);
});

it("orders needs you, then running, then latest activity; a next run doesn't count", () => {
  const rows = [
    { id: "old", status: "done" as const, updatedAt: 1 },
    { id: "scheduled", status: "done" as const, updatedAt: 2, schedule: { label: "every 2h", nextRunAt: 1 } },
    { id: "run_old", status: "running" as const, updatedAt: 3 },
    { id: "failed", status: "failed" as const, updatedAt: 4 },
    { id: "run_new", status: "running" as const, updatedAt: 5 },
    { id: "asks", status: "needs-you" as const, updatedAt: 0 },
  ];
  expect([...rows].sort(compareWorkers).map((row) => row.id)).toEqual(["asks", "run_new", "run_old", "failed", "scheduled", "old"]);
});

it("picks the schedule that runs soonest, one with a known time over one without", () => {
  expect(soonestSchedule([])).toBeNull();
  expect(soonestSchedule([{ label: "weekly", nextRunAt: null }, { label: "daily 1 PM", nextRunAt: 9 }, { label: "every 2h", nextRunAt: 3 }])).toEqual({ label: "every 2h", nextRunAt: 3 });
});
