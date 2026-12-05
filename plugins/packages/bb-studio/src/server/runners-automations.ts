import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { join } from "node:path";
import { bbFromFile } from "../automation-table";
import { Automations } from "../automations";
import type { Bots } from "../bot/bot";
import type { BotMaintenance } from "../bot/maintenance";
import { BotOwnedThreads } from "../bot/owned";
import { errorText } from "../hub";
import { STUDIO_PLUGIN_ID } from "../kit/contract";
import type { ProjectLeads } from "../project-lead";
import { alertBot, Runners, type RunnerLevel } from "../runners";
import type { AutomationTasks } from "../tasks/automations";
import { tasksUnavailable } from "../tasks/store";
import type { TriggerEngine } from "../triggers/engine";
import type { EngineScheduler } from "../triggers/scheduler";
import { STUDIO_LINE_NOTE } from "./bots-core";
import type { RefuseAsk } from "../ask/lock";
import type { ModelRouterService } from "../router/service";

export interface RunnersAutomationsDeps {
  bb: BbPluginApi;
  db: ReturnType<BbPluginApi["storage"]["database"]>;
  bots: Bots;
  projectLeads: ProjectLeads;
  scheduler: EngineScheduler;
  triggers: TriggerEngine;
  hostEvents: { listening: boolean };
  importedAt: () => number | null;
  tagsChanged: () => void;
  automationsChanged: () => void;
  automationBot: (botId?: string) => { id: string; name: string; threadId: string | null; state: "active" | "paused" | "stopped"; primary: boolean; kind: "studio" | "external" } | null;
  automationTasks: AutomationTasks;
  taskStep: <T>(name: string, work: () => T) => T | null;
  onAreaReported: (runnerId: string, level: RunnerLevel) => void;
  getResumeSweep: () => () => void;
  getThreadResumeSweep: () => () => void;
  getMaintenance: () => BotMaintenance;
  /** Refuses an Instant chat (src/ask/lock.ts) in every path here that changes a thread it is given. */
  refuseAsk: RefuseAsk;
  /** Capability & Usage Model Router (src/router/). */
  getRouter?: () => ModelRouterService | null;
}

/**
 * Wires Bot runners, Bot-owned thread hiding and sweeps, and Bot automations.
 */
export function setupRunnersAndAutomations({
  bb,
  db,
  bots,
  projectLeads,
  scheduler,
  triggers,
  hostEvents,
  importedAt,
  tagsChanged,
  automationsChanged,
  automationBot,
  automationTasks,
  taskStep,
  onAreaReported,
  getResumeSweep,
  getThreadResumeSweep,
  getMaintenance,
  refuseAsk,
  getRouter,
}: RunnersAutomationsDeps) {
  const resolveRole = async (input: { role: import("../router/shared").RouterRole; caller: string; requires?: import("../router/contract").RouterRequirements }) => {
    const router = getRouter?.();
    if (!router) return null;
    const res = await router.resolve(input);
    return res.ok && res.candidate ? { providerId: res.candidate.providerId, model: res.candidate.model } : null;
  };
  // The Bot's runners (src/runners.ts): long-lived threads on their own schedules, quiet unless they report.
  const runners: Runners = new Runners({
    db,
    sdk: bb.sdk,
    refuseAsk,
    scheduler,
    changed: automationsChanged,
    reported: (runnerId, threadId, level, summary) => {
      const note = taskStep("report", () => automationTasks.report(runnerId, threadId, level, summary));
      onAreaReported(runnerId, level);
      return note;
    },
    bot: (botId) => bots.stored(botId),
    startedThreads: (botId) => bots.started(botId),
    chain: (botId) => bots.chain(botId),
    botThreads: () => new Set(bots.list().flatMap((bot) => bots.chain(bot.id))),
    warn: (message) => bb.log.warn(message),
    resolveRole,
  });
  // Runner threads live under their Bot, out of BB's thread list: runners from
  // before (or a hide that failed) are hidden once; retried next startup.
  // Every thread a Bot uses (its chain, what the chain spawned, runs of
  // automations it or its threads made) lives under it, out of BB's thread
  // list (src/bot-owned.ts): hidden as they're made or assigned, plus a sweep
  // at startup and every five minutes.
  const ownedThreads = new BotOwnedThreads({
    db,
    sdk: bb.sdk,
    refuseAsk,
    changed: tagsChanged,
    log: (message) => bb.log.warn(message),
    bots: () => bots.list().map((bot) => ({ id: bot.id, chain: bots.chain(bot.id) })),
    // A thread the user handed a Bot: a line in its chat, and a note asking for a short read of it.
    handed: async (thread, botId) => {
      const bot = bots.stored(botId);
      if (!bot?.threadId) return;
      const link = thread.projectId ? `[${thread.title.replace(/[[\]]/g, "")}](/projects/${thread.projectId}/threads/${thread.id})` : `**${thread.title}**`;
      await alertBot(bb.sdk, {
        botThreadId: bot.threadId,
        line: `📥 Handed to you: ${link}`,
        note: `The user dragged this thread (${thread.id}) onto you in Studio's sidebar: it's yours now and lists under you. Read it (bb thread show ${thread.id}, bb thread output ${thread.id}) and reply in one or two short lines: what it's about and whether it waits on you or the user. Don't start work on it unless it plainly waits on you.`,
      });
    },
    skip: () => runners.threadIds(),
  });
  const sweepOwned = () => void ownedThreads.sweep().catch((error) => bb.log.warn(`Hiding Bot threads failed: ${errorText(error)}`));
  bb.events.on("thread.created", ({ thread }) => void ownedThreads.created(thread).catch(() => {}));
  // The same five-minute sweep turns back on automations BB turned off (resumeSweep, below).
  triggers.every("thread-sweeps", 5 * 60_000, () => {
    sweepOwned();
    getResumeSweep()();
    if (!hostEvents.listening) getThreadResumeSweep()();
  });
  bb.onDispose(() => { ownedThreads.dispose(); });
  void runners.hideThreads().catch((error) => bb.log.warn(`Hiding runner threads failed: ${errorText(error)}`)).finally(sweepOwned);
  // A Bot's automations (src/automations.ts): check-ins, reminders, watchers, and its runners in the same list.
  const automations: Automations = new Automations({
    db,
    sdk: bb.sdk,
    scheduler,
    changed: automationsChanged,
    findings: (watcherId, finding, raw, at, failed) => (tasksUnavailable(db) ? null : automationTasks.watcherRun(watcherId, finding, raw, at, failed)),
    bot: automationBot,
    notify: async (botId, line) => { const bot = bots.stored(botId); if (bot?.threadId) await alertBot(bb.sdk, { botThreadId: bot.threadId, line, note: STUDIO_LINE_NOTE }); },
    // With bb's automations plugin off (a BB Studio copy), watchers run here and bb's rows are read from its data file (src/automation-table.ts).
    bbFile: () => bbFromFile(join(bb.server.experimental_dataDir, "plugins", "automations", "data.db")),
    importedAt,
    watcherDir: join(bb.server.experimental_dataDir, "plugins", STUDIO_PLUGIN_ID, "watchers"),
    heartbeat: {
      get: (botId) => { const key = bots.heartbeatKey(botId); return key ? projectLeads.runs.get(key) : null; },
      set: async (botId, run) => { await bots.setRun({ botId, ...run }); },
      automation: (botId) => { const key = bots.heartbeatKey(botId); return key ? projectLeads.runs.automation(key) : null; },
    },
    runners: {
      list: (botId) => runners.list(botId),
      get: (id, botId) => runners.get(id, botId),
      create: (input, botId) => { bots.requireStudio(botId, "runners"); return runners.create(input, botId); },
      update: (input, botId) => runners.update(input, botId),
      setState: (id, state, botId) => runners.setState(id, state, botId),
      runNow: (id, botId) => runners.runNow(id, botId),
      delete: (id, botId) => runners.delete(id, botId),
      automation: (id) => runners.automation(id),
    },
    maintenance: {
      get: (botId) => {
        const view = getMaintenance().view(botId);
        const last = view.runs[0];
        return {
          paused: !view.settings.enabled,
          lastRunAt: last?.at ?? null,
          lastOutcome: last?.summary ?? null,
          nextRunAt: view.settings.enabled ? (() => { const next = new Date(); next.setHours(4, 0, 0, 0); if (next.getTime() <= Date.now()) next.setDate(next.getDate() + 1); return next.getTime(); })() : null,
        };
      },
      setPaused: async (botId, paused) => { await getMaintenance().set(botId, { enabled: !paused }); },
      run: async (botId) => { await getMaintenance().run(botId); },
    },
    resolveRole,
  });

  return {
    runners,
    ownedThreads,
    automations,
  };
}
