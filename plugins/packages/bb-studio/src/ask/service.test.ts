import Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MIGRATIONS } from "../migrations";
import { PERSONAL_PROJECT_ID } from "../project-lead";
import { ADDED_TO_THREAD_NOTE } from "./instructions";
import { AskError, AskService, askOwnsModJ, askPermissionMode, ASK_COMMAND, ASK_METADATA_KEY, type AskSdk } from "./service";
import { AskStore } from "./store";

function db() {
  const database = new Database(":memory:");
  for (const sql of MIGRATIONS.filter(Boolean)) database.exec(sql);
  return database;
}

interface FakeThread { id: string; title: string; status: string; visibility: string; events: { seq: number; type: string; data: unknown }[] }

function fakeSdk() {
  const threads = new Map<string, FakeThread>();
  const interactions = new Map<string, Record<string, unknown>[]>();
  let next = 0;
  let seq = 0;
  const event = (threadId: string, type: string, data: unknown) => { threads.get(threadId)!.events.push({ seq: ++seq, type, data }); };
  const sdk = {
    threads: {
      spawn: vi.fn(async (args: Record<string, unknown>) => {
        const id = `thr_ask${++next}`;
        threads.set(id, { id, title: String(args.title), status: "active", visibility: String(args.visibility), events: [] });
        event(id, "client/turn/requested", { input: args.input });
        return { id };
      }),
      send: vi.fn(async (args: Record<string, unknown>) => {
        const thread = threads.get(String(args.threadId));
        if (thread) event(thread.id, "client/turn/requested", { input: args.input, ...(args.senderThreadId ? { senderThreadId: args.senderThreadId } : {}) });
        return {};
      }),
      get: vi.fn(async ({ threadId }: { threadId: string }) => threads.get(threadId) ?? { id: threadId, title: "BB Studio", status: "idle" }),
      update: vi.fn(async (args: Record<string, unknown>) => { const thread = threads.get(String(args.threadId)); if (thread && args.visibility) thread.visibility = String(args.visibility); return {}; }),
      stop: vi.fn(async () => ({})),
      timeline: vi.fn(async () => ({ rows: [{ role: "user", text: "Should I rebase?" }, { role: "assistant", text: "Yes, then push with force-with-lease." }] })),
      interactions: { list: vi.fn(async ({ threadId }: { threadId: string }) => interactions.get(threadId) ?? []) },
      events: {
        list: vi.fn(async (args: Record<string, unknown>) => {
          // As BB: at most 100 a page.
          if (Number(args.limit) > 100) throw new Error("Thread event limit cannot exceed 100");
          const after = Number(args.afterSeq ?? 0);
          return (threads.get(String(args.threadId))?.events ?? []).filter((each) => each.seq > after);
        }),
      },
    },
    providers: {
      list: vi.fn(async () => [{ id: "antigravity", available: true, capabilities: { permissionModes: ["auto", "full"] } }, { id: "codex", available: false }]),
      models: vi.fn(async ({ providerId }: { providerId: string }) => providerId === "antigravity"
        ? { models: [{ model: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5" }, { model: "claude-opus-5-5", displayName: "Claude Opus 5.5" }] }
        : { models: [] }),
    },
    system: { config: vi.fn(async () => ({ primaryHostId: "host_1" })) },
  };
  const answer = (threadId: string, text: string, tools: string[] = []) => {
    for (const tool of tools) { event(threadId, "item/started", { item: { id: `t${seq}`, type: "toolCall", tool } }); event(threadId, "item/completed", { item: { id: `t${seq - 1}`, type: "toolCall", tool } }); }
    event(threadId, "item/agentMessage/delta", { itemId: `m${seq}`, delta: text.slice(0, 4) });
    const id = `m${seq - 1}`;
    event(threadId, "item/completed", { item: { id, type: "agentMessage", text } });
    event(threadId, "turn/completed", { status: "completed" });
    threads.get(threadId)!.status = "idle";
  };
  return { sdk: sdk as unknown as AskSdk & typeof sdk, threads, interactions, answer, event };
}

describe("Ask's service", () => {
  let store: AskStore;
  let fake: ReturnType<typeof fakeSdk>;
  let service: AskService;
  let changed: string[];
  let adopted: string[];
  let conversations: string[];
  let clock: number;

  beforeEach(() => {
    clock = 1_000;
    store = new AskStore(db(), () => clock);
    fake = fakeSdk();
    changed = []; adopted = []; conversations = [];
    service = new AskService({
      sdk: fake.sdk, store, settings: () => ({}), now: () => clock, sleep: async (ms) => { clock += ms; },
      startConversation: async (text) => { conversations.push(text); return "thr_conversation"; },
      adopt: async (threadId) => { adopted.push(threadId); },
      changed: (id) => changed.push(id),
    });
  });

  it("starts a hidden, light thread in the personal workspace on the tier's model", async () => {
    const { ask, threadId } = await service.start({ text: "Convert 18 oz to grams" });
    expect(ask).toMatchObject({ id: threadId, title: "Convert 18 oz to grams", tier: "fast", model: "claude-sonnet-5-5", modelLabel: "Claude Sonnet 5.5", origin: "field", kept: false });
    const spawn = fake.sdk.threads.spawn.mock.calls[0]![0];
    expect(spawn).toMatchObject({
      projectId: PERSONAL_PROJECT_ID, visibility: "hidden", providerId: "antigravity", model: "claude-sonnet-5-5", permissionMode: "auto",
      environment: { type: "host", hostId: "host_1", workspace: { type: "personal" } }, pluginMetadata: { [ASK_METADATA_KEY]: true },
    });
    expect(store.hidden(threadId)).toBe(true);
    expect(store.spawning()).toEqual([]);
    expect(changed).toEqual([threadId]);
  });

  it("never runs an ask with full access: auto, else accept-edits, and no ask on a provider with only full", async () => {
    expect(askPermissionMode(["accept-edits", "auto", "full"])).toBe("auto");
    expect(askPermissionMode(["accept-edits", "full"])).toBe("accept-edits");
    expect(askPermissionMode(["full"])).toBe("none");
    expect(askPermissionMode([])).toBeNull();
    fake.sdk.providers.list.mockResolvedValue([{ id: "antigravity", available: true, capabilities: { permissionModes: ["accept-edits", "full"] } }]);
    await service.catalog(true);
    await service.start({ text: "18 oz in grams?" });
    expect(fake.sdk.threads.spawn.mock.calls.at(-1)![0]).toMatchObject({ permissionMode: "accept-edits", executionInputSources: { permissionMode: "explicit" } });
    fake.sdk.providers.list.mockResolvedValue([{ id: "antigravity", available: true, capabilities: { permissionModes: ["full"] } }]);
    await service.catalog(true);
    await expect(service.start({ text: "18 oz in grams?" })).rejects.toThrow("only with full access");
    expect(fake.sdk.threads.spawn).toHaveBeenCalledTimes(1);
  });

  it("shows an approval its agent waits on, and wakes a waiting view for it", async () => {
    const { threadId } = await service.start({ text: "What's on my calendar Friday?" });
    const first = await service.get({ id: threadId });
    expect(first.waiting).toEqual({ approvals: [], question: false });
    fake.interactions.set(threadId, [{ id: "int_1", status: "pending", payload: { kind: "approval", availableDecisions: ["allow_once", "deny"], subject: { kind: "command", command: "gcal list --day friday" } } }]);
    fake.event(threadId, "system/interaction/lifecycle", { interactionId: "int_1" });
    const next = await service.get({ id: threadId, afterSeq: first.seq, waitMs: 5_000 });
    expect(next.seq).toBeGreaterThan(first.seq);
    expect(next.working).toBe(true);
    expect(next.waiting.approvals).toEqual([expect.objectContaining({ id: "int_1", state: "pending", title: "Run a command", decisions: ["deny", "allow_once"] })]);
    expect(next.waiting.approvals[0]!.lines.join(" ")).toContain("gcal list --day friday");
    // A question that isn't an approval: the view says it waits and opens the thread.
    fake.interactions.set(threadId, [{ id: "int_2", status: "pending", payload: { kind: "user_question" } }]);
    expect((await service.get({ id: threadId })).waiting).toEqual({ approvals: [], question: true });
    // Once answered, nothing waits.
    fake.answer(threadId, "Two meetings.");
    expect((await service.get({ id: threadId })).waiting).toEqual({ approvals: [], question: false });
  });

  it("loads the provider catalog once for calls made together", async () => {
    await Promise.all([service.catalog(true), service.catalog(), service.catalog()]);
    expect(fake.sdk.providers.list).toHaveBeenCalledTimes(1);
  });

  it("routes a reasoning question to the strong model, and takes the picker's choice", async () => {
    expect((await service.start({ text: "Why does bread go stale?" })).ask?.model).toBe("claude-opus-5-5");
    expect((await service.start({ text: "Why does bread go stale?", tier: "fast" })).ask?.model).toBe("claude-sonnet-5-5");
  });

  it("reads the thread it's asked beside, as an agent-only note", async () => {
    const { ask } = await service.start({ text: "what is force-with-lease?", contextThreadId: "thr_work", origin: "btw" });
    expect(ask).toMatchObject({ contextThreadId: "thr_work", contextTitle: "BB Studio", origin: "btw" });
    const input = fake.sdk.threads.spawn.mock.calls[0]![0].input as { text: string; visibility?: string }[];
    expect(input[0]).toMatchObject({ text: "what is force-with-lease?" });
    expect(input[1]!.visibility).toBe("agent-only");
    expect(input[1]!.text).toContain("Yes, then push with force-with-lease.");
  });

  it("starts a full conversation for ⌘↵", async () => {
    expect(await service.start({ text: "Plan the trip", asThread: true })).toEqual({ ask: null, threadId: "thr_conversation" });
    expect(conversations).toEqual(["Plan the trip"]);
    expect(fake.sdk.threads.spawn).not.toHaveBeenCalled();
  });

  it("refuses without a provider", async () => {
    fake.sdk.providers.list.mockResolvedValue([]);
    await expect(service.start({ text: "hi" })).rejects.toBeInstanceOf(AskError);
  });

  it("streams the answer through get, then records its summary, Used line and tools", async () => {
    const { threadId } = await service.start({ text: "Rain jacket under 300 g?" });
    const first = await service.get({ id: threadId });
    expect(first).toMatchObject({ working: true, exchanges: [{ question: "Rain jacket under 300 g?", answer: "", done: false }] });
    fake.answer(threadId, "Used: you prefer packable gear\nThe Montbell Versalite. It is 186 g.", ["web_search"]);
    const next = await service.get({ id: threadId, afterSeq: first.seq, waitMs: 1_000 });
    expect(next.working).toBe(false);
    expect(next.exchanges[0]).toMatchObject({ done: true, tools: ["web"] });
    expect(next.ask).toMatchObject({ summary: "The Montbell Versalite.", used: "you prefer packable gear", tools: ["web"] });
    // Waiting with nothing newer returns after the wait.
    const idle = await service.get({ id: threadId, afterSeq: next.seq, waitMs: 500 });
    expect(idle.seq).toBe(next.seq);
  });

  it("records an answer when the thread goes idle with no view open, and leaves a kept one alone", async () => {
    const { threadId } = await service.start({ text: "18 oz in grams?" });
    fake.answer(threadId, "510 g.");
    await service.idle(threadId);
    expect(store.get(threadId)?.summary).toBe("510 g.");
    await service.keep(threadId);
    fake.sdk.threads.events.list.mockClear();
    await service.idle(threadId);
    expect(fake.sdk.threads.events.list).not.toHaveBeenCalled();
  });

  it("keeps a bounded number of parsed answers, dropping settled ones first", async () => {
    const ids: string[] = [];
    for (let index = 0; index < 30; index += 1) {
      const { threadId } = await service.start({ text: `Question ${index}?` });
      fake.answer(threadId, `Answer ${index}.`);
      await service.get({ id: threadId });
      ids.push(threadId);
    }
    const states = (service as unknown as { states: Map<string, unknown> }).states;
    expect(states.size).toBeLessThanOrEqual(24);
    expect(states.has(ids.at(-1)!)).toBe(true);
    expect(states.has(ids[0]!)).toBe(false);
    // A dropped answer is read again from its events.
    expect((await service.get({ id: ids[0]! })).exchanges[0]).toMatchObject({ answer: "Answer 0.", done: true });
  });

  it("sends follow-ups in the same thread, changing the model on the same provider", async () => {
    const { threadId } = await service.start({ text: "18 oz in grams?" });
    fake.answer(threadId, "510 g.");
    const { ask } = await service.send({ id: threadId, text: "And 2 lb?", tier: "strong" });
    expect(ask).toMatchObject({ id: threadId, turns: 2, model: "claude-opus-5-5", tier: "strong" });
    expect(fake.sdk.threads.send.mock.calls[0]![0]).toMatchObject({ threadId, mode: "queue-if-active", model: "claude-opus-5-5" });
  });

  it("moves a follow-up on another provider to a new ask, told about the earlier one in an agent-only note", async () => {
    fake.sdk.providers.list.mockResolvedValue([{ id: "antigravity", available: true, capabilities: { permissionModes: ["auto"] } }, { id: "codex", available: true, capabilities: { permissionModes: ["auto"] } }]);
    fake.sdk.providers.models.mockImplementation(async ({ providerId }: { providerId: string }) => providerId === "codex" ? { models: [{ model: "gpt-6-luna", displayName: "Luna" }] } : { models: [{ model: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5" }] });
    await service.catalog(true);
    const { threadId } = await service.start({ text: "18 oz in grams?" });
    fake.answer(threadId, "510 g.");
    await service.idle(threadId);
    const { ask } = await service.send({ id: threadId, text: "And 2 lb?", pick: { providerId: "codex", model: "gpt-6-luna" } });
    expect(ask.id).not.toBe(threadId);
    const input = fake.sdk.threads.spawn.mock.calls.at(-1)![0].input as { text: string; visibility?: string }[];
    expect(input[0]).toEqual({ type: "text", text: "And 2 lb?", mentions: [] });
    expect(input.at(-1)).toMatchObject({ visibility: "agent-only" });
    expect(input.at(-1)!.text).toContain("18 oz in grams?");
    expect(input.at(-1)!.text).toContain("510 g.");
  });

  it("lists newest first and searches every word in questions, answers and Used lines", async () => {
    const a = (await service.start({ text: "Convert 18 oz to grams" })).threadId;
    fake.answer(a, "510 g.");
    await service.idle(a);
    clock += 10;
    const b = (await service.start({ text: "Lightweight rain jacket under 300 g" })).threadId;
    fake.answer(b, "Used: Paris trip next week\nThe Montbell Versalite.");
    await service.idle(b);
    expect(service.list({}).asks.map((each) => each.id)).toEqual([b, a]);
    expect(service.list({ query: "montbell" }).asks.map((each) => each.id)).toEqual([b]);
    expect(service.list({ query: "paris jacket" }).asks.map((each) => each.id)).toEqual([b]);
    expect(service.list({ query: "510" }).asks.map((each) => each.id)).toEqual([a]);
    expect(service.list({ query: "paris grams" }).asks).toEqual([]);
  });

  it("keeps an ask as a thread only once its Bot has it, and says so when that fails", async () => {
    let failing = true;
    const order: string[] = [];
    service = new AskService({
      sdk: fake.sdk, store, settings: () => ({}), now: () => clock, sleep: async (ms) => { clock += ms; },
      startConversation: async () => "thr_conversation",
      adopt: async (threadId) => { order.push(`adopt:${store.hidden(threadId) ? "hidden" : "kept"}`); if (failing) throw new Error("no Bot"); },
      changed: () => {},
    });
    fake.sdk.threads.update.mockImplementation(async (args: Record<string, unknown>) => { order.push("visible"); const thread = fake.threads.get(String(args.threadId)); if (thread) thread.visibility = String(args.visibility); return {}; });
    const { threadId } = await service.start({ text: "Best way to dry-age at home?" });
    await expect(service.keep(threadId)).rejects.toBeInstanceOf(AskError);
    expect(order).toEqual(["adopt:hidden"]);
    expect(store.hidden(threadId)).toBe(true);
    expect(fake.threads.get(threadId)?.visibility).toBe("hidden");
    failing = false;
    await service.keep(threadId);
    expect(order).toEqual(["adopt:hidden", "adopt:hidden", "visible"]);
    expect(store.hidden(threadId)).toBe(false);
  });

  it("keeps an ask as a thread: visible, adopted, no longer hidden", async () => {
    const { threadId } = await service.start({ text: "Best way to dry-age at home?" });
    expect(await service.keep(threadId)).toEqual({ threadId });
    expect(fake.threads.get(threadId)?.visibility).toBe("visible");
    expect(adopted).toEqual([threadId]);
    expect(store.hidden(threadId)).toBe(false);
    expect(service.list({}).asks[0]?.kept).toBe(true);
    // Twice is once.
    await service.keep(threadId);
    expect(adopted).toEqual([threadId]);
  });

  it("adds the answer to a thread as a message from the ask, which that thread's agent passes on", async () => {
    const { threadId } = await service.start({ text: "what is force-with-lease?", contextThreadId: "thr_work" });
    await expect(service.addToThread(threadId, "thr_work")).rejects.toThrow("isn't done");
    fake.answer(threadId, "Used: this thread\nIt refuses to push over commits you haven't seen.");
    await service.addToThread(threadId, "thr_work");
    const sent = fake.sdk.threads.send.mock.calls.at(-1)![0] as { threadId: string; senderThreadId: string; input: { text: string; visibility?: string }[] };
    expect(sent).toMatchObject({ threadId: "thr_work", senderThreadId: threadId });
    expect(sent.input[0]!.text).toBe("btw: what is force-with-lease?\n\nIt refuses to push over commits you haven't seen.");
    expect(sent.input[0]!.visibility).toBeUndefined();
    expect(sent.input[1]).toMatchObject({ text: ADDED_TO_THREAD_NOTE, visibility: "agent-only" });
    expect(store.get(threadId)?.addedTo).toEqual(["thr_work"]);
    const other = (await service.start({ text: "another" })).threadId;
    await expect(service.addToThread(threadId, other)).rejects.toThrow("not to another ask");
  });

  it("offers each tier's model and the installed preferences", async () => {
    expect(await service.models()).toEqual({
      fast: { providerId: "antigravity", model: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", tier: "fast" },
      strong: { providerId: "antigravity", model: "claude-opus-5-5", label: "Claude Opus 5.5", tier: "strong" },
      options: [
        { providerId: "antigravity", model: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", tier: "fast" },
        { providerId: "antigravity", model: "claude-opus-5-5", label: "Claude Opus 5.5", tier: "strong" },
      ],
    });
  });
});

describe("Ask's ⌘J", () => {
  const modJ = (command: string, alt = false) => ({ command, shortcut: { key: "j", mod: true, alt, shift: false, control: false, meta: false } });
  it("is the field's only when no other command holds Mod+J", () => {
    // BB Studio: the side panel moved to Mod+Alt+J.
    expect(askOwnsModJ([modJ("panel.toggle", true), modJ(ASK_COMMAND)])).toBe(true);
    expect(askOwnsModJ([modJ("panel.toggle", true)])).toBe(true);
    // Stock bb: the side panel keeps Mod+J, and the field's default was dropped.
    expect(askOwnsModJ([modJ("panel.toggle"), { command: ASK_COMMAND, shortcut: null }])).toBe(false);
    expect(askOwnsModJ([modJ("panel.toggle")])).toBe(false);
    // Rebound away from Mod+J.
    expect(askOwnsModJ([{ command: ASK_COMMAND, shortcut: { key: "k", mod: true } }])).toBe(false);
  });
});

describe("AskStore", () => {
  it("knows a spawn in flight and forgets it once", () => {
    const store = new AskStore(db());
    const done = store.beginSpawn({ title: "a", providerId: "p" });
    const other = store.beginSpawn({ title: "a", providerId: "p" });
    expect(store.spawning()).toHaveLength(2);
    done(); done();
    expect(store.spawning()).toEqual([{ title: "a", providerId: "p" }]);
    other();
    expect(store.spawning()).toEqual([]);
  });

  it("stops hiding a removed or kept ask, and reloads the hidden set from the table", () => {
    const database = db();
    const store = new AskStore(database);
    const base = { title: "t", question: "q", tier: "fast" as const, providerId: "p", model: "m", contextThreadId: null, contextTitle: null, origin: "field" as const };
    store.insert({ threadId: "thr_a", ...base });
    store.insert({ threadId: "thr_b", ...base });
    store.kept("thr_b");
    expect(new AskStore(database).hidden("thr_a")).toBe(true);
    expect(new AskStore(database).hidden("thr_b")).toBe(false);
    store.remove("thr_a");
    expect(store.hidden("thr_a")).toBe(false);
    expect(store.hidden(null)).toBe(false);
  });
});
