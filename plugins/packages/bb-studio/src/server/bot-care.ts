import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { AutoResume, type ResumeTarget } from "../auto-resume";
import type { Automations } from "../automations";
import type { Bots } from "../bot/bot";
import { BotCacheWarmer } from "../bot/cache";
import { BotMaintenance } from "../bot/maintenance";
import { BotNudges, nudgeReason, type NudgeOwner } from "../bot/nudge";
import type { BotOwnedThreads } from "../bot/owned";
import { SideThreads } from "../bot/side-threads";
import type { registerBotThreads } from "../bot/threads-server";
import { ALWAYS_ON_CAP } from "../core-skill";
import { arrangeFooterOnce } from "../footer-arrangement";
import { errorText } from "../hub";
import { cutOffByHost, listenForHostEvents } from "../kit/host-events";
import { registerMemory } from "../memory/register";
import { MemoryService } from "../memory/service";
import type { ProjectLeads } from "../project-lead";
import type { MoveHandoffs } from "../provider-move/handoff";
import { arrangeRailOnce } from "../rail-arrangement";
import { alertBot, type Runners } from "../runners";
import { SkillLearning } from "../skill-learning";
import { retireLegacyThemeOnce } from "../theme/legacy-theme";
import { ThreadResume, type ThreadOwner } from "../thread-resume";
import type { TriggerEngine } from "../triggers/engine";
import type { EngineScheduler } from "../triggers/scheduler";
import { STOPPED_NOTE } from "./bots-core";
import type { RefuseAsk } from "../ask/lock";

export interface BotCareDeps {
  bb: BbPluginApi;
  db: ReturnType<BbPluginApi["storage"]["database"]>;
  bots: Bots;
  projectLeads: ProjectLeads;
  runners: Runners;
  automations: Automations;
  ownedThreads: BotOwnedThreads;
  scheduler: EngineScheduler;
  triggers: TriggerEngine;
  hostEvents: { listening: boolean };
  tagsChanged: () => void;
  isDisposed: () => boolean;
  getSettingValues: () => Record<string, unknown>;
  getBotThreads: () => ReturnType<typeof registerBotThreads>;
  getMoveHandoffs: () => MoveHandoffs;
  /** Refuses an Instant chat (src/ask/lock.ts) in every path here that changes a thread it is given. */
  refuseAsk: RefuseAsk;
}

/**
 * Wires Bot recovery and care subsystems: AutoResume, BotNudges, ThreadResume
 * (+ host events), SideThreads, SkillLearning, MemoryService, startup UI/core
 * skill migrations, BotMaintenance, and BotCacheWarmer.
 */
export function setupBotCare({
  bb,
  db,
  bots,
  projectLeads,
  runners,
  automations,
  ownedThreads,
  scheduler,
  triggers,
  hostEvents,
  tagsChanged,
  isDisposed,
  getSettingValues,
  getBotThreads,
  getMoveHandoffs,
  refuseAsk,
}: BotCareDeps) {
  // BB automations (watchers', adopted runners') BB turned off after a
  // transient failure come back on (src/auto-resume.ts; Studio's own schedules
  // are skipped there), at most three times a day each; past that,
  // a line in the owning Bot's chat for it to triage. At startup, on the five-minute sweep, and soon after a
  // target thread goes idle or fails.
  const resumeTargets = (): ResumeTarget[] => [
    ...runners.resumeTargets().map((target) => ({ ...target, owner: "runner" as const })),
    ...bots.list().flatMap((bot) => {
      const key = bots.heartbeatKey(bot.id);
      const run = key ? projectLeads.runs.get(key) : null;
      const automation = key ? projectLeads.runs.automation(key) : null;
      return automation ? [{ automationId: automation.id, projectId: automation.projectId, botId: bot.id, owner: "checkin" as const, ownerId: "heartbeat", name: `${bot.name}'s check-in`, on: !!run?.enabled && bot.state === "active" }] : [];
    }),
    ...automations.resumeTargets().map((target) => ({ ...target, owner: "automation" as const })),
  ];
  const autoResume = new AutoResume({
    db,
    sdk: bb.sdk,
    targets: resumeTargets,
    log: (message) => bb.log.warn(message),
    resumed: (target, line) => { if (target.owner === "runner") runners.note(target.ownerId, line); else tagsChanged(); },
    exhausted: async (target, line) => {
      if (target.owner === "runner") { await runners.alert(target.ownerId, line); return; }
      tagsChanged();
      const bot = bots.stored(target.botId);
      if (bot?.threadId) {
        await alertBot(bb.sdk, {
          botThreadId: bot.threadId,
          line: `⚠️ ${line}`,
          note: STOPPED_NOTE,
          push: { botId: bot.id, title: `${bot.name} · ${target.name}`, body: line, coalesceKey: `auto-resume:${target.automationId}` },
        });
      }
    },
  });
  const resumeSweep = () => void autoResume.sweep().catch((error) => bb.log.warn(`Auto-resume failed: ${errorText(error)}`));
  bb.onDispose(() => autoResume.dispose());
  const resumeSoon = (threadId: string) => { if (runners.forThread(threadId) || bots.list().some((bot) => bot.threadId === threadId)) autoResume.later(); };
  bb.events.on("thread.idle", ({ thread }) => resumeSoon(thread.id));
  bb.events.on("thread.failed", ({ thread }) => resumeSoon(thread.id));
  resumeSweep();
  // Threads a host restart cut off (src/thread-resume.ts): resumed with a
  // marker, at most twice an hour each; past that, a line in the owning Bot's
  // chat for it to triage (a Bot's thread) or a phone push (any other).
  const botPushIds = (threadId: string) => getBotThreads().pushIds(threadId);
  const threadOwner = (threadId: string): ThreadOwner | null => {
    const bot = bots.list().find((each) => bots.chain(each.id).includes(threadId))
      ?? (() => { const runner = runners.forThread(threadId); return runner ? bots.stored(runner.bot_id) : null; })()
      ?? bots.list().find((each) => ownedThreads.owned(each.id).has(threadId));
    return bot ? { botId: bot.id, name: bot.name, threadId: bot.threadId ?? null, active: bot.state === "active" } : null;
  };
  // A thread a Bot owns starts waiting on an answer: one note to the Bot (src/bot-nudge.ts).
  // Owned: the Bot's chain, a runner, a thread it owns, or one started (up to a few levels) by any of those.
  const nudgeOwner = async (thread: { id: string }): Promise<NudgeOwner | null> => {
    const known = (id: string) => { const owner = threadOwner(id); return owner?.threadId ? { botId: owner.botId, botThreadId: owner.threadId, active: owner.active } : null; };
    const direct = known(thread.id);
    if (direct) return { ...direct, self: bots.list().some((bot) => bots.chain(bot.id).includes(thread.id)) };
    let ids = [thread.id];
    for (let depth = 0; depth < 4 && ids.length; depth++) {
      const parents = (await Promise.all(ids.map((id) => bb.sdk.threads.get({ threadId: id }).catch(() => null))))
        .flatMap((each) => each ? [each.parentThreadId, each.sourceThreadId, each.lifecycleOwnerThreadId].filter((id): id is string => !!id) : []);
      for (const id of parents) { const owner = known(id); if (owner) return { ...owner, self: false }; }
      ids = [...new Set(parents)];
    }
    return null;
  };
  // A worker's question goes to the conversation that started it (else Main),
  // which shows as needing the user until the worker stops waiting
  // (src/bot-threads.ts). A conversation's own question is its own mark.
  const conversationOwner = async (thread: { id: string }): Promise<NudgeOwner | null> => {
    const botThreads = getBotThreads();
    // An ask (src/ask/) is the user's quick question, answered in its own view: no nudge, no mark.
    if (botThreads.isAsk(thread.id)) return null;
    const rec = botThreads.store.get(thread.id);
    const bot = rec ? bots.stored(rec.botId) : null;
    if (rec && bot?.threadId) {
      if (rec.kind === "conversation") return { botId: bot.id, botThreadId: thread.id, active: bot.state === "active", self: true };
      const target = rec.ownerConversationId ? botThreads.store.get(rec.ownerConversationId) : null;
      return { botId: bot.id, botThreadId: target && target.archivedAt === null ? target.threadId : bot.threadId, active: bot.state === "active", self: false };
    }
    return nudgeOwner(thread);
  };
  const nudges = new BotNudges({
    db,
    sdk: bb.sdk,
    owner: conversationOwner,
    log: (message) => bb.log.warn(message),
    raised: (thread, owner, interaction) => { getBotThreads().store.setNeedsYou(owner.botThreadId, nudgeReason(thread, interaction), thread.id); },
    cleared: (threadId) => { getBotThreads().store.clearNeedsYouFrom(threadId); },
  });
  bb.events.on("interaction.pending", ({ thread, interaction }) => void nudges.pending(thread, interaction as never).catch((error) => bb.log.warn(`Bot nudge: ${errorText(error)}`)));
  bb.events.on("interaction.pending", ({ thread, interaction }) => void getBotThreads().approvalPush(thread, interaction as never).then((push) => push && bb.sdk.plugins.callRpc({
    pluginId: "mobile", method: "notify", outputSchema: z.unknown(), input: push as never,
  })).catch((error) => bb.log.warn(`Worker approval push failed: ${errorText(error)}`)));
  bb.events.on("thread.active", ({ thread }) => void nudges.settled(thread.id).catch(() => {}));
  bb.events.on("thread.idle", ({ thread }) => void nudges.settled(thread.id).catch(() => {}));
  const threadResume = new ThreadResume({
    db,
    sdk: bb.sdk,
    owner: threadOwner,
    skip: (threadId) => getBotThreads().isAsk(threadId),
    log: (message) => bb.log.warn(message),
    enabled: () => getSettingValues().autoResumeThreads !== false,
    exhausted: async (thread, owner, line) => {
      if (owner?.threadId) {
        tagsChanged();
        await alertBot(bb.sdk, {
          botThreadId: owner.threadId,
          line: `⚠️ ${line}`,
          note: STOPPED_NOTE,
          push: { botId: owner.botId, title: `${owner.name} · ${thread.title}`, body: line, coalesceKey: `thread-resume:${thread.id}` },
        });
        return;
      }
      await bb.sdk.plugins.callRpc({
        pluginId: "mobile",
        method: "notify",
        outputSchema: z.unknown(),
        input: { title: `Stopped: ${thread.title}`, body: line, kind: "turn-finished", threadId: thread.id, ...(thread.projectId ? { projectId: thread.projectId } : {}), coalesceKey: `thread-resume:${thread.id}`, ...botPushIds(thread.id) } as never,
      }).catch((error) => bb.log.warn(`Thread resume notice failed: ${errorText(error)}`));
    },
  });
  const threadResumeSweep = () => void threadResume.sweep().catch((error) => bb.log.warn(`Thread resume sweep failed: ${errorText(error)}`));
  bb.onDispose(() => threadResume.dispose());
  bb.events.on("thread.failed", ({ thread }) => threadResume.failed(thread.id));
  bb.events.on("thread.idle", ({ thread }) => threadResume.idle(thread.id));
  bb.events.on("thread.archived", ({ thread }) => threadResume.settled(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => threadResume.settled(thread.id));
  // On a BB with host events Studio hears about interrupted turns and host
  // daemons as they happen; otherwise it watches BB's realtime socket and
  // keeps the periodic sweeps.
  const checkMachinesNow = () => void runners.checkMachines().catch((error) => bb.log.warn(`Runner machines: ${errorText(error)}`));
  hostEvents.listening = listenForHostEvents(bb, {
    turnInterrupted: (threadId, reason) => { if (cutOffByHost(reason)) threadResume.failed(threadId); },
    hostConnected: () => { threadResume.hostConnected(); checkMachinesNow(); },
    hostDisconnected: () => checkMachinesNow(),
  });
  if (!hostEvents.listening && typeof bb.sdk.subscribe === "function") {
    try {
      const unsubscribe = bb.sdk.subscribe({ event: "host:changed", callback: (event) => { if (event.changes.includes("host-connected")) { threadResume.hostConnected(); checkMachinesNow(); } } });
      bb.onDispose(() => unsubscribe());
    } catch (error) { bb.log.warn(`Thread resume: no host events (${errorText(error)})`); }
  }
  threadResume.startup();
  // Skills that learn (src/skill-learning.ts): background reviews of a Bot's work; Maintenance owns curation.
  const learningBot = (bot: NonNullable<ReturnType<typeof bots.stored>>) => ({ id: bot.id, name: bot.name, threadId: bot.threadId, state: bot.state, kind: bot.kind ?? "studio" });
  // Side threads on a Bot's replies (src/bot-side-threads.ts).
  const sideThreads = new SideThreads({
    db,
    sdk: bb.sdk,
    changed: tagsChanged,
    botFor: (threadId) => bots.list().find((bot) => bots.chain(bot.id).includes(threadId)) ?? null,
  });
  for (const event of ["thread.idle", "thread.active"] as const) bb.events.on(event, ({ thread }) => void sideThreads.recount(thread.id).catch((error) => bb.log.warn(`Thread replies: ${errorText(error)}`)));
  void sideThreads.recountAll().catch((error) => bb.log.warn(`Thread replies: ${errorText(error)}`));
  // A side chat made on a Bot's chat (BB's side-chat plugin) becomes one of its side threads.
  bb.events.on("thread.created", ({ thread }) => void sideThreads.created(thread).catch((error) => bb.log.warn(`Side chat: ${errorText(error)}`)));
  bb.events.on("thread.active", ({ thread }) => sideThreads.touched(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => sideThreads.forget(thread.id));
  // A deleted thread: its handoff, delivery note and transcript folder go (src/provider-move/handoff.ts forget).
  bb.events.on("thread.deleted", ({ thread }) => void getMoveHandoffs().forget(thread.id).catch(() => undefined));
  // Archived from its menu (or BB's): the Bot's lists drop it, and bring it back unarchived.
  bb.events.on("thread.archived", ({ thread }) => sideThreads.touched(thread.id));
  bb.events.on("thread.unarchived", ({ thread }) => sideThreads.touched(thread.id));
  const learning: SkillLearning = new SkillLearning({
    db,
    sdk: bb.sdk,
    refuseAsk,
    changed: tagsChanged,
    bots: () => bots.list().map(learningBot),
    bot: (botId) => { const bot = bots.stored(botId); return bot ? learningBot(bot) : null; },
    conversations: (botId) => getBotThreads().store.conversations(botId).map((rec) => rec.threadId),
    skills: (botId) => bots.skills(botId).map((skill) => ({ name: skill.name, description: skill.description, body: bots.skill(skill.name, botId)?.body ?? "", state: skill.state ?? "active", pinned: !!skill.pinned, usedAt: skill.usedAt ?? null, updatedAt: skill.updatedAt, alwaysOn: !!skill.alwaysOn })),
    setState: (botId, name, state) => { bots.setSkillState(name, state, botId); },
    log: (message) => bb.log.warn(message),
  });
  // Memory (src/memory): each Bot's always-on skills in every conversation and worker, and the memory RPC kept for the phone.
  const memoryService: MemoryService = new MemoryService({
    bots: { list: () => bots.list() },
    alwaysOn: (botId) => bots.alwaysOnSkills(botId),
    onDemand: (botId) => bots.onDemandSkills(botId),
    // Studio's record of conversations and workers (src/bot-threads.ts) decides a thread's Bot and role first.
    botThread: (threadId) => { const rec = getBotThreads().store.get(threadId); return rec ? { botId: rec.botId, kind: rec.kind, isMain: rec.isMain, title: rec.title } : null; },
    sideBot: (threadId) => sideThreads.forThread(threadId)?.botId ?? null,
    ownedBot: (threadId) => bots.list().find((bot) => ownedThreads.owned(bot.id).has(threadId))?.id ?? null,
    chainBot: (threadId) => bots.list().find((bot) => bots.chain(bot.id).includes(threadId))?.id ?? null,
    ownBot: (threadId, metadata) => bots.forThread(threadId, metadata)?.id ?? null,
    runnerBot: (threadId, metadata) => runners.forThread(threadId, metadata)?.bot_id ?? null,
  });
  registerMemory(bb, {
    bot: (botId) => { const bot = botId ? bots.stored(botId) : bots.stored(); if (!bot) throw new Error(botId ? `No Bot "${botId}".` : "Make your Bot first."); bots.requireStudio(bot.id, "Memory"); return { id: bot.id, name: bot.name }; },
    alwaysOn: (botId) => bots.alwaysOnSkills(botId),
    budget: (botId) => bots.skillBudget(botId),
    oldPage: (botId) => bots.memoryPage(botId),
  });
  // The rail holds only BB's global things; Studio's pages open from the Bot sidebar (src/rail-arrangement.ts). Once per install.
  const railStart = setTimeout(() => {
    if (isDisposed()) return;
    void arrangeRailOnce({
      kv: bb.storage.kv,
      list: () => bb.sdk.system.uiPreferences.list() as never,
      set: (input) => bb.sdk.system.uiPreferences.set(input as never),
    }).catch((error: unknown) => bb.log.warn(`Studio couldn't arrange the rail: ${error instanceof Error ? error.message : String(error)}`));
  }, 3_000);
  bb.onDispose(() => clearTimeout(railStart));
  const footerStart = setTimeout(() => {
    if (isDisposed()) return;
    void arrangeFooterOnce({
      kv: bb.storage.kv,
      list: () => bb.sdk.system.uiPreferences.list() as never,
      set: (input) => bb.sdk.system.uiPreferences.set(input as never),
    }).catch((error: unknown) => bb.log.warn(`Studio couldn't arrange the sidebar footer: ${error instanceof Error ? error.message : String(error)}`));
    void retireLegacyThemeOnce({
      kv: bb.storage.kv,
      get: () => bb.sdk.theme.get(),
      set: (themeId) => bb.sdk.theme.set(themeId),
    }).catch((error: unknown) => bb.log.warn(`Studio couldn't move BB off the old BB Studio palette: ${error instanceof Error ? error.message : String(error)}`));
  }, 3_000);
  bb.onDispose(() => clearTimeout(footerStart));
  // Every Studio Bot gets its always-on core skill, from its core profile page when it has one (once; src/core-skill-migrate.ts).
  const coreSkillStart = setTimeout(() => {
    if (isDisposed()) return;
    let failed = false;
    for (const bot of bots.list()) {
      try {
        const moved = bots.ensureCore(bot.id);
        if (moved && moved.state !== "done") bb.log.info(`Always-on skill for ${bot.id}: ${moved.state} ${moved.skill} (${moved.chars} characters${moved.chars > ALWAYS_ON_CAP ? ", over the budget: kept whole" : ""}).`);
      } catch (error) { failed = true; bb.log.warn(`Always-on skill for ${bot.id}: ${error instanceof Error ? error.message : String(error)}`); }
    }
    // Then, and only when every Bot's copy is in (its marker), the retired memory tables go.
    if (!failed) {
      try {
        const retired = bots.retireMemoryTables();
        if (retired?.dropped.length) bb.log.info(`Retired memory tables dropped: ${retired.dropped.join(", ")}.`);
      } catch (error) { bb.log.warn(`Dropping the retired memory tables: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }, 2_500);
  bb.onDispose(() => clearTimeout(coreSkillStart));
  const maintenance = new BotMaintenance({
    db,
    sdk: bb.sdk,
    scheduler,
    changed: tagsChanged,
    bots: () => bots.list(),
    owned: (id) => ownedThreads.owned(id),
    refreshOwned: () => ownedThreads.sweep(),
    memory: (id) => { const core = bots.coreSkill(id); return core ? { id: core.name, markdown: core.body, updatedAt: core.updatedAt, totalChars: bots.skillBudget(id).chars, migrated: core.migrated, askedAt: core.tidyAskedAt } : null; },
    tidyAsked: (id, now) => bots.noteCoreTidyAsked(id, now),
    curate: (id, dryRun) => learning.curate(id, { dryRun }),
    automationPause: (id, botId) => automations.setState(id, "paused", botId),
    automationDelete: (id, botId) => automations.delete(id, botId),
    adoptable: (id) => runners.adoptable(id),
    alert: async (id, line) => { const bot = bots.stored(id); if (bot?.threadId) await alertBot(bb.sdk, { botThreadId: bot.threadId, line, note: "Maintenance alert, already shown to the user. Do not repeat or acknowledge it. Reply exactly [PASS]. Details are in Bot info → Maintenance." }); },
  });
  bb.events.on("thread.idle", ({ thread }) => {
    const bot = bots.list().find((b) => b.threadId === thread.id);
    if (bot) void bb.sdk.threads.events.list({ threadId: thread.id, order: "desc", limit: "1", types: ["client/turn/requested"] }).then((events) => {
      const key = bots.heartbeatKey(bot.id);
      const heartbeat = key ? projectLeads.runs.automation(key) : null;
      if (heartbeat && JSON.stringify(events[0]?.data ?? {}).includes(`[bb automation due:${heartbeat.id}]`)) return maintenance.tick(Date.now(), bot.id);
    }).catch((error) => bb.log.warn(`Maintenance after check-in: ${errorText(error)}`));
  });
  // Prompt-cache warming for Bot chats (src/bot-cache.ts): a tiny ping about
  // every 55 minutes while the user is around, and one compaction before the
  // cache expires once they've gone idle; nothing in the first 5 minutes.
  const warmer: BotCacheWarmer = new BotCacheWarmer({
    db,
    sdk: bb.sdk,
    pluginId: "studio",
    changed: tagsChanged,
    log: (message) => bb.log.warn(message),
    bots: () => bots.list().map((bot) => ({ id: bot.id, name: bot.name, state: bot.state, threadId: bot.threadId, kind: bot.kind ?? "studio" })),
    // Main plus the conversations active in the last two hours; idle ones go cold.
    conversations: () => getBotThreads().store.listed().flatMap((rec) => (rec.kind === "conversation" && !rec.isMain ? [{ botId: rec.botId, threadId: rec.threadId, lastActiveAt: Math.max(rec.latest?.at ?? 0, rec.createdAt) }] : [])),
  });
  bb.events.on("thread.idle", ({ thread }) => void warmer.idle(thread.id).catch(() => {}));
  bb.events.on("thread.failed", ({ thread }) => warmer.failed(thread.id));
  triggers.every("cache-warm", 60_000, () => warmer.tick().catch((error) => bb.log.warn(`Cache warming tick failed: ${errorText(error)}`)));

  return {
    resumeSweep,
    threadResumeSweep,
    botPushIds,
    nudges,
    sideThreads,
    learning,
    memoryService,
    maintenance,
    warmer,
  };
}
