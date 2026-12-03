import { describe, expect, it } from "vitest";
import { migratedSqlDb } from "../test/migrated-db";
import { approvalAskSpec, needsYouPluginContract, type ApprovalAskAnswer, type ApprovalAskSpec } from "./contract";
import { askPayload, PluginAsks, readAnswer } from "./plugin-asks";
import { approvalAnswer } from "./ui/ApprovalAskForm";

type Request = { threadId: string; title: string; payload: unknown; timeoutMs: number; signal: AbortSignal; settle(result: { outcome: "submitted"; value: unknown } | { outcome: "cancelled"; reason: string }): void };

/** Plugin asks on a real database, with BB's form (requestInput) and the plugins' callbacks faked. */
function setup(options: { conversations?: Record<string, string>; db?: ReturnType<typeof migratedSqlDb>; gone?: string[]; final?: string } = {}) {
  const db = options.db ?? migratedSqlDb();
  const requests: Request[] = [];
  const callbacks: { pluginId: string; method: string; answer: ApprovalAskAnswer }[] = [];
  const clock = { now: 1_000_000 };
  let changed = 0;
  const conversations = options.conversations ?? { thr_conv: "thr_conv", thr_worker: "thr_conv" };
  const asks = new PluginAsks({
    db,
    conversationFor: (threadId) => (threadId && conversations[threadId]) || "thr_main",
    threadOpen: async (threadId: string) => !(options.gone ?? []).includes(threadId),
    requestInput: (request, signal) => new Promise((resolve) => {
      const entry: Request = { ...request, signal, settle: resolve as Request["settle"] };
      requests.push(entry);
      signal.addEventListener("abort", () => resolve({ outcome: "cancelled", reason: "request-aborted" }), { once: true });
    }),
    callback: async (pluginId, method, answer) => { callbacks.push({ pluginId, method, answer }); },
    changed: () => { changed += 1; },
    now: () => clock.now,
    retryMs: 5,
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { db, asks, requests, callbacks, clock, settle, changes: () => changed };
}

const spec = (over: Partial<ApprovalAskSpec> = {}): ApprovalAskSpec => ({
  key: "write:1", title: "Memex: save a link", question: "Save this link to your reading list?", detail: "From a background research thread.",
  options: [{ id: "approve", label: "Save" }, { id: "deny", label: "Don't save", description: "Nothing is written." }], callback: "memex.approval", ...over,
});
const pick = (option: string) => approvalAnswer({ option });

describe("needsYou.ask: a background approval asked in a conversation", () => {
  it("asks in the conversation the plugin names (a worker's: the one that owns it), as a form in the core question shape", () => {
    const t = setup();
    expect(t.asks.ask("memex", spec({ threadId: "thr_worker" }))).toMatchObject({ threadId: "thr_conv", created: true });
    expect(t.requests[0]).toMatchObject({ threadId: "thr_conv", title: "Memex: save a link", timeoutMs: 24 * 60 * 60_000 });
    expect(t.requests[0]!.payload).toEqual({
      ref: expect.stringMatching(/^ask_/),
      questions: [{ id: "answer", prompt: "Save this link to your reading list?", shortLabel: "Memex: save a link", multiSelect: false, allowFreeText: false,
        options: [{ value: "approve", label: "Save" }, { value: "deny", label: "Don't save", description: "Nothing is written." }] }],
      detail: "From a background research thread.",
    });
    expect(t.changes()).toBe(1);
  });

  it("asks in the Bot's Main when the plugin names no thread, or one Studio doesn't know", () => {
    const t = setup();
    expect(t.asks.ask("browser", spec()).threadId).toBe("thr_main");
    expect(t.asks.ask("browser", spec({ key: "nav:2", threadId: "thr_unknown" })).threadId).toBe("thr_main");
  });

  it("asking again with the same key while it is open changes nothing", () => {
    const t = setup();
    const first = t.asks.ask("memex", spec());
    expect(t.asks.ask("memex", spec({ question: "Changed?" }))).toEqual({ ...first, created: false });
    expect(t.requests).toHaveLength(1);
    // Another plugin's same key is its own.
    expect(t.asks.ask("browser", spec()).created).toBe(true);
  });

  it("calls the plugin back once with the user's pick, and keeps it for needsYou.ask.status", async () => {
    const t = setup();
    const { askId } = t.asks.ask("memex", spec({ threadId: "thr_conv" }));
    expect(t.asks.status("memex", "write:1")).toEqual({ status: "open", answer: null });
    t.requests[0]!.settle({ outcome: "submitted", value: pick("deny") });
    await t.settle();
    const answer = { outcome: "answered", key: "write:1", askId, threadId: "thr_conv", optionId: "deny", label: "Don't save", text: null };
    expect(t.callbacks).toEqual([{ pluginId: "memex", method: "memex.approval", answer }]);
    expect(t.asks.status("memex", "write:1")).toEqual({ status: "answered", answer });
    expect(t.asks.status("memex", "nope")).toEqual({ status: null, answer: null });
    // A closed key is asked again as a new ask.
    expect(t.asks.ask("memex", spec()).created).toBe(true);
  });

  it("takes the user's own words when the ask allows them", async () => {
    const t = setup();
    t.asks.ask("memex", spec({ allowText: true }));
    expect((t.requests[0]!.payload as { questions: { allowFreeText: boolean }[] }).questions[0]!.allowFreeText).toBe(true);
    t.requests[0]!.settle({ outcome: "submitted", value: approvalAnswer({ text: "  Save it under Research  " }) });
    await t.settle();
    expect(t.callbacks[0]!.answer).toMatchObject({ outcome: "answered", optionId: null, label: null, text: "Save it under Research" });
  });

  it("tells the plugin how an ask ended without an answer: dismissed, timed out, withdrawn", async () => {
    const t = setup();
    t.asks.ask("memex", spec({ key: "a" }));
    t.asks.ask("memex", spec({ key: "b" }));
    t.asks.ask("memex", spec({ key: "c" }));
    t.requests[0]!.settle({ outcome: "cancelled", reason: "user" });
    t.requests[1]!.settle({ outcome: "cancelled", reason: "timeout" });
    expect(await t.asks.cancel("memex", "c")).toBe(true);
    expect(await t.asks.cancel("memex", "c")).toBe(false);
    await t.settle();
    expect(t.requests[2]!.signal.aborted).toBe(true);
    expect(t.callbacks.map((each) => [each.answer.key, each.answer.outcome === "cancelled" ? each.answer.reason : null])).toEqual([["c", "withdrawn"], ["a", "user"], ["b", "timeout"]]);
  });

  it("asks again on start what BB cancelled when it stopped, with the same ask id; ends the expired and those whose thread is gone or archived", async () => {
    const db = migratedSqlDb();
    const before = setup({ db });
    before.asks.ask("memex", spec({ key: "open" }));
    before.asks.ask("memex", spec({ key: "late", timeoutMs: 60_000 }));
    before.asks.ask("memex", spec({ key: "gone", threadId: "thr_conv" }));
    before.requests[0]!.settle({ outcome: "cancelled", reason: "server-restarted" });
    before.asks.dispose();
    await before.settle();
    expect(before.callbacks).toEqual([]);

    const after = setup({ db, gone: ["thr_conv"] });
    after.clock.now += 2 * 60_000;
    await after.asks.resume();
    await after.settle();
    expect(after.requests.map((request) => request.threadId)).toEqual(["thr_main"]);
    // The same ask: the form carries the ask's own id, so Needs you doesn't push it again.
    expect((after.requests[0]!.payload as { ref: string }).ref).toBe((before.requests[0]!.payload as { ref: string }).ref);
    expect(after.callbacks.map((each) => [each.answer.key, each.answer.outcome === "cancelled" ? each.answer.reason : null])).toEqual([["late", "timeout"], ["gone", "thread-gone"]]);
    after.requests[0]!.settle({ outcome: "submitted", value: pick("approve") });
    await after.settle();
    expect(after.callbacks.at(-1)!.answer).toMatchObject({ key: "open", outcome: "answered", optionId: "approve" });
  });

  it("sends Studio's own askers' answers to them, not to a plugin", async () => {
    const t = setup();
    const heard: string[] = [];
    t.asks.answers("feed-decision:", async (askerId, asked, meta, answer) => { heard.push(`${askerId} ${asked.callback} ${String(meta.actionId)} ${answer.outcome}`); });
    t.asks.ask("feed-decision:memex", spec(), { actionId: "answer" });
    t.requests[0]!.settle({ outcome: "submitted", value: pick("approve") });
    await t.settle();
    expect(heard).toEqual(["feed-decision:memex memex.approval answer answered"]);
    expect(t.callbacks).toEqual([]);
  });

  it("only the user's own Dismiss is \"user\": a stopped thread (or a lost host connection) asks again, when the thread is idle or after a wait, telling nothing", async () => {
    const t = setup();
    t.asks.ask("memex", spec({ key: "idle" }));
    t.asks.ask("memex", spec({ key: "wait", threadId: "thr_conv" }));
    const ref = (t.requests[0]!.payload as { ref: string }).ref;
    t.requests[0]!.settle({ outcome: "cancelled", reason: "thread-stopped" });
    // BB reports a reason it doesn't name (host-connection-lost) as thread-stopped; an unknown one is treated the same.
    t.requests[1]!.settle({ outcome: "cancelled", reason: "host-connection-lost" });
    await t.settle();
    expect(t.requests).toHaveLength(2);
    t.asks.threadIdle("thr_main");
    await t.settle();
    expect(t.requests.map((request) => request.threadId)).toEqual(["thr_main", "thr_conv", "thr_main"]);
    expect((t.requests[2]!.payload as { ref: string }).ref).toBe(ref);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(t.requests.map((request) => request.threadId)).toEqual(["thr_main", "thr_conv", "thr_main", "thr_conv"]);
    expect(t.callbacks).toEqual([]);
    expect(t.asks.status("memex", "idle").status).toBe("open");
    t.requests[3]!.settle({ outcome: "cancelled", reason: "user" });
    await t.settle();
    expect(t.callbacks.map((each) => each.answer)).toEqual([expect.objectContaining({ key: "wait", outcome: "cancelled", reason: "user" })]);
    t.asks.dispose();
  });

  it("a stopped ask that expired while it waited ends as a timeout, and one in an archived thread as thread-gone", async () => {
    const t = setup({ gone: ["thr_conv"] });
    t.asks.ask("memex", spec({ key: "late", timeoutMs: 60_000 }));
    t.asks.ask("memex", spec({ key: "archived", threadId: "thr_conv" }));
    t.requests[0]!.settle({ outcome: "cancelled", reason: "thread-stopped" });
    t.requests[1]!.settle({ outcome: "cancelled", reason: "thread-stopped" });
    await t.settle();
    t.clock.now += 2 * 60_000;
    t.asks.threadIdle("thr_main");
    t.asks.threadIdle("thr_conv");
    await t.settle();
    expect(t.requests).toHaveLength(2);
    expect(t.callbacks.map((each) => [each.answer.key, each.answer.outcome === "cancelled" ? each.answer.reason : null])).toEqual([["late", "timeout"], ["archived", "thread-gone"]]);
  });

  it("withdraw ends an open ask quietly: the form closes, nothing is told", async () => {
    const t = setup();
    t.asks.ask("memex", spec());
    expect(await t.asks.withdraw("memex", "write:1")).toBe(true);
    await t.settle();
    expect(t.requests[0]!.signal.aborted).toBe(true);
    expect(t.callbacks).toEqual([]);
    expect(t.asks.status("memex", "write:1")).toMatchObject({ status: "cancelled", answer: { reason: "withdrawn" } });
    expect(await t.asks.withdraw("memex", "write:1")).toBe(false);
  });

  it("a final asker's settled key asks nothing again and is kept; a plugin's key asks again", async () => {
    const t = setup();
    const heard: string[] = [];
    t.asks.answers("feed-decision:", async (_askerId, _spec, _meta, answer) => { heard.push(answer.outcome); }, { final: true });
    t.asks.ask("feed-decision:bot_main:memex", spec({ key: "settled" }));
    t.asks.ask("feed-decision:bot_main:memex", spec({ key: "timed-out" }));
    t.asks.ask("memex", spec({ key: "plugin" }));
    t.requests[0]!.settle({ outcome: "submitted", value: pick("approve") });
    t.requests[1]!.settle({ outcome: "cancelled", reason: "timeout" });
    t.requests[2]!.settle({ outcome: "submitted", value: pick("approve") });
    await t.settle();
    expect(t.asks.ask("feed-decision:bot_main:memex", spec({ key: "settled" }))).toMatchObject({ created: false, closed: { outcome: "answered", optionId: "approve" } });
    expect(t.asks.ask("feed-decision:bot_main:memex", spec({ key: "timed-out" })).created).toBe(true);
    expect(t.asks.ask("memex", spec({ key: "plugin" })).created).toBe(true);
    expect(t.requests).toHaveLength(5);
    // Kept past the 30 days a plugin's closed ask is.
    t.clock.now += 31 * 24 * 60 * 60_000;
    await t.asks.resume();
    expect(t.asks.status("feed-decision:bot_main:memex", "settled").status).toBe("answered");
    t.asks.dispose();
  });

  it("reads only an answer it offered", () => {
    expect(readAnswer(spec(), pick("approve"))).toEqual({ optionId: "approve", label: "Save", text: null });
    expect(readAnswer(spec(), pick("other"))).toBeNull();
    expect(readAnswer(spec(), { answers: {} })).toBeNull();
    expect(readAnswer(spec(), null)).toBeNull();
    expect(askPayload(spec({ detail: undefined }), "ask_1")).not.toHaveProperty("detail");
  });

  it("the contract takes 1 to 6 options, a callback, and at most 7 days", () => {
    expect(approvalAskSpec.safeParse(spec()).success).toBe(true);
    expect(approvalAskSpec.safeParse(spec({ options: [] })).success).toBe(false);
    expect(approvalAskSpec.safeParse(spec({ timeoutMs: 8 * 24 * 60 * 60_000 })).success).toBe(false);
    expect(Object.keys(needsYouPluginContract).sort()).toEqual(["needsYou.ask", "needsYou.ask.cancel", "needsYou.ask.status"]);
  });
});
