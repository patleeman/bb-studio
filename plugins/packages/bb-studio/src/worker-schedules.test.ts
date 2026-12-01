import { expect, it, vi } from "vitest";
import { scheduleBadge } from "./schedule";
import { migratedPluginDb } from "./test/migrated-db";
import { BB_SCHEDULES_MAX_AGE_MS, bbThreadSchedule, studioThreadSchedules, workerSchedules, WorkerSchedules, type ThreadSchedule } from "./worker-schedules";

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

it("reads Studio's own schedules from its tables: active runners, automations that target a runner, and project heartbeats, each only while on", () => {
  const db = migratedPluginDb();
  const runner = db.prepare("INSERT INTO bot_runners (id, bot_id, name, job, thread_id, project_id, state, cadence, time, cron, adopted, machine_offline, created_at, updated_at) VALUES (?, 'bot_a', ?, 'job', ?, 'p', ?, ?, '09:00', NULL, ?, ?, 1, 1)");
  runner.run("run_weekly", "Weekly", "thr_weekly", "active", "weekly", 0, 0);
  runner.run("run_paused", "Paused", "thr_paused", "paused", "daily", 0, 0);
  runner.run("run_adopted", "Adopted", "thr_adopted", "active", "daily", 1, 0);
  runner.run("run_offline", "Offline", "thr_offline", "active", "daily", 0, 1);
  runner.run("run_off", "Off", "thr_off", "active", "daily", 0, 0);
  const automation = db.prepare("INSERT INTO bot_automations (id, bot_id, kind, name, target, schedule_json, state, project_id, bb_ids, resources, created_at, updated_at) VALUES (?, 'bot_a', 'watcher', 'Watch', ?, ?, ?, 'p', '[]', ?, 1, 1)");
  automation.run("aut_watch", "run_paused", JSON.stringify({ type: "interval", every: 2, unit: "hours", days: [0, 1, 2, 3, 4, 5, 6] }), "active", JSON.stringify([{ id: "trg_watcher_aut_watch", projectId: "p" }]));
  automation.run("aut_main", "main", JSON.stringify({ type: "times", days: [1], times: ["09:00"] }), "active", JSON.stringify([{ id: "trg_automation_aut_main", projectId: "p" }]));
  automation.run("aut_stopped", "run_weekly", JSON.stringify({ type: "times", days: [1], times: ["09:00"] }), "paused", JSON.stringify([{ id: "trg_automation_aut_stopped", projectId: "p" }]));
  db.prepare("INSERT INTO project_runs (project_id, enabled, cadence, time, cron, automation_id, lead_thread_id) VALUES (?, ?, 'daily', '13:00', NULL, ?, ?)").run("proj_x", 1, "trg_heartbeat_proj_x", "thr_lead");
  db.prepare("INSERT INTO project_runs (project_id, enabled, cadence, time, cron, automation_id, lead_thread_id) VALUES (?, ?, 'daily', '13:00', NULL, NULL, NULL)").run("proj_y", 0);
  // On the scheduler: every one but run_off's schedule.
  const nextRuns = new Map<string, number | null>([
    ["trg_runner_run_weekly", 100], ["trg_runner_run_paused", 1], ["trg_runner_run_adopted", 1], ["trg_runner_run_offline", 1],
    ["trg_watcher_aut_watch", 50], ["trg_automation_aut_main", 1], ["trg_automation_aut_stopped", 1], ["trg_heartbeat_proj_x", null],
  ]);
  const found = studioThreadSchedules(db, nextRuns);
  expect(Object.fromEntries(workerSchedules(found))).toEqual({
    thr_weekly: { label: "weekly", nextRunAt: 100 },
    thr_paused: { label: "every 2h", nextRunAt: 50 },
    thr_lead: { label: "daily 1 PM", nextRunAt: null },
  });
  db.close();
});

it("answers at once with Studio's schedules and bb's last answer, refreshing bb's in the background once it is stale", async () => {
  let now = 1_000;
  const studio: ThreadSchedule[] = [{ threadId: "thr_runner", schedule: { type: "times", days: [1], times: ["09:00"] }, nextRunAt: 500 }];
  let answer: Promise<unknown> = Promise.resolve({ automations: [
    { automation: { id: "auto_1", name: "Lead check", enabled: true, trigger: { cron: "0 13 * * *" }, execution: { targetThreadId: "thr_lead" }, nextRunAt: 900 }, project: { id: "p" } },
    { automation: { id: "auto_2", name: "New thread each run", enabled: true, trigger: { cron: "0 7 * * *" }, execution: {}, nextRunAt: 800 }, project: { id: "p" } },
  ] });
  const bbOverview = vi.fn(() => answer);
  const changed = vi.fn();
  const schedules = new WorkerSchedules({ studio: () => studio, bbOverview, changed, now: () => now });
  // Cold: Studio's at once, bb's asked for in the background.
  expect([...schedules.current().keys()]).toEqual(["thr_runner"]);
  await schedules.refresh();
  expect(bbOverview).toHaveBeenCalledTimes(1);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(Object.fromEntries(schedules.current())).toEqual({ thr_runner: { label: "weekly", nextRunAt: 500 }, thr_lead: { label: "daily 1 PM", nextRunAt: 900 } });
  // Fresh: no new read. Stale: the last answer while one read goes.
  now += BB_SCHEDULES_MAX_AGE_MS - 1;
  schedules.current();
  expect(bbOverview).toHaveBeenCalledTimes(1);
  now += 1;
  let settle!: (value: unknown) => void;
  answer = new Promise((resolve) => { settle = resolve; });
  expect(schedules.current().has("thr_lead")).toBe(true);
  expect(schedules.current().has("thr_lead")).toBe(true);
  await Promise.resolve();
  expect(bbOverview).toHaveBeenCalledTimes(2);
  // The same answer changes nothing on screen.
  settle({ automations: [{ automation: { id: "auto_1", name: "Lead check", enabled: true, trigger: { cron: "0 13 * * *" }, execution: { targetThreadId: "thr_lead" }, nextRunAt: 900 }, project: { id: "p" } }] });
  await schedules.refresh();
  expect(changed).toHaveBeenCalledTimes(1);
  // bb's automations plugin doesn't answer: bb runs nothing, so none link (and the sidebar is told).
  answer = Promise.reject(new Error("automations plugin is off"));
  now += BB_SCHEDULES_MAX_AGE_MS;
  await schedules.refresh();
  expect([...schedules.current().keys()]).toEqual(["thr_runner"]);
  expect(changed).toHaveBeenCalledTimes(2);
  // One that throws at once is no answer too.
  const throwing = new WorkerSchedules({ studio: () => [], bbOverview: () => { throw new Error("not stubbed"); }, changed: () => {} });
  await expect(throwing.refresh()).resolves.toBeUndefined();
});
