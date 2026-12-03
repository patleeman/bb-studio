import { describe, expect, it } from "vitest";
import { migratedSqlDb } from "../test/migrated-db";
import { approvalAskSpec, needsYouPluginContract, type ApprovalAskAnswer, type ApprovalAskSpec } from "./contract";
import { askPayload, PluginAsks, readAnswer } from "./plugin-asks";
import { approvalAnswer } from "./ui/ApprovalAskForm";

type Request = { threadId: string; title: string; payload: unknown; timeoutMs: number; signal: AbortSignal; settle(result: { outcome: "submitted"; value: unknown } | { outcome: "cancelled"; reason: string }): void };

/** Plugin asks on a real database, with BB's form (requestInput) and the plugins' callbacks faked. */
function setup(options: { conversations?: Record<string, string>; db?: ReturnType<typeof migratedSqlDb>; gone?: string[] } = {}) {
  const db = options.db ?? migratedSqlDb();
  const requests: Request[] = [];
  const callbacks: { pluginId: string; method: string; answer: ApprovalAskAnswer }[] = [];
  const clock = { now: 1_000_000 };
  let changed = 0;
  const conversations = options.conversations ?? { thr_conv: "thr_conv", thr_worker: "thr_conv" };
  const asks = new PluginAsks({
    db,
    conversationFor: (threadId) => (threadId && conversations[threadId]) || "thr_main",
    threadExists: async (threadId) => !(options.gone ?? []).includes(threadId),
    requestInput: (request, signal) => new Promise((resolve) => {
      const entry: Request = { ...request, signal, settle: resolve as Request["settle"] };
      requests.push(entry);
      signal.addEventListener("abort", () => resolve({ outcome: "cancelled", reason: "request-aborted" }), { once: true });
    }),
    callback: async (pluginId, method, answer) => { callbacks.push({ pluginId, method, answer }); },
    changed: () => { changed += 1; },
    now: () => clock.now,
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

  it("asks again on start what BB cancelled when it stopped; ends the expired and the ones whose thread is gone", async () => {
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

  it("reads only an answer it offered", () => {
    expect(readAnswer(spec(), pick("approve"))).toEqual({ optionId: "approve", label: "Save", text: null });
    expect(readAnswer(spec(), pick("other"))).toBeNull();
    expect(readAnswer(spec(), { answers: {} })).toBeNull();
    expect(readAnswer(spec(), null)).toBeNull();
    expect(askPayload(spec({ detail: undefined }))).not.toHaveProperty("detail");
  });

  it("the contract takes 1 to 6 options, a callback, and at most 7 days", () => {
    expect(approvalAskSpec.safeParse(spec()).success).toBe(true);
    expect(approvalAskSpec.safeParse(spec({ options: [] })).success).toBe(false);
    expect(approvalAskSpec.safeParse(spec({ timeoutMs: 8 * 24 * 60 * 60_000 })).success).toBe(false);
    expect(Object.keys(needsYouPluginContract).sort()).toEqual(["needsYou.ask", "needsYou.ask.cancel", "needsYou.ask.status"]);
  });
});
