import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { areaItemRef, Areas, leadsFrom, ownNameWords, runnersFrom, type AreaLead } from "../areas/areas";
import { registerAreas } from "../areas/register";
import { AreaStore } from "../areas/store";
import type { AutomationTableRow } from "../automation-table-contract";
import type { Automations } from "../automations";
import type { Bots } from "../bot/bot";
import type { registerBotThreads } from "../bot/threads-server";
import { errorText } from "../hub";
import type { AreaAsk } from "../needs-you/asks";
import { STUDIO_REALTIME_CHANNEL } from "../kit/contract";
import { rpcErrorStatus } from "../kit/server/index";
import { registerLoops } from "../loops/register";
import { scheduledContract, scheduledItems } from "../loops/scheduled";
import { PERSONAL_PROJECT_ID } from "../project-lead";
import type { Runners } from "../runners";
import { loopTimeZone } from "../settings/constants";
import type { StudioSettingsStore } from "../settings/store";
import { AutomationTasks, readSources } from "../tasks/automations";
import { asFact, linkAtStart, listThreadFacts, ThreadDirectory } from "../tasks/links";
import { registerTasks } from "../tasks/register";
import { SpawnLinks } from "../tasks/spawn";
import { assertTasksReady, TaskStore, tasksUnavailable } from "../tasks/store";
import { registerUserTasks } from "../tasks/user";
import type { TriggerEngine } from "../triggers/engine";
import type { EngineScheduler } from "../triggers/scheduler";
import { registerWorkCards } from "../work/register";

export interface TasksDeps {
  bb: BbPluginApi;
  db: ReturnType<BbPluginApi["storage"]["database"]>;
  bots: Bots;
  scheduler: EngineScheduler;
  studioSettings: StudioSettingsStore;
  tagsChanged: () => void;
  postToBot: (text: string) => Promise<void>;
  getRunners: () => Runners;
  onAreaRunEnd: () => void;
}

/**
 * Registers loops, work cards, tasks, user tasks, and automation tasks, along
 * with the scheduler/thread listeners that settle them.
 */
export function setupTasks({
  bb,
  db,
  bots,
  scheduler,
  studioSettings,
  tagsChanged,
  postToBot,
  getRunners,
  onAreaRunEnd,
}: TasksDeps) {
  const loops = registerLoops(bb, db);
  // Old work cards' RPCs, for older phones. A task handed to the user doesn't push: what needs the user goes to the Feed (src/needs-you).
  registerWorkCards(bb, db);
  const taskThreads = new ThreadDirectory(db);
  const linkStore = new TaskStore(db, () => { void bb.realtime.publish(STUDIO_REALTIME_CHANNEL, { pluginId: "studio" } as never); });
  const spawnLinks = new SpawnLinks({
    store: linkStore,
    dir: taskThreads,
    thread: async (threadId) => asFact(await bb.sdk.threads.get({ threadId }).catch(() => null)),
    log: (message) => bb.log.warn(message),
  });
  const threadFacts = () => listThreadFacts(bb.sdk as never);
  registerTasks(bb, db, postToBot, undefined, undefined, { links: spawnLinks, check: async () => (await userTasks.check()).problems });
  const userTasks = registerUserTasks(bb, db, {
    zone: () => loopTimeZone(process.env, studioSettings.current().todosTimeZone),
    dir: taskThreads,
    facts: threadFacts,
    thread: async (threadId) => (await bb.sdk.threads.get({ threadId })) as never,
    held: () => [],
  });
  const automationTasks = new AutomationTasks(new TaskStore(db, () => { void bb.realtime.publish(STUDIO_REALTIME_CHANNEL, { pluginId: "studio" } as never); }), {
    sources: () => readSources(db, bots.list().map((bot) => ({ id: bot.id, name: bot.name, threadId: bot.threadId, heartbeatKey: bots.heartbeatKey(bot.id) }))),
    log: (message) => bb.log.warn(message),
    zone: () => loopTimeZone(process.env, studioSettings.current().todosTimeZone),
    nudge: async (threadId, text) => { await bb.sdk.threads.send({ threadId, mode: "auto", input: [{ type: "text", text, mentions: [], visibility: "agent-only" }] } as never); },
  });
  const taskStep = <T,>(name: string, work: () => T): T | null => {
    if (tasksUnavailable(db)) return null;
    try { return work(); } catch (error) { bb.log.warn(`Automation tasks: ${name} failed: ${errorText(error)}`); return null; }
  };
  let automationSyncQueued = false;
  const syncAutomationTasks = () => {
    if (automationSyncQueued) return;
    automationSyncQueued = true;
    queueMicrotask(() => { automationSyncQueued = false; taskStep("sync", () => automationTasks.sync()); });
  };
  const automationsChanged = () => { tagsChanged(); syncAutomationTasks(); };
  scheduler.onRunStart((key, threadId) => taskStep("run start", () => automationTasks.started(key, threadId)));
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
    if (taskStep("run end", () => automationTasks.settle(thread.id, lastAssistantText, "succeeded")) || getRunners().forThread(thread.id)) onAreaRunEnd();
  });
  bb.events.on("thread.failed", ({ thread, error }) => {
    if (taskStep("run end", () => automationTasks.settle(thread.id, typeof error === "string" ? error : null, "failed")) || getRunners().forThread(thread.id)) onAreaRunEnd();
  });

  return {
    loops,
    taskThreads,
    linkStore,
    threadFacts,
    automationTasks,
    taskStep,
    syncAutomationTasks,
    automationsChanged,
  };
}

export interface AreasWiringDeps {
  bb: BbPluginApi;
  db: ReturnType<BbPluginApi["storage"]["database"]>;
  bots: Bots;
  runners: Runners;
  automations: Automations;
  studioSettings: StudioSettingsStore;
  triggers: TriggerEngine;
  automationTasks: AutomationTasks;
  taskStep: <T>(name: string, work: () => T) => T | null;
  syncAutomationTasks: () => void;
  linkStore: TaskStore;
  taskThreads: ThreadDirectory;
  threadFacts: () => ReturnType<typeof listThreadFacts>;
  getBotThreads: () => ReturnType<typeof registerBotThreads>;
  /** The Bot a thread is a conversation of (an ask counts), or null. */
  conversationBot?: (threadId: string) => string | null;
  getAutomationTableFor: (botId?: string) => Promise<{ rows: AutomationTableRow[] }>;
}

/**
 * Runs initial automation-task adoption and link reconciliation, registers
 * Areas and its periodic syncs, registers `loops.scheduled`, and returns the
 * `areaStep` and `areaAsks` helpers.
 */
export function setupAreas({
  bb,
  db,
  bots,
  runners,
  automations,
  studioSettings,
  triggers,
  automationTasks,
  taskStep,
  syncAutomationTasks,
  linkStore,
  taskThreads,
  threadFacts,
  getBotThreads,
  conversationBot,
  getAutomationTableFor,
}: AreasWiringDeps) {
  taskStep("adopt", () => {
    const moved = automationTasks.sync({ backup: true });
    if (moved.created || moved.updated || moved.closed) bb.log.info(`Automation tasks: ${moved.created} made, ${moved.updated} updated, ${moved.closed} closed; backup at ${moved.backup ?? "none"}.`);
    if (moved.backupError) bb.log.warn(`Automation tasks: the backup before mapping failed (${moved.backupError}); mapped anyway.`);
  });
  void threadFacts().then((facts) => { taskStep("links", () => linkAtStart(linkStore, facts, taskThreads, bb.log)); }, (error) => bb.log.warn(`Task links: threads could not be listed: ${errorText(error)}`));
  // No task is made for a new worker any more: a worker reports to the conversation that started it.
  const areaStore = new AreaStore(db, () => { void bb.realtime.publish(STUDIO_REALTIME_CHANNEL, { pluginId: "studio" } as never); });
  const areaUserWords = ownNameWords();
  let areaLeads: AreaLead[] = [];
  let areaLeadsRead = false;
  // Told once, when the areas are first read at start (Needs you checks then instead of minutes later).
  const areasReadListeners = new Set<() => void>();
  // Publishes like the other task stores: Handled closes an area item's task through it (handleItem).
  const areas = new Areas(areaStore, new TaskStore(db, () => { void bb.realtime.publish(STUDIO_REALTIME_CHANNEL, { pluginId: "studio" } as never); }), {
    bot: () => { const bot = bots.stored(); return bot ? { id: bot.id, name: bot.name } : null; },
    runners: () => runnersFrom(db),
    caller: (threadId) => {
      const runner = runners.forThread(threadId);
      if (runner) return { kind: "runner", runnerId: runner.id };
      const own = bots.forThread(threadId);
      if (own) return { kind: "bot", botId: own.id, main: true };
      const conversation = conversationBot ? conversationBot(threadId) : getBotThreads().store.conversationBot(threadId);
      return conversation && bots.stored(conversation) ? { kind: "bot", botId: conversation, main: false } : { kind: "thread" };
    },
    zone: () => loopTimeZone(process.env, studioSettings.current().todosTimeZone),
    leads: () => areaLeads,
    userWords: () => areaUserWords,
  });
  const areaStep = <T,>(name: string, work: () => T): T | null => (areaLeadsRead ? taskStep(`areas ${name}`, work) : null);
  const syncAreas = (why: string) => areaStep(why, () => { const out = areas.sync(); if (out.created.length) bb.log.info(`Areas: made ${out.created.join(", ")}.${out.problems.length ? ` Notes: ${out.problems.join("; ")}` : ""}`); return out; });
  registerAreas(bb, areas, (work) => { assertTasksReady(db); return work(); });
  const readAreaLeads = async () => {
    try {
      const projects = await bb.sdk.projects.list();
      const found = await Promise.all(leadsFrom(db, new Map(projects.map((p) => [p.id, p.name])), PERSONAL_PROJECT_ID).map(async (lead) => {
        const thread = await bb.sdk.threads.get({ threadId: lead.thread }).catch((error: unknown) => { if (rpcErrorStatus(error) === 404) return null; throw error; });
        return thread && !(thread as { archivedAt?: unknown }).archivedAt ? lead : null;
      }));
      areaLeads = found.filter((lead): lead is AreaLead => !!lead);
    } catch (error) { bb.log.warn(`Areas: leads could not be read; kept the last list: ${errorText(error)}`); }
    const first = !areaLeadsRead;
    areaLeadsRead = true;
    syncAreas("sync");
    if (first) for (const listener of areasReadListeners) listener();
  };
  void readAreaLeads();
  triggers.every("area-leads", 30 * 60_000, () => { void readAreaLeads(); });
  triggers.every("automation-tasks", 60_000, () => { syncAutomationTasks(); areaStep("sync", () => areas.sync()); });
  triggers.every("automation-tasks-prune", 60 * 60_000, () => { taskStep("prune", () => automationTasks.prune()); });
  bb.rpc.register(scheduledContract, {
    "loops.scheduled": async ({ threadId }) => ({
      items: scheduledItems({
        // To-dos are gone: none are listed, and a reminder is listed (and runs) as its automation.
        loops: [],
        bots: await Promise.all(bots.list().map(async (bot) => ({
          id: bot.id,
          name: bot.name,
          threadId: bot.threadId,
          primary: bot.primary !== false,
          automations: await automations.list(bot.id).catch(() => []),
          table: (await getAutomationTableFor(bot.id).catch(() => null))?.rows ?? [],
        }))),
        threadId,
      }),
    }),
  });
  // Areas' items that need the user, each with the thread its area reports into: a lead's own
  // conversation; a runner's, or the Bot's, the Main (the Needs you feed publisher, src/needs-you).
  // Null while they can't be read (the leads not read yet at start, the task tables unavailable):
  // unknown, not "none", so nothing that is open closes.
  const areaAsks = (): AreaAsk[] | null => {
    if (!areaLeadsRead) return null;
    const list = taskStep("areas that need the user", () => areas.list());
    if (!list) return null;
    const primaryMain = (bots.list().find((bot) => bot.primary) ?? bots.list()[0])?.threadId ?? null;
    const asks: AreaAsk[] = [];
    for (const area of list) {
      const open = area.open.filter((item) => item.needsUser);
      if (!open.length) continue;
      const home = area.owner.kind === "lead" ? area.owner.thread : area.owner.kind === "bot" ? bots.stored(area.owner.botId)?.threadId ?? null : primaryMain;
      // No Main to report into (none yet, or mid-handoff): unknown, so the area's open items don't close.
      if (!home) return null;
      // A runner's area is kept by its runner: told there when the user handles an item.
      const keeper = area.owner.kind === "runner" && area.owner.thread ? area.owner.thread : home;
      for (const item of open) asks.push({ threadId: home, ref: areaItemRef(area.id, item.title), area: area.name, item: item.title, at: item.sinceAt ?? 0, areaId: area.id, taskId: item.taskId, tellThread: keeper });
    }
    return asks;
  };

  // Handled on an area item (src/needs-you/marks.ts) is done here: its task closes as the user, the item leaves the list. Null while the task tables are unavailable.
  const handleAreaItem = (item: { areaId: string; title: string; taskId: string | null }) => taskStep("handle an area item", () => areas.handleItem(item.areaId, item.title, item.taskId));
  const handleAreaTask = (taskId: string) => taskStep("handle an area item's task", () => areas.handleTask(taskId));

  return {
    areas,
    areaStep,
    areaAsks,
    handleAreaItem,
    handleAreaTask,
    onAreasRead: (listener: () => void) => { if (areaLeadsRead) listener(); else areasReadListeners.add(listener); },
  };
}
