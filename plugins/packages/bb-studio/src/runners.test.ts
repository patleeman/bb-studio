import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { AutomationTasks, parentIdOf, readSources, URGENT_RUN_NOTE } from "./tasks/automations";
import { TaskStore } from "./tasks/store";
import { migratedPluginDb } from "./test/migrated-db";
import { localZone } from "./schedule";
import { nextRun } from "./triggers/next-run";
import { testScheduler } from "./test/scheduler-fixture";
import { askGuard, INSTANT_CHAT } from "./test/ask-lock-fixture";
import { ADOPT_NOTE, parseSchedule, runnerInstructions, runnerPrompt, Runners, tellLine, TRIAGE_NOTE, type RunnerDeps } from "./runners";
import { resolveRunnerMachine, runnerEnvironment, RunnerPreflightError } from "./runner-machines";
import { Automations } from "./automations";
import { heartbeatCron } from "./project-lead";

const dispose: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of dispose.splice(0)) await fn(); });
type Thread = ReturnType<typeof makeThreadResponse>;

async function setup(extra: Partial<RunnerDeps> = {}) {
  const threads = new Map<string, Thread>();
  let count = 0;
  const add = (fields: Partial<Thread> & { id: string }) => { const thread = makeThreadResponse({ projectId: "proj_personal", providerId: "codex", ...fields }); threads.set(thread.id, thread); return thread; };
  add({ id: "bot1", title: "Bot" });
  // Like BB: a spawn needs at least one input entry.
  const spawn = vi.fn(async (args: { projectId: string; title?: string; input?: unknown[] }) => { if (!args.input?.length) throw new Error("HTTP 400: input must contain at least one entry"); const id = `thr_r${++count}`; return add({ id, projectId: args.projectId, title: args.title ?? null, environmentId: `env_${id}` }); });
  const get = vi.fn(async ({ threadId }: { threadId: string }) => { const thread = threads.get(threadId); if (!thread) throw Object.assign(new Error("Not found"), { status: 404 }); return thread; });
  const send = vi.fn(async () => ({ ok: true, delivery: "sent" }));
  const update = vi.fn(async (args: { threadId: string; parentThreadId?: string | null; title?: string }) => { const thread = threads.get(args.threadId)!; threads.set(args.threadId, { ...thread, ...args } as Thread); return {}; });
  const archive = vi.fn(async ({ threadId }: { threadId: string }) => { threads.set(threadId, { ...threads.get(threadId)!, archivedAt: 5 }); return { ok: true }; });
  const automations: Record<string, unknown>[] = [];
  const calls: { pluginId: string; method: string; input: Record<string, unknown> }[] = [];
  const callRpc = vi.fn(async ({ pluginId, method, input }: { pluginId: string; method: string; input: Record<string, unknown> }) => {
    calls.push({ pluginId, method, input });
    // Like the Automations plugin: an execution environment is reuse, host or project-default.
    const environment = (input.execution as { environment?: { type?: string } } | undefined)?.environment;
    if (environment && !["reuse", "host", "project-default"].includes(environment.type ?? "")) throw new Error("HTTP 400: rpc input validation failed");
    const row = automations.find((a) => a.id === input.automationId);
    if (method === "automations_list") return automations.filter((a) => a.projectId === input.projectId);
    if (method === "automations_create") { const made = { id: `a${automations.length + 1}`, projectId: input.projectId, name: input.name, enabled: false, trigger: input.trigger, execution: input.execution, nextRunAt: 99 }; automations.push(made); return made; }
    if (method === "automations_update") { if (!row) throw Object.assign(new Error("Not found"), { status: 404 }); Object.assign(row, { ...(input.trigger ? { trigger: input.trigger } : {}), ...(input.execution ? { execution: input.execution } : {}) }); return row; }
    if (method === "automations_resume" || method === "automations_pause") { if (row) row.enabled = method === "automations_resume"; return row; }
    if (method === "automations_delete") { automations.splice(automations.indexOf(row!), 1); return { ok: true }; }
    return { ok: true, sent: 1 };
  });
  const hosts = [{ id: "host_homelab", name: "homelab", status: "connected" }];
  const cli = { codex: { installed: true, displayName: "Codex" } };
  const providerStates = { providers: [{ providerId: "codex", status: "ready", loginCommand: "codex login" }] };
  const pathsExist = vi.fn(async ({ paths }: { paths: string[] }) => ({ existence: Object.fromEntries(paths.map(path => [path, !path.startsWith("/Users")])) }));
  const installProviderCli = vi.fn(async () => []);
  const timeline = vi.fn(async () => ({ rows: [] as unknown[] }));
  const environmentProviders = [{ id: "personal-workspace", acceptsEmptyInputs: true, availability: { status: "available" }, machineAvailability: {} }];
  const { bb, harness } = createFakePluginHost({ pluginId: "studio", sdk: {
    threads: {
      timeline: timeline as never, spawn: spawn as never, get: get as never, send: send as never, update: update as never, archive: archive as never,
      defaultExecutionOptions: async () => ({ model: "model", reasoningLevel: "high", permissionMode: "accept-edits" }) as never,
    },
    hosts: { list: async () => hosts as never, get: async ({ hostId }) => { const host = hosts.find(h => h.id === hostId); if (!host) throw Object.assign(new Error("Unknown host"), { status: 404 }); return host as never; }, providerCliStatus: async () => cli as never, pathsExist, installProviderCli },
    providers: { list: async () => [{ id: "codex", displayName: "Codex", strings: { signInHint: "Run codex login" } }] as never },
    system: { providerStates: async () => providerStates as never },
    environments: { listProviders: (async (args: { projectId?: string; hostId?: string }) => { if (args?.hostId && !args.projectId) throw new Error("HTTP 400: hostId requires projectId"); return environmentProviders; }) as never },
    plugins: { callRpc: callRpc as never, list: async () => ({ plugins: [{ id: "automations", enabled: true }] }), experimental_discoverRpc: async () => [] },
  } });
  dispose.push(() => harness.lifecycle.dispose());
  const mem = migratedPluginDb();
  const db = mem as unknown as ReturnType<typeof bb.storage.database>;
  bb.storage.database = () => db;
  dispose.push(async () => { mem.close(); });
  const bot = { id: "bot_main", name: "Jarvis", threadId: "bot1" as string | null, state: "active" };
  const started: { id: string; title: string; projectId: string | null; parentThreadId?: string | null }[] = [];
  add({ id: "bot2", title: "Scout" });
  const second = { id: "bot_two", name: "Scout", threadId: "bot2" as string | null, state: "active" };
  const changed = vi.fn(() => bb.realtime.publish("studio-changed", { pluginId: "studio" }));
  const clock = { now: Date.now() };
  const { engine, scheduler } = testScheduler(db, bb.sdk, clock);
  const runners = new Runners({ db, sdk: bb.sdk, scheduler, changed, bot: (botId) => botId === second.id ? second : !botId || botId === bot.id ? bot : null, startedThreads: async () => started, chain: () => ["bot1"], ...extra });
  return { clock, engine, scheduler, timeline, hosts, cli, providerStates, pathsExist, installProviderCli, environmentProviders, changed, harness, runners, threads, add, spawn, get, send, update, archive, automations, calls, callRpc, bot, started, db, sdk: bb.sdk };
}

const schedule = { cadence: "every15minutes" as const, time: "09:00" };
type X = Awaited<ReturnType<typeof setup>>;
/** The messages sent to a thread. */
const sentTo = (x: X, threadId: string) => (x.send.mock.calls as unknown as [{ threadId: string; mode: string; input: { text: string }[] }][]).map(([arg]) => arg).filter((arg) => arg.threadId === threadId);
const trigger = (x: X, id: string) => x.engine.get("runner", id);
/** Runs what is due after the runner's next time. */
const fire = async (x: X, id: string) => { x.clock.now = trigger(x, id)!.nextAt! + 1; await x.engine.tick(); };
const automationCalls = (x: X) => x.calls.filter((call) => call.pluginId === "automations");
/** A runner adopted from a BB automation the Bot's thread already had: it stays on the automations plugin. */
async function adopted(x: X) {
  x.add({ id: "thr_lead", title: "Project Lead", parentThreadId: "bot1" });
  x.started.push({ id: "thr_lead", title: "Project Lead", projectId: "proj_personal", parentThreadId: "bot1" });
  x.automations.push({ id: "auto_lead", projectId: "proj_personal", name: "Lead heartbeat", enabled: true, trigger: { triggerType: "schedule", cron: "0 */2 * * *", timezone: "America/New_York" }, execution: { mode: "agent", targetThreadId: "thr_lead", prompt: "Check the project." }, nextRunAt: 7 });
  return x.runners.adopt({ threadId: "thr_lead", automationId: "auto_lead" });
}

it("keeps each Bot's runners apart: listing, names, reports and pausing", async () => {
  const x = await setup();
  await x.runners.create({ name: "Inbox", job: "Check mail.", schedule });
  const theirs = await x.runners.create({ name: "Inbox", job: "Check releases.", schedule }, "bot_two");
  expect(x.spawn).toHaveBeenLastCalledWith(expect.objectContaining({ pluginMetadata: { runner: theirs.id, bot: "bot_two" } }));
  expect((await x.runners.list()).map((each) => each.job)).toEqual(["Check mail."]);
  expect((await x.runners.list("bot_two")).map((each) => each.job)).toEqual(["Check releases."]);
  expect((await x.runners.setState("Inbox", "paused", "bot_two")).id).toBe(theirs.id);
  expect(x.runners.instructions(x.runners.forThread(theirs.threadId)!)).toContain('"Scout"');
  await x.runners.report(theirs.threadId!, { level: "tell", summary: "v2 is out" });
  expect(x.send).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: "bot2" }));
  const heard: string[] = [];
  expect(await x.runners.pauseAll(undefined, (id) => heard.push(id))).toHaveLength(1);
  expect(heard).toHaveLength(1);
  x.bot.state = "stopped";
  expect(await x.runners.restore(heard[0]!)).toBe(true);
  expect((await x.runners.list())[0]).toMatchObject({ state: "active" });
  expect(await x.runners.restore("run_gone")).toBe(false);
  x.bot.state = "active";
  expect(x.runners.threads("bot_two").has(theirs.threadId!)).toBe(true);
  expect(x.runners.threads().has(theirs.threadId!)).toBe(false);
});

it("rejects another Bot's runner id and thread at every scoped entry point", async () => {
  const x = await setup();
  const runner = await x.runners.create({ name: "Inbox", job: "Check releases.", schedule }, "bot_two");
  await x.runners.report(runner.threadId!, { level: "urgent", summary: "Needs you" });
  const before = await x.runners.list("bot_two");
  const calls = x.calls.length;
  for (const id of [runner.id, runner.threadId!]) {
    await expect(x.runners.update({ id, name: "Changed" }, "bot_main")).rejects.toThrow(/No runner/);
    await expect(x.runners.setState(id, "paused", "bot_main")).rejects.toThrow(/No runner/);
    await expect(x.runners.setState(id, "active", "bot_main")).rejects.toThrow(/No runner/);
    await expect(x.runners.runNow(id, "bot_main")).rejects.toThrow(/No runner/);
    await expect(x.runners.delete(id, "bot_main")).rejects.toThrow(/No runner/);
  }
  expect(x.calls).toHaveLength(calls);
  expect(await x.runners.list("bot_two")).toEqual(before);
  expect(x.archive).not.toHaveBeenCalled();
});

it("creates a runner: an unparented thread, its first run, and a schedule that wakes its own thread", async () => {
  const x = await setup();
  const runner = await x.runners.create({ name: "Inbox", job: "Check the inbox for replies from Dana.", schedule });
  const spawned = x.spawn.mock.calls[0]![0] as Record<string, unknown>;
  expect(spawned).not.toHaveProperty("parentThreadId");
  expect(spawned).not.toHaveProperty("lifecycleOwnerThreadId");
  expect(spawned).toMatchObject({ title: "Inbox · Runner", pluginMetadata: { runner: runner.id, bot: "bot_main" } });
  // Its schedule is Studio's own: no BB automation, and the automations plugin is never asked.
  expect(automationCalls(x)).toEqual([]);
  const next = nextRun({ type: "cron", cron: "*/15 * * * *" }, x.clock.now, localZone());
  expect(trigger(x, runner.id)).toMatchObject({ state: "on", nextAt: next });
  expect(x.runners.automation(runner.id)).toMatchObject({ id: `trg_runner_${runner.id}` });
  expect(runner).toMatchObject({ name: "Inbox", state: "active", adopted: false, nextRunAt: next, schedule: { cadence: "every15minutes" } });
  expect(x.runners.forThread(runner.threadId)).toMatchObject({ id: runner.id });
  // A due run wakes its own thread, as an automation's run would.
  await fire(x, runner.id);
  expect(x.send).toHaveBeenLastCalledWith({
    threadId: runner.threadId, mode: "steer-if-active", permissionMode: "accept-edits",
    input: [{ type: "text", text: `[bb automation due:trg_runner_${runner.id}]\n\n${runnerPrompt({ name: "Inbox", job: "Check the inbox for replies from Dana." })}`, mentions: [] }],
  });
  await expect(x.runners.create({ name: "inbox", job: "x", schedule })).rejects.toThrow(/already/);
});

it("says when a runner is mid-run and since when (its open turn), and not between runs", async () => {
  const x = await setup();
  const runner = await x.runners.create({ name: "Inbox", job: "Check the inbox.", schedule });
  x.threads.set(runner.threadId!, { ...x.threads.get(runner.threadId!)!, status: "idle" });
  expect((await x.runners.list())[0]).toMatchObject({ running: false, runningSince: null });
  x.threads.set(runner.threadId!, { ...x.threads.get(runner.threadId!)!, status: "active" });
  x.timeline.mockResolvedValue({ rows: [{ kind: "turn", createdAt: 100, completedAt: 150 }, { kind: "conversation", createdAt: 500 }, { kind: "work", createdAt: 520 }] });
  expect((await x.runners.list())[0]).toMatchObject({ running: true, runningSince: 500 });
  expect(await x.runners.get(runner.id)).toMatchObject({ running: true, runningSince: 500 });
  x.timeline.mockRejectedValue(new Error("no timeline"));
  expect((await x.runners.list())[0]).toMatchObject({ running: true, runningSince: null });
});

it("updates, pauses, resumes, runs now and deletes", async () => {
  const x = await setup();
  const { id, threadId } = await x.runners.create({ name: "Inbox", job: "Check mail.", schedule });
  const updated = await x.runners.update({ id, name: "Mail", job: "Check mail twice.", schedule: { cadence: "custom", time: "09:00", cron: "0 8 * * 1-5" } });
  expect(updated).toMatchObject({ name: "Mail", job: "Check mail twice.", schedule: { cadence: "custom", cron: "0 8 * * 1-5" } });
  const next = nextRun({ type: "cron", cron: "0 8 * * 1-5" }, x.clock.now, localZone());
  expect(trigger(x, id)).toMatchObject({ state: "on", nextAt: next });
  expect(x.threads.get(threadId!)?.title).toBe("Mail · Runner");
  expect(await x.runners.setState("Mail", "paused")).toMatchObject({ state: "paused", nextRunAt: null });
  expect(trigger(x, id)!.state).toBe("off");
  expect(await x.runners.setState(id, "active")).toMatchObject({ state: "active", nextRunAt: next });
  expect(trigger(x, id)!.state).toBe("on");
  await x.runners.runNow(id);
  // Run now sends the edited job at once and leaves the schedule where it was.
  expect(sentTo(x, threadId!).at(-1)!.input[0]!.text).toBe(`[bb automation due:trg_runner_${id}]\n\n${runnerPrompt({ name: "Mail", job: "Check mail twice." })}`);
  expect(x.scheduler.runs({ owner: "runner", ownerId: id })).toMatchObject([{ reason: "manual", status: "running", threadId }]);
  expect(trigger(x, id)!.nextAt).toBe(next);
  expect(await x.runners.delete(id)).toEqual({ deleted: true, kept: false });
  expect(trigger(x, id)).toBeNull();
  expect(x.scheduler.runs({ owner: "runner", ownerId: id })).toEqual([]);
  expect(automationCalls(x)).toEqual([]);
  expect(x.threads.get(threadId!)?.archivedAt).toBe(5);
  expect(await x.runners.list()).toEqual([]);
});

it("routes reports by level: log stays, tell posts one line, urgent also pushes and asks the Bot to triage it", async () => {
  const x = await setup();
  const { id, threadId } = await x.runners.create({ name: "Inbox", job: "Check mail.", schedule });
  await x.runners.report(threadId!, { level: "log", summary: "Two newsletters, nothing else." });
  expect(x.send).not.toHaveBeenCalled();
  expect(x.calls.some((call) => call.pluginId === "mobile")).toBe(false);
  expect((await x.runners.list())[0]).toMatchObject({ lastLevel: "log", lastReport: "Two newsletters, nothing else." });

  await x.runners.report(threadId!, { level: "tell", summary: "Dana replied about the lease." });
  expect(x.send).toHaveBeenCalledTimes(1);
  const told = (x.send.mock.calls[0] as unknown[])[0] as { threadId: string; senderThreadId: string; input: { text: string; visibility?: string }[] };
  expect(told).toMatchObject({ threadId: "bot1", senderThreadId: threadId });
  expect(told.input[0]!.text).toBe("From runner Inbox: Dana replied about the lease.");
  expect(told.input[1]!.visibility).toBe("agent-only");
  expect(x.calls.some((call) => call.pluginId === "mobile")).toBe(false);

  await x.runners.report(threadId!, { level: "urgent", summary: "The payment failed." });
  expect(x.send).toHaveBeenCalledTimes(2);
  expect(x.calls.find((call) => call.pluginId === "mobile")).toMatchObject({ method: "notify", input: { kind: "turn-finished", threadId: "bot1", body: "The payment failed.", coalesceKey: `runner:${id}`, botId: "bot_main", conversationId: "bot1" } });
  // The Bot triages it: an agent-only note asks it to handle it or tell the user; the runner keeps no flag.
  const urgent = (x.send.mock.calls[1] as unknown[])[0] as { input: { text: string; visibility?: string }[] };
  expect(urgent.input[0]!.text).toBe("⚠️ From runner Inbox: The payment failed.");
  expect(urgent.input[1]).toMatchObject({ text: TRIAGE_NOTE, visibility: "agent-only" });
  expect((await x.runners.list())[0]).toMatchObject({ lastLevel: "urgent", lastReport: "The payment failed." });
  expect((await x.runners.list())[0]).not.toHaveProperty("urgent");
  expect(told.input[1]!.text).not.toBe(TRIAGE_NOTE);
  await expect(x.runners.report("bot1", { level: "log", summary: "x" })).rejects.toThrow(/runner/);
});

it("a run with nothing to report produces nothing: the instructions say so, and no call means no message", async () => {
  const x = await setup();
  await x.runners.create({ name: "Inbox", job: "Check mail.", schedule });
  expect(x.send).not.toHaveBeenCalled();
  expect(runnerPrompt({ name: "Inbox", job: "Check mail." })).toMatch(/Nothing new, or after reporting: reply exactly \[PASS\]/);
  expect(runnerInstructions({ name: "Inbox", job: "Check mail.", state: "active" }, "Jarvis")).toMatch(/\[PASS\]/);
  expect(runnerInstructions({ name: "Inbox", job: "Check mail.", state: "paused" }, "Jarvis")).toMatch(/paused/);
  expect(tellLine("Inbox", "urgent", "  Payment\n failed ")).toBe("⚠️ From runner Inbox: Payment failed");
});

it("maps schedules to cron like the heartbeat does", () => {
  expect(heartbeatCron({ enabled: true, ...parseSchedule({ cadence: "weekdays", time: "07:30" }) })).toBe("30 7 * * 1-5");
  expect(heartbeatCron({ enabled: true, ...parseSchedule({ cadence: "hourly", time: "10:05" }) })).toBe("5 * * * *");
  expect(parseSchedule({ cadence: "daily" })).toEqual({ cadence: "daily", time: "09:00" });
  expect(() => parseSchedule({ cadence: "custom" })).toThrow(/cron/);
});

it("offers a thread the Bot started with an automation for adoption, and adopts it only when asked", async () => {
  const x = await setup();
  x.add({ id: "thr_staff", title: "Staff · Runner", parentThreadId: "bot1" });
  x.started.push({ id: "thr_staff", title: "Staff · Runner", projectId: "proj_personal", parentThreadId: "bot1" });
  x.automations.push({ id: "auto_staff", projectId: "proj_personal", name: "Staff · Heartbeat", enabled: true, trigger: { triggerType: "schedule", cron: "15 7,12,17,22 * * *" }, execution: { mode: "agent", targetThreadId: "thr_staff", prompt: "Staff heartbeat. Reply [PASS]." }, nextRunAt: 5, lastRunAt: 4 });
  x.automations.push({ id: "auto_other", projectId: "proj_personal", name: "Someone else's", enabled: true, trigger: { triggerType: "schedule", cron: "0 9 * * *" }, execution: { targetThreadId: "thr_user" } });
  const adoptable = await x.runners.adoptable();
  expect(adoptable).toEqual([expect.objectContaining({ threadId: "thr_staff", automationId: "auto_staff", cron: "15 7,12,17,22 * * *" })]);
  // Listing changes nothing.
  expect(x.automations[0]).toMatchObject({ execution: { prompt: "Staff heartbeat. Reply [PASS]." } });
  expect(x.update).not.toHaveBeenCalled();

  const runner = await x.runners.adopt({ threadId: "thr_staff", automationId: "auto_staff" });
  expect(runner).toMatchObject({ name: "Staff", adopted: true, state: "active", schedule: { cadence: "custom", cron: "15 7,12,17,22 * * *" }, nextRunAt: 5, lastRunAt: 4 });
  expect(x.automations[0]).toMatchObject({ id: "auto_staff", trigger: { triggerType: "schedule", cron: "15 7,12,17,22 * * *" }, execution: { targetThreadId: "thr_staff", prompt: `Staff heartbeat. Reply [PASS].${ADOPT_NOTE}` } });
  expect(x.threads.get("thr_staff")?.parentThreadId).toBeNull();
  expect(await x.runners.adoptable()).toEqual([]);

  // Letting it go keeps the thread and automation, without the note.
  expect(await x.runners.delete(runner.id)).toEqual({ deleted: true, kept: true });
  expect(x.automations[0]).toMatchObject({ id: "auto_staff", execution: { prompt: "Staff heartbeat. Reply [PASS]." } });
  expect(x.threads.get("thr_staff")?.archivedAt).toBeNull();
});

it("shows a runner paused when BB turned its automation off, and Resume turns it back on", async () => {
  const x = await setup();
  const runner = await adopted(x);
  expect(runner).toMatchObject({ state: "active", nextRunAt: 7 });
  // An adopted runner stays on its BB automation: Studio's scheduler has nothing for it.
  expect(trigger(x, runner.id)).toBeNull();
  // A run failed and BB disabled the automation: no next run, so not "active" with a bare cron.
  Object.assign(x.automations[0]!, { enabled: false, nextRunAt: null, lastRunStatus: "failed" });
  expect((await x.runners.list())[0]).toMatchObject({ state: "paused", nextRunAt: null });
  // Resume re-enables it (the fake has BB's next run back).
  x.automations[0]!.nextRunAt = 8;
  expect(await x.runners.setState(runner.id, "active")).toMatchObject({ state: "active", nextRunAt: 8 });
  expect(x.automations[0]).toMatchObject({ enabled: true });
  // Pause, Run now and letting it go all go through the automations plugin too.
  await x.runners.setState(runner.id, "paused");
  expect(x.automations[0]).toMatchObject({ enabled: false });
  await x.runners.runNow(runner.id);
  expect(x.calls.some((call) => call.method === "automations_run" && call.input.automationId === "auto_lead")).toBe(true);
  expect(sentTo(x, "thr_lead")).toEqual([]);
  expect(await x.runners.delete(runner.id)).toEqual({ deleted: true, kept: true });
  expect(x.automations).toHaveLength(1);
});

it("shows a runner Studio made paused when its schedule went off because its thread was archived", async () => {
  const x = await setup();
  const runner = await x.runners.create({ name: "Inbox", job: "Check mail.", schedule });
  x.threads.set(runner.threadId!, { ...x.threads.get(runner.threadId!)!, archivedAt: 9 });
  await fire(x, runner.id);
  expect(sentTo(x, runner.threadId!)).toEqual([]);
  expect((await x.runners.list())[0]).toMatchObject({ state: "paused", nextRunAt: null });
});

it("keeps Studio's own runners working when the automations plugin is off", async () => {
  const x = await setup();
  x.callRpc.mockImplementation(async ({ pluginId }) => { if (pluginId === "automations") throw new Error("Plugin automations is disabled"); return {}; });
  const runner = await x.runners.create({ name: "Inbox", job: "Check mail.", schedule });
  expect(await x.runners.list()).toMatchObject([{ id: runner.id, state: "active", nextRunAt: trigger(x, runner.id)!.nextAt }]);
  await fire(x, runner.id);
  expect(sentTo(x, runner.threadId!)).toHaveLength(1);
  x.scheduler.threadSettled(runner.threadId!, "succeeded", "[PASS]");
  expect(await x.runners.setState(runner.id, "paused")).toMatchObject({ state: "paused", lastRunStatus: "succeeded" });
  await x.runners.setState(runner.id, "active");
  await x.runners.runNow(runner.id);
  expect(sentTo(x, runner.threadId!)).toHaveLength(2);
  expect(await x.runners.delete(runner.id)).toEqual({ deleted: true, kept: false });
});

it("keeps runner threads out of BB's thread list: a new one is spawned hidden, and is visible again once deleted", async () => {
  const x = await setup();
  const runner = await x.runners.create({ name: "Inbox", job: "Check mail.", schedule });
  expect(x.spawn.mock.calls[0]![0]).toMatchObject({ visibility: "hidden" });
  // Already hidden: the startup step has nothing to do.
  expect(await x.runners.hideThreads()).toBe(0);
  expect(x.update).not.toHaveBeenCalled();
  await x.runners.delete(runner.id);
  expect(x.update).toHaveBeenCalledWith({ threadId: runner.threadId, visibility: "visible" });
  expect(x.threads.get(runner.threadId!)?.archivedAt).toBe(5);
});

it("won't make an Instant chat a runner, until Ask hands it off", async () => {
  const { asks, refuseAsk } = askGuard("thr_lead");
  const x = await setup({ refuseAsk });
  x.add({ id: "thr_lead", title: "Quick question", parentThreadId: "bot1", visibility: "hidden" });
  x.started.push({ id: "thr_lead", title: "Quick question", projectId: "proj_personal", parentThreadId: "bot1" });
  x.automations.push({ id: "auto_lead", projectId: "proj_personal", name: "Lead heartbeat", enabled: true, trigger: { triggerType: "schedule", cron: "0 9 * * *" }, execution: { mode: "agent", targetThreadId: "thr_lead", prompt: "Check the project." } });
  await expect(x.runners.adopt({ threadId: "thr_lead", automationId: "auto_lead" })).rejects.toThrow(INSTANT_CHAT);
  expect(x.update).not.toHaveBeenCalled();
  expect(await x.runners.list()).toEqual([]);
  // Handed off, it's an ordinary thread.
  asks.delete("thr_lead");
  expect((await x.runners.adopt({ threadId: "thr_lead", automationId: "auto_lead" })).threadId).toBe("thr_lead");
});

it("hides an adopted thread while it's a runner and shows it again when it's let go", async () => {
  const x = await setup();
  x.add({ id: "thr_lead", title: "Project lead", parentThreadId: "bot1", visibility: "visible" });
  x.started.push({ id: "thr_lead", title: "Project lead", projectId: "proj_personal", parentThreadId: "bot1" });
  x.automations.push({ id: "auto_lead", projectId: "proj_personal", name: "Lead heartbeat", enabled: true, trigger: { triggerType: "schedule", cron: "0 9 * * *" }, execution: { mode: "agent", targetThreadId: "thr_lead", prompt: "Check the project." } });
  const runner = await x.runners.adopt({ threadId: "thr_lead", automationId: "auto_lead" });
  expect(x.update).toHaveBeenCalledWith({ threadId: "thr_lead", visibility: "hidden", parentThreadId: null });
  expect(x.threads.get("thr_lead")).toMatchObject({ visibility: "hidden", parentThreadId: null });
  expect(await x.runners.hideThreads()).toBe(0);
  // Still a runner under the Bot.
  expect((await x.runners.list()).map((each) => each.threadId)).toEqual(["thr_lead"]);
  await x.runners.delete(runner.id);
  expect(x.threads.get("thr_lead")).toMatchObject({ visibility: "visible", archivedAt: null });
  // Recorded as hidden once, so the Bot-owned sweep (src/bot-owned.ts) leaves it visible.
  const db = (x.runners as unknown as { deps: { db: import("better-sqlite3").Database } }).deps.db;
  expect(db.prepare("SELECT bot_id, reason FROM bot_hidden_threads WHERE thread_id = 'thr_lead'").get()).toEqual({ bot_id: "bot_main", reason: "runner" });
});

it("hides runners from before once at startup, retries a failed hide, and never hides a Bot's own chat", async () => {
  const x = await setup();
  const db = (x.runners as unknown as { deps: { db: import("better-sqlite3").Database } }).deps.db;
  const insert = db.prepare(`INSERT INTO bot_runners (id, bot_id, name, job, thread_id, project_id, state, cadence, time, created_at, updated_at) VALUES (?, 'bot_main', ?, 'x', ?, 'proj_personal', 'active', 'daily', '09:00', 1, 1)`);
  x.add({ id: "thr_old", title: "Old · Runner", visibility: "visible" });
  x.add({ id: "thr_flaky", title: "Flaky · Runner", visibility: "visible" });
  insert.run("run_old", "Old", "thr_old");
  insert.run("run_flaky", "Flaky", "thr_flaky");
  insert.run("run_bot", "Mine", "bot1");
  insert.run("run_other_bot", "Theirs", "bot2");
  // A Bot's own chat (this Bot's or another's) stays in BB's list.
  (x.runners as unknown as { deps: { botThreads(): ReadonlySet<string> } }).deps.botThreads = () => new Set(["bot2"]);
  const update = x.update.getMockImplementation()!;
  let busy = true;
  x.update.mockImplementation(async (args) => { if (busy && args.threadId === "thr_flaky") throw new Error("server busy"); return update(args); });
  expect(await x.runners.hideThreads()).toBe(1);
  expect(x.threads.get("thr_old")?.visibility).toBe("hidden");
  expect(x.threads.get("thr_flaky")?.visibility).toBe("visible");
  busy = false;
  expect(await x.runners.hideThreads()).toBe(1);
  expect(x.threads.get("thr_flaky")?.visibility).toBe("hidden");
  // Done: nothing left to hide, nothing asked of BB.
  const calls = x.update.mock.calls.length;
  expect(await x.runners.hideThreads()).toBe(0);
  expect(x.update.mock.calls.length).toBe(calls);
  expect(x.threads.get("bot1")?.visibility).not.toBe("hidden");
  expect(x.threads.get("bot2")?.visibility).not.toBe("hidden");
  expect(x.update.mock.calls.filter(([args]) => args.threadId === "bot1" || args.threadId === "bot2")).toEqual([]);
});

it("auto-resume: a runner's automation is on only while the runner and its Bot are active; past the cap it reports urgent", async () => {
  const x = await setup();
  const runner = await x.runners.create({ name: "Inbox", job: "Check mail.", schedule });
  expect(x.runners.resumeTargets()).toEqual([expect.objectContaining({ ownerId: runner.id, botId: "bot_main", on: true })]);
  x.bot.state = "paused";
  expect(x.runners.resumeTargets()[0]!.on).toBe(false);
  x.bot.state = "stopped";
  expect(x.runners.resumeTargets()[0]!.on).toBe(false);
  x.bot.state = "active";
  await x.runners.setState(runner.id, "paused");
  expect(x.runners.resumeTargets()[0]!.on).toBe(false);
  await x.runners.setState(runner.id, "active");
  x.runners.note(runner.id, "Resumed after BB turned it off (host disconnected) — 1 of 3 today");
  expect((await x.runners.list())[0]).toMatchObject({ lastLevel: "log", lastReport: expect.stringContaining("1 of 3") });
  x.send.mockClear();
  await x.runners.alert(runner.id, "Inbox is off");
  expect((await x.runners.list())[0]).toMatchObject({ lastLevel: "urgent", lastReport: "Inbox is off" });
  expect(x.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: "bot1", input: expect.arrayContaining([expect.objectContaining({ text: tellLine("Inbox", "urgent", "Inbox is off") })]) }));
  expect(x.calls.some((call) => call.pluginId === "mobile" && call.method === "notify")).toBe(true);
});

it("offers only recurring cron adoption and preserves the adopted timezone on edits", async () => {
  const x = await setup();
  x.add({ id: "thr_once", title: "Once" });
  x.add({ id: "thr_cron", title: "Cron" });
  x.started.push({ id: "thr_once", title: "Once", projectId: "proj_personal" }, { id: "thr_cron", title: "Cron", projectId: "proj_personal" });
  x.automations.push(
    { id: "once", projectId: "proj_personal", name: "Reminder", enabled: true, trigger: { triggerType: "once" }, execution: { mode: "agent", targetThreadId: "thr_once", prompt: "Remind me" } },
    { id: "cron", projectId: "proj_personal", name: "Daily", enabled: true, trigger: { triggerType: "schedule", cron: "0 8 * * *", timezone: "Asia/Tokyo" }, execution: { mode: "agent", targetThreadId: "thr_cron", prompt: "Check" } },
  );
  expect((await x.runners.adoptable()).map((a) => a.automationId)).toEqual(["cron"]);
  await expect(x.runners.adopt({ threadId: "thr_once", automationId: "once" })).rejects.toThrow(/recurring cron/);
  expect(x.automations[0]).toMatchObject({ enabled: true, trigger: { triggerType: "once" } });
  const adopted = await x.runners.adopt({ threadId: "thr_cron", automationId: "cron" });
  expect(adopted.schedule).toMatchObject({ timezone: "Asia/Tokyo" });
  await x.runners.update({ id: adopted.id, schedule: { cadence: "custom", time: "09:00", cron: "0 10 * * *" } });
  expect(x.automations[1]).toMatchObject({ trigger: { triggerType: "schedule", cron: "0 10 * * *", timezone: "Asia/Tokyo" } });
});


it("retains runner cleanup after a failed archive and retries it", async () => {
  const x = await setup();
  const runner = await x.runners.create({ name: "Inbox", job: "Check", schedule });
  x.archive.mockRejectedValueOnce(new Error("offline"));
  await expect(x.runners.delete(runner.id)).rejects.toThrow("offline");
  expect(x.db.prepare("SELECT id FROM bot_runners WHERE id = ?").get(runner.id)).toBeTruthy();
  await x.runners.retryCleanup();
  expect(x.db.prepare("SELECT id FROM bot_runners WHERE id = ?").get(runner.id)).toBeUndefined();
  expect(x.threads.get(runner.threadId!)?.archivedAt).toBe(5);
});

it("retains failed creation rollback until the remote thread can be archived", async () => {
  const x = await setup();
  vi.spyOn(x.scheduler, "ensure").mockImplementationOnce(() => { throw new Error("offline"); });
  x.archive.mockRejectedValueOnce(new Error("offline"));
  await expect(x.runners.create({ name: "Inbox", job: "Check", schedule })).rejects.toThrow("offline");
  expect(x.db.prepare("SELECT id FROM bot_runners").all()).toHaveLength(1);
  await x.runners.retryCleanup();
  expect(x.db.prepare("SELECT id FROM bot_runners").all()).toHaveLength(0);
});


it("keeps the timezone when editing an adopted runner through unified automations", async () => {
  const x = await setup();
  x.add({ id: "thr_cron", title: "Tokyo" });
  x.started.push({ id: "thr_cron", title: "Tokyo", projectId: "proj_personal" });
  x.automations.push({ id: "cron", projectId: "proj_personal", name: "Tokyo", enabled: true, trigger: { triggerType: "schedule", cron: "0 8 * * *", timezone: "Asia/Tokyo" }, execution: { mode: "agent", targetThreadId: "thr_cron", prompt: "Check" } });
  const runner = await x.runners.adopt({ threadId: "thr_cron", automationId: "cron" });
  // Registrations made before timezone storage existed recover it from BB.
  x.db.prepare("UPDATE bot_runners SET timezone = NULL WHERE id = ?").run(runner.id);
  const auto = new Automations({ db: x.db, sdk: x.sdk, scheduler: x.scheduler, bot: () => ({ ...x.bot, primary: true, kind: "studio" }), changed: () => {}, heartbeat: { get: () => null, set: vi.fn(), automation: () => null }, runners: x.runners });
  const view = await auto.update({ id: runner.id, schedule: { type: "cron", cron: "0 10 * * *", timezone: "Asia/Tokyo" } });
  expect(view.schedule).toMatchObject({ timezone: "Asia/Tokyo", cron: "0 10 * * *" });
  expect(x.automations[0]).toMatchObject({ trigger: { timezone: "Asia/Tokyo", cron: "0 10 * * *" } });
});

it("retains adopted runner registration when removing its reporting note fails", async () => {
  const x = await setup();
  x.add({ id: "thr_cron", title: "Cron" });
  x.started.push({ id: "thr_cron", title: "Cron", projectId: "proj_personal" });
  x.automations.push({ id: "cron", projectId: "proj_personal", name: "Cron", enabled: true, trigger: { triggerType: "schedule", cron: "0 8 * * *" }, execution: { mode: "agent", targetThreadId: "thr_cron", prompt: "Check" } });
  const runner = await x.runners.adopt({ threadId: "thr_cron", automationId: "cron" });
  x.callRpc.mockRejectedValueOnce(new Error("offline"));
  await expect(x.runners.delete(runner.id)).rejects.toThrow("offline");
  expect(x.db.prepare("SELECT cleanup_pending FROM bot_runners WHERE id = ?").get(runner.id)).toEqual({ cleanup_pending: 1 });
  await x.runners.retryCleanup();
  expect(x.automations[0]).toMatchObject({ execution: { prompt: "Check" } });
});

it("reports failed phone push delivery instead of claiming success", async () => {
  const x = await setup();
  const runner = await x.runners.create({ name: "Inbox", job: "Check", schedule });
  x.callRpc.mockRejectedValueOnce(new Error("push offline"));
  await expect(x.runners.alert(runner.id, "Needs you")).rejects.toThrow("push offline");
  // A runner's urgent report says the push failed (the line was posted), not BB's raw error, so it isn't reported again.
  x.callRpc.mockRejectedValueOnce(new Error("push offline"));
  expect(await x.runners.report(runner.threadId!, { level: "urgent", summary: "Disk full" })).toMatch(/^Told the user; the phone push failed/);
});

it.each(["offline", "invalid"])("does not publish an empty schedule for an adopted runner on %s reads", async (failure) => {
  const x = await setup();
  await adopted(x);
  const before = await x.runners.list();
  x.callRpc.mockImplementationOnce(async () => { if (failure === "offline") throw new Error("offline"); return [{}] as never; });
  await expect(x.runners.list()).rejects.toThrow();
  expect(await x.runners.list()).toEqual(before);
});


it("lists an adopted runner, with no next run, while bb's automations plugin is off (a BB Studio copy)", async () => {
  const x = await setup();
  await adopted(x);
  x.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "automations", enabled: false }] }) as never);
  x.callRpc.mockImplementation(async () => { throw Object.assign(new Error('plugin "automations" is not running'), { status: 503 }); });
  expect((await x.runners.list()).map((runner) => [runner.name, runner.nextRunAt])).toEqual([["Project Lead", null]]);
});

it("publishes sidebar invalidation after creating, updating and deleting a runner", async () => {
  const x = await setup();
  for (const mutate of [
    async () => { await x.runners.create({ name: "Security", job: "Check dependencies", schedule }); },
    async () => { await x.runners.update({ id: "Security", name: "Security audit" }); },
    async () => { await x.runners.delete("Security audit"); },
  ]) {
    const before = x.harness.realtimeSignals.length;
    await mutate();
    expect(x.harness.realtimeSignals.slice(before)).toContainEqual(expect.objectContaining({ channel: "studio-changed" }));
  }
  expect(await x.runners.list()).toEqual([]);
});

it("exposes the last run's failure separately from a previous successful report", async () => {
  const x = await setup();
  const runner = await x.runners.create({ name: "Security", job: "Check dependencies", schedule });
  await x.runners.report(runner.threadId!, { level: "tell", summary: "All clear" });
  await fire(x, runner.id);
  expect((await x.runners.list())[0]).toMatchObject({ lastRunStatus: "running" });
  x.scheduler.threadSettled(runner.threadId!, "failed", "The provider stopped.");
  expect((await x.runners.list())[0]).toMatchObject({ lastRunStatus: "failed", lastRunAt: x.clock.now, lastLevel: "tell" });
  expect(x.scheduler.runs({ owner: "runner", ownerId: runner.id })[0]).toMatchObject({ status: "failed", error: "The provider stopped." });
});


it("resolves machine ids and unique names, refuses ambiguous or missing names", async () => {
  const x = await setup();
  expect(await resolveRunnerMachine(x.sdk, "")).toBeNull();
  expect((await resolveRunnerMachine(x.sdk, "HOMELAB"))?.id).toBe("host_homelab");
  expect((await resolveRunnerMachine(x.sdk, "host_homelab"))?.name).toBe("homelab");
  await expect(resolveRunnerMachine(x.sdk, "missing")).rejects.toThrow("No machine");
  x.hosts.push({ id: "duplicate", name: "homelab", status: "connected" });
  await expect(resolveRunnerMachine(x.sdk, "homelab")).rejects.toThrow("ambiguous");
});

it("checks paths and Mac tools before creating, requires confirmation without making a row", async () => {
  const x = await setup();
  const input = { name: "Files", job: "Use Beeper and osascript for /Users/alex/mail and ~/notes", schedule, machine: "homelab" };
  const check = await x.runners.preflight(input);
  expect(check.warnings).toEqual(expect.arrayContaining([expect.stringContaining("/Users/alex/mail"), expect.stringContaining("Beeper"), expect.stringContaining("osascript")]));
  expect(x.pathsExist).toHaveBeenCalledWith({ hostId: "host_homelab", paths: ["/Users/alex/mail", "~/notes"] });
  await expect(x.runners.create(input)).rejects.toBeInstanceOf(RunnerPreflightError);
  expect(await x.runners.list()).toEqual([]);
  const runner = await x.runners.create({ ...input, confirm: true });
  expect(runner).toMatchObject({ machine: "host_homelab", machineName: "homelab" });
  expect(x.spawn).toHaveBeenCalledWith(expect.objectContaining({ environment: { type: "provider", environmentProviderId: "personal-workspace", inputs: null, machine: { type: "existing", hostId: "host_homelab" } } }));
});

it("blocks missing CLI and sign-in even when confirmed, installs only on the selected host", async () => {
  const x = await setup();
  const input = { name: "Files", job: "Check files", schedule, machine: "homelab", confirm: true };
  x.cli.codex.installed = false;
  await expect(x.runners.create(input)).rejects.toThrow("Install Codex on homelab");
  await x.runners.installProvider({ machine: "homelab" });
  expect(x.installProviderCli).toHaveBeenCalledWith({ hostId: "host_homelab", provider: "codex", actionKind: "install" });
  x.cli.codex.installed = true;
  x.providerStates.providers[0]!.status = "unauthenticated";
  await expect(x.runners.create(input)).rejects.toThrow("needs sign-in on homelab. Run codex login");
  expect(x.spawn).not.toHaveBeenCalled();
});

it("skips offline runs, alerts once per outage and clears state on reconnection", async () => {
  const x = await setup();
  const runner = await x.runners.create({ name: "Files", job: "Check files", schedule, machine: "homelab" });
  x.hosts[0]!.status = "disconnected";
  await x.runners.runNow(runner.id);
  await x.runners.runNow(runner.id);
  await x.runners.checkMachines();
  expect(sentTo(x, runner.threadId!)).toHaveLength(0);
  expect(sentTo(x, "bot1")).toHaveLength(1);
  expect((await x.runners.get(runner.id)).machineOffline).toBe(true);
  expect(x.runners.resumeTargets()[0]?.on).toBe(false);
  x.hosts[0]!.status = "connected";
  await x.runners.checkMachines();
  expect((await x.runners.get(runner.id)).machineOffline).toBe(false);
  await x.runners.runNow(runner.id);
  expect(sentTo(x, runner.threadId!)).toHaveLength(1);
  x.hosts[0]!.status = "disconnected";
  await x.runners.checkMachines();
  expect(sentTo(x, "bot1")).toHaveLength(2);
});

it("migrates the same row and automation with the last 3 reports, then archives; moves back too", async () => {
  const x = await setup();
  const runner = await x.runners.create({ name: "Files", job: "Check files", schedule });
  for (const summary of ["discard", "one", "two", "three"]) await x.runners.report(runner.threadId!, { level: "log", summary });
  const automationId = x.runners.automation(runner.id)!.id;
  const moved = await x.runners.migrate({ id: runner.id, machine: "homelab" });
  expect(moved).toMatchObject({ id: runner.id, machine: "host_homelab", name: runner.name, job: runner.job, schedule: runner.schedule, lastReport: "three" });
  expect(moved.threadId).not.toBe(runner.threadId);
  expect(x.runners.automation(runner.id)?.id).toBe(automationId);
  // The schedule follows the runner's row: its next run wakes the new thread, not the archived one.
  expect(trigger(x, runner.id)!.state).toBe("on");
  await fire(x, runner.id);
  expect(sentTo(x, moved.threadId!)).toHaveLength(1);
  expect(sentTo(x, runner.threadId!)).toHaveLength(0);
  x.scheduler.threadSettled(moved.threadId!, "succeeded");
  const text = (x.spawn.mock.calls.at(-1) as unknown as [{ input: { text: string }[] }])[0].input[0]!.text;
  expect(text).toContain("one\ntwo\nthree");
  expect(text).not.toContain("discard");
  expect(text).toContain("Don't run the job now");
  expect(x.threads.get(runner.threadId!)?.archivedAt).toBe(5);
  expect(x.db.prepare("SELECT bot_id FROM bot_hidden_threads WHERE thread_id = ?").get(moved.threadId)).toEqual({ bot_id: "bot_main" });
  const back = await x.runners.migrate({ id: runner.id, machine: null });
  expect(back.machine).toBeNull();
  await fire(x, runner.id);
  expect(sentTo(x, back.threadId!)).toHaveLength(1);
  expect(automationCalls(x)).toEqual([]);
  expect(x.spawn).toHaveBeenLastCalledWith(expect.objectContaining({ environment: { type: "project-default" } }));
});

it("refuses migration during a run or to an unready provider", async () => {
  const x = await setup();
  const runner = await x.runners.create({ name: "Files", job: "Check files", schedule });
  const old = x.threads.get(runner.threadId!)!;
  x.threads.set(old.id, { ...old, status: "active" });
  await expect(x.runners.migrate({ id: runner.id, machine: "homelab" })).rejects.toThrow("run is in progress");
  x.threads.set(old.id, { ...old, status: "idle" });
  x.cli.codex.installed = false;
  await expect(x.runners.migrate({ id: runner.id, machine: "homelab", confirm: true })).rejects.toThrow("Install Codex");
  expect(x.spawn).toHaveBeenCalledTimes(1);
  expect(x.archive).not.toHaveBeenCalled();
});

it("keeps the old runner intact after a spawn failure", async () => {
  const x = await setup();
  const runner = await x.runners.create({ name: "Files", job: "Check files", schedule });
  const before = trigger(x, runner.id);
  x.spawn.mockRejectedValueOnce(new Error("spawn failed"));
  await expect(x.runners.migrate({ id: runner.id, machine: "homelab" })).rejects.toThrow("spawn failed");
  expect((await x.runners.get(runner.id)).threadId).toBe(runner.threadId);
  // Its schedule is back on, with the next run it had.
  expect(trigger(x, runner.id)).toMatchObject({ state: "on", nextAt: before!.nextAt });
  expect(x.threads.get(runner.threadId!)?.archivedAt).toBeNull();
  expect(x.archive).not.toHaveBeenCalledWith({ threadId: runner.threadId });
});

it.each(["spawn", "retarget"])("keeps an adopted runner and its BB automation intact after %s failure", async failure => {
  const x = await setup();
  const runner = await adopted(x);
  const execution = structuredClone(x.automations[0]!.execution);
  if (failure === "spawn") x.spawn.mockRejectedValueOnce(new Error("spawn failed"));
  if (failure === "retarget") {
    const original = x.callRpc.getMockImplementation()!;
    x.callRpc.mockImplementation(async args => {
      if (args.method === "automations_update" && (args.input.execution as { targetThreadId?: string } | undefined)?.targetThreadId !== "thr_lead") throw new Error("retarget failed");
      return original(args);
    });
  }
  await expect(x.runners.migrate({ id: runner.id, machine: "homelab" })).rejects.toThrow(`${failure} failed`);
  expect((await x.runners.get(runner.id)).threadId).toBe(runner.threadId);
  expect(x.automations[0]!.execution).toEqual(execution);
  expect(x.automations[0]!.enabled).toBe(true);
  expect(x.threads.get(runner.threadId!)?.archivedAt).toBeNull();
  expect(x.archive).not.toHaveBeenCalledWith({ threadId: runner.threadId });
});

it("moves an adopted runner by pointing its BB automation at the new thread", async () => {
  const x = await setup();
  const runner = await adopted(x);
  const moved = await x.runners.migrate({ id: runner.id, machine: "homelab" });
  expect(x.automations[0]).toMatchObject({ enabled: true, execution: { targetThreadId: moved.threadId, environment: { type: "reuse", environmentId: `env_${moved.threadId}` } } });
  expect(trigger(x, runner.id)).toBeNull();
});

it("uses the target default directory when personal workspace is unavailable", async () => {
  const x = await setup();
  x.environmentProviders.splice(0);
  expect(await runnerEnvironment(x.sdk, "host_homelab")).toEqual({ type: "host", hostId: "host_homelab", workspace: { type: "unmanaged", path: null } });
});

it("records offline admission without sending a nested dispatch; the sweep alerts once", async () => {
  const x = await setup();
  const runner = await x.runners.create({ name: "Files", job: "Check files", schedule, machine: "homelab" });
  x.hosts[0]!.status = "disconnected";
  expect(await x.runners.available(runner.id, false)).toBe(false);
  expect(x.send).not.toHaveBeenCalled();
  await Promise.all([x.runners.checkMachines(), x.runners.checkMachines()]);
  expect(x.send).toHaveBeenCalledTimes(1);
});

it("ignores URL paths during preflight and respects host-specific provider availability", async () => {
  const x = await setup();
  const check = await x.runners.preflight({ machine: "homelab", job: "Check https://example.com/news and /srv/data" });
  expect(check.warnings).toEqual([]);
  expect(x.pathsExist).toHaveBeenCalledWith({ hostId: "host_homelab", paths: ["/srv/data"] });
  x.environmentProviders[0]!.machineAvailability = { host_homelab: { status: "unavailable" } } as never;
  expect(await runnerEnvironment(x.sdk, "host_homelab")).toMatchObject({ type: "host", hostId: "host_homelab" });
});

it("suspends the automation through an outage and resumes on reconnection without replaying a run", async () => {
  const x = await setup();
  const runner = await x.runners.create({ name: "Files", job: "Check files", schedule, machine: "homelab" });
  x.hosts[0]!.status = "disconnected";
  await x.runners.checkMachines();
  expect(trigger(x, runner.id)!.state).toBe("off");
  expect((await x.runners.get(runner.id))).toMatchObject({ state: "active", machineOffline: true });
  await x.runners.checkMachines();
  expect(x.send).toHaveBeenCalledTimes(1);
  // Runs that came due during the outage are not replayed when it ends.
  x.clock.now += 2 * 60 * 60_000;
  await x.engine.tick();
  x.hosts[0]!.status = "connected";
  await x.runners.checkMachines();
  expect(trigger(x, runner.id)).toMatchObject({ state: "on", nextAt: nextRun({ type: "cron", cron: "*/15 * * * *" }, x.clock.now, localZone()) });
  expect((await x.runners.get(runner.id)).machineOffline).toBe(false);
  await x.engine.tick();
  expect(sentTo(x, runner.threadId!)).toEqual([]);
});

it("keeps a user's pause during an outage and across reconnection", async () => {
  const x = await setup();
  const runner = await x.runners.create({ name: "Files", job: "Check files", schedule, machine: "homelab" });
  x.hosts[0]!.status = "disconnected";
  await x.runners.checkMachines();
  await x.runners.setState(runner.id, "paused");
  x.hosts[0]!.status = "connected";
  await x.runners.checkMachines();
  expect(trigger(x, runner.id)!.state).toBe("off");
  expect((await x.runners.get(runner.id)).state).toBe("paused");
});


it("recovers pre-buffer reports from the old thread for migration", async () => {
  const x = await setup();
  const runner = await x.runners.create({ name: "Files", job: "Check files", schedule });
  x.timeline.mockResolvedValue({ rows: [1, 2, 3, 4].map(n => ({ kind: "turn", children: [{ kind: "work", workKind: "tool", toolName: "mcp__studio__runner_report", toolArgs: { summary: `old ${n}` }, createdAt: n }] })) });
  await x.runners.migrate({ id: runner.id, machine: "homelab" });
  const text = (x.spawn.mock.calls.at(-1) as unknown as [{ input: { text: string }[] }])[0].input[0]!.text;
  expect(text).toContain("old 2\nold 3\nold 4");
  expect(text).not.toContain("old 1");
});

it("with runs as tasks: each run is a child task of the runner's task, a report lands on it, and runner_report says the same as before", async () => {
  let tasks: AutomationTasks | null = null;
  const x = await setup({ reported: (runnerId, threadId, level, summary) => tasks!.report(runnerId, threadId, level, summary) });
  tasks = new AutomationTasks(new TaskStore(x.db, () => {}), { sources: () => readSources(x.db, [{ id: "bot_main", name: "Jarvis", threadId: "bot1", heartbeatKey: null }]) });
  x.scheduler.onRunStart((key, threadId) => tasks!.started(key, threadId));
  const { id, threadId } = await x.runners.create({ name: "Inbox", job: "Check mail.", schedule });
  expect(tasks.sync()).toMatchObject({ created: 1 });
  x.send.mockClear();
  await fire(x, id);
  const prompt = sentTo(x, threadId!).at(-1)!.input[0]!.text;
  const store = new TaskStore(x.db);
  const [run] = store.children(parentIdOf(id));
  expect(run).toMatchObject({ owner: `thread:${threadId}`, state: "in_progress", automation: { role: "run", thread: threadId, sentAt: expect.any(Number) } });
  expect(prompt).toContain(`Your job: Check mail.`);
  expect(prompt).toContain("runner_report records this run's result.");
  expect(await x.runners.report(threadId!, { level: "log", summary: "Two newsletters." })).toBe("Logged. Then reply exactly [PASS].");
  expect(store.get(run!.id)).toMatchObject({ state: "done", progress: { line: "Two newsletters." } });
  expect(await x.runners.report(threadId!, { level: "urgent", summary: "The payment failed." })).toBe("Told the user and pushed to their phone. Then reply exactly [PASS].");
  const urgent = store.children(parentIdOf(id)).find((t) => t.owner === "patrick")!;
  expect(urgent).toMatchObject({ state: "waiting", needs: "The payment failed.", attention: { queue: "surfaced" } });
  const note = (x.send.mock.calls.at(-1) as unknown as [{ input: { text: string }[] }])[0].input[1]!.text;
  expect(note).toBe(`${TRIAGE_NOTE} ${URGENT_RUN_NOTE(urgent.id)}`);
  expect(x.calls.filter((call) => call.pluginId === "mobile")).toHaveLength(1);
  await x.runners.setState(id, "paused");
  tasks.sync();
  expect(store.get(parentIdOf(id))).toMatchObject({ state: "waiting", schedule: { paused: true } });
});

it("FM: a paused Bot's runners wait: the run is skipped with the reason, and they run again on Resume", async () => {
  const x = await setup();
  const runner = await x.runners.create({ name: "Inbox", job: "Check mail.", schedule });
  x.scheduler.threadSettled(runner.threadId!, "succeeded", "[PASS]");
  x.bot.state = "paused";
  x.send.mockClear();
  // Before: the run went to the runner and its reports into the paused Bot's Main.
  await fire(x, runner.id);
  expect(sentTo(x, runner.threadId!)).toEqual([]);
  expect(x.scheduler.runs({ owner: "runner", ownerId: runner.id })[0]).toMatchObject({ status: "skipped", error: expect.stringContaining("Jarvis is paused, so its runners wait") });
  expect(trigger(x, runner.id)?.state).toBe("on");
  x.bot.state = "active";
  await fire(x, runner.id);
  expect(sentTo(x, runner.threadId!)).toHaveLength(1);
});

it("FM: a runner whose thread was deleted gets a new thread and keeps running, instead of turning off", async () => {
  const x = await setup();
  x.scheduler.onThreadGone((threadId) => x.runners.rescue(threadId));
  const runner = await x.runners.create({ name: "Inbox", job: "Check mail.", schedule });
  const old = runner.threadId!;
  x.threads.delete(old);
  await fire(x, runner.id);
  const now = (await x.runners.get(runner.id)).threadId!;
  expect(now).not.toBe(old);
  expect(x.spawn).toHaveBeenLastCalledWith(expect.objectContaining({ visibility: "hidden", title: "Inbox · Runner", pluginMetadata: { runner: runner.id, bot: "bot_main" } }));
  expect(trigger(x, runner.id)?.state).toBe("on");
  // Archived and turned off before (no rescue hooked): Resume makes a new thread rather than going off again at the next run.
  x.threads.set(now, { ...x.threads.get(now)!, archivedAt: 9 } as never);
  await x.runners.setState(runner.id, "paused");
  const resumed = await x.runners.setState(runner.id, "active");
  expect(resumed.threadId).not.toBe(now);
  expect(resumed.state).toBe("active");
});

it("FM: a runner whose machine was removed (not just offline) says so and what to do, not \"until it reconnects\"", async () => {
  const x = await setup();
  await x.runners.create({ name: "Files", job: "Check files", schedule, machine: "homelab" });
  // The machine removed from BB: hosts.get answers not found.
  x.hosts.splice(0, 1);
  await x.runners.checkMachines();
  const lines = sentTo(x, "bot1").map((each) => each.input[0]!.text);
  expect(lines).toEqual([expect.stringContaining("Machine removed: homelab")]);
  expect(lines[0]).toContain("move \"Files\" to another machine");
  expect(lines[0]).not.toContain("until it reconnects");
});

it("FM (#9): making a runner when the Main is gone or has no model says so with the action", async () => {
  const x = await setup();
  x.threads.delete("bot1");
  await expect(x.runners.create({ name: "Inbox", job: "Check mail.", schedule })).rejects.toThrow("Jarvis's Main conversation is gone. Pick a Main in Bot settings");
  // No model, and its provider's catalog can't be read: nothing to fall back on.
  x.add({ id: "bot1", title: "Jarvis", providerId: null as never });
  await expect(x.runners.create({ name: "Inbox", job: "Check mail.", schedule })).rejects.toThrow("Jarvis's Main conversation has no model yet. Choose one in it");
  expect(await x.runners.list()).toEqual([]);
});

it("bounds concurrency in list() and hideThreads() while preserving order and counts", async () => {
  const x = await setup();
  for (let i = 0; i < 10; i += 1) {
    const name = `R${String(i).padStart(2, "0")}`;
    await x.runners.create({ name, job: `Job ${i}`, schedule });
    // Give each row a distinct created_at so ORDER BY created_at, id is deterministic
    // even when consecutive creates land in the same millisecond.
    x.db.prepare("UPDATE bot_runners SET created_at = ? WHERE name = ?").run(1_000 + i, name);
  }
  // Reset hidden = 0 so hideThreads() hides all 10 concurrently (bounded to 6).
  x.db.prepare("UPDATE bot_runners SET hidden = 0").run();
  let inFlightHide = 0;
  let maxHide = 0;
  const origUpdate = x.update.getMockImplementation()!;
  x.update.mockImplementation(async (args) => {
    inFlightHide += 1;
    maxHide = Math.max(maxHide, inFlightHide);
    await new Promise((r) => setTimeout(r, 15));
    inFlightHide -= 1;
    return origUpdate(args);
  });
  expect(await x.runners.hideThreads()).toBe(10);
  expect(maxHide).toBeGreaterThanOrEqual(2);
  expect(maxHide).toBeLessThanOrEqual(6);

  // list() bounds concurrent threads.get() calls to <= 6 and preserves ORDER BY created_at, id
  // even when later runners resolve faster than earlier ones.
  let inFlightGet = 0;
  let maxGet = 0;
  const origGet = x.get.getMockImplementation()!;
  x.get.mockImplementation(async (args) => {
    inFlightGet += 1;
    maxGet = Math.max(maxGet, inFlightGet);
    const num = Number(args.threadId.replace(/\D+/g, "")) || 0;
    await new Promise((r) => setTimeout(r, 5 + ((10 - (num % 10)) * 2)));
    inFlightGet -= 1;
    return origGet(args);
  });

  const listed = await x.runners.list();
  expect(listed).toHaveLength(10);
  expect(maxGet).toBeGreaterThanOrEqual(2);
  expect(maxGet).toBeLessThanOrEqual(6);
  expect(listed.map((r) => r.name)).toEqual(Array.from({ length: 10 }, (_, i) => `R${String(i).padStart(2, "0")}`));
});

it("rolls back DB state during migrate() even when rollback RPCs fail, keeps the candidate thread then, and logs a failed old-thread archive", async () => {
  const warn = vi.fn();
  const x = await setup({ warn });
  const runner = await adopted(x);
  const original = x.callRpc.getMockImplementation()!;
  let updateCalls = 0;
  x.callRpc.mockImplementation(async (args) => {
    if (args.method === "automations_update") {
      updateCalls++;
      // Succeed on the forward retarget, fail on the rollback update.
      if (updateCalls === 2) throw new Error("rollback update failed");
    }
    if (args.method === "automations_resume") {
      throw new Error("resume failed");
    }
    return original(args);
  });
  const failed = x.runners.migrate({ id: runner.id, machine: "homelab" });
  await expect(failed).rejects.toThrow("resume failed");
  await expect(failed).rejects.toThrow(/couldn't be pointed back at the old thread \(rollback update failed\)/);
  // DB was still rolled back to the old thread despite rollback RPC failures.
  expect((await x.runners.get(runner.id)).threadId).toBe(runner.threadId);
  expect((await x.runners.get(runner.id)).machine).toBeNull();
  // The automation may still target the candidate, so it is not archived; the failure is logged.
  const candidate = x.spawn.mock.results.at(-1)!.value as Promise<{ id: string }>;
  const candidateId = (await candidate).id;
  expect(x.archive).not.toHaveBeenCalledWith({ threadId: candidateId });
  expect(x.threads.get(candidateId)?.archivedAt ?? null).toBeNull();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining(`The new thread ${candidateId} is kept`));

  // Now allow migration to commit, but fail the post-commit archive of the old thread.
  x.callRpc.mockImplementation(original);
  x.archive.mockRejectedValueOnce(new Error("archive failed"));
  const moved = await x.runners.migrate({ id: runner.id, machine: "homelab" });
  expect(moved.machine).toBe("host_homelab");
  expect(moved.threadId).not.toBe(runner.threadId);
  expect(warn).toHaveBeenLastCalledWith(expect.stringContaining(`its old thread ${runner.threadId} couldn't be archived: archive failed`));
});

it("archives the candidate thread when the move fails and the automation was restored", async () => {
  const x = await setup();
  const runner = await adopted(x);
  const original = x.callRpc.getMockImplementation()!;
  x.callRpc.mockImplementation(async (args) => {
    if (args.method === "automations_resume") throw new Error("resume failed");
    return original(args);
  });
  await expect(x.runners.migrate({ id: runner.id, machine: "homelab" })).rejects.toThrow(/^resume failed$/);
  const candidateId = (await (x.spawn.mock.results.at(-1)!.value as Promise<{ id: string }>)).id;
  expect(x.archive).toHaveBeenCalledWith({ threadId: candidateId });
  expect((x.automations[0]!.execution as { targetThreadId?: string }).targetThreadId).toBe(runner.threadId);
});

it("deduplicates concurrent rescue() calls for the same gone thread", async () => {
  const x = await setup();
  const runner = await x.runners.create({ name: "Files", job: "Check files", schedule });
  const goneId = runner.threadId!;
  const spawnsBefore = x.spawn.mock.calls.length;
  let releaseSpawn!: () => void;
  const gate = new Promise<void>((resolve) => { releaseSpawn = resolve; });
  const realSpawn = x.spawn.getMockImplementation()!;
  x.spawn.mockImplementation(async (input: any) => {
    await gate;
    return realSpawn(input);
  });

  const first = x.runners.rescue(goneId);
  const second = x.runners.rescue(goneId);
  releaseSpawn();
  const [a, b] = await Promise.all([first, second]);
  expect(a).toBeTruthy();
  expect(a).toBe(b);
  expect(x.spawn.mock.calls.length).toBe(spawnsBefore + 1);
});

it("liveThread: a runner's thread, a new one once it is archived, and none once the runner is deleted", async () => {
  const x = await setup();
  const runner = await x.runners.create({ name: "Comms", job: "Sweep the inbox.", schedule });
  const first = runner.threadId!;
  expect(await x.runners.liveThread(runner.id)).toBe(first);
  x.threads.set(first, { ...x.threads.get(first)!, archivedAt: 9 } as never);
  // Without rescue (the feed's background signals): nothing is started.
  const spawns = x.spawn.mock.calls.length;
  expect(await x.runners.liveThread(runner.id, false)).toBeNull();
  expect(x.spawn.mock.calls.length).toBe(spawns);
  const next = await x.runners.liveThread(runner.id);
  expect(next).toBeTruthy();
  expect(next).not.toBe(first);
  expect((await x.runners.get(runner.id)).threadId).toBe(next);
  expect(x.runners.forThread(next)).toMatchObject({ id: runner.id });
  await x.runners.delete(runner.id);
  expect(await x.runners.liveThread(runner.id)).toBeNull();
  expect(x.runners.byId(runner.id)).toBeNull();
});
