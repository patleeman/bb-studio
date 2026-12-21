import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { MIGRATIONS } from "./migrations";
import { testScheduler } from "./test/scheduler-fixture";
import type { HeartbeatRun } from "./contract";
import { CHIEF_HEARTBEAT, HEARTBEAT, PERSONAL_PROJECT_ID, ProjectLeads } from "./project-lead";
import { localZone } from "./schedule";
import { nextRun } from "./triggers/next-run";

const dispose: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of dispose.splice(0)) await fn(); });

const request = {
  projectId: "elsewhere", providerId: "codex", model: "model", reasoningLevel: "high" as const, permissionMode: "accept-edits" as const,
  executionInputSources: {}, environment: { type: "project-default" }, input: [{ type: "text", text: "Grow tomatoes", mentions: [] }],
} as never;

async function setup(migrations = MIGRATIONS) {
  const threads = new Map<string, ReturnType<typeof makeThreadResponse>>();
  let count = 0;
  let failGets = false;
  const spawn = vi.fn(async (args: { projectId: string; title?: string; id?: string }) => {
    const thread = makeThreadResponse({ id: args.id ?? `t${++count}`, projectId: args.projectId, title: args.title ?? null, updatedAt: 1000 + count, providerId: "codex" });
    threads.set(thread.id, thread);
    return thread;
  });
  const get = vi.fn(async ({ threadId }: { threadId: string }) => {
    if (failGets) throw Object.assign(new Error("Server unavailable"), { status: 503 });
    const thread = threads.get(threadId);
    if (!thread) throw Object.assign(new Error("Not found"), { status: 404 });
    return thread;
  });
  const archive = vi.fn(async ({ threadId }: { threadId: string }) => { threads.set(threadId, { ...threads.get(threadId)!, archivedAt: 5 }); return { ok: true }; });
  const automations: { id: string; name: string }[] = [];
  const callRpc = vi.fn(async ({ method, input }: { method: string; input: { name?: string; automationId?: string } }) => {
    if (method === "automations_list") return automations;
    if (method === "automations_create") { const made = { id: `a${automations.length + 1}`, name: input.name! }; automations.push(made); return made; }
    if (method === "automations_delete") { const at = automations.findIndex((a) => a.id === input.automationId); if (at >= 0) automations.splice(at, 1); return {}; }
    return {};
  });
  const send = vi.fn(async (_args: { threadId: string; mode: string; input: { text: string }[]; permissionMode?: string }) => ({}));
  // Threads BB stored no model for, and providers whose catalog can't be read (signed out).
  const noModel = new Set<string>();
  const signedOut = new Set<string>();
  const { bb, harness } = createFakePluginHost({ pluginId: "studio", sdk: {
    threads: {
      send: send as never, spawn: spawn as never, get: get as never, archive: archive as never, list: async () => [] as never,
      unpin: async () => ({}) as never, output: async () => ({ output: "Planted the seeds." }),
      defaultExecutionOptions: (async ({ threadId }: { threadId: string }) => ({ model: noModel.has(threadId) ? null : "model", reasoningLevel: "high", permissionMode: "accept-edits" })) as never,
      update: (async () => ({})) as never,
    },
    providers: { models: (async ({ providerId }: { providerId: string }) => { if (signedOut.has(providerId)) throw new Error("signed out"); return { models: [{ model: `${providerId}-default`, isDefault: true }] }; }) as never },
    plugins: { callRpc: callRpc as never, list: async () => ({ plugins: [] }), experimental_discoverRpc: async () => [] },
  } });
  dispose.push(() => harness.lifecycle.dispose());
  const db = bb.storage.database();
  bb.storage.migrate(db, migrations);
  const changed = vi.fn();
  const clock = { now: Date.now() };
  const { engine, scheduler } = testScheduler(db, bb.sdk, clock);
  const leadLost = vi.fn();
  const leads = new ProjectLeads({ db, sdk: bb.sdk, scheduler, changed, leadLost });
  /** Runs the heartbeats that are due after their next time. */
  const fire = async (projectId: string) => { clock.now = engine.get("heartbeat", projectId)!.nextAt! + 1; await engine.tick(); };
  return { send, fire, clock, engine, scheduler, bb, db, leads, threads, spawn, get, archive, callRpc, automations, changed, leadLost, noModel, signedOut, failGets: (fail: boolean) => { failGets = fail; } };
}

it.each<[HeartbeatRun["cadence"], string]>([
  ["every5minutes", "*/5 * * * *"], ["every2hours", "30 */2 * * *"], ["weekly", "30 8 * * 1"],
  ["daily", "30 8 * * *"], ["weekdays", "30 8 * * 1-5"], ["custom", "5,35 8-18/2 * JAN,MAR MON-FRI"],
])("schedules %s on the project's lead on Studio's scheduler and reuses its trigger", async (cadence, cron) => {
  const x = await setup();
  const thread = await x.spawn({ projectId: "p" });
  await x.leads.setLead("p", thread.id);
  await x.leads.setRun("p", { enabled: true, cadence: "daily", time: "08:30" });
  expect(await x.leads.setRun("p", { enabled: true, cadence, ...(cadence === "custom" ? { cron } : {}) })).toMatchObject({ projectId: "p", leadThreadId: thread.id, run: { enabled: true, cadence } });
  // No BB automation: the automations plugin is never asked.
  expect(x.callRpc).not.toHaveBeenCalled();
  expect(x.engine.list("heartbeat")).toHaveLength(1);
  const trigger = x.engine.get("heartbeat", "p")!;
  expect(trigger.state).toBe("on");
  // The same times the BB cron for this cadence gave.
  expect(trigger.nextAt).toBe(nextRun({ type: "cron", cron }, x.clock.now, localZone()));
  expect(x.leads.runs.automation("p")).toEqual({ id: "trg_heartbeat_p", projectId: "p" });
  expect(x.leads.runs.status("p")).toMatchObject({ on: true, nextRunAt: trigger.nextAt, lastRunAt: null });
});

it("wakes the lead with the heartbeat prompt behind the automation marker, and closes the run when the thread settles", async () => {
  const x = await setup();
  const thread = await x.spawn({ projectId: "p" });
  await x.leads.setLead("p", thread.id);
  await x.leads.setRun("p", { enabled: true, cadence: "hourly" });
  await x.fire("p");
  expect(x.send).toHaveBeenCalledWith({
    threadId: thread.id, mode: "steer-if-active", permissionMode: "accept-edits",
    input: [{ type: "text", text: `[bb automation due:trg_heartbeat_p]\n\n${HEARTBEAT}\nProject: p.`, mentions: [] }],
  });
  expect(x.leads.runs.status("p")).toMatchObject({ on: true, lastRunStatus: "running" });
  x.scheduler.threadSettled(thread.id, "succeeded", "[PASS]");
  expect(x.leads.runs.status("p")).toMatchObject({ lastRunStatus: "succeeded", lastRunAt: x.clock.now });
  // Turning it off removes the schedule; nothing fires after.
  await x.leads.setRun("p", { enabled: false, cadence: "hourly" });
  expect(x.engine.get("heartbeat", "p")).toBeNull();
  expect(x.leads.runs.automation("p")).toBeNull();
});

it("needs a lead for a heartbeat, and the personal project's lead is the Chief of Staff", async () => {
  const x = await setup();
  await expect(x.leads.setRun("p", { enabled: true, cadence: "daily" })).rejects.toThrow(/lead/);
  await expect(x.leads.setRun(PERSONAL_PROJECT_ID, { enabled: true, cadence: "daily" })).rejects.toThrow(/Make your Bot/);
  const chief = await x.spawn({ projectId: "p" });
  expect(await x.leads.setLead(PERSONAL_PROJECT_ID, chief.id)).toEqual({ projectId: PERSONAL_PROJECT_ID, leadThreadId: chief.id, run: null });
  expect(await x.leads.get(PERSONAL_PROJECT_ID)).toMatchObject({ leadThreadId: chief.id });
  await x.leads.setRun(PERSONAL_PROJECT_ID, { enabled: true, cadence: "hourly" });
  await x.fire(PERSONAL_PROJECT_ID);
  expect(x.send.mock.calls[0]![0]).toMatchObject({ threadId: chief.id, input: [{ text: `[bb automation due:trg_heartbeat_${PERSONAL_PROJECT_ID}]\n\n${CHIEF_HEARTBEAT}` }] });
});

it("moves a thread's lead role, carrying its heartbeat over, and forgets a deleted lead", async () => {
  const x = await setup();
  const thread = await x.spawn({ projectId: "p" });
  await x.leads.setLead("p", thread.id);
  await x.leads.setRun("p", { enabled: true, cadence: "daily" });
  expect(await x.leads.setLead("q", thread.id)).toMatchObject({ leadThreadId: thread.id, run: { enabled: true, cadence: "daily" } });
  expect(await x.leads.get("p")).toMatchObject({ leadThreadId: null, run: { enabled: false } });
  expect(x.leads.list().map((lead) => lead.projectId)).toEqual(["p", "q"]);
  expect(x.engine.list("heartbeat").map((trigger) => trigger.ownerId)).toEqual(["q"]);
  x.threads.delete(thread.id);
  expect(await x.leads.get("q")).toMatchObject({ leadThreadId: null, run: { enabled: false } });
  expect(x.engine.list("heartbeat")).toEqual([]);
});

it("keeps a lead's successor the lead after a handoff", async () => {
  const x = await setup();
  const thread = await x.spawn({ projectId: "p" });
  await x.leads.setLead("p", thread.id);
  await x.leads.setRun("p", { enabled: true, cadence: "daily" });
  const { threadId } = await x.leads.handoff(thread.id, request);
  expect(threadId).not.toBe(thread.id);
  expect(x.leads.storedLead("p")).toBe(threadId);
  expect(x.archive).toHaveBeenCalledWith({ threadId: thread.id });
  // The heartbeat follows: its next run wakes the successor.
  await x.fire("p");
  expect(x.send.mock.calls.map(([arg]) => arg.threadId)).toEqual([threadId]);
  // A retry makes no second thread.
  expect(await x.leads.handoff(thread.id, request)).toEqual({ threadId });
  expect(x.spawn).toHaveBeenCalledTimes(2);
});


it("completes simultaneous lead transfers and later reads", async () => {
  const x = await setup();
  const a = await x.spawn({ projectId: "a" }), b = await x.spawn({ projectId: "b" });
  await x.leads.setLead("a", a.id);
  await x.leads.setLead("b", b.id);
  await Promise.all([x.leads.setLead("a", b.id), x.leads.setLead("b", a.id)]);
  expect(await x.leads.get("a")).toMatchObject({ leadThreadId: b.id });
  expect(await x.leads.get("b")).toMatchObject({ leadThreadId: a.id });
}, 1000);

it("still turns migrated heartbeats on when the automations plugin can't delete the retired one", async () => {
  const x = await setup();
  const chief = await x.spawn({ projectId: "p", id: "thr_chief" });
  x.db.prepare("INSERT INTO project_leads (project_id, lead_thread_id, created_at, updated_at) VALUES (?, ?, 1, 1)").run(PERSONAL_PROJECT_ID, chief.id);
  x.db.prepare("INSERT INTO project_runs (project_id, enabled, cadence, time, cron, automation_id, automation_project_id) VALUES (?, 1, 'weekdays', '08:30', NULL, NULL, NULL)").run(PERSONAL_PROJECT_ID);
  x.db.prepare("INSERT INTO space_retired_automations (automation_id, automation_project_id) VALUES ('old', 'p')").run();
  x.callRpc.mockRejectedValue(new Error("Plugin automations is disabled"));
  await x.leads.runs.repair((projectId) => x.leads.storedLead(projectId));
  expect(x.engine.get("heartbeat", PERSONAL_PROJECT_ID)).toMatchObject({ state: "on" });
  // The retired automation stays listed for the next startup, which deletes it once the plugin answers.
  expect(x.db.prepare("SELECT COUNT(*) AS n FROM space_retired_automations").get()).toEqual({ n: 1 });
  x.callRpc.mockReset();
  x.callRpc.mockResolvedValue({});
  await x.leads.runs.repair((projectId) => x.leads.storedLead(projectId));
  expect(x.callRpc.mock.calls.map(([arg]) => [arg.method, (arg.input as { automationId: string }).automationId])).toEqual([["automations_delete", "old"]]);
  expect(x.db.prepare("SELECT COUNT(*) AS n FROM space_retired_automations").get()).toEqual({ n: 0 });
});

it("FM: a project's lead deleted or archived turns its heartbeat off and says so once, instead of going quiet", async () => {
  const x = await setup();
  x.scheduler.onThreadGone((threadId) => x.leads.leadGone(threadId));
  const lead = await x.spawn({ projectId: "proj_a", title: "Lead" });
  await x.leads.setLead("proj_a", lead.id);
  await x.leads.setRun("proj_a", { enabled: true, cadence: "daily", time: "08:00" });
  // Archived: the due heartbeat finds it gone.
  x.threads.set(lead.id, { ...x.threads.get(lead.id)!, archivedAt: 5 });
  await x.fire("proj_a");
  expect(x.leadLost).toHaveBeenCalledWith("proj_a", "archived", true);
  expect((await x.leads.get("proj_a"))).toMatchObject({ leadThreadId: null, run: { enabled: false } });
  // Deleted, found by a read.
  const next = await x.spawn({ projectId: "proj_b", title: "Lead B" });
  await x.leads.setLead("proj_b", next.id);
  x.threads.delete(next.id);
  await x.leads.get("proj_b");
  expect(x.leadLost).toHaveBeenLastCalledWith("proj_b", "deleted", false);
  expect(x.leadLost).toHaveBeenCalledTimes(2);
});

it("FM (#5): turning check-ins on when the Main has no model fills it, and with a signed-out provider says to choose a model", async () => {
  const x = await setup();
  const main = await x.spawn({ projectId: PERSONAL_PROJECT_ID, title: "Dot" });
  await x.leads.setLead(PERSONAL_PROJECT_ID, main.id);
  x.noModel.add(main.id);
  // The provider's default fills it.
  await expect(x.leads.setRun(PERSONAL_PROJECT_ID, { enabled: true, cadence: "daily", time: "08:00" })).resolves.toMatchObject({ run: { enabled: true } });
  await x.leads.setRun(PERSONAL_PROJECT_ID, { enabled: false, cadence: "daily", time: "08:00" });
  x.signedOut.add("codex");
  await expect(x.leads.setRun(PERSONAL_PROJECT_ID, { enabled: true, cadence: "daily", time: "08:00" })).rejects.toThrow("Choose a model for the Bot's Main conversation first");
  // A project's lead says "the lead".
  const lead = await x.spawn({ projectId: "proj_a", title: "Lead" });
  await x.leads.setLead("proj_a", lead.id);
  x.noModel.add(lead.id);
  await expect(x.leads.setRun("proj_a", { enabled: true, cadence: "daily", time: "08:00" })).rejects.toThrow("Choose a model for the lead first");
});

it("FM (#6): turning check-ins on when the Main is deleted or archived says so with the action, not BB's 404", async () => {
  const x = await setup();
  const main = await x.spawn({ projectId: PERSONAL_PROJECT_ID, title: "Dot" });
  await x.leads.setLead(PERSONAL_PROJECT_ID, main.id);
  x.threads.set(main.id, { ...x.threads.get(main.id)!, archivedAt: 5 });
  await expect(x.leads.runs.set(PERSONAL_PROJECT_ID, main.id, { enabled: true, cadence: "daily", time: "08:00" })).rejects.toThrow("The Bot's Main conversation is archived. Pick a Main in Bot settings");
  x.threads.delete(main.id);
  await expect(x.leads.runs.set(PERSONAL_PROJECT_ID, main.id, { enabled: true, cadence: "daily", time: "08:00" })).rejects.toThrow("The Bot's Main conversation is gone. Pick a Main in Bot settings");
  await expect(x.leads.runs.set("bot:bot_two", main.id, { enabled: true, cadence: "daily", time: "08:00" })).rejects.toThrow("The Bot's Main conversation is gone");
  const lead = await x.spawn({ projectId: "proj_a", title: "Lead" });
  x.threads.delete(lead.id);
  await expect(x.leads.runs.set("proj_a", lead.id, { enabled: true, cadence: "daily", time: "08:00" })).rejects.toThrow("The project's lead thread is gone. Pick a new lead");
});

