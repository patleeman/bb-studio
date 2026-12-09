import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { join } from "node:path";
import { readImportedAt } from "../automation-table";
import type { Automations } from "../automations";
import { Bots } from "../bot/bot";
import type { BotOwnedThreads } from "../bot/owned";
import type { SideThreads } from "../bot/side-threads";
import { BotSignal } from "../bot/signal";
import { BOT_THREADS_CHANNEL } from "../bot/threads-contract";
import type { registerBotThreads } from "../bot/threads-server";
import { errorText } from "../hub";
import type { registerPages } from "../pages/server";
import { PRESENCE_CHECK_CHANNEL, PresenceCheckRouter } from "../presence/check-router";
import { PresenceService } from "../presence/service";
import { PresenceStore } from "../presence/store";
import { ProjectLeads } from "../project-lead";
import { alertBot, type Runners } from "../runners";
import type { SkillLearning } from "../skill-learning";
import { THEME_GPU_CHANNEL } from "../theme/gpu";
import { ThemeGpuRouter } from "../theme/gpu-server";
import { ThemeService } from "../theme/service";
import { ThemeStore } from "../theme/store";
import type { EngineScheduler } from "../triggers/scheduler";
import type { RefuseAsk } from "../ask/lock";
import { PROFILES_CHANGED_CHANNEL } from "../ask/contract";
import type { ProfileStore } from "../ask/profiles";

/** The note on a "stopped after failing" line in a Bot's chat: the Bot triages it (docs/needs-you/REDO.md). */
export const STOPPED_NOTE = "Studio notice: something you own stopped after failing. You decide what the user sees: if you can fix it (resume it, retry it), do. If the user must act, tell them in one or two short lines what stopped and what to do. If it needs nothing from them, reply exactly [PASS].";
/** A Studio alert line the user reads as is: the Bot doesn't answer it. */
export const STUDIO_LINE_NOTE = "Studio notice, already shown to the user as is. Don't reply or acknowledge it; reply exactly [PASS].";

export interface BotsCoreDeps {
  bb: BbPluginApi;
  db: ReturnType<BbPluginApi["storage"]["database"]>;
  scheduler: EngineScheduler;
  pages: ReturnType<typeof registerPages>;
  tagsChanged: () => void;
  getLearning: () => SkillLearning;
  getSideThreads: () => SideThreads;
  getOwnedThreads: () => BotOwnedThreads;
  getBotThreads: () => ReturnType<typeof registerBotThreads>;
  getRunners: () => Runners;
  getAutomations: () => Automations;
  getAskProfiles?: () => ProfileStore | null;
  /** Refuses an Instant chat (src/ask/lock.ts) in every path here that changes a thread it is given. */
  refuseAsk: RefuseAsk;
}

/**
 * Wires project leads, the Bot store and realtime signal, theme/presence
 * services, and the `themeBot` / `postToBot` / `automationBot` helpers.
 */
export function setupBotsCore({
  bb,
  db,
  scheduler,
  pages,
  tagsChanged,
  getLearning,
  getSideThreads,
  getOwnedThreads,
  getBotThreads,
  getRunners,
  getAutomations,
  getAskProfiles,
  refuseAsk,
}: BotsCoreDeps) {
  const themes = new ThemeStore(db);
  // Each project's optional lead thread and its heartbeat (src/project-lead.ts).
  // The heartbeat of the personal project is the Bot's check-in, under its name.
  // A project's lead thread deleted or archived: one line in the Bot's chat with what to do, not a heartbeat that just stops.
  const leadLost = (projectId: string, why: "deleted" | "archived", heartbeatWasOn: boolean) => void (async () => {
    const bot = bots.stored();
    if (!bot?.threadId) return;
    const name = ((await bb.sdk.projects.list({ includePersonal: true }).catch(() => [])) as { id: string; name: string }[]).find((project) => project.id === projectId)?.name ?? projectId;
    await alertBot(bb.sdk, { botThreadId: bot.threadId, line: `⚠️ ${name}'s lead thread was ${why}${heartbeatWasOn ? ", so its heartbeat is off" : ""}. Pick a new lead in Studio › Setup › Project leads to turn it back on.`, note: STUDIO_LINE_NOTE });
  })().catch((error) => bb.log.warn(`Couldn't tell the Bot that ${projectId}'s lead is gone: ${errorText(error)}`));
  const projectLeads: ProjectLeads = new ProjectLeads({
    db,
    sdk: bb.sdk,
    refuseAsk,
    scheduler,
    changed: tagsChanged,
    personalPrompt: (): string => bots.prompt(),
    botPrompt: (key) => bots.promptFor(key),
    leadLost,
  });
  // The user's Bot (src/bot.ts): the personal project's lead, with a name, avatar and state.
  // Its Memory page is a Studio page in the personal project; a shared skill goes to BB's user skills.
  // When the BB Studio copy's import from bb ran (null without one), read at most every 30 s.
  const importedAt = (() => {
    let readAt = 0;
    let value: number | null = null;
    return () => {
      if (Date.now() - readAt > 30_000) {
        value = readImportedAt(bb.server.experimental_dataDir);
        readAt = Date.now();
      }
      return value;
    };
  })();
  const botSignal = new BotSignal((event) => bb.realtime.publish(BOT_THREADS_CHANNEL, event), 250);
  bb.onDispose(() => botSignal.dispose());
  const automationBot = (botId?: string) => {
    const bot = bots.stored(botId);
    return bot ? { id: bot.id, name: bot.name, threadId: bot.threadId, state: bot.state, primary: bot.primary !== false, kind: bot.kind ?? "studio" } : null;
  };
  const bots: Bots = new Bots({
    refuseAsk,
    importedAt,
    warn: (message) => bb.log.warn(message),
    db,
    sdk: bb.sdk,
    leads: projectLeads,
    changed: tagsChanged,
    presenceChanged: (botId) => botSignal.add([{ botId, kinds: ["presence"] }]),
    memory: {
      exists: (pageId) => { const page = pages.store.meta(pageId); return !!page && !page.archived_at; },
      // The old core profile page, read once to move its text into the always-on skill (src/core-skill-migrate.ts).
      markdown: (pageId) => pages.markdown(pageId),
      retitle: (pageId, from, to) => pages.retitle(pageId, from, to),
    },
    userSkillsDir: join(bb.server.experimental_dataDir, "skills"),
    providerStates: async () => {
      const { primaryHostId } = await bb.sdk.system.config();
      return (await bb.sdk.system.providerStates(primaryHostId ? { hostId: primaryHostId } : undefined)).providers;
    },
    // Side threads show as their reply's row, not as work the Bot started.
    hiddenThreads: () => new Set([...getLearning().reviewThreads(), ...getSideThreads().threadIds()]),
    ownedThreads: (botId) => getOwnedThreads().owned(botId),
    claimChains: () => getOwnedThreads().claimChains(),
    // Read when a Main moves, after the conversation records are registered below.
    mainMoved: (botId, threadId) => getBotThreads().store.setMain(botId, threadId),
    conversationBot: (threadId) => getBotThreads().store.get(threadId)?.botId ?? null,
    onRemoved: async (botId) => {
      getOwnedThreads().forgetBot(botId);
      botSignal.add([{ botId, kinds: ["conversations", "workers", "presence"] }]);
      const profiles = getAskProfiles?.();
      if (profiles) {
        try {
          if (await profiles.clearBot(botId)) bb.realtime.publish(PROFILES_CHANGED_CHANNEL, {});
        } catch (error) {
          bb.log.warn(`Delete Bot ${botId}: couldn't update Ask profiles: ${errorText(error)}`);
        }
      }
    },
    onArchived: (botId) => {
      botSignal.add([{ botId, kinds: ["conversations", "workers", "presence"] }]);
    },
    revive: (key) => scheduler.revive(key),
    runners: {
      threads: (botId) => getRunners().threads(botId),
      pauseAll: (botId, onPaused) => getRunners().pauseAll(botId, onPaused),
      restore: (id) => getRunners().restore(id),
      delete: (id, botId) => getRunners().delete(id, botId),
    },
    automations: {
      pauseAll: (botId, onPaused) => getAutomations().pauseAll(botId, onPaused),
      restore: (id) => getAutomations().restore(id),
      delete: (id, botId) => getAutomations().delete(id, botId),
      follow: async (botId) => { const bot = automationBot(botId); if (bot) await getAutomations().follow(bot); },
      scheduled: (botId) => getAutomations().scheduled(botId),
    },
  });
  const themeGpu = new ThemeGpuRouter((request) => { void bb.realtime.publish(THEME_GPU_CHANNEL, request as never); });
  bb.onDispose(() => themeGpu.dispose());
  const themeService = new ThemeService({
    store: themes,
    bots: () => bots.list().map((bot) => ({ id: bot.id, name: bot.name, appearance: bot.appearance ?? null })),
    setAppearance: (botId, appearance) => bots.setAppearance({ botId, appearance }),
    measure: (theme) => themeGpu.measure(theme),
  });
  const presenceChecks = new PresenceCheckRouter((request) => { void bb.realtime.publish(PRESENCE_CHECK_CHANNEL, request as never); });
  bb.onDispose(() => presenceChecks.dispose());
  const presenceService = new PresenceService({
    store: new PresenceStore(db),
    bots: () => bots.list().map((bot) => ({ id: bot.id, name: bot.name, presence: bots.presenceOf(bot.id) })),
    setPresence: async (botId, presence) => bots.setPresence({ botId, presence }),
    measure: (presence) => presenceChecks.measure(presence),
  });
  const themeBot = (ref: string | null | undefined, fallback: string | undefined): { id: string; name: string } | string => {
    const all = bots.list();
    if (!all.length) return "No Bots yet.";
    if (ref) {
      const wanted = ref.trim().toLowerCase();
      const found = all.find((bot) => bot.id === ref) ?? all.find((bot) => bot.name.toLowerCase() === wanted);
      return found ? { id: found.id, name: found.name } : `No Bot ${ref}. Bots: ${all.map((bot) => `${bot.name} (${bot.id})`).join(", ")}.`;
    }
    const found = all.find((bot) => bot.id === fallback) ?? all.find((bot) => bot.primary) ?? all[0]!;
    return { id: found.id, name: found.name };
  };
  const postToBot = async (text: string) => {
    const bot = bots.stored();
    // Plain words with the action: the Todos page and task tools show this as is.
    if (!bot) throw new Error("Make your Bot first; todos are posted in its chat.");
    if (bot.state !== "active") throw new Error(`${bot.name} is ${bot.state}. Resume it (Bot settings) and todos will be posted in its chat.`);
    if (!bot.threadId) throw new Error(`${bot.name} has no Main conversation. Pick one in Bot settings (or start a new one), and todos will be posted there.`);
    await bb.sdk.threads.send({ threadId: bot.threadId, mode: "auto", input: [{ type: "text", text, mentions: [], visibility: "agent-only" }] } as never);
  };

  return {
    themes,
    projectLeads,
    importedAt,
    botSignal,
    automationBot,
    bots,
    themeGpu,
    themeService,
    presenceChecks,
    presenceService,
    themeBot,
    postToBot,
  };
}
