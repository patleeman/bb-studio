import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { areaItemRef, Areas, leadsFrom, ownNameWords, runnersFrom, type AreaLead } from "../areas/areas";
import { registerAreas } from "../areas/register";
import { AreaStore } from "../areas/store";
import type { AutomationTableRow } from "../automation-table-contract";
import type { Automations } from "../automations";
import type { Bots } from "../bot/bot";
import type { registerBotThreads } from "../bot/threads-server";
import { errorText } from "../hub";
import { STUDIO_PLUGIN_ID, STUDIO_REALTIME_CHANNEL } from "../kit/contract";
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
import { registerToolGateway } from "../tool-gateway/server/register";
import type { TriggerEngine } from "../triggers/engine";
import type { EngineScheduler } from "../triggers/scheduler";
import { registerWorkCards } from "../work/register";

export interface TasksAndGatewayDeps {
  bb: BbPluginApi;
  db: ReturnType<BbPluginApi["storage"]["database"]>;
  bots: Bots;
  scheduler: EngineScheduler;
  studioSettings: StudioSettingsStore;
  tagsChanged: () => void;
  postToBot: (text: string) => Promise<void>;
  onToolGatewayRequested: () => void;
  getRunners: () => Runners;
  onAreaRunEnd: () => void;
}

/**
 * Registers loops, work cards, tasks, Tool Gateway, user tasks, and automation
 * tasks, along with the scheduler/thread listeners that settle them.
 */
export async function setupTasksAndGateway({
  bb,
  db,
  bots,
  scheduler,
  studioSettings,
  tagsChanged,
  postToBot,
  onToolGatewayRequested,
  getRunners,
  onAreaRunEnd,
}: TasksAndGatewayDeps) {
  // When a strand's "needs you" push went out, by Bot: Main's own reply push stays quiet for a few minutes after it.
  const taskPushedAt = new Map<string, number>();
  const loops = registerLoops(bb, db);
  // Old work cards' RPCs, for older phones. A task handed to the user doesn't push: a strand turning "needs you" does (src/strands/push.ts).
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
  // A request for an MCP server makes no to-do: it is "needs you" on its strand (src/strands/states.ts), which pushes once.
  const toolGateway = await registerToolGateway(bb, {
    db,
    dataDir: bb.server.experimental_dataDir,
    pluginId: STUDIO_PLUGIN_ID,
    todos: {
      create: async () => { onToolGatewayRequested(); return null; },
      close: async () => {},
    },
  });
  bb.onDispose(() => toolGateway.dispose());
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
    taskPushedAt,
    loops,
    taskThreads,
    linkStore,
    threadFacts,
    toolGateway,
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
  getAutomationTableFor,
}: AreasWiringDeps) {
  taskStep("adopt", () => {
    const moved = automationTasks.sync({ backup: true });
    if (moved.created || moved.updated || moved.closed) bb.log.info(`Automation tasks: ${moved.created} made, ${moved.updated} updated, ${moved.closed} closed; backup at ${moved.backup ?? "none"}.`);
    if (moved.backupError) bb.log.warn(`Automation tasks: the backup before mapping failed (${moved.backupError}); mapped anyway.`);
  });
  void threadFacts().then((facts) => { taskStep("links", () => linkAtStart(linkStore, facts, taskThreads, bb.log)); }, (error) => bb.log.warn(`Task links: threads could not be listed: ${errorText(error)}`));
  // No task is made for a new worker any more (strands replaced tasks): a worker joins the strand of the turn that started it.
  const areaStore = new AreaStore(db, () => { void bb.realtime.publish(STUDIO_REALTIME_CHANNEL, { pluginId: "studio" } as never); });
  const areaUserWords = ownNameWords();
  let areaLeads: AreaLead[] = [];
  let areaLeadsRead = false;
  const areas = new Areas(areaStore, new TaskStore(db), {
    bot: () => { const bot = bots.stored(); return bot ? { id: bot.id, name: bot.name } : null; },
    runners: () => runnersFrom(db),
    caller: (threadId) => {
      const runner = runners.forThread(threadId);
      if (runner) return { kind: "runner", runnerId: runner.id };
      const own = bots.forThread(threadId);
      if (own) return { kind: "bot", botId: own.id, main: true };
      const conversation = getBotThreads().store.conversationBot(threadId);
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
    areaLeadsRead = true;
    syncAreas("sync");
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
  // Areas' items that need the user, by the conversation their area reports into: a lead's own
  // conversation; a runner's, or the Bot's, the Main. Read at most every 15 seconds.
  let areaAskCache: { at: number; byThread: Map<string, { id: string; kind: "area"; label: string; at: number }[]> } | null = null;
  const areaAsks = (threadId: string) => {
    if (!areaAskCache || Date.now() - areaAskCache.at > 15_000) {
      const byThread = new Map<string, { id: string; kind: "area"; label: string; at: number }[]>();
      const primaryMain = (bots.list().find((bot) => bot.primary) ?? bots.list()[0])?.threadId ?? null;
      const list = areaLeadsRead ? taskStep("areas for strands", () => areas.list()) ?? [] : [];
      for (const area of list) {
        const home = area.owner.kind === "lead" ? area.owner.thread : area.owner.kind === "bot" ? bots.stored(area.owner.botId)?.threadId ?? null : primaryMain;
        if (!home) continue;
        const at = Math.max(area.lastRun ?? 0, area.updatedAt);
        const asks = area.open.filter((item) => item.needsUser).map((item) => ({ id: `area:${areaItemRef(area.id, item.title)}`, kind: "area" as const, label: `${area.name}: ${item.title}`, at }));
        if (asks.length) byThread.set(home, [...(byThread.get(home) ?? []), ...asks]);
      }
      areaAskCache = { at: Date.now(), byThread };
    }
    return areaAskCache.byThread.get(threadId) ?? [];
  };

  return {
    areas,
    areaStep,
    areaAsks,
  };
}
