import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import type { ThreadFacts } from "./threads";
import { libraryItems, libraryKind, recordingFiles, registerBotThreads } from "./threads-server";
import type { IndexedItem } from "../item-index";
import { migratedPluginDb } from "../test/migrated-db";
import { askGuard, INSTANT_CHAT } from "../test/ask-lock-fixture";
import type { RefuseAsk } from "../ask/lock";

const dispose: (() => Promise<void>)[] = [];
/** While set, BB's thread reads wait on it (a reload while Studio still waits on BB). */
let getGate: Promise<void> | null = null;
afterEach(async () => { for (const fn of dispose.splice(0)) await fn(); });

/**
 * Dot (primary, Main thr_main) and Home (Main thr_home). The user's
 * conversation "redesign" started the worker "lead", which started "review".
 */
async function setup(options: {
  isAsk?: (threadId: string) => boolean;
  refuseAsk?: RefuseAsk;
  hosts?: { id: string; name: string }[];
  environments?: Record<string, { hostId: string | null }>;
} = {}) {
  const threads = new Map<string, ThreadFacts>([
    ["thr_main", { id: "thr_main", title: "Chief of Staff", projectId: "proj_personal", createdAt: 1, status: "idle" }],
    ["thr_home", { id: "thr_home", title: "Home", projectId: "proj_personal", createdAt: 2, status: "idle" }],
    ["redesign", { id: "redesign", title: "Fork redesign", projectId: "proj_studio", createdAt: 3, status: "idle", hasPendingInteraction: false }],
    ["lead", { id: "lead", title: "Fable lead: sidebar rewrite", projectId: "proj_studio", parentThreadId: "redesign", createdAt: 4, status: "active", environmentBranchName: "exp/studio-native", environmentPath: "/w/bb-studio-native" }],
    ["review", { id: "review", title: "Reviewer", projectId: "proj_studio", parentThreadId: "lead", createdAt: 5, updatedAt: Date.now(), status: "idle" }],
  ]);
  const send = vi.fn(async (_args: unknown) => ({ ok: true }));
  const fork = vi.fn(async (args: { sourceThreadId: string }) => {
    const id = `fork_${threads.size}`;
    // BB's fork of a busy thread: the classification alone would call it an agent's (a worker).
    threads.set(id, { id, title: "Fork", projectId: "proj_studio", originKind: "fork", sourceThreadId: args.sourceThreadId, createdAt: 9, status: "idle" });
    return { id, projectId: "proj_studio", providerId: "claude" };
  });
  // + New's threads, and what each thread runs on (threads.update changes the model in place).
  const spawn = vi.fn(async (args: { projectId: string; providerId: string; model: string; pluginMetadata?: Record<string, unknown> }) => {
    const id = `new_${threads.size}`;
    threads.set(id, { id, title: null, projectId: args.projectId, createdAt: 10, status: "active" });
    // BB keeps a spawn's metadata seed in the spawning plugin's namespace.
    if (args.pluginMetadata) metadata.set(id, args.pluginMetadata);
    models.set(id, args.model);
    return { id, projectId: args.projectId };
  });
  const models = new Map<string, string>();
  /** Studio's metadata on each thread (threads.getPluginMetadata reads it). */
  const metadata = new Map<string, Record<string, unknown>>();
  const getPluginMetadata = vi.fn(async ({ threadId, pluginId }: { threadId: string; pluginId?: string }) => ((!pluginId || pluginId === "studio") ? metadata.get(threadId) : undefined) ?? {});
  const update = vi.fn(async ({ threadId, model, parentThreadId }: { threadId: string; model?: string; parentThreadId?: string | null }) => {
    if (model) models.set(threadId, model);
    if (parentThreadId !== undefined) {
      const existing = threads.get(threadId);
      if (existing) threads.set(threadId, { ...existing, parentThreadId });
    }
    return {};
  });
  /** Each Bot's default model (src/bot.ts). */
  const defaults = new Map<string, { providerId: string; model: string; reasoning: "low" | "medium" | "high" | null }>();
  const lastEvent = new Map<string, number>();
  const interactions = new Map<string, unknown[]>();
  /** Timeline rows per thread, oldest first (threads.timeline returns the last segmentLimit rows). */
  const timelineRows = new Map<string, { kind: string; role?: string; createdAt: number; text?: string; initiator?: string; senderThreadId?: string | null }[]>();
  const timeline = vi.fn(async ({ threadId, segmentLimit }: { threadId: string; segmentLimit?: string }) => {
    const rows = timelineRows.get(threadId) ?? [];
    const limit = Number(segmentLimit ?? "1");
    return { rows: Number.isFinite(limit) && limit > 0 ? rows.slice(-limit) : rows };
  });
  /** The summaries saved to memory, by conversation (bot-finish's records). */
  const saved = new Map<string, string>();
  /** Each thread's replies, newest first (item/completed agentMessage events). */
  const replies = new Map<string, string[]>([["thr_main", ["[PASS]", "[PASS]", "Morning brief is out: 3 things for today", "older"]]]);
  const hostsList = vi.fn(async () => options.hosts ?? []);
  const envGet = vi.fn(async ({ environmentId }: { environmentId: string }) => {
    const found = options.environments?.[environmentId];
    if (!found) throw new Error("Not found");
    return { id: environmentId, ...found };
  });
  const { bb, harness } = createFakePluginHost({ pluginId: "studio", sdk: {
    ...(options.hosts ? { hosts: { list: hostsList as never } as never } : {}),
    ...(options.environments ? { environments: { get: envGet as never } as never } : {}),
    threads: {
      list: (async (args: { threadIds?: string[]; offset?: number; limit?: number }) => [...threads.values()].filter((thread) => !args.threadIds || args.threadIds.includes(thread.id)).slice(args.offset ?? 0, (args.offset ?? 0) + (args.limit ?? 200))) as never,
      get: (async ({ threadId }: { threadId: string }) => { if (getGate) await getGate; const thread = threads.get(threadId); if (!thread) throw new Error("Not found"); return thread; }) as never,
      output: (async ({ threadId }: { threadId: string }) => ({ output: threadId === "redesign" ? "UX review is back with two notes" : null })) as never,
      send: send as never,
      fork: fork as never,
      spawn: spawn as never,
      getPluginMetadata: getPluginMetadata as never,
      update: update as never,
      timeline: timeline as never,
      interactions: { list: (async ({ threadId }: { threadId: string }) => interactions.get(threadId) ?? []) as never } as never,
      // Each thread's latest real event: now, unless a test says otherwise.
      events: { list: (async ({ threadId, types }: { threadId: string; types?: string[] }) => types?.includes("item/completed") && replies.has(threadId)
        ? replies.get(threadId)!.map((text, at, all) => ({ seq: 10 + all.length - at, type: "item/completed", data: { item: { type: "agentMessage", text } } }))
        : [{ seq: 1, type: "turn/completed", createdAt: lastEvent.get(threadId) ?? Date.now() }]) as never },
    },
  } });
  dispose.push(() => harness.lifecycle.dispose());
  const mem = migratedPluginDb();
  const db = mem as unknown as ReturnType<typeof bb.storage.database>;
  bb.storage.database = () => db;
  dispose.push(async () => { mem.close(); });
  const changed = vi.fn();
  const server = registerBotThreads(bb, db, {
    bots: () => [{ id: "dot", name: "Dot", avatar: "🤖", primary: true, threadId: "thr_main", state: "active" }, { id: "home", name: "Home", avatar: "🏠", threadId: "thr_home", state: "paused", theme: { colors: ["#22c55e"], mode: "light", grain: 0 } } as never],
    signals: () => ({ bots: [{ id: "dot", threadId: "thr_main", chain: ["thr_main"] }, { id: "home", threadId: "thr_home", chain: ["thr_home"] }], sideThread: () => null, runnerBot: () => null, leadThreads: new Set(), internal: new Set(), managedBot: () => null }),
    items: () => [],
    originThreads: () => new Map(),
    changed, log: () => {},
    actingBot: async () => null,
    defaultModel: (botId) => defaults.get(botId) ?? null,
    conversationSummaries: () => saved,
    ...(options.isAsk ? { isAsk: options.isAsk } : {}),
    ...(options.refuseAsk ? { refuseAsk: options.refuseAsk } : {}),
  });
  await server.start();
  return { bb, harness, server, db: mem, threads, send, fork, spawn, update, getPluginMetadata, models, defaults, changed, lastEvent, replies, interactions, saved, timelineRows, timeline, hostsList, envGet };
}

it("answers a Bot's sidebar and one thread's place for the main view", async () => {
  const { server } = await setup();
  const view = await server.rpc.bot_threads_view({});
  expect(view.botId).toBe("dot");
  // Main's second line is its newest reply that says something, past its quiet [PASS] turns.
  expect(view.conversations.map((each) => [each.title, each.latest])).toEqual([["Main", "Morning brief is out: 3 things for today"], ["Fork redesign", "UX review is back with two notes"]]);
  expect(view.workers.map((each) => [each.title, each.status, each.ownerTitle, each.tag])).toEqual([["Fable lead: sidebar rewrite", "running", "Fork redesign", "bb-studio-native"], ["Reviewer", "done", "Fork redesign", null]]);
  const worker = (await server.rpc.bot_thread_info({ threadId: "review" })).info!;
  expect(worker).toMatchObject({ kind: "worker", botName: "Dot", owner: { threadId: "redesign", title: "Fork redesign" }, status: "done", waitingOn: null, startedAt: 5, workers: [] });
  const conversation = (await server.rpc.bot_thread_info({ threadId: "redesign" })).info!;
  expect(conversation).toMatchObject({ kind: "conversation", status: null, owner: null });
  // The line above its composer: what is going on first.
  expect(conversation.workers.map((each) => [each.threadId, each.status])).toEqual([["lead", "running"], ["review", "done"]]);
  expect((await server.rpc.bot_thread_info({ threadId: "nope" })).info).toBeNull();
});

it("gives an ask's thread no place for the main view, so its view keeps BB's own composer", async () => {
  const { server } = await setup({ isAsk: (threadId) => threadId === "review" });
  expect((await server.rpc.bot_thread_info({ threadId: "review" })).info).toBeNull();
  expect((await server.rpc.bot_thread_info({ threadId: "redesign" })).info).toMatchObject({ kind: "conversation" });
});

it("follows the Bot the sidebar shows: the user's next thread is its conversation, and its dot turns amber when it needs them", async () => {
  const { server, harness, threads } = await setup();
  server.rpc.bot_focus({ botId: "home" });
  expect(() => server.rpc.bot_focus({ botId: "gone" })).toThrow();
  threads.set("trip", { id: "trip", title: "Great Wolf Lodge trip", createdAt: 9 });
  await harness.emitThreadEvent("thread.created", { thread: threads.get("trip") as never });
  expect(server.store.get("trip")).toMatchObject({ botId: "home", kind: "conversation" });
  expect((await server.rpc.bot_threads_view({})).botId).toBe("home");
  expect((await server.rpc.bot_spaces()).bots.map((bot) => [bot.id, bot.needsYou])).toEqual([["dot", false], ["home", false]]);
  server.rpc.bot_needs_you_set({ threadId: "trip", reason: "Pick a check-in time" });
  const spaces = await server.rpc.bot_spaces();
  expect(spaces.currentBotId).toBe("home");
  expect(spaces.bots.map((bot) => [bot.id, bot.needsYou])).toEqual([["dot", false], ["home", true]]);
  // The phone shows Resume for a paused or stopped Bot.
  expect(spaces.bots.map((bot) => [bot.id, bot.state])).toEqual([["dot", "active"], ["home", "paused"]]);
  for (const each of spaces.bots) expect(each).not.toHaveProperty("theme");
});

it("a turn starting or ending in another Bot's thread shows in the switcher at the next read, not after the facts cache runs out", async () => {
  const { server, harness, threads } = await setup();
  expect((await server.rpc.bot_spaces()).bots.find((bot) => bot.id === "home")?.activity).toEqual({ turn: false, workers: 0 });
  threads.set("thr_home", { ...threads.get("thr_home")!, status: "active" });
  await harness.emitThreadEvent("thread.active", { thread: threads.get("thr_home") as never });
  expect((await server.rpc.bot_spaces()).bots.find((bot) => bot.id === "home")?.activity).toEqual({ turn: true, workers: 0 });
  threads.set("thr_home", { ...threads.get("thr_home")!, status: "idle" });
  await harness.emitThreadEvent("thread.idle", { thread: threads.get("thr_home") as never, lastAssistantText: "Done" } as never);
  expect((await server.rpc.bot_spaces()).bots.find((bot) => bot.id === "home")?.activity).toEqual({ turn: false, workers: 0 });
});

it("sends a question about a worker to the Bot in the conversation that started it, with a link to the worker", async () => {
  const { server, send } = await setup();
  expect(await server.rpc.bot_worker_ask({ threadId: "review", text: " Is it done? " })).toEqual({ conversationId: "redesign", projectId: "proj_studio" });
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ threadId: "redesign", mode: "auto", input: [{ type: "text", text: "About the worker [Reviewer](/projects/proj_studio/threads/review): Is it done?", mentions: [] }] }));
  await expect(server.rpc.bot_worker_ask({ threadId: "redesign", text: "hi" })).rejects.toThrow(/isn't a worker/);
});

it("lets a conversation raise something with the user, and refuses it in a worker", async () => {
  const { server, harness } = await setup();
  expect(await harness.callAgentTool("bot_needs_you", { reason: "Approve the push" }, { threadId: "redesign" })).toMatch(/Marked/);
  expect(server.store.get("redesign")!.needsYou?.reason).toBe("Approve the push");
  expect(await harness.callAgentTool("bot_needs_you", { reason: "x" }, { threadId: "lead" })).toMatch(/worker doesn't talk to the user/);
  expect(await harness.callAgentTool("bot_needs_you", { reason: null }, { threadId: "redesign" })).toBe("Cleared.");
  const listed = String(await harness.callAgentTool("bot_conversations", {}, { threadId: "redesign" }));
  expect(listed).toContain("- Main (/threads/thr_main) [Main]");
  expect(listed).toContain("- Fable lead: sidebar rewrite (/threads/lead): running, from Fork redesign, in bb-studio-native (exp/studio-native)");
});

it("follows BB's archive and delete", async () => {
  const { server, harness, threads } = await setup();
  await harness.emitThreadEvent("thread.archived", { thread: threads.get("redesign") as never });
  expect((await server.rpc.bot_threads_view({})).conversations.map((each) => each.threadId)).toEqual(["thr_main"]);
  await harness.emitThreadEvent("thread.unarchived", { thread: threads.get("redesign") as never });
  expect(server.store.get("redesign")!.archivedAt).toBeNull();
  await harness.emitThreadEvent("thread.deleted", { thread: threads.get("redesign") as never });
  expect(server.store.get("redesign")).toBeNull();
  expect(server.store.get("lead")!.ownerConversationId).toBe("thr_main");
});

const indexed = (over: Partial<IndexedItem> & { id: string }): IndexedItem => ({ pluginId: "pages", family: "page", type: "doc", title: over.id, projectId: null, parentId: null, createdAt: 1, updatedAt: 1, archived: false, template: false, ...over });

it("lists the Bot's files: what its conversations and workers made, and for the primary Bot what the user made themselves", () => {
  const records = new Map([
    ["redesign", { botId: "dot", kind: "conversation" as const, threadId: "redesign", ownerConversationId: null }],
    ["lead", { botId: "dot", kind: "worker" as const, threadId: "lead", ownerConversationId: "redesign" }],
    ["trip", { botId: "home", kind: "conversation" as const, threadId: "trip", ownerConversationId: null }],
  ]);
  const items = [
    indexed({ id: "pg_plan", updatedAt: 5 }),
    indexed({ id: "art_diff", pluginId: "artifacts", family: "app", type: "artifact", updatedAt: 9 }),
    indexed({ id: "pg_trip", updatedAt: 7 }),
    indexed({ id: "pg_mine", updatedAt: 3 }),
    indexed({ id: "pg_old", archived: true }),
    indexed({ id: "pg_tpl", template: true }),
  ];
  const origins = new Map([["pages:pg_plan", "redesign"], ["artifacts:art_diff", "lead"], ["pages:pg_trip", "trip"]]);
  const titles: Record<string, string> = { redesign: "Fork redesign", lead: "Fable lead", trip: "Trip" };
  const list = (botId: string) => libraryItems({ botId, primaryId: "dot", items, origins, record: (id) => (records.get(id) as never) ?? null, title: (id) => titles[id] ?? id });
  expect(list("dot").map((each) => [each.id, each.kind, each.madeIn?.kind ?? null, each.madeIn?.conversationTitle ?? null])).toEqual([
    ["art_diff", "artifact", "worker", "Fork redesign"], ["pg_plan", "page", "conversation", "Fork redesign"], ["pg_mine", "page", null, null],
  ]);
  expect(list("home").map((each) => each.id)).toEqual(["pg_trip"]);
  expect(list("dot")[1]!.href).toBe("/plugins/studio/studio/pages/pg_plan");
  expect(["doc", "whiteboard", "design", "mini", "artifact", "recording", null].map(libraryKind)).toEqual(["page", "whiteboard", "design", "app", "artifact", "recording", "other"]);
  // Made through a conversation by one of the Bot's workers (its first activity names the worker): the worker gets the credit.
  const credited = libraryItems({ botId: "dot", primaryId: "dot", items, origins, creators: new Map([["pages:pg_plan", "lead"], ["pages:pg_trip", "lead"]]), record: (id) => (records.get(id) as never) ?? null, title: (id) => titles[id] ?? id });
  expect(credited.find((each) => each.id === "pg_plan")!.madeIn).toMatchObject({ threadId: "lead", kind: "worker", conversationTitle: "Fork redesign" });
  // Not across Bots: Trip is Home's conversation, the lead Dot's worker.
  expect(credited.some((each) => each.id === "pg_trip")).toBe(false);
  const starred = libraryItems({ botId: "dot", primaryId: "dot", items, origins, starred: new Set(["pages:pg_mine", "pages:pg_trip"]), formats: new Map([["artifacts:art_diff", "markdown"]]), record: (id) => (records.get(id) as never) ?? null, title: (id) => titles[id] ?? id });
  expect(starred.map((each) => [each.id, each.starred, each.format])).toEqual([["art_diff", false, "markdown"], ["pg_plan", false, null], ["pg_mine", true, null]]);
});

it("files what a Bot made outside its threads (its core profile) under that Bot, and what its Main made without a thread link under Main", () => {
  const records = new Map([
    ["thr_main", { botId: "dot", kind: "conversation" as const, threadId: "thr_main", ownerConversationId: null }],
    ["thr_home", { botId: "home", kind: "conversation" as const, threadId: "thr_home", ownerConversationId: null }],
  ]);
  const items = [indexed({ id: "pg_dot_profile", updatedAt: 9 }), indexed({ id: "pg_home_profile", updatedAt: 8 }), indexed({ id: "pg_by_main", updatedAt: 7 }), indexed({ id: "pg_mine", updatedAt: 6 })];
  const botItems = new Map([["pages:pg_dot_profile", "dot"], ["pages:pg_home_profile", "home"]]);
  const list = (botId: string) => libraryItems({ botId, primaryId: "dot", items, origins: new Map(), creators: new Map([["pages:pg_by_main", "thr_main"]]), botItems, record: (id) => (records.get(id) as never) ?? null, title: (id) => (id === "thr_main" ? "Main" : id) });
  expect(list("dot").map((each) => [each.id, each.byBot, each.madeIn?.title ?? null])).toEqual([["pg_dot_profile", true, null], ["pg_by_main", false, "Main"], ["pg_mine", false, null]]);
  expect(list("home").map((each) => [each.id, each.byBot])).toEqual([["pg_home_profile", true]]);
});

it("lists Talk recordings, not dictations, as the user's recordings that open at their own address", () => {
  const sources = recordingFiles([
    { id: "rec_1", kind: "recording", title: "Supplier call", createdAt: 2, updatedAt: 4, archived: false },
    { id: "rec_2", kind: "dictation", title: "Dictation", createdAt: 3, updatedAt: 5, archived: false },
  ]);
  const listed = libraryItems({ botId: "dot", primaryId: "dot", items: [indexed({ id: "pg_mine", updatedAt: 3 }), ...sources], origins: new Map(), record: () => null, title: (id) => id });
  expect(listed.map((each) => [each.pluginId, each.id, each.kind, each.href, each.madeIn])).toEqual([
    ["talk", "rec_1", "recording", "/plugins/studio/studio/recordings/rec_1", null],
    ["pages", "pg_mine", "page", "/plugins/studio/studio/pages/pg_mine", null],
  ]);
});

it("lists what the sidebar leaves out, and finished conversations, for the older list; info says when one is finishing", async () => {
  const { server, threads, bb, lastEvent } = await setup();
  const db = bb.storage.database();
  const old = Date.now() - 30 * 24 * 60 * 60_000;
  lastEvent.set("stale", old);
  // Mirrored by the fork's importer a minute ago: BB's updated_at and the row's times are the copy's, its last real event is a month old.
  threads.set("stale", { id: "stale", title: "GORUCK return", createdAt: old, updatedAt: Date.now() - 60_000, status: "idle" });
  db.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, is_main, source, created_at, updated_at, latest, latest_at) VALUES ('stale', 'dot', 'conversation', 0, 'created', ?, ?, 'Return window ends Nov 15', ?)").run(Date.now(), Date.now(), Date.now() - 60_000);
  db.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, is_main, title, source, created_at, updated_at, archived_at, finished_summary) VALUES ('prep', 'dot', 'conversation', 0, 'Launch prep', 'created', 1, 1, 50, '**Decisions**')").run();
  const view = await server.rpc.bot_threads_view({});
  expect(view.olderConversations).toBe(1);
  expect(view.conversations.map((each) => each.threadId)).not.toContain("stale");
  const older = await server.rpc.bot_threads_older({});
  expect(older.conversations.map((each) => [each.threadId, each.title, each.updatedAt])).toEqual([["stale", "GORUCK return", old]]);
  expect(older.finished).toEqual([{ threadId: "prep", title: "Launch prep", finishedAt: 50, summary: "**Decisions**", failed: false }]);
  expect((await server.rpc.bot_thread_info({ threadId: "redesign" })).info!.finishing).toBe(false);
  db.prepare("INSERT INTO bot_finishes (thread_id, bot_id, title, state, requested_at, deadline_at) VALUES ('redesign', 'dot', 'Fork redesign', 'finishing', 1, 2)").run();
  expect((await server.rpc.bot_thread_info({ threadId: "redesign" })).info!.finishing).toBe(true);
});

it("names a finished conversation by BB's title when Studio's row has none, and marks one whose last reply failed", async () => {
  const { server, threads, bb } = await setup();
  const db = bb.storage.database();
  threads.set("kindle", { id: "kindle", title: "Kindle vs Kobo for bed", createdAt: 1, updatedAt: 2, status: "idle", archivedAt: 60 } as never);
  threads.set("hello", { id: "hello", title: null, titleFallback: "Say hello", createdAt: 1, updatedAt: 2, status: "error", archivedAt: 70 } as never);
  for (const [id, at] of [["kindle", 60], ["hello", 70], ["gone", 80]] as const) {
    db.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, is_main, source, created_at, updated_at, archived_at, finished_summary) VALUES (?, 'dot', 'conversation', 0, 'created', 1, 1, ?, 'Done')").run(id, at);
  }
  const older = await server.rpc.bot_threads_older({});
  expect(older.finished.map((each) => [each.threadId, each.title, each.failed])).toEqual([["gone", "Untitled conversation", false], ["hello", "Say hello", true], ["kindle", "Kindle vs Kobo for bed", false]]);
});

it("lists every conversation for the Conversations page, archived ones too, each with its summary's first line", async () => {
  const { server, threads, bb, saved } = await setup();
  const db = bb.storage.database();
  threads.set("tax", { id: "tax", title: "Tax questions", createdAt: 1, updatedAt: 2, status: "idle", archivedAt: 60 } as never);
  threads.set("prep", { id: "prep", title: "Launch prep", createdAt: 1, updatedAt: 2, status: "error", archivedAt: 70 } as never);
  db.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, is_main, source, created_at, updated_at, archived_at, latest, latest_at) VALUES ('tax', 'dot', 'conversation', 0, 'created', 1, 1, 60, 'Filed the extension', 2)").run();
  db.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, is_main, source, created_at, updated_at, archived_at, finished_summary) VALUES ('prep', 'dot', 'conversation', 0, 'created', 1, 1, 70, ?)").run("**Decisions**\n- Ship the checklist Friday.\n- The press kit waits.\n\n**Made**\n- The checklist");
  // Another Bot's archived conversation stays off this page.
  db.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, is_main, source, created_at, updated_at, archived_at) VALUES ('other', 'home', 'conversation', 0, 'created', 1, 1, 80)").run();
  saved.set("tax", "Tax questions\n\nAsked about the county assessment; the appeal is due in March.");
  const page = await server.rpc.bot_conversations_all({});
  expect(page.botId).toBe("dot");
  const rows = new Map(page.conversations.map((each) => [each.threadId, each]));
  // Active first, as the sidebar orders them, then the archived ones.
  expect(page.conversations.map((each) => each.threadId).slice(0, 2)).toEqual(["thr_main", "redesign"]);
  expect(new Set(page.conversations.slice(2).map((each) => each.threadId))).toEqual(new Set(["tax", "prep"]));
  expect(rows.get("thr_main")).toMatchObject({ title: "Main", archivedAt: null, summary: null, latest: "Morning brief is out: 3 things for today" });
  // Finishing's summary, its section heads left out; else the record saved to memory, its title line left out.
  expect(rows.get("prep")).toMatchObject({ title: "Launch prep", archivedAt: 70, summary: "Ship the checklist Friday. The press kit waits.", failed: true });
  expect(rows.get("tax")).toMatchObject({ title: "Tax questions", archivedAt: 60, summary: "Asked about the county assessment; the appeal is due in March.", latest: "Filed the extension", failed: false });
  expect(page.workers.map((each) => each.threadId)).toEqual(["lead", "review"]);
});

it("searches a Bot's conversations: a word only in a message, hidden Main's too, and a summary, each with a snippet", async () => {
  const { server, threads, bb, replies, saved, harness } = await setup();
  const db = bb.storage.database();
  threads.set("tax", { id: "tax", title: "Tax questions", createdAt: 1, updatedAt: 2, status: "idle", archivedAt: 60, visibility: "hidden" } as never);
  db.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, is_main, source, created_at, updated_at, archived_at) VALUES ('tax', 'dot', 'conversation', 0, 'created', 1, 1, 60)").run();
  replies.set("tax", ["We sent the zebra release to the county office on Friday."]);
  saved.set("tax", "Tax questions\n\nAsked about the county assessment.");
  const zebra = await server.rpc.bot_conversations_search({ query: "Zebra" });
  expect(zebra).toEqual({ hits: [{ threadId: "tax", kind: "conversation", field: "message", snippet: "We sent the zebra release to the county office on Friday." }], indexing: false });
  // Main is hidden from BB's own search; Studio reads its messages itself.
  expect((await server.rpc.bot_conversations_search({ query: "morning brief" })).hits).toEqual([{ threadId: "thr_main", kind: "conversation", field: "message", snippet: "Morning brief is out: 3 things for today" }]);
  expect((await server.rpc.bot_conversations_search({ query: "assessment" })).hits).toEqual([{ threadId: "tax", kind: "conversation", field: "summary", snippet: "Asked about the county assessment." }]);
  expect((await server.rpc.bot_conversations_search({ query: "redesign" })).hits).toEqual([{ threadId: "redesign", kind: "conversation", field: "title", snippet: null }]);
  expect((await server.rpc.bot_conversations_search({ query: "nothing here" })).hits).toEqual([]);
  // A new reply is read after the conversation goes idle.
  replies.set("tax", ["A quokka note", "We sent the zebra release to the county office on Friday."]);
  await harness.emitThreadEvent("thread.idle", { thread: threads.get("tax") as never, lastAssistantText: "A quokka note" } as never);
  expect(server.text.pending(["tax"])).toBe(true);
  const fresh = new Map((await server.rpc.bot_conversations_search({ query: "quokka" })).hits.map((hit) => [hit.threadId, hit.field]));
  expect(fresh.get("tax")).toBe("message");
});

it("moves forks agents made, recorded as conversations by an earlier start, to workers once at the next start", async () => {
  const { server, threads, bb } = await setup();
  const db = bb.storage.database();
  threads.set("lane1", { id: "lane1", title: "EvalHarvest audit lane 1", originKind: "fork", visibility: "hidden", sourceThreadId: "redesign", createdAt: 9, status: "idle" });
  db.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, is_main, forked_from_thread_id, source, created_at, updated_at) VALUES ('lane1', 'dot', 'conversation', 0, 'redesign', 'backfill', 9, 9)").run();
  // The marker was set by the first start: nothing moves until it is cleared (a store from before the rule has none).
  await server.start();
  expect(server.store.get("lane1")!.kind).toBe("conversation");
  // A store that ran the first version of the pass (v1) runs this one.
  db.prepare("DELETE FROM bot_threads_state WHERE key = 'reclassified_forks_v3'").run();
  server.store.mark("reclassified_forks_v1");
  await server.start();
  expect(server.store.get("lane1")).toMatchObject({ kind: "worker", ownerConversationId: "redesign", forkedFrom: null });
  expect(server.store.marked("reclassified_forks_v3")).toBe(true);
});

it("clears a worker's mark on its conversation once the worker stops waiting, however it was answered", async () => {
  const { server, threads } = await setup();
  server.store.setNeedsYou("redesign", "Approve: git push --force", "lead");
  threads.set("lead", { ...threads.get("lead")!, hasPendingInteraction: true });
  expect((await server.rpc.bot_threads_view({})).conversations.find((each) => each.threadId === "redesign")!.needsYou?.reason).toBe("Approve: git push --force");
  // Answered in BB (or from the card); a read made well after the mark.
  const marked = server.store.get("redesign")!.needsYou!.at;
  vi.useFakeTimers({ now: marked + 10_000, toFake: ["Date"] });
  try {
    threads.set("lead", { ...threads.get("lead")!, hasPendingInteraction: false });
    expect((await server.rpc.bot_threads_view({})).conversations.find((each) => each.threadId === "redesign")!.needsYou).toBeNull();
    expect(server.store.get("redesign")!.needsYou).toBeNull();
  } finally { vi.useRealTimers(); }
});

it("lists the approvals a conversation's workers wait on, for its live cards; a worker with no conversation's go to Main", async () => {
  const { server, threads, interactions } = await setup();
  const approval = (id: string, at: number) => ({ id, status: "pending", createdAt: at, payload: { kind: "approval", reason: null, availableDecisions: ["allow_once", "deny"], subject: { kind: "command", itemId: "i", command: `git push ${id}` } } });
  threads.set("lead", { ...threads.get("lead")!, hasPendingInteraction: true });
  interactions.set("lead", [approval("int_2", 2), { id: "int_q", status: "pending", payload: { kind: "user_question" } }, { ...approval("int_old", 0), status: "resolved" }, approval("int_1", 1)]);
  const listed = await server.rpc.bot_conversation_approvals({ threadId: "redesign" });
  expect(listed.approvals.map((each) => [each.worker.threadId, each.approval.id, each.approval.short])).toEqual([["lead", "int_1", "git push int_1"], ["lead", "int_2", "git push int_2"]]);
  expect((await server.rpc.bot_conversation_approvals({ threadId: "thr_main" })).approvals).toEqual([]);
  expect((await server.rpc.bot_conversation_approvals({ threadId: "lead" })).approvals).toEqual([]);
  // Its conversation finished: the approval shows in Main.
  server.store.archived("redesign", true);
  expect((await server.rpc.bot_conversation_approvals({ threadId: "thr_main" })).approvals.map((each) => each.approval.id)).toEqual(["int_1", "int_2"]);
  // BB says it no longer waits: no card.
  threads.set("lead", { ...threads.get("lead")!, hasPendingInteraction: false });
  await new Promise((resolve) => setTimeout(resolve, 3_100));
  expect((await server.rpc.bot_conversation_approvals({ threadId: "thr_main" })).approvals).toEqual([]);
}, 10_000);

it("sends no phone push ids for an ask's thread", async () => {
  const { server } = await setup({ isAsk: (threadId) => threadId === "redesign" });
  expect(server.rpc.bot_push_ids({ threadId: "redesign" })).toEqual({});
  expect(server.isAsk("redesign")).toBe(true);
  expect(server.isAsk("lead")).toBe(false);
});

it("builds a worker approval's phone push for its conversation, with the ids Studio Mobile matches BB's own push against", async () => {
  const { server } = await setup();
  const approval = (id: string, subject = "command") => ({ id, status: "pending", payload: { kind: "approval", reason: null, availableDecisions: ["allow_once", "deny"], subject: { kind: subject, itemId: "i", command: `git push ${id}` } } });
  const lead = { id: "lead", projectId: "proj_studio" };
  expect(server.rpc.bot_push_ids({ threadId: "lead" })).toEqual({ botId: "dot", conversationId: "redesign", workerId: "lead" });
  expect(server.rpc.bot_push_ids({ threadId: "redesign" })).toEqual({ botId: "dot", conversationId: "redesign" });
  expect(server.rpc.bot_push_ids({ threadId: "nope" })).toEqual({});
  expect(await server.approvalPush(lead, approval("int_1"))).toEqual({
    title: "Dot · Fork redesign", body: "Fable lead: sidebar rewrite needs your approval: git push int_1", kind: "pending-interaction",
    threadId: "redesign", projectId: "proj_studio", botId: "dot", conversationId: "redesign", workerId: "lead", interactionId: "int_1", coalesceKey: "worker-approval:int_1",
  });
  expect(await server.approvalPush(lead, approval("int_p", "plan"))).toBeNull();
  expect(await server.approvalPush(lead, { id: "int_q", status: "pending", payload: { kind: "user_question" } })).toBeNull();
  expect(await server.approvalPush(lead, { ...approval("int_r"), status: "resolved" })).toBeNull();
  expect(await server.approvalPush({ id: "redesign" }, approval("int_c"))).toBeNull();
  expect(await server.approvalPush({ id: "nope" }, approval("int_n"))).toBeNull();
  server.store.archived("redesign", true);
  expect(server.rpc.bot_push_ids({ threadId: "lead" })).toEqual({ botId: "dot", conversationId: "thr_main", workerId: "lead" });
  expect(await server.approvalPush(lead, approval("int_2"))).toMatchObject({ title: "Dot · Main", threadId: "thr_main", conversationId: "thr_main", workerId: "lead", interactionId: "int_2" });
});

it("forks a conversation from a message: BB forks after it, and the fork is the same Bot's conversation linked back, whatever was guessed first", async () => {
  const { server, fork, threads } = await setup();
  threads.set("redesign", { ...threads.get("redesign")!, status: "active" });
  const made = await server.rpc.bot_fork_conversation({ threadId: "redesign", messageId: "msg_7", turnId: "turn_3", sourceSeqEnd: 42 });
  expect(fork).toHaveBeenCalledWith(expect.objectContaining({ sourceThreadId: "redesign", sourceSeqEnd: 42, visibility: "visible" }));
  expect(made).toEqual({ threadId: "fork_5", projectId: "proj_studio" });
  // BB's thread.created comes after: it doesn't move the user's fork.
  await server.store.created(threads.get("fork_5")!);
  expect(server.store.get("fork_5")).toMatchObject({ botId: "dot", kind: "conversation", forkedFrom: { threadId: "redesign", messageId: "msg_7", turnId: "turn_3" }, source: "user" });
  const view = await server.rpc.bot_threads_view({});
  expect(view.conversations.map((each) => each.threadId)).not.toContain("fork_5");
  expect(view.conversations.map((each) => each.threadId)).toContain("redesign");
  await expect(server.rpc.bot_fork_conversation({ threadId: "nope", messageId: "m", turnId: null, sourceSeqEnd: 1 })).rejects.toThrow(/isn't one of a Bot's/);
});

const newRequest = (model: string) => ({
  projectId: "proj_personal", providerId: "claude", model, reasoningLevel: "high" as const, permissionMode: "accept-edits" as const,
  executionInputSources: { providerId: "explicit" as const, model: "explicit" as const }, environment: { type: "project-default" }, input: [{ type: "text", text: "Plan the trip", mentions: [] }],
}) as never;

it("+ New starts a conversation of that Bot on the model its composer sent, and a later default switches no conversation", async () => {
  const { server, spawn, update, models, defaults, threads } = await setup();
  defaults.set("home", { providerId: "claude", model: "opus", reasoning: "high" });
  // The composer was seeded with the default and the user kept it.
  const first = await server.rpc.bot_conversation_start({ botId: "home", request: newRequest("opus") });
  expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: "claude", model: "opus", pluginMetadata: { botConversation: "home" } }));
  expect(server.store.get(first.threadId)).toMatchObject({ botId: "home", kind: "conversation", isMain: false, source: "user" });
  // BB's thread.created comes after: the conversation stays Home's.
  await server.store.created(threads.get(first.threadId)!);
  expect(server.store.get(first.threadId)).toMatchObject({ botId: "home", kind: "conversation" });
  // A second one where the user picked another model before sending.
  const second = await server.rpc.bot_conversation_start({ botId: "home", request: newRequest("sonnet") });
  expect(models.get(second.threadId)).toBe("sonnet");
  // The default changes: both conversations keep their model.
  defaults.set("home", { providerId: "claude", model: "haiku", reasoning: "low" });
  await server.rpc.bot_threads_view({ botId: "home" });
  expect(update).not.toHaveBeenCalled();
  expect([models.get(first.threadId), models.get(second.threadId)]).toEqual(["opus", "sonnet"]);
  await expect(server.rpc.bot_conversation_start({ botId: "nope", request: newRequest("opus") })).rejects.toThrow(/No Bot/);
});

it("Ask from the omnibar sends to a conversation (a worker's goes to its conversation), or starts a new one of the Bot on its default model", async () => {
  const { server, send, spawn, defaults } = await setup();
  expect(await server.rpc.bot_ask({ text: "Status?", to: { kind: "thread", threadId: "redesign" } })).toEqual({ threadId: "redesign", projectId: "proj_studio" });
  expect(send).toHaveBeenLastCalledWith({ threadId: "redesign", mode: "auto", input: [{ type: "text", text: "Status?", mentions: [] }] });
  expect((await server.rpc.bot_ask({ text: "Done?", to: { kind: "thread", threadId: "review" } })).threadId).toBe("redesign");
  defaults.set("home", { providerId: "claude", model: "opus", reasoning: "high" });
  const made = await server.rpc.bot_ask({ text: "Plan the trip", to: { kind: "new", botId: "home" } });
  expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: "proj_personal", providerId: "claude", model: "opus", reasoningLevel: "high", pluginMetadata: { botConversation: "home" }, input: [{ type: "text", text: "Plan the trip", mentions: [] }] }));
  expect(server.store.get(made.threadId)).toMatchObject({ botId: "home", kind: "conversation", isMain: false });
  expect((await server.rpc.bot_spaces()).currentBotId).toBe("home");
  defaults.delete("home");
  const plain = await server.rpc.bot_ask({ text: "Hi", to: { kind: "new", botId: null } });
  expect(spawn.mock.lastCall?.[0]).not.toHaveProperty("model");
  expect(server.store.get(plain.threadId)).toMatchObject({ botId: "home", kind: "conversation" });
  await expect(server.rpc.bot_ask({ text: "Hi", to: { kind: "new", botId: "nope" } })).rejects.toThrow(/No Bot/);
});

it("starts a hand-off's conversation with its agent-only note, and finds a Bot's project for Work", async () => {
  const { server, spawn } = await setup();
  const { threadId } = await server.startConversation({ botId: "home", request: { projectId: "proj_personal", environment: { type: "project-default" }, executionInputSources: {}, input: [{ type: "text", text: "Remind me at 5pm to call the bank.", mentions: [] }, { type: "text", text: "Q: …", mentions: [], visibility: "agent-only" }] } as never });
  expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({
    projectId: "proj_personal",
    pluginMetadata: { botConversation: "home" },
    input: [{ type: "text", text: "Remind me at 5pm to call the bank.", mentions: [] }, { type: "text", text: "Q: …", mentions: [], visibility: "agent-only" }],
  }));
  expect(server.store.get(threadId)).toMatchObject({ kind: "conversation", isMain: false });
  expect(await server.botProject("nope")).toBeNull();
});

it("FM: + New seeded with a default model that can't start (provider signed out) starts on BB's default; a model the user picked fails as BB says", async () => {
  const { server, spawn, defaults } = await setup();
  defaults.set("home", { providerId: "claude", model: "opus-gone", reasoning: null });
  spawn.mockRejectedValueOnce(new Error("Provider claude is not signed in"));
  const made = await server.rpc.bot_conversation_start({ botId: "home", request: newRequest("opus-gone") });
  expect(spawn.mock.lastCall?.[0]).not.toHaveProperty("model");
  expect(server.store.get(made.threadId)).toMatchObject({ botId: "home", kind: "conversation" });
  spawn.mockRejectedValueOnce(new Error("Provider claude is not signed in"));
  await expect(server.rpc.bot_conversation_start({ botId: "home", request: newRequest("sonnet") })).rejects.toThrow("not signed in");
});

it("FM (review F7): Ask and + New retry without the model only for a model or provider error, never a timeout", async () => {
  const { server, spawn, defaults } = await setup();
  defaults.set("home", { providerId: "claude", model: "opus-gone", reasoning: null });
  const calls = spawn.mock.calls.length;
  spawn.mockRejectedValueOnce(new Error("Request timed out after 30000ms"));
  await expect(server.rpc.bot_ask({ text: "Hi", to: { kind: "new", botId: "home" } })).rejects.toThrow("timed out");
  spawn.mockRejectedValueOnce(new Error("Request timed out after 30000ms"));
  await expect(server.rpc.bot_conversation_start({ botId: "home", request: newRequest("opus-gone") })).rejects.toThrow("timed out");
  // One try each: no second conversation behind the user's back.
  expect(spawn.mock.calls.length - calls).toBe(2);
});

it("FM: Ask the Bot starts a conversation when its default model can't start, or its Main is gone", async () => {
  const { server, spawn, defaults, threads } = await setup();
  // Its default model's provider is signed out: BB refuses it, so the project's default.
  defaults.set("home", { providerId: "claude", model: "opus-gone", reasoning: null });
  spawn.mockRejectedValueOnce(new Error("Provider claude is not signed in"));
  const made = await server.rpc.bot_ask({ text: "Plan the trip", to: { kind: "new", botId: "home" } });
  expect(spawn.mock.lastCall?.[0]).not.toHaveProperty("model");
  expect(server.store.get(made.threadId)).toMatchObject({ botId: "home", kind: "conversation" });
  // Its Main is gone (being replaced): before, "has no chat to start from".
  threads.delete("thr_home");
  defaults.delete("home");
  expect((await server.rpc.bot_ask({ text: "Hi", to: { kind: "new", botId: "home" } })).projectId).toBe("proj_personal");
});

it("a fork from a message starts on the Bot's default model on the fork's provider, else keeps its source's", async () => {
  const { server, update, defaults } = await setup();
  defaults.set("dot", { providerId: "claude", model: "sonnet", reasoning: "medium" });
  const made = await server.rpc.bot_fork_conversation({ threadId: "redesign", messageId: "msg_1", turnId: null, sourceSeqEnd: 4 });
  expect(update).toHaveBeenCalledWith({ threadId: made.threadId, model: "sonnet", reasoningLevel: "medium" });
  expect(update).toHaveBeenCalledTimes(1);
  // A default on another provider: BB keeps a fork on its source's provider, so the fork keeps the source's model.
  defaults.set("dot", { providerId: "codex", model: "gpt-5", reasoning: null });
  await server.rpc.bot_fork_conversation({ threadId: "redesign", messageId: "msg_2", turnId: null, sourceSeqEnd: 5 });
  expect(update).toHaveBeenCalledTimes(1);
});

it("lands on a Bot's last conversation while it exists, else its Main, else nowhere", async () => {
  const { server, threads } = await setup();
  expect(await server.rpc.bot_landing({ botId: "dot", last: "redesign" })).toEqual({ threadId: "redesign" });
  threads.delete("redesign");
  expect(await server.rpc.bot_landing({ botId: "dot", last: "redesign" })).toEqual({ threadId: "thr_main" });
  threads.set("thr_main", { ...threads.get("thr_main")!, deletedAt: 5 } as never);
  expect(await server.rpc.bot_landing({ botId: "dot", last: "redesign" })).toEqual({ threadId: null });
  expect(await server.rpc.bot_landing({ botId: "home", last: null })).toEqual({ threadId: "thr_home" });
});

it("FM: never lands on an archived Main (it is being replaced)", async () => {
  const { server, threads } = await setup();
  threads.delete("redesign");
  threads.set("thr_main", { ...threads.get("thr_main")!, archivedAt: 5 } as never);
  expect(await server.rpc.bot_landing({ botId: "dot", last: "redesign" })).toEqual({ threadId: null });
});

it("lets a new thread still waiting on BB end quietly when Studio reloads: nothing touches the closed database or rejects unhandled", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const { harness, threads } = await setup();
    let release!: () => void;
    getGate = new Promise((resolve) => { release = resolve; });
    // A fork BB doesn't say the maker of: Studio reads its source first.
    const fork = { id: "fork_late", title: "Fork", projectId: "proj_studio", originKind: "fork", sourceThreadId: "thr_main", createdAt: 11, status: "idle" } as ThreadFacts;
    threads.set(fork.id, fork);
    void harness.emitThreadEvent("thread.created", { thread: fork as never });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await harness.lifecycle.dispose();
    getGate = null;
    release();
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(unhandled).toEqual([]);
  } finally {
    getGate = null;
    process.off("unhandledRejection", onUnhandled);
  }
});

it("leaves a conversation in Recently deleted, and its workers, out of every list", async () => {
  const { server, bb } = await setup();
  bb.storage.database().prepare("INSERT INTO bot_deleted (thread_id, bot_id, title, deleted_at, purge_at, was_archived, archived_ids, workers) VALUES ('redesign', 'dot', 'Fork redesign', 1, 2, 0, '[]', 2)").run();
  const view = await server.rpc.bot_threads_view({});
  expect(view.conversations.map((each) => each.threadId)).toEqual(["thr_main"]);
  expect(view.workers).toEqual([]);
  const page = await server.rpc.bot_conversations_all({});
  expect(page.conversations.map((each) => each.threadId)).toEqual(["thr_main"]);
  expect(page.workers).toEqual([]);
  expect((await server.rpc.bot_conversations_search({ query: "redesign" })).hits).toEqual([]);
});

it("a listed fork doesn't bring a deleted conversation back into Archive", async () => {
  const { server, bb } = await setup();
  const db = bb.storage.database();
  db.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, is_main, source, created_at, updated_at, archived_at, finished_summary) VALUES ('gone', 'dot', 'conversation', 0, 'created', 1, 1, 70, 'Done.')").run();
  db.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, is_main, forked_from_thread_id, forked_from_message_id, source, created_at, updated_at) VALUES ('kid', 'dot', 'conversation', 0, 'gone', 'msg_1', 'created', 2, 2)").run();
  db.prepare("INSERT INTO bot_deleted (thread_id, bot_id, title, deleted_at, purge_at, was_archived, archived_ids, workers) VALUES ('gone', 'dot', 'Gone', 1, 2, 1, '[]', 0)").run();
  const older = await server.rpc.bot_threads_older({});
  expect(older.finished.map((each) => each.threadId)).not.toContain("gone");
  expect((await server.rpc.bot_summaries({})).summaries.map((each) => each.threadId)).not.toContain("gone");
});

it("debounces the 8-second thread.created reconcile timer across bulk creations and clears it on dispose", async () => {
  vi.useFakeTimers();
  try {
    const { harness, server, threads } = await setup();
    const reconcileSpy = vi.spyOn(server.store, "reconcile");
    for (let i = 0; i < 5; i++) {
      const created = { id: `bulk_${i}`, title: `Bulk ${i}`, projectId: "proj_studio", createdAt: 100 + i, status: "idle" } as ThreadFacts;
      threads.set(created.id, created);
      void harness.emitThreadEvent("thread.created", { thread: created as never });
    }
    await vi.advanceTimersByTimeAsync(7_999);
    expect(reconcileSpy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(reconcileSpy).toHaveBeenCalledTimes(1);

    // Another event followed by dispose before 8s must not run reconcile.
    const late = { id: "bulk_late", title: "Late", projectId: "proj_studio", createdAt: 200, status: "idle" } as ThreadFacts;
    threads.set(late.id, late);
    void harness.emitThreadEvent("thread.created", { thread: late as never });
    await harness.lifecycle.dispose();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("won't fork an Instant chat, open a thread from its message or make it a conversation, until Ask hands it off", async () => {
  const { asks, refuseAsk } = askGuard("redesign", "lead");
  const { server, fork, spawn } = await setup({ refuseAsk });
  await expect(server.rpc.bot_fork_conversation({ threadId: "redesign", messageId: "msg_7", turnId: null, sourceSeqEnd: 4 })).rejects.toThrow(INSTANT_CHAT);
  await expect(server.rpc.bot_thread_reply({ threadId: "redesign", messageId: "msg_7" })).rejects.toThrow(INSTANT_CHAT);
  await expect(server.rpc.bot_conversation_adopt({ threadId: "lead", title: "Sidebar rewrite" })).rejects.toThrow(INSTANT_CHAT);
  expect(fork).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
  expect(server.store.get("lead")?.kind).not.toBe("conversation");
  // Handed off, they're ordinary threads.
  asks.clear();
  expect(await server.rpc.bot_fork_conversation({ threadId: "redesign", messageId: "msg_7", turnId: null, sourceSeqEnd: 4 })).toMatchObject({ projectId: "proj_studio" });
  expect(await server.rpc.bot_conversation_adopt({ threadId: "lead", title: "Sidebar rewrite" })).toMatchObject({ threadId: "lead", botId: "dot" });
});

it("makes a worker a conversation from the sidebar's menu: listed in the Bot's sidebar, with the workers it started under it", async () => {
  const { server, changed } = await setup();
  changed.mockClear();
  expect(await server.rpc.bot_conversation_adopt({ threadId: "lead", title: "Sidebar rewrite" })).toEqual({ threadId: "lead", botId: "dot", renamed: false });
  expect(server.store.get("lead")).toMatchObject({ kind: "conversation", source: "user", title: "Sidebar rewrite", ownerConversationId: null });
  // The reviewer the lead started is the lead's worker now.
  expect(server.store.get("review")?.ownerConversationId).toBe("lead");
  expect(changed).toHaveBeenCalled();
  const view = await server.rpc.bot_threads_view({});
  expect(view.conversations.map((each) => each.title)).toContain("Sidebar rewrite");
  expect(view.workers.map((each) => [each.threadId, each.ownerConversationId])).toEqual([["review", "lead"]]);
  // A conversation already: only a title renames it.
  await expect(server.rpc.bot_conversation_adopt({ threadId: "lead" })).rejects.toThrow(/already a conversation/);
  expect(await server.rpc.bot_conversation_adopt({ threadId: "lead", title: "Sidebar" })).toMatchObject({ renamed: true });
  expect(server.store.get("lead")?.title).toBe("Sidebar");
  await expect(server.rpc.bot_conversation_adopt({ threadId: "thr_main" })).rejects.toThrow(/Main/);
  await expect(server.rpc.bot_conversation_adopt({ threadId: "redesign", botId: "home", title: "x" })).rejects.toThrow(/another Bot/);
  await expect(server.rpc.bot_conversation_adopt({ threadId: "nope" })).rejects.toThrow(/No thread/);
  await expect(server.rpc.bot_conversation_adopt({ threadId: "review", botId: "gone" })).rejects.toThrow(/No Bot/);
  // A worker of one Bot doesn't move to another (its workers would stay behind).
  await expect(server.rpc.bot_conversation_adopt({ threadId: "review", botId: "home" })).rejects.toThrow("That thread is another Bot's worker.");
  expect(server.store.get("review")).toMatchObject({ botId: "dot", kind: "worker" });
  // Studio's next sweep leaves it a conversation.
  server.reconcile();
  expect(server.store.get("lead")?.kind).toBe("conversation");
});

it("lets only a Bot's Main adopt a thread as a conversation, never Main itself or another Bot's thread", async () => {
  // Not from a conversation, a worker, or a thread no Bot has.
  for (const from of ["redesign", "lead", undefined]) {
    expect(await (await setup()).harness.callAgentTool("conversation_adopt", { threadId: "review" }, from ? { threadId: from } : {})).toMatch(/Only your Main/);
  }
  const x = await setup();
  expect(await x.harness.callAgentTool("conversation_adopt", { threadId: "thr_main" }, { threadId: "thr_main" })).toMatch(/This is Main/);
  expect(await x.harness.callAgentTool("conversation_adopt", { threadId: "thr_home" }, { threadId: "thr_main" })).toMatch(/another Bot's/);
  expect(await x.harness.callAgentTool("conversation_adopt", { threadId: "redesign" }, { threadId: "thr_main" })).toMatch(/already a conversation/);
  expect(await x.harness.callAgentTool("conversation_adopt", { threadId: "lead", title: "Sidebar rewrite" }, { threadId: "thr_main" })).toBe('@thread:lead is a conversation now, in the user\'s sidebar as "Sidebar rewrite".');
  expect(x.server.store.get("lead")).toMatchObject({ kind: "conversation", botId: "dot", title: "Sidebar rewrite" });
  expect(await x.harness.callAgentTool("conversation_adopt", { threadId: "@thread:lead", title: "Sidebar" }, { threadId: "thr_main" })).toBe('Renamed: @thread:lead is "Sidebar".');
  // An archived thread comes back first.
  x.threads.set("old", { id: "old", title: "Old", archivedAt: 9 });
  expect(await x.harness.callAgentTool("conversation_adopt", { threadId: "old" }, { threadId: "thr_main" })).toMatch(/archived/);
});

it("moves every worker below the adopted thread under it: below workers it owns already and below archived ones", async () => {
  const { server, harness, threads, db } = await setup();
  threads.set("deep", { id: "deep", title: "Deep", projectId: "proj_studio", parentThreadId: "review", createdAt: 6, status: "idle" });
  await harness.emitThreadEvent("thread.created", { thread: threads.get("deep") as never });
  expect(server.store.get("deep")?.ownerConversationId).toBe("redesign");
  // The reviewer is the lead's already, and archived.
  db.prepare("UPDATE bot_threads SET owner_conversation_id = 'lead', archived_at = 7 WHERE thread_id = 'review'").run();
  await server.rpc.bot_conversation_adopt({ threadId: "lead" });
  expect(server.store.get("deep")?.ownerConversationId).toBe("lead");
  expect(server.store.get("review")?.ownerConversationId).toBe("lead");
});

it("won't adopt Studio's own hidden helper fork, which has no row yet", async () => {
  const { server, threads } = await setup();
  threads.set("helper", { id: "helper", title: "Skill review", originKind: "fork", originPluginId: "studio", visibility: "hidden", sourceThreadId: "thr_main", createdAt: 7 });
  await expect(server.rpc.bot_conversation_adopt({ threadId: "helper", botId: "dot" })).rejects.toThrow(/helper/);
});

it("won't adopt a runner's thread before the runner has saved its id: Studio's metadata on it says it is one", async () => {
  const { bb, server } = await setup();
  // As src/runners.ts starts a runner's thread: its metadata seed names the runner.
  const made = await bb.sdk.threads.spawn({ projectId: "proj_personal", providerId: "claude", model: "m", input: [], pluginMetadata: { runner: "run_1", bot: "dot" } } as never) as { id: string };
  expect(await bb.sdk.threads.getPluginMetadata({ threadId: made.id })).toEqual({ runner: "run_1", bot: "dot" });
  await expect(server.rpc.bot_conversation_adopt({ threadId: made.id, botId: "dot" })).rejects.toThrow("That's a runner; it stays with its bot.");
  expect(server.store.get(made.id)?.kind ?? null).not.toBe("conversation");
  // A thread with no runner in its metadata is adopted.
  const plain = await bb.sdk.threads.spawn({ projectId: "proj_personal", providerId: "claude", model: "m", input: [], pluginMetadata: { botConversation: "dot" } } as never) as { id: string };
  expect(await server.rpc.bot_conversation_adopt({ threadId: plain.id, botId: "dot" })).toMatchObject({ threadId: plain.id, renamed: false });
});

it("bot_conversation_start with botId: null spawns a plain non-bot thread preserving attachments and composer settings, and thread.created never adopts it", async () => {
  const { server, harness, spawn } = await setup();
  const req = {
    ...(newRequest("sonnet") as Record<string, unknown>),
    projectId: "proj_studio",
    permissionMode: "full",
    input: [
      { type: "text", text: "Check this attachment", mentions: [] },
      { type: "image", url: "data:image/png;base64,AA==", mimeType: "image/png" },
    ],
  };
  const made = await server.rpc.bot_conversation_start({ botId: null, request: req as never });
  expect(made.threadId).toBeTruthy();
  const spawnArg = spawn.mock.lastCall?.[0] as Record<string, unknown>;
  expect(spawnArg.projectId).toBe("proj_studio");
  expect(spawnArg.permissionMode).toBe("full");
  expect(spawnArg.model).toBe("sonnet");
  expect(spawnArg.input).toEqual(req.input);
  expect(spawnArg.pluginMetadata).toEqual({ studioPlainThread: true });
  // Emit thread.created through the real classifier with the in-memory DB: must NOT be adopted by any bot.
  await harness.emitThreadEvent("thread.created", {
    thread: { id: made.threadId, title: "Plain chat", projectId: "proj_studio", createdAt: 99, status: "idle" } as never,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(server.store.get(made.threadId)).toBeNull();
  // Running backfill(true) must ALSO skip the plain thread and leave it unowned.
  await server.store.backfill(true);
  expect(server.store.get(made.threadId)).toBeNull();
});

it("backfill fails closed and skips a thread when getPluginMetadata throws a runtime error", async () => {
  const { server, threads, getPluginMetadata } = await setup();
  threads.set("thr_err_meta", { id: "thr_err_meta", title: "Unreadable metadata", projectId: "proj_studio", createdAt: 100, status: "idle" });
  getPluginMetadata.mockImplementation(async ({ threadId }: { threadId: string }) => {
    if (threadId === "thr_err_meta") throw new Error("transient metadata read failure");
    return {};
  });
  await server.store.backfill(true);
  expect(server.store.get("thr_err_meta")).toBeNull();
});

it("bot_library('*') returns the union of configured bots' libraries and excludes orphaned or absent-bot items", async () => {
  const { libraryItems } = await import("./threads-server");
  const items = [
    { pluginId: "studio", id: "pg_a", title: "Alpha doc", type: "page", href: "/pages/pg_a", updatedAt: 30, createdAt: 10, archived: false, template: false },
    { pluginId: "studio", id: "pg_b", title: "Beta doc", type: "page", href: "/pages/pg_b", updatedAt: 20, createdAt: 10, archived: false, template: false },
    { pluginId: "studio", id: "pg_orphan", title: "Removed bot doc", type: "page", href: "/pages/pg_orphan", updatedAt: 10, createdAt: 10, archived: false, template: false },
  ];
  const records = new Map<string, { botId: string; kind: "conversation"; threadId: string; ownerConversationId: null }>([
    ["thr_a", { botId: "bot_a", kind: "conversation", threadId: "thr_a", ownerConversationId: null }],
    ["thr_b", { botId: "bot_b", kind: "conversation", threadId: "thr_b", ownerConversationId: null }],
    ["thr_gone", { botId: "bot_removed", kind: "conversation", threadId: "thr_gone", ownerConversationId: null }],
  ]);
  const origins = new Map([["studio:pg_a", "thr_a"], ["studio:pg_b", "thr_b"], ["studio:pg_orphan", "thr_gone"]]);
  const out = libraryItems({
    botId: "*",
    allowedBotIds: new Set(["bot_a", "bot_b"]),
    primaryId: "bot_a",
    items,
    origins,
    record: (id) => (records.get(id) as never) ?? null,
    title: (id) => id,
  });
  expect(out.map((item) => [item.id, item.botId])).toEqual([["pg_a", "bot_a"], ["pg_b", "bot_b"]]);
  // With no configured bots, returns empty.
  const empty = libraryItems({
    botId: "*",
    allowedBotIds: new Set(),
    primaryId: null,
    items,
    origins,
    record: (id) => (records.get(id) as never) ?? null,
    title: (id) => id,
  });
  expect(empty).toEqual([]);
});

it("clears Needs you immediately on thread.active and on thread.failed after a real user reply, but not on automation/system/relayed messages", async () => {
  const { harness, server, threads, timelineRows, timeline } = await setup();

  // 1. User reply clears Needs you immediately on thread.active (before thread.idle).
  server.store.setNeedsYou("redesign", "Approve the layout", "bot");
  const markedAt = server.store.get("redesign")!.needsYou!.at;
  timelineRows.set("redesign", [
    { kind: "conversation", role: "user", createdAt: markedAt + 500, initiator: "user", text: "Looks good, ship it" },
    { kind: "conversation", role: "user", createdAt: markedAt + 600, initiator: "system", text: "[bb system]\n\n@thread:lead completed" },
  ]);
  await harness.emitThreadEvent("thread.active", { thread: threads.get("redesign") as never });
  await vi.waitFor(() => expect(server.store.get("redesign")!.needsYou).toBeNull());
  expect(timeline).toHaveBeenCalledWith({ threadId: "redesign", segmentLimit: "4" });

  // 2. Automation / system / relayed messages on thread.active do NOT clear Needs you.
  server.store.setNeedsYou("redesign", "Pick a color", "bot");
  const markedAt2 = server.store.get("redesign")!.needsYou!.at;
  timelineRows.set("redesign", [
    { kind: "conversation", role: "user", createdAt: markedAt2 + 500, initiator: "user", text: "[bb automation due:trg_hb]\n\nCheck status" },
    { kind: "conversation", role: "user", createdAt: markedAt2 + 600, initiator: "user", text: "[bb system]\n\nNotice" },
    { kind: "conversation", role: "user", createdAt: markedAt2 + 700, initiator: "user", text: "[bb message from thread:lead]\n\nUpdate" },
  ]);
  await harness.emitThreadEvent("thread.active", { thread: threads.get("redesign") as never });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(server.store.get("redesign")!.needsYou?.reason).toBe("Pick a color");

  // 3. thread.failed after a user reply also clears Needs you (even when thread.idle never fires).
  timelineRows.set("redesign", [
    { kind: "conversation", role: "user", createdAt: markedAt2 + 1_000, initiator: "user", text: "Use warm gray" },
  ]);
  await harness.emitThreadEvent("thread.failed", { thread: threads.get("redesign") as never, error: "cancelled" });
  await vi.waitFor(() => expect(server.store.get("redesign")!.needsYou).toBeNull());
});

it("refuses starting a second conversation on a chatgpt-dot Bot and marks it singleThread in bot_spaces", async () => {
  const { server, spawn, defaults } = await setup();
  defaults.set("dot", { providerId: "chatgpt-dot", model: "chatgpt-dot", reasoning: null });
  defaults.set("home", { providerId: "claude-code", model: "opus", reasoning: null });

  const spaces = await server.rpc.bot_spaces();
  expect(spaces.bots.find((b) => b.id === "dot")?.singleThread).toBe(true);
  expect(spaces.bots.find((b) => b.id === "home")?.singleThread).toBeUndefined();

  await expect(server.rpc.bot_conversation_start({ botId: "dot", request: newRequest("chatgpt-dot") }))
    .rejects.toThrow(/one continuous Main conversation/);
  await expect(server.rpc.bot_ask({ text: "Hi", to: { kind: "new", botId: "dot" } }))
    .rejects.toThrow(/one continuous Main conversation/);
  expect(spawn).not.toHaveBeenCalled();

  // Normal bots still start conversations normally.
  const normal = await server.rpc.bot_conversation_start({ botId: "home", request: newRequest("opus") });
  expect(normal.threadId).toBeTruthy();
});

it("resolves hostName and multiHost on bot_threads_view with TTL and environment caches", async () => {
  const { server, threads, hostsList, envGet } = await setup({
    hosts: [
      { id: "host_linux", name: "buildbox" },
      { id: "host_mac", name: "Alex's Studio Mac" },
    ],
    environments: {
      env_mac: { hostId: "host_mac" },
    },
  });
  threads.set("thr_main", { ...threads.get("thr_main")!, environmentHostId: "host_linux" });
  threads.set("redesign", { ...threads.get("redesign")!, environmentId: "env_mac" });
  threads.set("lead", { ...threads.get("lead")!, environmentHostId: "host_mac" });

  const first = await server.rpc.bot_threads_view({});
  expect(first.multiHost).toBe(true);
  expect(first.conversations.map((each) => [each.threadId, each.hostName])).toEqual([
    ["thr_main", "buildbox"],
    ["redesign", "Alex's Studio Mac"],
  ]);
  expect(first.workers.map((each) => [each.threadId, each.hostName])).toEqual([
    ["lead", "Alex's Studio Mac"],
    ["review", null],
  ]);

  // Second read reuses cached hosts list and cached environment -> host mapping.
  const second = await server.rpc.bot_threads_view({});
  expect(second.multiHost).toBe(true);
  expect(hostsList).toHaveBeenCalledTimes(1);
  expect(envGet).toHaveBeenCalledTimes(1);
  expect(envGet).toHaveBeenCalledWith({ environmentId: "env_mac" });
});

it("sets multiHost false when only a single host exists while still populating hostName", async () => {
  const { server, threads } = await setup({
    hosts: [{ id: "host_linux", name: "buildbox" }],
  });
  threads.set("thr_main", { ...threads.get("thr_main")!, environmentHostId: "host_linux" });

  const view = await server.rpc.bot_threads_view({});
  expect(view.multiHost).toBe(false);
  expect(view.conversations.find((each) => each.threadId === "thr_main")?.hostName).toBe("buildbox");
});

it("lists unassigned threads, moves threads between Bots and Threads, and reparents with cycle detection", async () => {
  const { server, threads, harness } = await setup({
    hosts: [
      { id: "host_linux", name: "buildbox" },
      { id: "host_mac", name: "workmac" },
    ],
  });
  threads.set("thr_free_1", {
    id: "thr_free_1",
    title: "Quick lookup",
    projectId: "proj_personal",
    status: "idle",
    createdAt: 100,
    updatedAt: 200,
    parentThreadId: null,
    environmentHostId: "host_linux",
  });
  threads.set("thr_free_2", {
    id: "thr_free_2",
    title: "Nested note",
    projectId: "proj_personal",
    status: "active",
    createdAt: 150,
    updatedAt: 300,
    parentThreadId: "thr_free_1",
    environmentHostId: "host_mac",
  });

  // 1. threads_unassigned lists only unassigned active threads, newest first, with host info.
  const listed = await server.rpc.threads_unassigned({});
  expect(listed.multiHost).toBe(true);
  expect(listed.threads.map((each) => each.threadId)).toEqual(["thr_free_2", "thr_free_1"]);
  expect(listed.threads[0]).toMatchObject({
    threadId: "thr_free_2",
    running: true,
    parentThreadId: "thr_free_1",
    hostName: "workmac",
  });

  // 2. Assign an unassigned thread to a Bot: disappears from threads_unassigned, appears in Bot's conversations.
  await expect(server.rpc.thread_assign_bot({ threadId: "thr_free_1", botId: "dot" })).resolves.toEqual({
    threadId: "thr_free_1",
    botId: "dot",
  });
  expect(server.store.get("thr_free_1")?.botId).toBe("dot");
  expect((await server.rpc.threads_unassigned({})).threads.map((each) => each.threadId)).toEqual(["thr_free_2"]);

  // 3. Move it to another Bot ("home").
  await expect(server.rpc.thread_assign_bot({ threadId: "thr_free_1", botId: "home" })).resolves.toEqual({
    threadId: "thr_free_1",
    botId: "home",
  });
  expect(server.store.get("thr_free_1")?.botId).toBe("home");

  // 4. Detach back to Threads (botId: null).
  await expect(server.rpc.thread_assign_bot({ threadId: "thr_free_1", botId: null })).resolves.toEqual({
    threadId: "thr_free_1",
    botId: null,
  });
  expect(server.store.get("thr_free_1")).toBeNull();
  expect((await server.rpc.threads_unassigned({})).threads.map((each) => each.threadId)).toEqual(["thr_free_2", "thr_free_1"]);

  // 5. Refuses moving Main or unknown Bot.
  await expect(server.rpc.thread_assign_bot({ threadId: "thr_main", botId: "home" })).rejects.toThrow(/Main/);
  await expect(server.rpc.thread_assign_bot({ threadId: "thr_free_1", botId: "missing" })).rejects.toThrow(/No Bot/);

  // 6. Reparent: rejects self-nesting and cycles; allows un-nesting and re-nesting.
  await expect(server.rpc.thread_reparent({ threadId: "thr_free_1", parentThreadId: "thr_free_1" })).rejects.toThrow(/itself/);
  await expect(server.rpc.thread_reparent({ threadId: "thr_free_1", parentThreadId: "thr_free_2" })).rejects.toThrow(/sub-threads/);

  await expect(server.rpc.thread_reparent({ threadId: "thr_free_2", parentThreadId: null })).resolves.toEqual({
    threadId: "thr_free_2",
    parentThreadId: null,
  });
  expect(threads.get("thr_free_2")?.parentThreadId).toBeNull();

  // 7. Agent tools thread_assign_bot (by Bot name) and thread_reparent work on ctx.threadId.
  expect(await harness.callAgentTool("thread_assign_bot", { botId: "Home" }, { threadId: "thr_free_2" })).toMatch(/Moved @thread:thr_free_2 to Home/);
  expect(server.store.get("thr_free_2")?.botId).toBe("home");
  expect(await harness.callAgentTool("thread_reparent", { parentThreadId: "thr_free_1" }, { threadId: "thr_free_2" })).toMatch(/Nested @thread:thr_free_2 under @thread:thr_free_1/);
  expect(threads.get("thr_free_2")?.parentThreadId).toBe("thr_free_1");
});
