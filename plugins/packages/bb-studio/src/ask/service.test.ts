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

interface FakeThread { id: string; title: string; status: string; visibility: string; archived?: boolean; sourceThreadId?: string; events: { seq: number; type: string; data: unknown }[] }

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
      fork: vi.fn(async (args: Record<string, unknown>) => {
        const id = `thr_fork${++next}`;
        threads.set(id, { id, title: String(args.title), status: "idle", visibility: String(args.visibility), sourceThreadId: String(args.sourceThreadId), events: [] });
        return { id };
      }),
      archive: vi.fn(async ({ threadId }: { threadId: string }) => { const thread = threads.get(threadId); if (thread) thread.archived = true; return {}; }),
      interactions: { list: vi.fn(async ({ threadId }: { threadId: string }) => interactions.get(threadId) ?? []) },
      stop: vi.fn(async () => ({})),
      timeline: vi.fn(async () => ({ rows: [{ role: "user", text: "Should I rebase?" }, { role: "assistant", text: "Yes, then push with force-with-lease." }] })),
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
  return { sdk: sdk as unknown as AskSdk & typeof sdk, threads, interactions, answer };
}

describe("Ask's service", () => {
  let store: AskStore;
  let fake: ReturnType<typeof fakeSdk>;
  let service: AskService;
  let changed: string[];
  let adopted: string[];
  let unadopted: string[];
  let conversations: string[];
  let clock: number;

  beforeEach(() => {
    clock = 1_000;
    store = new AskStore(db(), () => clock);
    fake = fakeSdk();
    changed = []; adopted = []; unadopted = []; conversations = [];
    service = new AskService({
      sdk: fake.sdk, store, settings: () => ({}), now: () => clock,
      startConversation: async (text) => { conversations.push(text); return "thr_conversation"; },
      adopt: async (threadId) => { adopted.push(threadId); },
      unadopt: (threadId) => { unadopted.push(threadId); },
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

  it("records a follow-up the thread's composer sent, on the model its picker chose, and tells open views", async () => {
    const { threadId } = await service.start({ text: "18 oz in grams?" });
    fake.answer(threadId, "510 g.");
    await service.idle(threadId);
    expect(store.get(threadId)).toMatchObject({ turns: 1, model: "claude-sonnet-5-5" });
    // BB's composer sends the follow-up and its picker switched the model; Studio learns it when the turn ends.
    await fake.sdk.threads.send({ threadId, input: [{ type: "text", text: "And 2 lb?" }] });
    (fake.threads.get(threadId) as unknown as { model: string }).model = "claude-opus-5-5";
    fake.answer(threadId, "907 g.");
    changed = [];
    await service.idle(threadId);
    expect(store.get(threadId)).toMatchObject({ turns: 2, model: "claude-opus-5-5", summary: "907 g." });
    expect(changed).toEqual([threadId]);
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

  it("reads an ask once: working while it answers, then its summary, Used line and tools", async () => {
    const { threadId } = await service.start({ text: "Rain jacket under 300 g?" });
    const first = await service.get({ id: threadId });
    expect(first).toMatchObject({ working: true, exchanges: [{ question: "Rain jacket under 300 g?", answer: "", done: false }] });
    fake.answer(threadId, "Used: you prefer packable gear\nThe Montbell Versalite. It is 186 g.", ["web_search"]);
    const next = await service.get({ id: threadId });
    expect(next.working).toBe(false);
    expect(next.exchanges[0]).toMatchObject({ done: true, tools: ["web"] });
    expect(next.ask).toMatchObject({ summary: "The Montbell Versalite.", used: "you prefer packable gear", tools: ["web"] });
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
    // Codex answers first by default; the follow-up picks Antigravity.
    const { threadId } = await service.start({ text: "18 oz in grams?" });
    fake.answer(threadId, "510 g.");
    await service.idle(threadId);
    const { ask } = await service.send({ id: threadId, text: "And 2 lb?", pick: { providerId: "antigravity", model: "claude-sonnet-5-5" } });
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
    expect((await service.list({})).asks.map((each) => each.id)).toEqual([b, a]);
    expect((await service.list({ query: "montbell" })).asks.map((each) => each.id)).toEqual([b]);
    expect((await service.list({ query: "paris jacket" })).asks.map((each) => each.id)).toEqual([b]);
    expect((await service.list({ query: "510" })).asks.map((each) => each.id)).toEqual([a]);
    expect((await service.list({ query: "paris grams" })).asks).toEqual([]);
  });

  it("keeps an ask as a fork the Bot adopts: the ask is archived and its row points at the fork", async () => {
    const { threadId } = await service.start({ text: "Best way to dry-age at home?" });
    // Mid-turn a fork would miss the turn.
    await expect(service.keep(threadId)).rejects.toThrow("Wait for the answer");
    fake.answer(threadId, "Used: the web\nA dedicated fridge with a fan.");
    const { threadId: kept } = await service.keep(threadId);
    // It runs as the Bot's conversations do: accept-edits where the provider has it, else its first mode (this one has auto and full).
    expect(fake.sdk.threads.fork).toHaveBeenCalledWith({ sourceThreadId: threadId, visibility: "visible", title: "Best way to dry-age at home?", permissionMode: "auto" });
    expect(kept).not.toBe(threadId);
    expect(fake.threads.get(kept)).toMatchObject({ visibility: "visible", sourceThreadId: threadId });
    expect(adopted).toEqual([kept]);
    expect(fake.threads.get(threadId)).toMatchObject({ visibility: "hidden", archived: true });
    // The ask's own thread stays out of Studio's lists; the fork is a conversation.
    expect(store.hidden(threadId)).toBe(true);
    expect(store.hidden(kept)).toBe(false);
    expect(store.ofThread(kept)?.threadId).toBe(threadId);
    expect((await service.list({})).asks[0]).toMatchObject({ id: threadId, kept: true, keptThreadId: kept });
    // Twice is once.
    expect(await service.keep(threadId)).toEqual({ threadId: kept });
    expect(fake.sdk.threads.fork).toHaveBeenCalledTimes(1);
  });

  it("leaves an ask an ask, with no stray fork, when keeping it fails", async () => {
    let failing = true;
    service = new AskService({
      sdk: fake.sdk, store, settings: () => ({}), now: () => clock,
      startConversation: async () => "thr_conversation",
      adopt: async (threadId) => { adopted.push(threadId); if (failing) throw new Error("no Bot"); },
      unadopt: (threadId) => { unadopted.push(threadId); },
      changed: () => {},
    });
    const { threadId } = await service.start({ text: "Best way to dry-age at home?" });
    fake.answer(threadId, "A fridge.");
    await expect(service.keep(threadId)).rejects.toBeInstanceOf(AskError);
    const stray = adopted[0]!;
    expect(fake.threads.get(stray)?.archived).toBe(true);
    expect(fake.threads.get(threadId)?.archived).toBeUndefined();
    expect(store.get(threadId)).toMatchObject({ keptAt: null, keptThreadId: null });
    failing = false;
    const { threadId: kept } = await service.keep(threadId);
    expect(store.get(threadId)?.keptThreadId).toBe(kept);
  });

  it("keeps an ask in place where BB can't fork it, and archives the Bot's row again when un-hiding fails", async () => {
    fake.sdk.threads.fork.mockRejectedValue(new Error("HTTP 400: Provider antigravity does not support thread forks"));
    const { threadId } = await service.start({ text: "Best way to dry-age at home?" });
    fake.answer(threadId, "A fridge.");
    fake.sdk.threads.update.mockRejectedValueOnce(new Error("offline"));
    await expect(service.keep(threadId)).rejects.toThrow("Couldn't keep it as a thread");
    expect(adopted).toEqual([threadId]);
    expect(unadopted).toEqual([threadId]);
    expect(store.hidden(threadId)).toBe(true);
    expect(store.get(threadId)?.keptAt).toBeNull();
    expect(await service.keep(threadId)).toEqual({ threadId });
    expect(fake.threads.get(threadId)).toMatchObject({ visibility: "visible" });
    expect(fake.threads.get(threadId)?.archived).toBeUndefined();
    expect(store.hidden(threadId)).toBe(false);
    expect((await service.list({})).asks[0]).toMatchObject({ kept: true, keptThreadId: threadId });
    expect(unadopted).toEqual([threadId]);
  });

  it("keeps in place without trying a fork when the provider declares none, and surfaces any other fork error", async () => {
    const { threadId } = await service.start({ text: "Best way to dry-age at home?" });
    fake.answer(threadId, "A fridge.");
    fake.sdk.threads.fork.mockRejectedValueOnce(new Error("HTTP 500: boom"));
    await expect(service.keep(threadId)).rejects.toThrow("Couldn't keep it as a thread");
    expect(adopted).toEqual([]);
    expect(store.get(threadId)?.keptAt).toBeNull();
    fake.sdk.providers.list.mockResolvedValue([{ id: "antigravity", available: true, capabilities: { permissionModes: ["accept-edits", "full"], fork: "none" } as { permissionModes: string[] } }]);
    await service.catalog(true);
    expect(await service.keep(threadId)).toEqual({ threadId });
    expect(fake.sdk.threads.fork).toHaveBeenCalledTimes(1);
    expect(adopted).toEqual([threadId]);
    expect(fake.threads.get(threadId)?.visibility).toBe("visible");
  });

  it("says it's working from the thread's status, not the event log", async () => {
    const { threadId } = await service.start({ text: "18 oz in grams?" });
    fake.answer(threadId, "510 g.");
    expect((await service.get({ id: threadId })).working).toBe(false);
    // A follow-up typed in the composer: BB says active before any event of it.
    fake.threads.get(threadId)!.status = "active";
    expect((await service.get({ id: threadId })).working).toBe(true);
    // A turn whose end the log never got: idle all the same.
    fake.threads.get(threadId)!.events.push({ seq: 999, type: "client/turn/requested", data: { input: [{ type: "text", text: "and in pounds?" }] } });
    fake.threads.get(threadId)!.status = "idle";
    expect((await service.get({ id: threadId })).working).toBe(false);
  });

  it("tells open views when an ask's thread goes active, not a kept one's", async () => {
    const { threadId } = await service.start({ text: "18 oz in grams?" });
    fake.answer(threadId, "510 g.");
    changed = [];
    service.active(threadId);
    expect(changed).toEqual([threadId]);
    await service.keep(threadId);
    changed = [];
    service.active(threadId);
    service.active("thr_unknown");
    expect(changed).toEqual([]);
  });

  it("lists an ask waiting for approval until it's answered", async () => {
    const { threadId } = await service.start({ text: "Look up the Montbell's weight" });
    const approval = { id: "int_1", status: "pending", payload: { kind: "approval", subject: { kind: "tool", tool: "web_fetch" } } };
    fake.interactions.set(threadId, [approval]);
    service.pending(threadId, approval);
    expect(changed.at(-1)).toBe(threadId);
    expect((await service.list({})).asks[0]?.waiting).toBe("approval");
    // Answered in the ask's view: BB sends no event, the next list sees it.
    fake.interactions.set(threadId, [{ ...approval, status: "resolved" }]);
    expect((await service.list({})).asks[0]?.waiting).toBeNull();
    // Only asks.
    service.pending("thr_other", approval);
    expect(fake.sdk.threads.interactions.list).toHaveBeenCalledTimes(2);
  });

  it("falls back past a provider that runs only with full access", async () => {
    fake.sdk.providers.list.mockResolvedValue([
      { id: "fullonly", available: true, capabilities: { permissionModes: ["full"] } },
      { id: "antigravity", available: true, capabilities: { permissionModes: ["accept-edits", "full"] } },
    ]);
    const models = fake.sdk.providers.models.getMockImplementation()!;
    fake.sdk.providers.models.mockImplementation(async ({ providerId }: { providerId: string }) => providerId === "fullonly" ? { models: [{ model: "big", displayName: "Big" }] } : await models({ providerId }));
    await service.catalog(true);
    expect((await service.models()).options.map((each) => each.providerId)).not.toContain("fullonly");
    await service.start({ text: "18 oz in grams?" });
    expect(fake.sdk.threads.spawn.mock.calls.at(-1)![0]).toMatchObject({ providerId: "antigravity", permissionMode: "accept-edits" });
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

  it("hides an ask's own thread, kept or not, but not one kept in place before forking; reloads the set from the table", () => {
    const database = db();
    const store = new AskStore(database);
    const base = { title: "t", question: "q", tier: "fast" as const, providerId: "p", model: "m", contextThreadId: null, contextTitle: null, origin: "field" as const };
    store.insert({ threadId: "thr_a", ...base });
    store.insert({ threadId: "thr_b", ...base });
    store.insert({ threadId: "thr_c", ...base });
    store.kept("thr_b", "thr_b_fork");
    database.prepare("UPDATE asks SET kept_at = 5 WHERE thread_id = 'thr_c'").run();
    expect(new AskStore(database).hidden("thr_a")).toBe(true);
    expect(new AskStore(database).hidden("thr_b")).toBe(true);
    expect(new AskStore(database).hidden("thr_b_fork")).toBe(false);
    expect(new AskStore(database).hidden("thr_c")).toBe(false);
    expect(store.ofThread("thr_b_fork")?.threadId).toBe("thr_b");
    expect(store.ofThread("thr_b")?.threadId).toBe("thr_b");
    store.remove("thr_a");
    expect(store.hidden("thr_a")).toBe(false);
    expect(store.hidden(null)).toBe(false);
  });
});
