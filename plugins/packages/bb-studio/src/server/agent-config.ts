import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { experimental_PluginRpcRefusal } from "@get-bb/plugin-sdk";
import { studioInstructions } from "../agent-instructions";
import { ASK_INSTRUCTIONS } from "../ask/instructions";
import { AREA_TOOLS } from "../areas/register";
import { ARTIFACT_TOOLS } from "../artifacts/server";
import type { Bots } from "../bot/bot";
import { BOT_TELL_TOOLS } from "../bot/tell-tools";
import { DATASET_REVIEW_TOOLS } from "../dataset-review/shared";
import type { SideThreads } from "../bot/side-threads";
import { conversationInstructions } from "../bot/threads";
import type { registerBotThreads } from "../bot/threads-server";
import { CODE_TOOLS } from "../code/server";
import { leanFor, LeanStore } from "../context-lean";
import { contextLeanContract } from "../context-lean-contract";
import { CONTINUE_TOOL } from "../continue-new";
import { withTagHint } from "../create-tag-hint";
import { sessionTitlePrefix } from "../decisions/server/classifier";
import { DESIGN_TOOLS } from "../design/server";
import { DRAW_TOOLS } from "../draw/server";
import type { registerExploreBuiltin } from "../explore/server";
import { APP_TOOLS, appTools, familyTool, ToolBook, type AgentTool } from "../family-tools";
import { errorText } from "../hub";
import { IMAGE_GEN_TOOLS } from "../image-gen";
import type { ItemIndex } from "../item-index";
import { ITEM_TYPES, type ItemType } from "../item-model";
import { BUILTIN_KINDS, routingInstructions, type KindRoute, type KindSettingsStore } from "../kinds";
import { withMemory, type MemoryService } from "../memory/service";
import { createMergedShownCache, INTERNAL_RENAMES, mergedTools, presentScope } from "../merged-tools";
import { MINI_TOOLS } from "../minis/server";
import { PAGE_TOOLS } from "../pages/server";
import { PRESENCE_TOOLS } from "../presence/agent-tools";
import { MESSAGE_REACTION_TOOLS } from "../reactions/badges-server";
import { ROUTER_TOOLS } from "../router/tools";
import type { ProjectLeads } from "../project-lead";
import { isAcpAgent, noteCatalog } from "../provider-family";
import type { Runners } from "../runners";
import { REVIEW_TOOLS, type SkillLearning } from "../skill-learning";
import { slim, slimmedIfSmaller } from "../slim-schema";
import { TagStore } from "../tags";
import { TALK_TOOLS } from "../talk/server";
import { THEME_TOOLS } from "../theme/agent-tools";
import { ToolDeliveryStore } from "../tool-delivery";
import { requireAppWindow } from "../app-window";
import { withToolLabel } from "../tool-labels";
import { ON_DEMAND_EXTRAS, scopeEntries, scopeTools, trioInstructions, type Scope, type ScopeKind } from "../tool-scope";
import { registerScopedTools, ScopeMemory } from "../tool-scope-tools";
import { WORKBENCH_TOOLS } from "../workbench-agent/server";

// Internal handlers kept in toolBook for pages_* / apps_* / legacy tests, not exposed to agent sessions.
const INTERNAL_ONLY_TOOLS = new Set([
  "artifacts_save", "artifacts_list", "artifacts_read", "artifacts_live",
  "minis_create", "minis_list", "minis_read", "minis_live",
  "work_card_create", "work_card_update", "work_card_get",
  "design_list", "design_read", "design_create",
  "whiteboard_list", "whiteboard_get", "whiteboard_create",
]);

const BOT_TOOLS = ["bot_get", "bot_profile_update", "bot_state", "bot_activity"] as const;
/** Every conversation of a Bot gets these, Main included: the Bot's skills, history and schedules (conversations make schedules too). */
const BOT_OWN_TOOLS = [
  "bot_skill_list", "bot_skill_view", "bot_skill_edit", "bot_skill_lint",
  "bot_history_search", "runner_migrate",
  "automation_list", "automation_create", "automation_update", "automation_pause",
  "automation_resume", "automation_run_now", "automation_delete",
] as const;
/**
 * Every conversation of a Bot gets these too (src/bot-threads-server.ts):
 * its conversations and workers, and raising something with the user. A
 * side thread ("Reply in thread") is a conversation now, with the Bot's
 * full tools: the old read-only side-thread rule is gone.
 */
const CONVERSATION_TOOLS = ["bot_conversations", "bot_needs_you", "bot_activity_lookup", "bot_finish_done", CONTINUE_TOOL] as const;
/** Only a Bot's Main gets these: making a thread one of its conversations (src/bot/threads-server.ts). */
const MAIN_TOOLS = ["conversation_adopt"] as const;
/** Only a runner's thread gets this (src/runners.ts). */
const RUNNER_TOOLS = ["runner_report"] as const;
/** The feed's publishing tools (src/feed/tools.ts): every kind of thread may publish. A Signals source's owner adds drafts to its cards (src/server/signals-wiring.ts). */
const FEED_TOOLS = ["feed_publish", "feed_update", "feed_resolve", "signals_card_draft"] as const;
const CHATGPT_DOT_PROVIDER_ID = "chatgpt-dot";

/**
 * Concise BB Studio instructions for ChatGPT Dot threads.
 * ChatGPT Dot has no local bash shell or filesystem and keeps its own
 * persona/memory in ChatGPT, so omit local CLI/worktree/skill-file instructions.
 */
export function chatgptDotInstructions(botName?: string | null): string {
  const who = botName?.trim()
    ? `You are replying as ${JSON.stringify(botName.trim())} inside BB Studio.`
    : "You are replying inside BB Studio.";
  return [
    who,
    "For any BB Studio action (presence, bot_profile_update, bots_list, bot_tell, pages_*, feed_*, message_react, bot_skill, bot_needs_you, schedule, theme, etc.), call studio_tool_search -> studio_tool_describe -> studio_tool_call.",
    "Use bots_list and bot_tell (via studio_tool_*) to reach other Bots, and use memex_* tools to search or update the user's personal archive.",
    'After creating or editing a page, put ::page{id="pg_…"} on its own line.',
  ].join(" ");
}

const KIND_TOOLS: Record<string, readonly string[]> = {
  page: PAGE_TOOLS,
  artifact: ARTIFACT_TOOLS,
  drawing: DRAW_TOOLS,
  design: DESIGN_TOOLS,
  recording: TALK_TOOLS,
  mini: MINI_TOOLS,
};

/**
 * Wraps `bb.agents.registerTool` so every Studio tool gets tag hints, family
 * routing, toolBook indexing, and internal-only / merged-tool renaming.
 */
export function installToolBook(bb: BbPluginApi, db: ReturnType<BbPluginApi["storage"]["database"]>) {
  // Create tools nudge agents to tag what they make (src/create-tag-hint.ts).
  const tagNames = new TagStore(db);
  // Tools by family (src/family-tools.ts): each type's tools keep their names
  // and say which family tool does the same; pages_* also take designs and
  // whiteboards. The book lets a family tool run a type's own handler.
  const toolBook = new ToolBook();
  // Setup → Kinds loads below; until then every type counts as on.
  let typeIsOn = (_type: ItemType): boolean => true;
  const familyDeps = { book: toolBook, typeOn: (type: ItemType) => typeIsOn(type) };
  const registerTool = bb.agents.registerTool.bind(bb.agents);
  /** True while the merged tools register, so pages_read and code_comments register under their own names. */
  let mergedRegistration = false;
  bb.agents.registerTool = ((tool: Parameters<typeof registerTool>[0]) => {
    const family = familyTool(withTagHint(tool as never, () => tagNames.list().map((tag) => tag.name)) as AgentTool, familyDeps);
    // pages_read and code_comments become merged tools (src/merged-tools.ts); their own handlers stay in the book under internal names.
    const internal = INTERNAL_RENAMES[family.name] && !mergedRegistration ? INTERNAL_RENAMES[family.name]! : null;
    const named = internal ? { ...family, name: internal } : family;
    toolBook.add(named);
    if (internal || INTERNAL_ONLY_TOOLS.has(named.name)) return undefined as never;
    return registerTool(withToolLabel(named) as never);
  }) as typeof bb.agents.registerTool;

  return {
    toolBook,
    familyDeps,
    setTypeIsOn: (fn: (type: ItemType) => boolean) => { typeIsOn = fn; },
    setMergedRegistration: (value: boolean) => { mergedRegistration = value; },
  };
}

export interface AgentConfigDeps {
  bb: BbPluginApi;
  toolBook: ToolBook;
  familyDeps: { book: ToolBook; typeOn: (type: ItemType) => boolean };
  setMergedRegistration: (value: boolean) => void;
  itemIndex: ItemIndex;
  kindSettings: KindSettingsStore;
  getKindRoutes: () => KindRoute[];
  getRoutesCheckedAt: () => number;
  refreshRoutes: () => Promise<KindRoute[]>;
  getAppCards: () => boolean;
  explore: ReturnType<typeof registerExploreBuiltin>;
  getProjectLeads: () => ProjectLeads;
  getLearning: () => SkillLearning;
  getSideThreads: () => SideThreads;
  getBotThreads: () => ReturnType<typeof registerBotThreads>;
  getBots: () => Bots;
  getRunners: () => Runners;
  getMemoryService: () => MemoryService;
  /** Ask v1 (src/ask/): whether a session is a quick question's (its own instructions and tools; no persona, skills or Memory block). */
  isAskSession: (threadId: string, pluginMetadata: Record<string, unknown> | null | undefined, thread?: { sourceThreadId?: string | null; originKind?: string | null }) => boolean;
}

/**
 * Registers `apps_*`, loads lean context and tool-delivery settings, installs
 * `bb.agents.configure`, registers the `contextLean` RPCs and `studio_tool_*`
 * trio, and returns `registerMergedTools` to run once all member tools exist.
 */
export async function setupAgentConfig({
  bb,
  toolBook,
  familyDeps,
  setMergedRegistration,
  itemIndex,
  kindSettings,
  getKindRoutes,
  getRoutesCheckedAt,
  refreshRoutes,
  getAppCards,
  explore,
  getProjectLeads,
  getLearning,
  getSideThreads,
  getBotThreads,
  getBots,
  getRunners,
  getMemoryService,
  isAskSession,
}: AgentConfigDeps) {
  for (const tool of appTools({ ...familyDeps, index: itemIndex })) bb.agents.registerTool(tool as never);
  // Tool scope (src/tool-scope.ts): each thread kind loads its own tools; the
  // rest come on demand, natively deferred (Claude Code; Codex when BB has the
  // `defer` flag) or through studio_tool_* (other providers, and lean mode).
  const leanModes = new LeanStore(bb.storage.kv as never);
  await leanModes.load().catch((error) => bb.log.warn(`Lean context settings unreadable; using Auto: ${errorText(error)}`));
  // Tool delivery per provider (src/tool-delivery.ts): `bbs studio tool-delivery <provider> <mode>`.
  const toolDelivery = new ToolDeliveryStore(bb.storage.kv as never);
  await toolDelivery.load().catch((error) => bb.log.warn(`Tool delivery settings unreadable; using the defaults: ${errorText(error)}`));
  const scopes = new ScopeMemory();
  const deferSupported = (bb as { experimental_hooks?: { experimental_features?: { deferredAgentTools?: unknown } } }).experimental_hooks?.experimental_features?.deferredAgentTools === true;
  const slimCache = new Map<string, Record<string, unknown> | null>();
  const slimFor = (name: string): Record<string, unknown> | null => {
    if (!slimCache.has(name)) {
      let slimmed: Record<string, unknown> | null = null;
      try { slimmed = slimmedIfSmaller(toolBook.get(name)?.parameters.toJSONSchema?.()); } catch { /* Shown as registered. */ }
      slimCache.set(name, slimmed);
    }
    return slimCache.get(name)!;
  };
  const fullSchema = (name: string): Record<string, unknown> | null => {
    try { const schema = toolBook.get(name)?.parameters.toJSONSchema?.(); return schema && typeof schema === "object" ? schema as Record<string, unknown> : null; } catch { return null; }
  };
  /** A Studio Decisions classifier thread (src/decisions/server/classifier.ts): a one-shot JSON answer, no tools. */
  const isClassifier = (title: string | null | undefined) => typeof title === "string" && title.startsWith(sessionTitlePrefix);
  const isLead = (threadId: string) => { try { return getProjectLeads().list().some((lead) => lead.leadThreadId === threadId); } catch { return false; } };
  /** A merged tool's schema for the ops this thread may run (src/merged-tools.ts), slimmed; null for any other tool. */
  const mergedShown = createMergedShownCache({
    base: (name) => slimFor(name) ?? fullSchema(name),
    slim,
    book: toolBook as never,
  });
  /** The configure() entries for a scope in old names: merged names, each merged tool showing only the ops it may run. */
  const presentedEntries = (scope: Scope) => {
    const presented = presentScope(scope);
    // Through the search trio (or with nothing on demand), a loaded merged tool shows only its loaded ops: the
    // others still run (BB checks the full schema, and the op check allows them) and studio_tool_describe shows them.
    // Claude Code and Codex defer what isn't loaded anyway, so they see every allowed op.
    const shownOps = scope.delivery === "trio" || scope.delivery === "none" ? presented.loadedOps : presented.ops;
    const shown = {
      slim: (name: string) => mergedShown(name, shownOps.has(name) ? shownOps : presented.ops) ?? slimFor(name),
      schema: (name: string) => mergedShown(name, presented.ops) ?? slimFor(name) ?? fullSchema(name),
    };
    return { entries: scopeEntries({ ...scope, loaded: presented.loaded, onDemand: presented.onDemand }, shown), onDemand: presented.onDemand };
  };
  /** A fixed list (a skill review fork, a paused Bot): remembered as its scope, offered under the merged names. */
  const fixedTools = (context: { thread: { id: string }; project?: { id?: string }; provider: { id: string; model: string } }, names: readonly string[]) => {
    const scope: Scope = { kind: "worker", loaded: [...names], onDemand: [], delivery: "none" };
    scopes.remember(context.thread.id, scope, { providerId: context.provider.id, model: context.provider.model, ...(context.project?.id ? { projectId: context.project.id } : {}) });
    return presentedEntries(scope).entries as never;
  };
  /** Which conversation a Bot's session is in (src/bot-threads.ts conversationInstructions); "" before Studio has placed it. */
  const conversationNote = (threadId: string): string => {
    const botThreads = getBotThreads();
    const rec = botThreads.store.get(threadId);
    if (!rec || rec.kind !== "conversation") return "";
    const title = (id: string) => botThreads.store.get(id)?.title ?? null;
    return conversationInstructions(rec, rec.title ?? "this conversation", rec.forkedFrom ? title(rec.forkedFrom.threadId) : null);
  };
  /** Every Studio tool a Bot's conversation may have (Main's and a runner's own aside), with the kinds turned off in Setup left out. */
  const conversationTools = (off: ReadonlySet<string>): string[] => {
    const kindTools = BUILTIN_KINDS.filter((each) => !off.has(each.kind)).flatMap((each) => [...(KIND_TOOLS[each.kind] ?? [])]);
    const apps = ITEM_TYPES.some((each) => each.family === "app" && !off.has(each.kind)) ? APP_TOOLS : [];
    return [...kindTools, ...apps, ...CODE_TOOLS, ...WORKBENCH_TOOLS, ...BOT_TOOLS, ...BOT_TELL_TOOLS, ...DATASET_REVIEW_TOOLS, ...AREA_TOOLS, ...FEED_TOOLS, ...ROUTER_TOOLS, ...MESSAGE_REACTION_TOOLS, ...IMAGE_GEN_TOOLS, ...BOT_OWN_TOOLS, ...CONVERSATION_TOOLS, ...THEME_TOOLS, ...PRESENCE_TOOLS];
  };
  const configureStudio = (context: Parameters<Parameters<typeof bb.agents.configure>[0]>[0]) => {
    if (Date.now() - getRoutesCheckedAt() > 30_000) void refreshRoutes();
    if (isClassifier(context.thread.title)) { scopes.remember(context.thread.id, { kind: "classifier", loaded: [], onDemand: [], delivery: "none" }, { providerId: context.provider.id, model: context.provider.model, ...(context.project.id ? { projectId: context.project.id } : {}) }); return { tools: [], skills: [], instructions: "" }; }
    const off = new Set(kindSettings.current.off);
    const tools = BUILTIN_KINDS.filter((each) => !off.has(each.kind)).flatMap((each) => [...(KIND_TOOLS[each.kind] ?? [])]);
    // An ask (src/ask/): no persona, no skills, its own short instructions; of a Bot conversation's tools, only the
    // reads the "ask" scope allows (tool-scope.ts ASK_READS).
    if (isAskSession(context.thread.id, context.pluginMetadata as Record<string, unknown> | undefined, { sourceThreadId: context.thread.sourceThreadId, originKind: context.origin.kind })) {
      const askTools = conversationTools(off);
      const lean = leanFor(leanModes.current, context.provider.id, context.provider.model);
      const build = (extra: readonly string[]) => {
        const scope = scopeTools({ kind: "ask", full: [...askTools, ...extra], providerId: context.provider.id, lean, deferSupported, extras: ON_DEMAND_EXTRAS, delivery: toolDelivery.modeFor(context.provider.id) });
        scopes.remember(context.thread.id, scope, { providerId: context.provider.id, model: context.provider.model, ...(context.project.id ? { projectId: context.project.id } : {}) });
        const presented = presentedEntries(scope);
        const trio = scope.delivery === "trio" ? trioInstructions(presented.onDemand) : "";
        return { tools: presented.entries as never, instructions: [ASK_INSTRUCTIONS, trio].filter(Boolean).join("\n\n") };
      };
      return { ...build([]), skills: [], rescope: build };
    }
    // The apps family's tools, while any app type is on.
    if (ITEM_TYPES.some((each) => each.family === "app" && !off.has(each.kind))) tools.push(...APP_TOOLS);
    tools.push(...CODE_TOOLS, ...WORKBENCH_TOOLS);
    const learning = getLearning();
    // A skill review fork (src/skill-learning.ts) gets the skill tools and the Memory page's, nothing else of Studio's.
    if (learning.review(context.thread.id) || typeof context.pluginMetadata?.botReview === "string") { const names = [...REVIEW_TOOLS, ...CODE_TOOLS]; return { tools: fixedTools(context, names), skills: ["studio-code"], instructions: "", rescope: (extra: readonly string[]) => ({ tools: fixedTools(context, [...names, ...extra]), instructions: "" }) }; }
    const sideThreads = getSideThreads();
    const botThreads = getBotThreads();
    const bots = getBots();
    const runners = getRunners();
    // The Bot's own thread is told who it is; paused or stopped, it gets no Studio tools but its own.
    // Every conversation of a Bot (src/bot-threads.ts) is that Bot: Main, a fork
    // (a side thread from "Reply in thread" included) and a thread the user
    // started. BB sets a fork's session up while it's made, before Studio
    // records it: a side chat's metadata says whose it is from the start.
    // A conversation from + New says whose it is in its metadata too (bot_conversation_start).
    const sideBotId = typeof context.pluginMetadata?.botSideThread === "string" ? context.pluginMetadata.botSideThread
      : typeof context.pluginMetadata?.botConversation === "string" ? context.pluginMetadata.botConversation : sideThreads.forThread(context.thread.id)?.botId;
    const conversation = botThreads.store.get(context.thread.id);
    const conversationBotId = conversation?.kind === "conversation" ? conversation.botId : sideBotId ?? null;
    const own = bots.forThread(context.thread.id, context.pluginMetadata);
    const asConversation = !own && conversationBotId ? bots.stored(conversationBotId) : null;
    const bot = own ?? (asConversation ? { ...asConversation, threadId: context.thread.id } : null);
    // An external bot's agent has its own memory and tools; Studio's don't reach it.
    if (bot?.kind === "external") return { tools: [], skills: [], instructions: bots.instructions(bot) };
    if (bot && bot.state !== "active") {
      // A paused or stopped Bot: its own tools only; withMemory adds its always-on skills to the instructions.
      const names = [...BOT_TOOLS, ...CODE_TOOLS];
      const text = bots.instructions(bot);
      return { tools: fixedTools(context, names), skills: ["studio-code"], instructions: text, rescope: (extra: readonly string[]) => ({ tools: fixedTools(context, [...names, ...extra]), instructions: text }) };
    }
    // A runner is told its job and how to report; it reports with runner_report only.
    const runner = bot ? null : runners.forThread(context.thread.id, context.pluginMetadata);
    const which = bot ? conversationNote(context.thread.id) : "";
    // The feed's tools go to sessions that belong to a Bot (its Main, conversations, workers, runners, side threads): only they have a feed.
    const feedTools = bot || runner || conversation || sideBotId ? FEED_TOOLS : [];
    const full = [...tools, ...BOT_TOOLS, ...BOT_TELL_TOOLS, ...DATASET_REVIEW_TOOLS, ...AREA_TOOLS, ...feedTools, ...ROUTER_TOOLS, ...MESSAGE_REACTION_TOOLS, ...IMAGE_GEN_TOOLS, ...(bot ? [...BOT_OWN_TOOLS, ...CONVERSATION_TOOLS, ...THEME_TOOLS, ...PRESENCE_TOOLS] : []), ...(own ? MAIN_TOOLS : []), ...(runner ? RUNNER_TOOLS : [])];
    const kind: ScopeKind = own ? "main" : runner ? "runner" : bot ? "conversation" : isLead(context.thread.id) ? "lead" : conversation?.kind === "worker" ? "worker" : "conversation";
    const lean = leanFor(leanModes.current, context.provider.id, context.provider.model);
    if (context.provider.id === CHATGPT_DOT_PROVIDER_ID) {
      const dotInstructions = chatgptDotInstructions(bot?.name);
      const build = (extra: readonly string[]) => {
        const scope = scopeTools({ kind, full: [...full, ...extra], providerId: context.provider.id, lean, deferSupported, extras: kind === "runner" ? [] : ON_DEMAND_EXTRAS, delivery: toolDelivery.modeFor(context.provider.id) });
        scopes.remember(context.thread.id, scope, { providerId: context.provider.id, model: context.provider.model, ...(context.project.id ? { projectId: context.project.id } : {}) });
        const presented = presentedEntries(scope);
        return { tools: presented.entries as never, instructions: dotInstructions };
      };
      return { ...build([]), skills: [], rescope: build };
    }
    // Short pointers for Pages, mini apps and the Next row; their long guidance is in the studio skill (src/agent-instructions.ts).
    // bot_needs_you is Main's and a conversation's; a lean session lists no Studio skill, so no pointer sends it to one.
    const instructions = studioInstructions({
      bot: bot ? bots.instructions(bot, { skillsSlot: true }) : "", conversation: which, runner: runner ? runners.instructions(runner) : "",
      pages: !off.has("page"), minis: !off.has("mini"), appCards: getAppCards(), endOfReply: explore.endOfReply(), routing: routingInstructions(getKindRoutes(), kindSettings.current),
      needsYou: kind === "main" || kind === "conversation", reactions: kind === "main" || kind === "conversation", skills: !lean,
    });
    // `extra`: tools a wrapper adds to this session's scope (none today; src/memory/service.ts adds instructions only).
    const build = (extra: readonly string[]) => {
      const scope = scopeTools({ kind, full: [...full, ...extra], providerId: context.provider.id, lean, deferSupported, extras: kind === "runner" ? [] : ON_DEMAND_EXTRAS, delivery: toolDelivery.modeFor(context.provider.id) });
      scopes.remember(context.thread.id, scope, { providerId: context.provider.id, model: context.provider.model, ...(context.project.id ? { projectId: context.project.id } : {}) });
      const presented = presentedEntries(scope);
      const trio = scope.delivery === "trio" ? trioInstructions(presented.onDemand) : "";
      return { tools: presented.entries as never, instructions: [instructions, trio].filter(Boolean).join("\n\n").trim() };
    };
    return { ...build([]), skills: lean ? [] : ["studio-code", "studio", ...(bot ? ["themes", "presences"] : [])], rescope: build };
  };
  const configureSession = withMemory(
    () => getMemoryService(),
    (context) =>
      context.provider.id === CHATGPT_DOT_PROVIDER_ID ||
      isClassifier(context.thread.title) ||
      !!getLearning().review(context.thread.id) ||
      typeof context.pluginMetadata?.botReview === "string" ||
      isAskSession(context.thread.id, context.pluginMetadata as Record<string, unknown> | undefined),
    configureStudio,
  );
  bb.agents.configure(configureSession);
  // Settings › Agent context (src/context-lean.ts): Auto / Lean / Full per provider.
  const conversationFull = (): string[] => conversationTools(new Set(kindSettings.current.off));
  const leanRows = async () => {
    let catalog: { id: string; displayName?: string; enabled?: boolean; info?: { family?: string | null } | null }[] = [];
    try { catalog = await bb.sdk.providers.catalog() as typeof catalog; noteCatalog(catalog); } catch { /* Stored rows only. */ }
    const names = new Map(catalog.filter((entry) => entry.enabled !== false).map((entry) => [entry.id, entry.displayName || entry.id]));
    for (const id of Object.keys(leanModes.current)) if (!names.has(id)) names.set(id, id);
    const count = (scope: ReturnType<typeof scopeTools>) => scope.loaded.length + (scope.delivery === "trio" ? 3 : scope.delivery === "none" ? 0 : scope.onDemand.length);
    return [...names].map(([id, name]) => {
      const full = conversationFull();
      const leanScope = scopeTools({ kind: "conversation", full, providerId: id, lean: true, deferSupported, extras: ON_DEMAND_EXTRAS });
      const fullScope = scopeTools({ kind: "conversation", full, providerId: id, lean: false, deferSupported, extras: ON_DEMAND_EXTRAS, delivery: toolDelivery.modeFor(id) });
      const fullDelivery = fullScope.delivery === "all" ? "native" as const : fullScope.delivery === "defer" ? "defer" as const : "search" as const;
      return { id, name, acp: isAcpAgent(id), mode: leanModes.current[id] ?? "auto", tools: { lean: count(leanScope), full: count(fullScope) }, fullDelivery };
    }).sort((a, b) => Number(a.acp) - Number(b.acp) || a.name.localeCompare(b.name));
  };
  bb.rpc.register(contextLeanContract, {
    "contextLean.get": async () => ({ providers: await leanRows() }),
    // Only BB Studio's own app window changes it (src/app-window.ts).
    "contextLean.set": async ({ providerId, mode }, context?: unknown) => {
      requireAppWindow(context);
      const rows = await leanRows();
      if (!rows.some((row) => row.id === providerId)) throw new experimental_PluginRpcRefusal({ code: "invalid", message: `No provider ${providerId}.` });
      await leanModes.set(providerId, mode);
      return { providers: await leanRows() };
    },
  });
  // Studio reloaded mid-session: the thread's scope again, from its real provider, model, title and origin,
  // through withMemory, as at session start.
  const recomputeScope = async (threadId: string, projectId: string | undefined): Promise<Scope | null> => {
    try {
      const thread = await bb.sdk.threads.get({ threadId }) as { projectId?: string; providerId?: string; model?: string | null; title?: string | null; parentThreadId?: string | null; sourceThreadId?: string | null; originKind?: string | null; originPluginId?: string | null } | null;
      if (!thread?.providerId) return null;
      configureSession({
        thread: { id: threadId, title: thread.title ?? null, parentThreadId: thread.parentThreadId ?? null, sourceThreadId: thread.sourceThreadId ?? null },
        project: { id: thread.projectId ?? projectId ?? "", kind: "regular", name: "", gitRemoteUrl: null },
        provider: { id: thread.providerId, model: thread.model ?? "", capabilities: { supportsNativeUserQuestion: false } },
        origin: { kind: thread.originKind ?? null, pluginId: thread.originPluginId ?? null }, pluginMetadata: {},
      } as never);
    } catch { return null; }
    return scopes.get(threadId) ?? null;
  };
  const studioTools = registerScopedTools(bb as never, {
    book: toolBook as never,
    scopes,
    schemaFor: (name, ops) => mergedShown(name, ops) ?? slimFor(name) ?? fullSchema(name) ?? {},
    recompute: recomputeScope,
  });

  // Merged tools (src/merged-tools.ts), once every member tool is in the book. A merged op runs only when its old tool is in the thread's scope.
  const registerMergedTools = () => {
    setMergedRegistration(true);
    for (const tool of mergedTools({
      book: toolBook as never,
      allowed: async (ctx, oldName) => {
        const threadId = (ctx as { threadId?: string; projectId?: string } | undefined)?.threadId;
        const scope = threadId ? scopes.get(threadId) ?? await recomputeScope(threadId, (ctx as { projectId?: string }).projectId) : null;
        return !!scope && (scope.loaded.includes(oldName) || scope.onDemand.includes(oldName));
      },
    })) bb.agents.registerTool(tool as never);
    setMergedRegistration(false);
  };

  return {
    leanModes,
    toolDelivery,
    isClassifier,
    registerMergedTools,
    studioTools,
  };
}
