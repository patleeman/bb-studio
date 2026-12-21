import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { join } from "node:path";
import { bbFromFile } from "../automation-table";
import { Automations } from "../automations";
import { alertBot } from "../bot/alert";
import type { Bots } from "../bot/bot";
import type { BotMaintenance } from "../bot/maintenance";
import { BotOwnedThreads } from "../bot/owned";
import { errorText } from "../hub";
import { STUDIO_PLUGIN_ID } from "../kit/contract";
import type { ProjectLeads } from "../project-lead";
import type { AutomationTasks } from "../tasks/automations";
import { tasksUnavailable } from "../tasks/store";
import type { TriggerEngine } from "../triggers/engine";
import type { EngineScheduler } from "../triggers/scheduler";
import { STUDIO_LINE_NOTE } from "./bots-core";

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
  getResumeSweep: () => () => void;
  getThreadResumeSweep: () => () => void;
  getMaintenance: () => BotMaintenance;
}

/**
 * Wires Bot-owned thread hiding and sweeps, and Bot automations.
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
  getResumeSweep,
  getThreadResumeSweep,
  getMaintenance,
}: RunnersAutomationsDeps) {
  // Every thread a Bot uses (its chain, what the chain spawned, runs of
  // automations it or its threads made) lives under it, out of BB's thread
  // list (src/bot-owned.ts): hidden as they're made or assigned, plus a sweep
  // at startup and every five minutes.
  const ownedThreads = new BotOwnedThreads({
    db,
    sdk: bb.sdk,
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
  sweepOwned();
  // A Bot's automations (src/automations.ts): check-ins, reminders, and watchers.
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
  });

  return {
    ownedThreads,
    automations,
  };
}
