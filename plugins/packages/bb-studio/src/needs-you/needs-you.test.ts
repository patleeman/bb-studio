import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { Bots } from "../bot/bot";
import { BotThreads, needsYouOf, type BotThreadRecord, type ThreadFacts } from "../bot/threads";
import { EXAMPLES } from "../feed/test/items";
import { MIGRATIONS } from "../migrations";
import { setupFeed } from "../server/feed-wiring";
import { migratedSqlDb } from "../test/migrated-db";
import { TriggerEngine } from "../triggers/engine";
import type { Interaction } from "../worker-approvals";
import { readAsks, type AreaAsk, type AskRead, type AskSources, type NeedsYouMark } from "./asks";
import { askKey, askRef, emptyState, NeedsYouMarks, type MarksState, type NeedsYouAsk, type NeedsYouDeps } from "./marks";
import { linkedThread, NeedsYouPushes } from "./push";
import { MainPushes, turnRequest } from "../main-push";
import { setupNeedsYou } from "../server/needs-you-wiring";

const hosts: { harness: { lifecycle: { dispose(): Promise<void> } } }[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });

type Notify = { kind: string; threadId: string; conversationId: string; botId: string; title: string; body: string; projectId: string; coalesceKey: string; askRef?: string; quietsReply: boolean; badge?: number; feedItemId?: string };

/**
 * Needs you on a real BotThreads store (the marks) and the real feed (to show
 * nothing reaches it), with the phone as the mobile plugin's notify. `setAsks`
 * is what the read finds; null: a source couldn't be read.
 */
function setup(over: Partial<Pick<NeedsYouDeps, "handleAreaItem" | "handleAreaTask">> = {}) {
  const notified: Notify[] = [];
  const order: string[] = [];
  const told: { threadId: string; text: string }[] = [];
  const logs: string[] = [];
  const sends: Record<string, unknown>[] = [];
  const host = createFakePluginHost({
    pluginId: "studio",
    sdk: {
      plugins: {
        list: async () => ({ plugins: [] }),
        callRpc: async ({ pluginId, method, input }: { pluginId: string; method: string; input: Notify }) => {
          if (pluginId === "mobile" && method === "notify") { order.push(`notify:${input.conversationId}`); notified.push(input); }
          return { ok: true, sent: 1 };
        },
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) => ({ id: threadId, title: "A thread", projectId: "proj_1" }),
        timeline: async () => ({ rows: [] }),
        // BB answers a send with the sequence of the request it made of it.
        send: async (input: Record<string, unknown>) => { sends.push(input); return { ok: true, delivery: "sent", messageSequence: 100 + sends.length }; },
      },
    },
  } as never);
  hosts.push(host);
  const db = migratedSqlDb();
  const threads = new BotThreads({ db, sdk: host.bb.sdk, signals: () => ({}) as never, changed: () => {}, now: () => 1_000 });
  for (const id of ["thr_main", "thr_conv", "thr_b", "thr_old"]) {
    db.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, is_main, source, created_at, updated_at, archived_at) VALUES (?, 'bot_a', 'conversation', ?, 'created', 1, 1, ?)").run(id, id === "thr_main" ? 1 : 0, id === "thr_old" ? 5 : null);
  }
  const bots = { list: () => [{ id: "bot_a", threadId: "thr_main" }], forThread: (id: string) => (id === "thr_main" ? { id: "bot_a" } : null), stored: (id?: string) => (!id || id === "bot_a" ? { id: "bot_a", threadId: "thr_main" } : null) } as unknown as Bots;
  const { feed } = setupFeed({ bb: host.bb, db, triggers: new TriggerEngine(db), getBots: () => bots, getThreadStore: () => threads, runnerBot: () => null, sideThreadBot: () => null });
  const live = (id: string) => { const rec = threads.get(id); return rec?.kind === "conversation" && rec.archivedAt === null; };
  let marks: NeedsYouMarks | null = null;
  const pushes = new NeedsYouPushes({
    projectOf: async () => "proj_1",
    notify: async (input) => { await host.bb.sdk.plugins.callRpc({ pluginId: "mobile", method: "notify", input } as never); },
    pushing: (conversationId) => order.push(`pushing:${conversationId}`),
    needsYouCount: () => marks!.count(),
    botOf: (id) => threads.get(id)?.botId ?? null,
    defaultProjectId: "proj_personal",
  });

  let asks: NeedsYouAsk[] | null = [];
  // Which threads the read could check (null: every thread an ask or a mark names).
  let checkedOnly: string[] | null = null;
  let seeded = true;
  let state: MarksState | null = null;
  const clock = { now: 10_000 };
  marks = new NeedsYouMarks({
    asks: async () => {
      if (!asks) return null;
      const checked = new Set(checkedOnly ?? [...asks.map((each) => each.threadId), ...threads.needsYouFlags().map((mark) => mark.source)]);
      return { asks, checked };
    },
    marks: () => threads.needsYouFlags(),
    setMark: (conversationId, reason, source) => { threads.setNeedsYou(conversationId, reason, source); },
    live,
    push: (each, conversationId, quietsReply) => pushes.push(each, conversationId, quietsReply),
    tell: async (threadId, text) => { told.push({ threadId, text }); },
    load: async () => (state ? structuredClone(state) : null),
    save: async (next) => { state = structuredClone(next); },
    seeded: async () => seeded,
    markSeeded: async () => { seeded = true; },
    hold: (holds) => threads.setNeedsYouHolds(holds),
    log: (message) => logs.push(message),
    now: () => clock.now,
    ...over,
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const check = async () => { await marks!.check(); await settle(); };
  /** Each mark: [conversation, source, reason]. */
  const marked = () => threads.needsYouFlags().map((mark) => [mark.threadId, mark.source, mark.reason]);
  return {
    feed, threads, needsYou: marks, notified, order, told, logs, check, settle, db, sends, clock, marked,
    setChecked: (ids: string[] | null) => { checkedOnly = ids; },
    setAsks: (next: NeedsYouAsk[] | null) => { asks = next; },
    unseeded: () => { seeded = false; },
    isSeeded: () => seeded,
    state: () => state ?? emptyState(),
  };
}

const flag = (over: Partial<Extract<NeedsYouAsk, { kind: "flag" }>> = {}): NeedsYouAsk => ({
  kind: "flag", botId: "bot_a", threadId: "thr_conv", source: "bot", conversation: "Trip planning", reason: "Pick a hotel: A or B?", at: 1_000, pushTo: "thr_conv", ...over,
});
const area: NeedsYouAsk = { kind: "area", botId: "bot_a", threadId: "thr_lead", conversation: "thr_main", area: "Home", item: "Sign the lease", ref: "area_1:sign the lease", at: 3_000, pushTo: "thr_main" };
const ask = (over: Partial<Extract<NeedsYouAsk, { kind: "ask" }>> = {}): NeedsYouAsk => ({
  kind: "ask", botId: "bot_a", threadId: "thr_w", conversation: "thr_conv", interactionId: "int_1", title: "Deploy", label: "Deploy: Staging or prod?", pushTo: "thr_conv", ...over,
});

// What readAsks sees: Bot bot_a, Main thr_main (hidden), a visible conversation thr_conv, workers of it,
// and threads the Bot owns that aren't listed (a runner), known to BB only.
type Thread = { rec: Partial<BotThreadRecord> & { threadId: string }; fact?: Partial<ThreadFacts>; pending?: Interaction[] };
type Unlisted = { threadId: string; fact?: Partial<ThreadFacts>; pending?: Interaction[] };
const question = (id: string, text: string): Interaction => ({ id, status: "pending", payload: { kind: "question", questions: [{ question: text }] } } as unknown as Interaction);
const approval = (id: string): Interaction => ({ id, status: "pending", payload: { kind: "approval", subject: { kind: "command", command: "git push origin main" }, availableDecisions: ["allow_once", "deny"] } } as unknown as Interaction);

function sources(threads: Thread[], over: Partial<AskSources> & { mutedIds?: string[]; areas?: AreaAsk[] | null; markRows?: NeedsYouMark[]; unlisted?: Unlisted[] } = {}): AskSources {
  const recs = threads.map(({ rec }) => ({ botId: "bot_a", kind: "conversation", isMain: false, title: null, archivedAt: null, ownerConversationId: null, needsYou: null, ...rec }) as BotThreadRecord);
  const known = [...threads.map(({ rec, fact, pending }) => ({ threadId: rec.threadId, fact, pending })), ...(over.unlisted ?? [])];
  return {
    bots: () => [{ id: "bot_a", mainThreadId: "thr_main" }],
    threadsOf: () => recs,
    record: (id) => recs.find((rec) => rec.threadId === id) ?? null,
    marks: () => over.markRows ?? [],
    facts: async (ids) => new Map(known.filter((each) => ids.includes(each.threadId)).map(({ threadId, fact }) => [threadId, { id: threadId, visibility: "visible", hasPendingInteraction: false, ...fact } as ThreadFacts])),
    pending: async (id) => known.find((each) => each.threadId === id)?.pending ?? [],
    muted: async (id) => (over.mutedIds ?? []).includes(id),
    areaAsks: () => ("areas" in over ? over.areas! : []),
    botOf: () => "bot_a",
    ...over,
  };
}
const pushTargets = (read: AskRead | null) => Object.fromEntries(read!.asks.filter((ask) => ask.kind === "ask").map((ask) => [(ask as { interactionId: string }).interactionId, ask.pushTo]));

describe("BB's questions and approvals are asks of their own", () => {
  const MAIN = { rec: { threadId: "thr_main", isMain: true }, fact: { visibility: "hidden" } };
  const CONV = { rec: { threadId: "thr_conv", title: "Trip" }, fact: { visibility: "visible" } };

  it("pushes Main's own question and a hidden worker's, about their conversation; not a visible thread's ask or a worker's approval", async () => {
    const read = await readAsks(sources([
      { ...MAIN, fact: { visibility: "hidden", hasPendingInteraction: true }, pending: [question("int_main", "Which vault?"), approval("int_main_ok")] },
      { ...CONV, fact: { visibility: "visible", hasPendingInteraction: true }, pending: [question("int_conv", "Book it?")] },
      { rec: { threadId: "thr_hidden_w", kind: "worker", title: "Deploy", ownerConversationId: "thr_conv" }, fact: { visibility: "hidden", hasPendingInteraction: true }, pending: [question("int_w", "Staging or prod?"), approval("int_w_ok")] },
      { rec: { threadId: "thr_shown_w", kind: "worker", title: "Docs", ownerConversationId: "thr_conv" }, fact: { visibility: "visible", hasPendingInteraction: true }, pending: [question("int_v", "Keep the old page?")] },
    ]));
    expect(pushTargets(read)).toEqual({ int_main: "thr_main", int_main_ok: "thr_main", int_conv: null, int_w: "thr_conv", int_w_ok: null, int_v: null });
    expect(read!.asks.find((each) => each.kind === "ask" && each.interactionId === "int_w")).toMatchObject({ title: "Deploy", threadId: "thr_hidden_w", conversation: "thr_conv", label: "Deploy: Staging or prod?" });
    // A conversation's own question marks that conversation.
    expect(read!.asks.find((each) => each.kind === "ask" && each.interactionId === "int_conv")).toMatchObject({ conversation: "thr_conv", pushTo: null });
  });

  it("pushes a hidden runner's approval (a thread the Bot owns that isn't listed), raised on Main, once", async () => {
    const read = await readAsks(sources([MAIN], {
      markRows: [{ threadId: "thr_main", source: "thr_runner", reason: "Approve: git push origin main", at: 5 }],
      unlisted: [{ threadId: "thr_runner", fact: { visibility: "hidden", hasPendingInteraction: true, title: "Backup · Runner" }, pending: [approval("int_r")] }],
    }));
    expect(read!.asks).toMatchObject([{ kind: "ask", threadId: "thr_runner", conversation: "thr_main", interactionId: "int_r", title: "Backup · Runner", pushTo: "thr_main" }]);
    const t = setup();
    t.setAsks(read!.asks);
    await t.check();
    await t.check();
    expect(t.marked().map(([conversation, source]) => [conversation, source])).toEqual([["thr_main", "thr_runner"]]);
    expect(t.notified).toHaveLength(1);
    // The badge counts conversations that need the user, this one included.
    expect(t.notified[0]).toMatchObject({ conversationId: "thr_main", coalesceKey: expect.stringMatching(/^needs-you:[0-9a-f]{24}$/), quietsReply: false, badge: 1 });
    expect(t.notified[0]).not.toHaveProperty("feedItemId");
  });

  it("pushes a hidden worker's question about Main when its conversation is gone, and nothing when the thread is muted", async () => {
    const worker = { rec: { threadId: "thr_w", kind: "worker" as const, ownerConversationId: "thr_gone" }, fact: { visibility: "hidden", hasPendingInteraction: true }, pending: [question("int_1", "Go?")] };
    expect(pushTargets(await readAsks(sources([MAIN, worker])))).toEqual({ int_1: "thr_main" });
    expect(pushTargets(await readAsks(sources([MAIN, worker], { mutedIds: ["thr_w"] })))).toEqual({ int_1: null });
  });

  it("lists a mark a listed worker raised once, as the worker's ask; the agent's mark pushes, the user's own doesn't", async () => {
    const read = await readAsks(sources([
      CONV, { rec: { threadId: "thr_b" } }, { rec: { threadId: "thr_c" } },
      { rec: { threadId: "thr_w", kind: "worker", ownerConversationId: "thr_conv" }, fact: { visibility: "visible" } },
    ], { markRows: [
      { threadId: "thr_conv", source: "thr_w", reason: "Deploy is waiting on an answer", at: 5 },
      { threadId: "thr_b", source: "bot", reason: "Pick a hotel", at: 6 },
      { threadId: "thr_c", source: "user", reason: "Look later", at: 7 },
    ] }));
    expect(read!.asks.map((ask) => [ask.kind, ask.threadId, ask.pushTo])).toEqual([["flag", "thr_b", "thr_b"], ["flag", "thr_c", null]]);
  });
});

describe("a failed read is unknown", () => {
  const MAIN = { rec: { threadId: "thr_main", isMain: true }, fact: { visibility: "hidden", hasPendingInteraction: true }, pending: [question("int_1", "Go?")] };

  it("is null when BB's facts or a thread's interactions can't be read", async () => {
    expect(await readAsks(sources([MAIN], { facts: async () => { throw new Error("offline"); } }))).toBeNull();
    expect(await readAsks(sources([MAIN], { pending: async () => { throw new Error("offline"); } }))).toBeNull();
  });

  it("reads the thread behind a mark it raised: answered or gone, it is checked; an area's mark is no thread", async () => {
    const read = await readAsks(sources([{ rec: { threadId: "thr_conv" } }], {
      markRows: [{ threadId: "thr_conv", source: "thr_r", reason: "Go?", at: 5 }, { threadId: "thr_conv", source: "area:abc", reason: "Home: Sign", at: 6 }],
    }));
    expect([...read!.checked]).toEqual(["thr_conv", "thr_r"]);
    expect(read!.asks).toEqual([]);
  });

  it("clears a waiting thread's mark only once its thread was read and the interaction is gone", async () => {
    const t = setup();
    t.setAsks([ask()]);
    await t.check();
    expect(t.marked()).toEqual([["thr_conv", "thr_w", "Deploy: Staging or prod?"]]);
    // Not read this time: it stays.
    t.setAsks([]);
    t.setChecked([]);
    await t.check();
    expect(t.marked()).toHaveLength(1);
    // Read, and gone: it clears.
    t.setChecked(null);
    await t.check();
    expect(t.marked()).toEqual([]);
    expect(t.notified).toHaveLength(1);
  });

  it("while the areas can't be read (a restart), nothing is marked, cleared or pushed; then the same asks stay", async () => {
    expect(await readAsks(sources([], { areas: null }))).toBeNull();
    const t = setup();
    t.threads.setNeedsYou("thr_conv", "Pick a hotel: A or B?", "bot");
    t.setAsks([flag(), area]);
    await t.check();
    expect(t.notified).toHaveLength(2);
    t.setAsks(null);
    await t.check();
    expect(t.marked()).toHaveLength(2);
    t.setAsks([flag(), area]);
    await t.check();
    expect([t.marked().length, t.notified.length]).toEqual([2, 2]);
  });
});

describe("a conversation that needs the user", () => {
  it("is marked, never put in the feed; one push per ask, and the mark clears by itself when it is answered", async () => {
    const t = setup();
    t.setAsks([ask(), area]);
    await t.check();
    await t.check();
    expect(t.marked()).toEqual([["thr_conv", "thr_w", "Deploy: Staging or prod?"], ["thr_main", `area:${askKey(area).split(":")[1]}`, "Home: Sign the lease"]]);
    expect(t.feed.overview("bot_a").items).toEqual([]);
    expect(t.notified.map((push) => [push.kind, push.conversationId, push.title, push.body])).toEqual([
      ["needs-you", "thr_conv", "Deploy", "Deploy: Staging or prod?"], ["needs-you", "thr_main", "Home", "Sign the lease"],
    ]);
    expect(t.needsYou.count()).toBe(2);
    t.setAsks([]);
    await t.check();
    expect([t.marked(), t.needsYou.count()]).toEqual([[], 0]);
    // Asked again later: a new interaction is a new ask, and pushes.
    t.setAsks([ask({ interactionId: "int_2" })]);
    await t.check();
    expect(t.notified).toHaveLength(3);
  });

  it("a plugin's ask is keyed on its own id: its form opened again (a restart, a stopped thread) never pushes again", async () => {
    const t = setup();
    const background = (interactionId: string) => ask({ threadId: "thr_main", conversation: "thr_main", interactionId, ref: "ask_memex_1", title: "Save a link", label: "Save this link?", pushTo: "thr_main" });
    t.setAsks([background("int_1")]);
    await t.check();
    // BB cancelled the form (a restart, the thread stopped): it is gone for a while, then opens again with a new interaction id.
    t.setAsks([]);
    await t.check();
    t.setAsks([background("int_2")]);
    await t.check();
    expect(t.notified.map((push) => push.title)).toEqual(["Save a link"]);
    expect(t.marked()).toEqual([["thr_main", "thr_main", "Save this link?"]]);
    // readAsks reads the ask's id from the form's payload.
    const read = await readAsks(sources([{ rec: { threadId: "thr_main", isMain: true }, fact: { visibility: "hidden", hasPendingInteraction: true }, pending: [
      { id: "int_3", status: "pending", payload: { kind: "plugin", title: "Save a link", data: { ref: "ask_memex_1", questions: [] } } } as unknown as Interaction,
    ] }]));
    expect(read!.asks.map((each) => askKey(each))).toEqual(["plugin-ask:ask_memex_1"]);
  });

  it("raising the agent's mark again updates its reason and doesn't push again", async () => {
    const t = setup();
    t.threads.setNeedsYou("thr_conv", "Pick a hotel", "bot");
    t.setAsks([flag({ reason: "Pick a hotel" })]);
    await t.check();
    t.threads.setNeedsYou("thr_conv", "Pick a hotel by noon", "bot");
    t.setAsks([flag({ reason: "Pick a hotel by noon" })]);
    await t.check();
    expect(t.marked()).toEqual([["thr_conv", "bot", "Pick a hotel by noon"]]);
    expect(t.notified).toHaveLength(1);
    expect(t.notified[0]).toMatchObject({ title: "Trip planning", body: "Pick a hotel", quietsReply: true });
  });

  it("an ask the phone hears of otherwise (BB's own push, the user's own mark) marks without a push", async () => {
    const t = setup();
    t.setAsks([ask({ threadId: "thr_conv", pushTo: null, label: "Book it?" })]);
    await t.check();
    expect(t.marked()).toEqual([["thr_conv", "thr_conv", "Book it?"]]);
    expect(t.notified).toEqual([]);
  });

  it("the first check after the move from the feed marks what is open without pushing it, then pushes what comes after", async () => {
    const t = setup();
    t.unseeded();
    t.setAsks([ask()]);
    await t.check();
    expect([t.marked().length, t.notified.length, t.isSeeded()]).toEqual([1, 0, true]);
    t.setAsks([ask(), area]);
    await t.check();
    expect(t.notified.map((push) => push.conversationId)).toEqual(["thr_main"]);
  });

  it("counts conversations, not asks, and only live ones", async () => {
    const t = setup();
    t.setAsks([ask(), ask({ threadId: "thr_w2", interactionId: "int_9", label: "Docs: Keep the page?" }), ask({ conversation: "thr_old", threadId: "thr_w3", pushTo: null })]);
    await t.check();
    expect(t.needsYou.count()).toBe(1);
    expect([t.needsYou.needs("thr_conv"), t.needsYou.needs("thr_main"), t.needsYou.needs("thr_old")]).toEqual([true, false, false]);
  });
});

describe("the lock screen", () => {
  it("Handled clears the agent's mark, sets a waiting question's aside while it stays open, and tells an area's thread", async () => {
    const t = setup();
    t.threads.setNeedsYou("thr_main", "Pick a vault", "bot");
    t.setAsks([flag({ threadId: "thr_main", conversation: "Main", reason: "Pick a vault", pushTo: "thr_main" }), ask({ conversation: "thr_main", pushTo: "thr_main" }), area]);
    await t.check();
    expect(t.needsYou.count()).toBe(1);
    expect(await t.needsYou.handled("thr_main")).toBe(true);
    expect(t.marked()).toEqual([]);
    expect(t.told).toEqual([{ threadId: "thr_lead", text: expect.stringContaining("marked this open item of Home handled") }]);
    // Still open (the read finds the question and the area item again): they stay aside, unmarked and unpushed.
    t.setAsks([ask({ conversation: "thr_main", pushTo: "thr_main" }), area]);
    await t.check();
    expect(t.marked()).toEqual([]);
    expect(t.notified).toHaveLength(3);
    // A new question in that thread marks it again.
    t.setAsks([ask({ conversation: "thr_main", pushTo: "thr_main", interactionId: "int_new" })]);
    await t.check();
    expect(t.marked()).toHaveLength(1);
    expect(t.notified).toHaveLength(4);
    expect(await t.needsYou.handled("thr_gone")).toBe(false);
  });

  type AreaItem = Extract<NeedsYouAsk, { kind: "area" }>;
  const item = (title: string, over: Partial<AreaItem> = {}): AreaItem => ({ ...(area as AreaItem), item: title, ref: `area_1:${title.toLowerCase()}`, areaId: "area_1", taskId: `task_${title.split(" ")[0]!.toLowerCase()}`, ...over });
  const handledBy = () => {
    const calls: { areaId: string; title: string; taskId: string | null }[] = [];
    return { calls, handleAreaItem: (each: { areaId: string; title: string; taskId: string | null }) => { calls.push(each); return { task: "closed" as const }; } };
  };

  it("the desk's Handled handles the area items marked when the user acted, across areas; one a check finds new stays marked", async () => {
    const h = handledBy();
    const t = setup({ handleAreaItem: h.handleAreaItem });
    const lease = item("Lease signing");
    const vet = item("Vet visit", { areaId: "area_2", area: "Pets", ref: "area_2:vet visit" });
    t.setAsks([lease, vet]);
    await t.check();
    expect(t.marked()).toHaveLength(2);
    // A new item arrives before the check inside Handled runs.
    const movers = item("Movers booking");
    t.setAsks([lease, vet, movers]);
    expect(await t.needsYou.handled("thr_main")).toBe(true);
    expect(h.calls).toEqual([{ areaId: "area_1", title: "Lease signing", taskId: "task_lease" }, { areaId: "area_2", title: "Vet visit", taskId: "task_vet" }]);
    expect(t.told.map((each) => each.text)).toEqual([expect.stringContaining("of Home handled: \"Lease signing\". Its task is closed."), expect.stringContaining("of Pets handled: \"Vet visit\". Its task is closed.")]);
    expect(t.marked().map(([, , reason]) => reason)).toEqual(["Home: Movers booking"]);
    expect(Object.keys(t.state().aside).sort()).toEqual([askKey(lease), askKey(vet)].sort());
  });

  it("the lock screen's Handled handles only the item its push was about; the conversation's other area items stay marked", async () => {
    const h = handledBy();
    const t = setup({ handleAreaItem: h.handleAreaItem });
    const lease = item("Lease signing");
    const permit = item("Permit renewal");
    t.setAsks([lease, permit]);
    await t.check();
    // Each push carries its ask's ref for the lock screen to send back.
    expect(t.notified.map((push) => push.askRef)).toEqual([askRef(lease), askRef(permit)]);
    expect(await t.needsYou.handled("thr_main", askRef(permit))).toBe(true);
    expect(h.calls).toEqual([{ areaId: "area_1", title: "Permit renewal", taskId: "task_permit" }]);
    expect(t.told).toEqual([{ threadId: "thr_lead", text: expect.stringContaining("\"Permit renewal\". Its task is closed.") }]);
    // The conversation's other area item stays marked: not handled, not set aside.
    expect(t.marked().map(([, , reason]) => reason)).toEqual(["Home: Lease signing"]);
    expect(Object.keys(t.state().aside)).toEqual([askKey(permit)]);
  });

  it("Handled succeeds whatever becomes of the task, says so, and tells the thread that keeps the area", async () => {
    const outcomes = [{ task: "already-closed" as const }, { task: "missing" as const }, { task: "refused" as const }, { task: null }, null];
    for (const outcome of [...outcomes, "throws" as const]) {
      const t = setup({ handleAreaItem: () => { if (outcome === "throws") throw new Error("database is locked"); return outcome; } });
      t.setAsks([item("Lease signing", { tellThread: "thr_runner" })]);
      await t.check();
      expect(await t.needsYou.handled("thr_main")).toBe(true);
      expect(t.marked()).toEqual([]);
      const said = outcome === "throws" || outcome === null || outcome.task === null || outcome.task === "missing" ? "Update the area" : outcome.task === "refused" ? "Its task was left open" : "Its task is closed.";
      expect(t.told).toEqual([{ threadId: "thr_runner", text: expect.stringContaining(said) }]);
    }
  });

  it("an item set aside before isn't handled again by the desk's Handled; its task closes by id", async () => {
    const h = handledBy();
    const t = setup({ handleAreaItem: h.handleAreaItem, handleAreaTask: () => ({ task: "closed", items: [{ areaId: "area_1", title: "Lease signing" }] }) });
    const lease = item("Lease signing");
    t.setAsks([lease]);
    await t.check();
    await t.needsYou.handled("thr_main");
    h.calls.length = 0;
    t.told.length = 0;
    expect(await t.needsYou.handled("thr_main")).toBe(true);
    expect(h.calls).toEqual([]);
    expect(await t.needsYou.itemHandled("task_lease")).toEqual({ ok: true, task: "closed" });
    expect(t.told).toEqual([{ threadId: "thr_lead", text: expect.stringContaining("Its task is closed.") }]);
  });

  it("a task behind items in two conversations: Handled in one closes it, and both threads hear", async () => {
    const t = setup({ handleAreaItem: () => ({ task: "closed" }) });
    const lease = item("Lease signing", { tellThread: "thr_lead" });
    const elsewhere = item("Lease signing", { areaId: "area_2", area: "Office", ref: "area_2:lease signing", conversation: "thr_conv", threadId: "thr_conv", tellThread: "thr_office", pushTo: "thr_conv" });
    t.setAsks([lease, elsewhere]);
    await t.check();
    expect(await t.needsYou.handled("thr_main")).toBe(true);
    expect(t.told.map((each) => each.threadId)).toEqual(["thr_lead", "thr_office"]);
    expect(t.told[1]!.text).toContain("of Office handled");
  });

  it("needsYou.itemHandled handles the items behind one task: aside, unmarked, told; refused changes nothing", async () => {
    const t = setup({ handleAreaTask: (taskId) => (taskId === "task_lease" ? { task: "closed", items: [{ areaId: "area_1", title: "Lease signing" }] } : { task: "refused", items: [] }) });
    const lease = item("Lease signing");
    const permit = item("Permit renewal");
    t.setAsks([lease, permit]);
    await t.check();
    expect(await t.needsYou.itemHandled("task_other")).toEqual({ ok: false, task: "refused" });
    expect(t.marked()).toHaveLength(2);
    expect(t.told).toEqual([]);
    expect(await t.needsYou.itemHandled("task_lease")).toEqual({ ok: true, task: "closed" });
    expect(t.marked().map(([, , reason]) => reason)).toEqual(["Home: Permit renewal"]);
    expect(Object.keys(t.state().aside)).toEqual([askKey(lease)]);
    expect(t.told).toEqual([{ threadId: "thr_lead", text: expect.stringContaining("\"Lease signing\". Its task is closed.") }]);
    // The areas can't be read: not ok, nothing changes.
    const down = setup({ handleAreaTask: () => null });
    expect(await down.needsYou.itemHandled("task_lease")).toEqual({ ok: false, task: null });
  });

  it("Snooze pushes again when its time comes if the conversation still needs the user, once", async () => {
    const t = setup();
    t.setAsks([ask()]);
    await t.check();
    expect(await t.needsYou.snooze("thr_conv", t.clock.now + 60 * 60_000)).toBe(true);
    expect(await t.needsYou.snooze("thr_main", t.clock.now + 60 * 60_000)).toBe(false);
    await t.check();
    expect(t.notified).toHaveLength(1);
    t.clock.now += 60 * 60_000;
    await t.check();
    await t.check();
    expect(t.notified.map((push) => push.conversationId)).toEqual(["thr_conv", "thr_conv"]);
    expect(t.notified[1]!.coalesceKey).not.toBe(t.notified[0]!.coalesceKey);
    // Snoozed, then answered: nothing comes.
    await t.needsYou.snooze("thr_conv", t.clock.now + 1);
    t.setAsks([]);
    t.clock.now += 2;
    await t.check();
    expect(t.notified).toHaveLength(2);
  });
});

describe("the desktop's Mark handled and Snooze", () => {
  /** What the sidebar row says: its mark, else BB's waiting question unless the user set it aside or snoozed it. */
  const row = (t: ReturnType<typeof setup>, threadId: string, waiting = false) => needsYouOf(t.threads.get(threadId)!, { hasPendingInteraction: waiting, updatedAt: 5 });

  it("Handled on a conversation's own waiting question keeps BB's question from marking its row until it is answered", async () => {
    const t = setup();
    const own = ask({ threadId: "thr_conv", conversation: "thr_conv", label: "Which hotel?" });
    t.setAsks([own]);
    await t.check();
    expect(row(t, "thr_conv", true)).toEqual({ reason: "Which hotel?", at: 1_000 });
    expect(await t.needsYou.handled("thr_conv")).toBe(true);
    expect(t.threads.get("thr_conv")!.needsYouHold).toEqual({ kind: "aside" });
    expect([row(t, "thr_conv", true), t.needsYou.count()]).toEqual([null, 0]);
    // Answered: nothing is held; a later question marks the row again.
    t.setAsks([]);
    await t.check();
    expect(t.threads.get("thr_conv")!.needsYouHold).toBeUndefined();
    t.setAsks([ask({ threadId: "thr_conv", conversation: "thr_conv", interactionId: "int_2", label: "Which flight?" })]);
    await t.check();
    expect(row(t, "thr_conv", true)?.reason).toBe("Which flight?");
  });

  it("Snooze takes the conversation out of the badge and the sidebar until its time, then it shows and pushes again", async () => {
    const t = setup();
    t.setAsks([ask()]);
    await t.check();
    expect(await t.needsYou.snooze("thr_conv", t.clock.now + 60 * 60_000)).toBe(true);
    expect([t.needsYou.count(), t.needsYou.needs("thr_conv"), row(t, "thr_conv", true)]).toEqual([0, false, null]);
    // The mark stays underneath; snoozing again moves the time.
    expect(t.marked()).toHaveLength(1);
    expect(await t.needsYou.snooze("thr_conv", t.clock.now + 2 * 60 * 60_000)).toBe(true);
    t.clock.now += 60 * 60_000;
    await t.check();
    expect(t.needsYou.count()).toBe(0);
    t.clock.now += 60 * 60_000;
    await t.check();
    expect([t.needsYou.count(), row(t, "thr_conv")?.reason]).toEqual([1, "Deploy: Staging or prod?"]);
    expect(t.notified.map((push) => push.conversationId)).toEqual(["thr_conv", "thr_conv"]);
  });

  it("a new ask in a snoozed conversation ends the snooze at once", async () => {
    const t = setup();
    t.setAsks([ask()]);
    await t.check();
    await t.needsYou.snooze("thr_conv", t.clock.now + 60 * 60_000);
    t.setAsks([ask(), ask({ threadId: "thr_w2", interactionId: "int_9", label: "Docs: Keep the page?" })]);
    await t.check();
    expect([t.needsYou.count(), t.threads.get("thr_conv")!.needsYouHold]).toEqual([1, undefined]);
    expect(t.notified).toHaveLength(2);
  });

  it("a snoozed question in a visible thread (no push when new) pushes when its snooze ends", async () => {
    const t = setup();
    t.setAsks([ask({ threadId: "thr_conv", conversation: "thr_conv", label: "Which hotel?", pushTo: null })]);
    await t.check();
    expect(t.notified).toEqual([]);
    expect(await t.needsYou.snooze("thr_conv", t.clock.now + 60 * 60_000)).toBe(true);
    t.clock.now += 60 * 60_000;
    await t.check();
    expect(t.notified.map((push) => [push.conversationId, push.body])).toEqual([["thr_conv", "Which hotel?"]]);
    await t.check();
    expect(t.notified).toHaveLength(1);
  });

  it("checks when the soonest snooze ends, not on the next periodic check, and follows a snooze moved later", async () => {
    const t = setup();
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    t.setAsks([ask(), ask({ threadId: "thr_main", conversation: "thr_main", interactionId: "int_m", pushTo: "thr_main" })]);
    await t.check();
    expect(t.notified).toHaveLength(2);
    await t.needsYou.snooze("thr_conv", t.clock.now + 40);
    await t.needsYou.snooze("thr_main", t.clock.now + 40);
    // thr_main is snoozed again, for longer: only thr_conv's end is due.
    await t.needsYou.snooze("thr_main", t.clock.now + 60 * 60_000);
    expect(t.needsYou.count()).toBe(0);
    t.clock.now += 40;
    await wait(150);
    await t.settle();
    expect([t.needsYou.count(), t.threads.get("thr_conv")!.needsYouHold, t.threads.get("thr_main")!.needsYouHold?.kind]).toEqual([1, undefined, "snoozed"]);
    expect(t.notified.slice(2).map((push) => push.conversationId)).toEqual(["thr_conv"]);
    t.needsYou.dispose();
  });

  it("Handled ends a snooze; neither works on a conversation that doesn't need the user", async () => {
    const t = setup();
    t.setAsks([ask()]);
    await t.check();
    await t.needsYou.snooze("thr_conv", t.clock.now + 60 * 60_000);
    expect(await t.needsYou.handled("thr_conv")).toBe(true);
    expect(t.threads.get("thr_conv")!.needsYouHold).toBeUndefined();
    expect(await t.needsYou.snooze("thr_b", t.clock.now + 60 * 60_000)).toBe(false);
  });
});

describe("no double alert, no lost reply", () => {
  it("the agent's mark records its push before it goes out and quiets only the running turn's reply; a BB ask's push quiets nothing", async () => {
    const t = setup();
    t.setAsks([flag(), ask({ threadId: "thr_main", conversation: "thr_main", pushTo: "thr_main", label: "Which vault?" })]);
    await t.check();
    expect(t.order).toEqual(["pushing:thr_conv", "notify:thr_conv", "notify:thr_main"]);
    expect(t.notified.map((push) => [push.conversationId, push.quietsReply])).toEqual([["thr_conv", true], ["thr_main", false]]);
    // Each ask has its own collapse key: the relay keeps it out of the conversation's reply window.
    expect(new Set(t.notified.map((push) => push.coalesceKey)).size).toBe(2);
  });

  it("read the thread an app link names", () => {
    expect(linkedThread("/threads/thr_a%20b?x=1")).toBe("thr_a b");
    expect(linkedThread("/pages/pg_1")).toBeNull();
  });
});

describe("each raiser keeps its own mark", () => {
  function store(userRepliesAt: number[] = []) {
    const { bb, harness } = createFakePluginHost({ pluginId: "studio", sdk: { threads: { timeline: async () => ({ rows: userRepliesAt.map((createdAt) => ({ kind: "conversation", role: "user", createdAt })) }) } } as never });
    hosts.push({ harness });
    const db = bb.storage.database();
    bb.storage.migrate(db, MIGRATIONS);
    const clock = { now: 1_000 };
    const threads = new BotThreads({ db, sdk: bb.sdk, signals: () => ({}) as never, changed: () => {}, now: () => clock.now });
    db.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, source, created_at, updated_at) VALUES ('thr_conv', 'bot_a', 'conversation', 'created', 1, 1)").run();
    return { threads, clock };
  }
  const marks = (threads: BotThreads) => threads.needsYouFlags().map(({ source, reason, at }) => [source, reason, at]);

  it("keeps the first raise's time while a mark stays set; a new raise after it clears gets a new one", () => {
    const { threads, clock } = store();
    threads.setNeedsYou("thr_conv", "Pick a hotel", "bot");
    clock.now = 5_000;
    threads.setNeedsYou("thr_conv", "Pick a hotel: A or B, by noon", "bot");
    expect(marks(threads)).toEqual([["bot", "Pick a hotel: A or B, by noon", 1_000]]);
    threads.setNeedsYou("thr_conv", null, "bot");
    clock.now = 9_000;
    threads.setNeedsYou("thr_conv", "Pick again", "bot");
    expect(marks(threads)).toEqual([["bot", "Pick again", 9_000]]);
  });

  it("a worker's raise doesn't take over the agent's, and its clearing leaves the agent's; the sidebar shows the newest", () => {
    const { threads, clock } = store();
    threads.setNeedsYou("thr_conv", "Pick a hotel", "bot");
    clock.now = 2_000;
    threads.setNeedsYou("thr_conv", "Deploy is waiting on an answer", "thr_w");
    expect(marks(threads)).toEqual([["bot", "Pick a hotel", 1_000], ["thr_w", "Deploy is waiting on an answer", 2_000]]);
    expect(threads.get("thr_conv")!.needsYou).toEqual({ reason: "Deploy is waiting on an answer", at: 2_000, source: "thr_w" });
    threads.clearNeedsYouFrom("thr_w");
    expect(marks(threads)).toEqual([["bot", "Pick a hotel", 1_000]]);
    expect(threads.get("thr_conv")!.needsYou).toEqual({ reason: "Pick a hotel", at: 1_000, source: "bot" });
    // The user's clear (or their reply) takes the agent's and their own marks, not a waiting thread's.
    threads.setNeedsYou("thr_conv", "Again", "thr_w");
    threads.setNeedsYou("thr_conv", null);
    expect(marks(threads).map(([source]) => source)).toEqual(["thr_w"]);
  });

  it("a reply clears the agent's and the user's marks when it came after them, whatever a waiting thread raised later", async () => {
    const { threads, clock } = store([3_000]);
    threads.setNeedsYou("thr_conv", "Pick a hotel", "bot");
    clock.now = 5_000;
    threads.setNeedsYou("thr_conv", "Deploy is waiting on an answer", "thr_w");
    expect(await threads.repliedSince("thr_conv")).toBe(true);
    expect(marks(threads).map(([source]) => source)).toEqual(["thr_w"]);
    // Raised again after the reply: it stays.
    clock.now = 6_000;
    threads.setNeedsYou("thr_conv", "Pick again", "bot");
    expect(await threads.repliedSince("thr_conv")).toBe(false);
    expect(marks(threads).map(([source]) => source)).toEqual(["thr_w", "bot"]);
  });

  it("after the user's own mark, the agent's raise is an ask of its own and pushes once", async () => {
    const { threads, clock } = store();
    threads.setNeedsYou("thr_conv", "Look at this later", "user");
    clock.now = 3_000;
    threads.setNeedsYou("thr_conv", "Pick a hotel", "bot");
    const read = await readAsks(sources([{ rec: { threadId: "thr_conv" } }], { markRows: threads.needsYouFlags() }));
    expect(read!.asks.map((each) => [askKey(each), each.pushTo])).toEqual([["flag:thr_conv:user:1000", null], ["flag:thr_conv:bot:3000", "thr_conv"]]);
    const t = setup();
    t.setAsks(read!.asks);
    await t.check();
    expect(t.notified).toHaveLength(1);
    expect(t.notified[0]).toMatchObject({ quietsReply: true, body: "Pick a hotel" });
  });
});

describe("a reply typed into a Feed item", () => {
  // A client/turn/requested row as BB stores it (no pluginSubmission field), for Studio's own Feed send.
  const stored = (seq: number, text: string) => ({
    seq, createdAt: Date.now() - 1_000, type: "client/turn/requested",
    data: { direction: "outbound", requestId: `creq_${seq}`, source: "tell", initiator: "user", senderThreadId: null, systemMessageKind: "unlabeled", input: [{ type: "text", text, mentions: [] }] },
  });

  it("is recorded by Studio when the user typed words of their own, and its answer pushes; an untyped action and look-alike text don't", async () => {
    const t = setup();
    const item = async (spec: unknown) => { const result = await t.feed.publishFromThread("thr_main", spec); if (!("item" in result)) throw new Error("capped"); return result.item; };
    const decision = await item({ ...EXAMPLES.text, key: "t:1" });
    const email = await item({ ...EXAMPLES.email, key: "e:1" });
    await t.feed.act(decision.id, "approve");
    await t.feed.act(email.id, "send", { "draft.body": "Hi Ines, yes to all three, and see you Friday." });
    // Sequences BB gave the two requests: 101 (the plain Answer) and 102 (the typed reply).
    expect([t.feed.store.isReply("thr_main", 101), t.feed.store.isReply("thr_main", 102)]).toEqual([false, true]);
    expect(t.sends.every((send) => !("pluginSubmission" in send))).toBe(true);

    const replyPush = async (row: ReturnType<typeof stored>) => {
      const sent: unknown[] = [];
      const pushes = new MainPushes({
        mainOf: () => ({ botId: "bot_a", name: "Dot" }),
        thread: async (id) => ({ id, visibility: "hidden", lastReadAt: 1, latestAttentionAt: 5 }),
        lastRequest: async () => turnRequest([row]),
        allowed: async () => true,
        notify: async (input) => { sent.push(input); },
        feedReply: (threadId, sequence) => t.feed.store.isReply(threadId, sequence),
        defaultProjectId: "proj_personal",
      });
      await pushes.send("thr_main", { botId: "bot_a", name: "Dot" }, "Booked the Hilton.");
      pushes.dispose();
      return sent.length;
    };
    const actionText = (id: string) => `[bb feed action] {"itemId":"${id}","actionId":"send"}\nThe user chose an action.\n\`\`\`json feed-edits\n{ "draft.body": "Hi" }\n\`\`\``;
    expect(await replyPush(stored(102, actionText(email.id)))).toBe(1);
    expect(await replyPush(stored(101, actionText(decision.id)))).toBe(0);
    // Text that looks like a typed Feed reply, with no record from Studio (an outside message, say): no push.
    expect(await replyPush(stored(150, actionText("fd_fake")))).toBe(0);
  });
});

describe("Handled's RPCs through the wiring", () => {
  function wired() {
    const host = createFakePluginHost({
      pluginId: "studio",
      sdk: {
        plugins: { list: async () => ({ plugins: [] }), callRpc: async () => ({ ok: true, sent: 1 }) },
        threads: {
          get: async ({ threadId }: { threadId: string }) => ({ id: threadId, title: "A thread", projectId: "proj_1" }),
          list: async () => [{ id: "thr_main", visibility: "visible", hasPendingInteraction: false }],
          send: async () => ({ ok: true }), interactions: { list: async () => [] },
        },
      },
    } as never);
    hosts.push(host);
    const db = migratedSqlDb();
    const threads = new BotThreads({ db, sdk: host.bb.sdk, signals: () => ({}) as never, changed: () => {}, now: () => 1_000 });
    db.prepare("INSERT INTO bot_threads (thread_id, bot_id, kind, is_main, source, created_at, updated_at, archived_at) VALUES ('thr_main', 'bot_a', 'conversation', 1, 'created', 1, 1, NULL)").run();
    const bots = { list: () => [{ id: "bot_a", threadId: "thr_main", primary: true }], forThread: (id: string) => (id === "thr_main" ? { id: "bot_a" } : null), stored: () => ({ id: "bot_a", threadId: "thr_main" }) } as unknown as Bots;
    const triggers = new TriggerEngine(db);
    const { feed } = setupFeed({ bb: host.bb, db, triggers, getBots: () => bots, getThreadStore: () => threads, runnerBot: () => null, sideThreadBot: () => null });
    const byTask: string[] = [];
    const byItem: unknown[] = [];
    const lease = { threadId: "thr_main", ref: "area_1:lease signing", area: "Home", item: "Lease signing", at: 3_000, areaId: "area_1", taskId: "task_lease", tellThread: "thr_lead" };
    const { needsYou } = setupNeedsYou({
      bb: host.bb, db, bots, botThreads: { store: threads, isAsk: () => false } as never, feed, onNeedsYouChanged: () => () => {}, areaAsks: () => [lease],
      handleAreaItem: (each) => { byItem.push(each); return { task: "closed" }; },
      handleAreaTask: (taskId) => { byTask.push(taskId); return taskId === "task_lease" ? { task: "closed", items: [{ areaId: "area_1", title: "Lease signing" }] } : { task: "refused", items: [] }; },
      pushRpc: async () => ({}) as never, triggers, pushing: () => {}, onAreasRead: () => {},
    });
    const call = host.harness.behavior.callRpc.bind(host.harness.behavior) as (method: string, input: unknown, context?: unknown) => Promise<unknown>;
    return { call, byTask, byItem, lease, needsYou, threads };
  }
  const plugin = { experimental_caller: { kind: "plugin" as const, pluginId: "evil" } };

  it("needsYou.itemHandled closes by task id for a client call, refuses another plugin's, and answers what became of the task", async () => {
    const w = wired();
    await expect(w.call("needsYou.itemHandled", { taskId: "task_lease" }, plugin)).rejects.toThrow();
    expect(w.byTask).toEqual([]);
    expect(await w.call("needsYou.itemHandled", { taskId: "task_lease" })).toEqual({ ok: true, task: "closed" });
    expect(await w.call("needsYou.itemHandled", { taskId: "task_other" })).toEqual({ ok: false, task: "refused" });
    expect(w.byTask).toEqual(["task_lease", "task_other"]);
  });

  it("needsYou.handled takes the push's askRef: another item's ref handles nothing; a plugin's call is refused", async () => {
    const w = wired();
    await expect(w.call("needsYou.handled", { threadId: "thr_main", askRef: "0".repeat(24) }, plugin)).rejects.toThrow();
    expect(await w.call("needsYou.handled", { threadId: "thr_main", askRef: "0".repeat(24) })).toEqual({ ok: true });
    expect(w.byItem).toEqual([]);
    const ref = askRef({ kind: "area", botId: "bot_a", conversation: "thr_main", pushTo: null, ...w.lease });
    await w.needsYou.check();
    expect(w.threads.needsYouFlags()).toHaveLength(1);
    expect(await w.call("needsYou.handled", { threadId: "thr_main", askRef: ref })).toEqual({ ok: true });
    expect(w.byItem).toEqual([{ areaId: "area_1", title: "Lease signing", taskId: "task_lease" }]);
  });
});
