import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MIGRATIONS } from "./migrations";
import { BotThreads, type Signals, type ThreadFacts } from "./bot/threads";
import { PING_TEXT } from "./bot/cache";
import { MainPushes, previewOf, turnRequest, userStarted, type MainPushInput } from "./main-push";
import { quietByDefault, repliesAllowed, type PushLevel } from "./push-levels";

const dispose: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of dispose.splice(0)) await fn(); vi.useRealTimers(); });

function signals(over: Partial<Signals> = {}): Signals {
  return {
    bots: [{ id: "bot_dot", threadId: "thr_main", chain: ["thr_main"] }],
    focusedBotId: null,
    sideThread: () => null,
    runnerBot: (id) => (id === "thr_runner" ? "bot_dot" : null),
    leadThreads: new Set(["thr_lead"]),
    internal: new Set(),
    managedBot: () => null,
    ...over,
  };
}

function store(threads: ThreadFacts[], over: () => Partial<Signals> = () => ({})) {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const { bb, harness } = createFakePluginHost({ pluginId: "studio", sdk: {
    threads: {
      list: (async () => [...byId.values()]) as never,
      get: (async ({ threadId }: { threadId: string }) => { const thread = byId.get(threadId); if (!thread) throw new Error("Not found"); return thread; }) as never,
    },
  } });
  dispose.push(() => harness.lifecycle.dispose());
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const workers: string[] = [];
  const botThreads = new BotThreads({ db, sdk: bb.sdk, signals: () => signals(over()), changed: () => {}, becameWorker: (id) => workers.push(id) });
  return { botThreads, workers };
}

describe("a Bot's new threads push only questions and errors", () => {
  it("marks a new lead, runner and spawned worker, not Main or a thread the user started", async () => {
    const { botThreads, workers } = store([{ id: "thr_main" }, { id: "thr_lead" }, { id: "thr_runner", visibility: "hidden" }, { id: "thr_w", parentThreadId: "thr_main" }, { id: "thr_user" }]);
    for (const id of ["thr_main", "thr_lead", "thr_runner", "thr_w", "thr_user"]) await botThreads.created({ id, ...(id === "thr_w" ? { parentThreadId: "thr_main" } : {}), ...(id === "thr_runner" ? { visibility: "hidden" } : {}) });
    expect(workers).toEqual(["thr_lead", "thr_runner", "thr_w"]);
  });

  it("marks a thread that a later sweep finds is a lead, and nothing the backfill adopts", async () => {
    let leads = new Set<string>();
    const { botThreads, workers } = store([{ id: "thr_main" }, { id: "thr_old_worker", parentThreadId: "thr_main" }, { id: "thr_new_lead" }], () => ({ leadThreads: leads }));
    await botThreads.backfill(true);
    expect(workers).toEqual([]);
    await botThreads.created({ id: "thr_new_lead" });
    expect(workers).toEqual([]);
    leads = new Set(["thr_new_lead"]);
    botThreads.reconcile();
    expect(workers).toEqual(["thr_new_lead"]);
  });
});

function pushPlugin(levels: Record<string, { own: PushLevel; cap?: PushLevel }>, options: { down?: boolean } = {}) {
  const set: Array<{ threadId: string; level: string }> = [];
  const callRpc = vi.fn(async (call: { pluginId: string; method: string; input: never }) => {
    if (options.down || call.pluginId !== "push-notifications") throw new Error("plugin is not running");
    const input = call.input as { threadIds?: string[]; threadId?: string; level?: string };
    if (call.method === "threadNotifications.list") {
      return { threads: Object.fromEntries(input.threadIds!.map((id) => [id, { own: levels[id]?.own ?? "inherit", ancestorCap: levels[id]?.cap ? { level: levels[id]!.cap, threadId: "thr_parent" } : null }])) };
    }
    set.push({ threadId: input.threadId!, level: input.level! });
    return { own: input.level, ancestorCap: null };
  });
  return { callRpc, set };
}

describe("push levels", () => {
  it("sets input-only on the thread itself, so the global and child defaults can stay 'all', and keeps a level the user chose", async () => {
    const rpc = pushPlugin({ thr_chosen: { own: "all" }, thr_muted: { own: "muted" } });
    expect(await quietByDefault(rpc.callRpc as never, ["thr_new", "thr_chosen", "thr_muted"])).toEqual(["thr_new"]);
    expect(rpc.set).toEqual([{ threadId: "thr_new", level: "input-only" }]);
  });

  it("reports when push-notifications can't be reached, so the sweep runs again", async () => {
    expect(await quietByDefault(pushPlugin({}, { down: true }).callRpc as never, ["thr_a"])).toBeNull();
  });

  it("lets replies through at the default or 'all', not at input-only, muted, or under a quieter parent", async () => {
    const rpc = pushPlugin({ thr_all: { own: "all" }, thr_input: { own: "input-only" }, thr_muted: { own: "muted" }, thr_capped: { own: "inherit", cap: "input-only" } });
    const allowed = async (id: string) => repliesAllowed(rpc.callRpc as never, id);
    expect([await allowed("thr_default"), await allowed("thr_all"), await allowed("thr_input"), await allowed("thr_muted"), await allowed("thr_capped")]).toEqual([true, true, false, false, false]);
    expect(await repliesAllowed(pushPlugin({}, { down: true }).callRpc as never, "thr_x")).toBe(true);
  });
});

describe("Main's pushes", () => {
  type Setup = { request?: unknown; requestAt?: number | null; read?: boolean; allowed?: boolean; pushedAt?: Record<string, number> };
  function main(options: Setup = {}) {
    vi.useFakeTimers();
    const sent: MainPushInput[] = [];
    const pushes = new MainPushes({
      mainOf: (id) => (id === "thr_main" ? { botId: "bot_dot", name: "Dot" } : null),
      thread: async (id) => ({ id, visibility: "hidden", projectId: "proj_personal", lastReadAt: options.read ? 10 : 1, latestAttentionAt: 5 }),
      lastRequest: async () => ({ data: "request" in options ? options.request : { initiator: "user", systemMessageKind: "unlabeled", input: [{ type: "text", text: "Is CI green?" }] }, at: options.requestAt === undefined ? Date.now() - 1_000 : options.requestAt, seq: null }),
      allowed: async () => options.allowed ?? true,
      notify: async (input) => { sent.push(input); },
      ...(options.pushedAt ? { needsYouPushedAt: (conversationId: string) => options.pushedAt![conversationId] ?? null } : {}),
      defaultProjectId: "proj_personal",
    });
    dispose.push(async () => pushes.dispose());
    const idle = async (text: string | null, extra: { quiet?: boolean; visibility?: string; threadId?: string } = {}) => {
      pushes.idle({ thread: { id: extra.threadId ?? "thr_main", visibility: extra.visibility ?? "hidden" }, lastAssistantText: text, ...(extra.quiet ? { experimental_quiet: true } : {}) });
      await vi.advanceTimersByTimeAsync(2_000);
    };
    return { sent, idle, pushes };
  }

  it("pushes a real message as the Bot, on Main's conversation", async () => {
    const { sent, idle } = main();
    await idle("The new iOS build is on TestFlight: **20261114.0604**.");
    expect(sent).toEqual([{ title: "Dot", body: "The new iOS build is on TestFlight: 20261114.0604.", kind: "turn-finished", threadId: "thr_main", projectId: "proj_personal", botId: "bot_dot", conversationId: "thr_main" }]);
  });

  it("quiets only the reply of the turn running when the agent's own Needs you mark pushed about Main; the user's answer pushes", async () => {
    // The turn started before the mark pushed: its reply says the same thing.
    const running = main({ requestAt: Date.now() - 10_000, pushedAt: { thr_main: Date.now() - 2_000 } });
    await running.idle("Which hotel, A or B?");
    expect(running.sent).toEqual([]);
    // The user answered after the push: a new turn, so "Booked the Hilton" pushes.
    const answer = main({ requestAt: Date.now(), pushedAt: { thr_main: Date.now() - 2_000 } });
    await answer.idle("Booked the Hilton.");
    expect(answer.sent.map((input) => input.body)).toEqual(["Booked the Hilton."]);
    // Another conversation's push, an old one, or an unknown request time: the reply pushes.
    const cases: { requestAt?: number | null; pushedAt: Record<string, number> }[] = [
      { pushedAt: { thr_conv: Date.now() } },
      { requestAt: Date.now() - 10 * 60_000, pushedAt: { thr_main: Date.now() - 4 * 60_000 } },
      { requestAt: null, pushedAt: { thr_main: Date.now() } },
    ];
    for (const options of cases) {
      const other = main(options);
      await other.idle("Which hotel, A or B?");
      expect(other.sent, JSON.stringify(options)).toHaveLength(1);
    }
  });

  it("checks for a Needs you push last, after the reads: one that went out meanwhile keeps the running turn's reply quiet", async () => {
    vi.useFakeTimers();
    const sent: MainPushInput[] = [];
    const pushedAt = new Map<string, number>();
    const startedAt = Date.now() - 5_000;
    const pushes = new MainPushes({
      mainOf: () => ({ botId: "bot_dot", name: "Dot" }),
      thread: async (id) => ({ id, visibility: "hidden", lastReadAt: 1, latestAttentionAt: 5 }),
      // While Main's push reads the turn, Needs you records its push (before its own notify).
      lastRequest: async () => { pushedAt.set("thr_main", Date.now()); return { data: { initiator: "user", input: [{ type: "text", text: "Book it" }] }, at: startedAt, seq: 7 }; },
      allowed: async () => true,
      notify: async (input) => { sent.push(input); },
      needsYouPushedAt: (conversationId) => pushedAt.get(conversationId) ?? null,
      defaultProjectId: "proj_personal",
    });
    dispose.push(async () => pushes.dispose());
    expect(await pushes.send("thr_main", { botId: "bot_dot", name: "Dot" }, "Which hotel?")).toBe(false);
    expect(sent).toEqual([]);
  });

  it("pushes a reply only when the user started the turn: never one an automation, runner, worker, Signals, Studio or the Feed started", async () => {
    for (const request of [
      { initiator: "agent", senderThreadId: "thr_runner", input: [{ type: "text", text: "[bb message from thread:thr_runner] Disk is fine." }] },
      { initiator: "system", systemMessageKind: "child-completed", input: [{ type: "text", text: "[bb system] @thread:thr_w completed" }] },
      { initiator: "user", input: [{ type: "text", text: "[bb message from thread:thr_w] CI is green." }] },
      { initiator: "user", input: [{ type: "text", text: "[bb automation due:2026-11-20T13:00:00Z] Morning card" }] },
      { initiator: "user", input: [{ type: "text", text: "[bb studio] From runner Disk: 99% full" }] },
      { initiator: "user", input: [{ type: "text", text: "[bb signals] 2 new events" }] },
      { initiator: "user", input: [{ type: "text", text: "[bb feed action] {\"itemId\":\"fd_1\"}" }] },
      { initiator: "user", input: [{ type: "text", text: "[bb feed] The user marked this open item of Home handled." }] },
      { initiator: "user", input: [{ type: "text", text: "Your thread is waiting on an answer.", visibility: "agent-only" }] },
      null,
    ]) {
      const { sent, idle } = main({ request });
      await idle("Your key expires tomorrow; renew it in Keychain.");
      expect(sent, JSON.stringify(request)).toEqual([]);
    }
    expect(userStarted({ initiator: "user", input: [{ type: "text", text: "Is CI green?" }] })).toBe(true);
    // BB stores every request with a systemMessageKind: a person's is "unlabeled".
    expect(userStarted({ initiator: "user", systemMessageKind: "unlabeled", input: [{ type: "text", text: "Is CI green?" }] })).toBe(true);
    // A reply the user typed into a Feed item is theirs only by Studio's own record of it; its text alone can't claim it.
    const typed = { initiator: "user", systemMessageKind: "unlabeled", input: [{ type: "text", text: "[bb feed action] {\"itemId\":\"fd_1\"}\n```json feed-edits\n{ \"draft.body\": \"Book B\" }\n```" }] };
    expect(userStarted(typed, true)).toBe(true);
    expect(userStarted(typed)).toBe(false);
    expect(userStarted({ ...typed, initiator: "agent", senderThreadId: "thr_x" }, true)).toBe(false);
  });

  it("pushes a reply to a message Main's own agent sent it (a reminder it set with bb thread tell), but not another thread's", async () => {
    const own = main({ request: { initiator: "agent", senderThreadId: "thr_main", systemMessageKind: "unlabeled", input: [{ type: "text", text: "Check whether the deploy finished." }] } });
    await own.idle("The deploy finished at 09:12.");
    expect(own.sent.map((push) => push.threadId)).toEqual(["thr_main"]);
    const other = main({ request: { initiator: "agent", senderThreadId: "thr_worker", systemMessageKind: "unlabeled", input: [{ type: "text", text: "Check whether the deploy finished." }] } });
    await other.idle("The deploy finished at 09:12.");
    expect(other.sent).toEqual([]);
    expect(userStarted({ initiator: "agent", senderThreadId: "thr_main", input: [{ type: "text", text: "[bb studio] From runner Disk: 99% full" }] }, false, "thr_main")).toBe(false);
  });

  it("pushes nothing for a cache keepalive, even when the reply isn't [PASS]", async () => {
    const { sent, idle } = main({ request: { initiator: "user", input: [{ type: "text", text: PING_TEXT, visibility: "agent-only" }] } });
    await idle("Okay.");
    expect(sent).toEqual([]);
  });

  it("pushes nothing the user already read, or when Main's own level is input-only or muted", async () => {
    const read = main({ read: true });
    await read.idle("Done.");
    const quiet = main({ allowed: false });
    await quiet.idle("Done.");
    expect([...read.sent, ...quiet.sent]).toEqual([]);
  });

  it("leaves a visible thread to BB, and ignores threads that aren't a Bot's Main", async () => {
    const { sent, idle } = main();
    await idle("Done.", { visibility: "visible" });
    await idle("Done.", { threadId: "thr_runner" });
    expect(sent).toEqual([]);
  });

  it("previews plain text from markdown", () => {
    expect(previewOf("> **Heads up:** the [deploy](https://example.com) failed.\n\n```\nlog\n```")).toBe("Heads up: the deploy failed.");
    expect(previewOf("| a | b |\n|---|---|")).toBe("New message");
  });
});

describe("a provider retry", () => {
  it("is judged by the request it retries: BB stamps the retry \"system\"", () => {
    const original = { requestId: "creq_1", initiator: "user", systemMessageKind: "unlabeled", input: [{ type: "text", text: "Book the hotel" }] };
    const retry = { requestId: "creq_2", initiator: "system", retryOfRequestId: "creq_1", retryAttempt: 1, input: [{ type: "text", text: "Book the hotel" }] };
    const request = turnRequest([{ data: retry, createdAt: 2_000 }, { data: original, createdAt: 1_000 }]);
    expect(request).toEqual({ data: original, at: 2_000, seq: null });
    expect(userStarted(request!.data)).toBe(true);
    // A retry of an automation's turn stays the automation's; a retry whose original is out of reach is BB's.
    expect(userStarted(turnRequest([{ data: { ...retry, retryOfRequestId: "creq_0" }, createdAt: 2_000 }, { data: { requestId: "creq_0", initiator: "user", input: [{ type: "text", text: "[bb automation due:x] Check" }] } }])!.data)).toBe(false);
    expect(userStarted(turnRequest([{ data: retry, createdAt: 2_000 }])!.data)).toBe(false);
    expect(turnRequest([])).toBeNull();
  });
});
