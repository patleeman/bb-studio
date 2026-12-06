import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountsStatus, AccountView } from "../accounts/contract";
import { registerBotThreads } from "../bot/threads-server";
import { MIGRATIONS } from "../migrations";
import { MoveHandoffs, type EventRow } from "../provider-move/handoff";
import { MoveProviderService, type ThreadInfo } from "../provider-move/service";
import { CLASSIFY_TIMEOUT_MS, classifyTurn1Role, heuristicClassifyTurn1 } from "./classify";
import {
  RouterMigrationService,
  SELF_SWAP_COOLDOWN_MS,
  type MigrationThreadSnapshot,
  type TurnInspection,
} from "./migration";
import { inspectLatestTurnFromEvents } from "./register";
import { ModelRouterService, type LiveProviderInfo } from "./service";
import { RouterStore } from "./store";
import { runRouterDelegate, runRouterSwap, type RouterToolsDeps } from "./tools";

function makeDb(): Database.Database {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS.filter(Boolean)) db.exec(sql);
  return db;
}

function makeAccount(overrides: Partial<AccountView> & { id: string; provider: AccountView["provider"] }): AccountView {
  return {
    key: `local:${overrides.id}`,
    source: "local",
    name: overrides.provider,
    label: null,
    state: "ready",
    message: null,
    windows: [],
    models: [],
    pinned: [],
    signIn: null,
    ...overrides,
  };
}

function makeAccountsStatus(accounts: AccountView[]): AccountsStatus {
  return {
    checkedAt: 1_700_000_000_000,
    sources: [{ source: "local", name: "This host", state: "on" }],
    accounts,
    warnings: [],
    dismissed: [],
  };
}

const ALL_PROVIDERS: LiveProviderInfo[] = [
  {
    id: "antigravity",
    displayName: "Antigravity",
    available: true,
    capabilities: { permissionModes: ["auto", "accept-edits", "full"], supportsFork: true, vision: true, web: true, tools: true },
    models: [
      { model: "gemini-4-neon", displayName: "Gemini 4 Neon" },
      { model: "gemini-4-hydrogen", displayName: "Gemini 4 Hydrogen" },
    ],
  },
  {
    id: "codex",
    displayName: "Codex",
    available: true,
    capabilities: { permissionModes: ["auto", "accept-edits", "full"], supportsFork: true, vision: true, web: true, tools: true },
    models: [
      { model: "gpt-6.2-astra", displayName: "GPT-6.2 Astra" },
      { model: "gpt-6.2-sol", displayName: "GPT-6.2 Sol" },
    ],
  },
  {
    id: "claude-code",
    displayName: "Claude Code",
    available: true,
    capabilities: { permissionModes: ["auto", "accept-edits", "full"], supportsFork: true, vision: true, web: true, tools: true },
    models: [
      { model: "claude-opus-5-5", displayName: "Claude Opus 5.5" },
      { model: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5" },
      { model: "claude-haiku-5-5", displayName: "Claude Haiku 5.5" },
    ],
  },
  {
    id: "deepseek",
    displayName: "DeepSeek",
    available: true,
    capabilities: { permissionModes: ["full"], supportsFork: false, vision: false, web: false, tools: true },
    models: [{ model: "deepseek-v4.1-flash", displayName: "DeepSeek v4.1 Flash" }],
  },
];

describe("Model Router Phase 3 — Turn-1 Role Classifier", () => {
  it("classifies clear design, second-opinion, bulk-tokens, cheap-fast, and primary prompts accurately", () => {
    expect(heuristicClassifyTurn1("Redesign the sidebar layout with better typography and color palette").role).toBe("design");
    expect(heuristicClassifyTurn1("Build a responsive landing page mockup with Tailwind CSS").role).toBe("design");
    expect(heuristicClassifyTurn1("Give me a second opinion on this migration plan").role).toBe("second-opinion");
    expect(heuristicClassifyTurn1("Please do an independent code review of this PR").role).toBe("second-opinion");
    expect(heuristicClassifyTurn1("Scan all these logs and extract every 500 error").role).toBe("bulk-tokens");
    expect(heuristicClassifyTurn1("Summarize all 40 release notes into a digest").role).toBe("bulk-tokens");
    expect(heuristicClassifyTurn1("Quick question: what's the flag for git log one line?").role).toBe("cheap-fast");

    // Backend/system/API design, refactoring, and general engineering stay on primary.
    expect(heuristicClassifyTurn1("Let's do a system design for the distributed job queue").role).toBe("primary");
    expect(heuristicClassifyTurn1("Help me with the database schema design for billing").role).toBe("primary");
    expect(heuristicClassifyTurn1("Extract the helper function from the auth module").role).toBe("primary");
    expect(heuristicClassifyTurn1("Convert this Python service to Rust").role).toBe("primary");
    expect(heuristicClassifyTurn1("Fix the race condition in the SQLite migration runner").role).toBe("primary");
    expect(heuristicClassifyTurn1("Hello").role).toBe("primary");
  });

  it("enforces strict < 500 ms timeout budget and falls back cleanly to primary on slow classifier", async () => {
    let aborted = false;
    const started = Date.now();
    const res = await classifyTurn1Role("Help me think through this ambiguous product idea", {
      timeoutMs: 120,
      modelClassifier: ({ signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            aborted = true;
          });
          setTimeout(() => resolve({ role: "design", confidence: 0.95 }), 800);
        }),
    });
    const wallMs = Date.now() - started;

    expect(res.role).toBe("primary");
    expect(res.source).toBe("fallback");
    expect(res.timedOut).toBe(true);
    expect(res.reason).toBe("classifier_timeout");
    expect(aborted).toBe(true);
    expect(wallMs).toBeLessThan(CLASSIFY_TIMEOUT_MS);
  });

  it("uses pluggable fast-model classifier when within budget and falls back on error or low confidence", async () => {
    const fast = await classifyTurn1Role("Can we refresh how this screen feels?", {
      modelClassifier: async () => ({ role: "design", confidence: 0.88, reason: "visual_refresh" }),
    });
    expect(fast.role).toBe("design");
    expect(fast.source).toBe("model");
    expect(fast.timedOut).toBe(false);

    const lowConf = await classifyTurn1Role("Maybe tweak this a bit", {
      modelClassifier: async () => ({ role: "design", confidence: 0.4 }),
    });
    expect(lowConf.role).toBe("primary");
    expect(lowConf.source).toBe("fallback");
    expect(lowConf.reason).toBe("low_confidence");

    const errored = await classifyTurn1Role("Maybe tweak this a bit", {
      modelClassifier: async () => {
        throw new Error("network down");
      },
    });
    expect(errored.role).toBe("primary");
    expect(errored.source).toBe("fallback");
    expect(errored.reason).toBe("classifier_error");
  });

  it("wires Turn-1 classification into ModelRouterService.resolve when role is omitted and into Auto startConversation", async () => {
    const db = makeDb();
    const store = new RouterStore(db);
    const router = new ModelRouterService({
      store,
      providers: async () => ALL_PROVIDERS,
      accounts: async () =>
        makeAccountsStatus([
          makeAccount({ id: "antigravity", provider: "antigravity" }),
          makeAccount({ id: "codex", provider: "codex" }),
          makeAccount({ id: "claude-code", provider: "claude" }),
        ]),
    });

    // Omitting role + providing UI design prompt classifies to "design" -> claude-opus-5-5.
    const resolved = await router.resolve({
      prompt: "Redesign the settings page layout with better typography and color palette",
      caller: "thread:auto",
    });
    expect(resolved.ok).toBe(true);
    expect(resolved.role).toBe("design");
    expect(resolved.candidate?.providerId).toBe("claude-code");
    expect(resolved.candidate?.model).toBe("claude-opus-5-5");

    // Explicit role overrides prompt classification.
    const explicit = await router.resolve({
      role: "primary",
      prompt: "Redesign the settings page layout with better typography and color palette",
      caller: "thread:explicit",
    });
    expect(explicit.role).toBe("primary");
    expect(explicit.candidate?.providerId).toBe("antigravity");

    // Auto startConversation classifies opening prompt and records resolved role in router_thread_state.
    const resolveCalls: unknown[] = [];
    const routedStates: Array<{ threadId: string; role: string; pinned: boolean }> = [];
    const fakeBb = {
      events: { on: vi.fn(() => () => {}) },
      sdk: {
        threads: {
          list: vi.fn(async () => []),
          get: vi.fn(async () => null),
          spawn: vi.fn(async (req: Record<string, unknown>) => ({ id: "thr_auto_design", projectId: req.projectId ?? "proj_1" })),
        },
      },
      rpc: { register: vi.fn() },
      agents: { registerTool: vi.fn() },
      realtime: { publish: vi.fn() },
      storage: { kv: { get: vi.fn(async () => undefined), set: vi.fn(async () => {}) } },
      onDispose: vi.fn(),
    };
    const bt = registerBotThreads(fakeBb as never, db, {
      bots: () => [{ id: "bot_1", name: "Bot", threadId: "thr_main", primary: true }],
      signals: () => ({
        bots: [{ id: "bot_1", name: "Bot", threadId: "thr_main", primary: true }],
        mains: new Set(["thr_main"]),
        chains: new Map([["bot_1", ["thr_main"]]]),
        runners: new Map(),
        leads: new Map(),
      }),
      items: () => [],
      originThreads: () => new Map(),
      creatorThreads: () => new Map(),
      changed: () => {},
      log: () => {},
      actingBot: async () => "bot_1",
      defaultModel: () => null,
      botRole: () => "primary",
      classifyTurn1: (prompt: string) => router.classifyTurn1(prompt),
      resolveRole: async (input: { role: "primary" | "design" | "second-opinion" | "cheap-fast" | "bulk-tokens"; caller: string }) => {
        resolveCalls.push(input);
        const r = await router.resolve(input);
        return r.ok && r.candidate ? { providerId: r.candidate.providerId, model: r.candidate.model } : null;
      },
      onThreadRouted: (threadId: string, state: { role: "primary" | "design" | "second-opinion" | "cheap-fast" | "bulk-tokens"; pinned: boolean }) => {
        routedStates.push({ threadId, ...state });
        router.setThreadPinned(threadId, state.pinned, state.role);
      },
    } as never);

    await bt.startConversation({
      botId: "bot_1",
      request: {
        projectId: "proj_1",
        environment: { type: "project-default" },
        providerId: "auto",
        input: [{ type: "text", text: "Redesign the dashboard UI layout and color palette", mentions: [] }],
      } as never,
    });

    expect(resolveCalls).toHaveLength(1);
    expect(resolveCalls[0]).toMatchObject({ role: "design", caller: "thread:auto" });
    expect(routedStates).toEqual([{ threadId: "thr_auto_design", role: "design", pinned: false }]);
    expect(router.getThreadState("thr_auto_design")).toMatchObject({ role: "design", pinned: false });
  });
});

describe("Model Router Phase 3 — Mid-Thread Role Shift (Same-Provider First vs Move-Provider)", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function createHarness(options: {
    thread: MigrationThreadSnapshot;
    providers?: LiveProviderInfo[];
    accounts?: AccountView[];
    inspection?: TurnInspection;
    now?: () => number;
  }) {
    const db = makeDb();
    const store = new RouterStore(db, options.now);
    const currentThread: MigrationThreadSnapshot = { ...options.thread };
    const accounts = options.accounts ?? [
      makeAccount({ id: "antigravity", provider: "antigravity" }),
      makeAccount({ id: "codex", provider: "codex" }),
      makeAccount({ id: "claude-code", provider: "claude" }),
      makeAccount({ id: "deepseek", provider: "deepseek" }),
    ];
    const router = new ModelRouterService({
      store,
      providers: async () => options.providers ?? ALL_PROVIDERS,
      accounts: async () => makeAccountsStatus(accounts),
      now: options.now,
    });

    const updateThreadModel = vi.fn(async ({ model }: { threadId: string; model: string }) => {
      currentThread.model = model;
      return { ok: true };
    });
    const moveThreadInPlace = vi.fn(
      async (input: { threadId: string; toProviderId: string; toModel: string; permissionMode?: string | null }) => {
        currentThread.providerId = input.toProviderId;
        currentThread.model = input.toModel;
        return { ok: true, status: "moved" as const, transcriptPath: "/tmp/transcript.md" };
      },
    );
    const postNotice = vi.fn(async (_input: { threadId: string; notice: string; reason: string }) => {});
    const replayTurn = vi.fn(async () => {});

    const migration = new RouterMigrationService({
      router,
      store,
      getThread: async () => ({ ...currentThread }),
      inspectLatestTurn: async () =>
        options.inspection ?? {
          turnKey: "text:turn 1",
          userText: "turn 1",
          assistantText: "working",
          toolCallCount: 1,
          lastEventSeq: 10,
        },
      updateThreadModel,
      moveThreadInPlace,
      replayTurn,
      postNotice,
      now: options.now,
    });

    return { db, store, router, migration, currentThread, updateThreadModel, moveThreadInPlace, postNotice };
  }

  it("uses same-provider threads.update with zero handoff overhead when current provider has a healthy model for targetRole", async () => {
    const h = createHarness({
      thread: {
        id: "thr_same",
        providerId: "antigravity",
        model: "gemini-4-hydrogen",
        permissionMode: "auto",
        status: "idle",
      },
    });
    h.store.ensureThreadState("thr_same", { role: "cheap-fast", pinned: false });

    const outcome = await h.migration.shiftThreadRole({
      threadId: "thr_same",
      targetRole: "primary",
      reason: "task escalated to deep architecture",
    });

    expect(outcome.action).toBe("migrated");
    expect(outcome.mode).toBe("same_provider");
    expect(outcome.to).toMatchObject({ providerId: "antigravity", model: "gemini-4-neon" });
    expect(h.updateThreadModel).toHaveBeenCalledTimes(1);
    expect(h.updateThreadModel).toHaveBeenCalledWith({ threadId: "thr_same", model: "gemini-4-neon" });
    expect(h.moveThreadInPlace).not.toHaveBeenCalled();
    expect(h.postNotice).toHaveBeenCalledTimes(1);
    expect(h.postNotice.mock.calls[0]?.[0]).toMatchObject({
      threadId: "thr_same",
      reason: "role_shift",
    });
    expect(h.store.getThreadState("thr_same")?.role).toBe("primary");
    expect(h.store.listLog({ limit: 5 })[0]?.detail).toMatchObject({ mode: "same_provider" });
  });

  it("falls back to cross-provider move-provider and defers cleanly at turn boundary while preserving full history", async () => {
    const dir = mkdtempSync(join(tmpdir(), "router-phase3-move-"));
    tempDirs.push(dir);
    const db = makeDb();
    const store = new RouterStore(db);
    store.ensureThreadState("thr_cross", { role: "primary", pinned: false });

    const events: EventRow[] = [
      { seq: 1, type: "client/turn/requested", createdAt: 1000, data: { input: [{ type: "text", text: "Initial task" }] } },
      { seq: 2, type: "item/completed", createdAt: 2000, data: { item: { type: "agentMessage", text: "Initial reply" } } },
      { seq: 3, type: "client/turn/requested", createdAt: 3000, data: { input: [{ type: "text", text: "Scan 500 log lines" }] } },
    ];
    let liveThread: ThreadInfo = {
      id: "thr_cross",
      title: "Cross shift",
      providerId: "codex",
      model: "gpt-6.2-astra",
      permission: "auto",
      status: "running",
      archived: false,
      projectId: "proj_1",
    };

    const kv = new Map<string, unknown>();
    const moveHandoffs = new MoveHandoffs({
      listEvents: async ({ afterSeq }) => events.filter((e) => (e.seq ?? 0) > afterSeq),
      dirFor: async () => dir,
      secrets: async () => [],
      kv: {
        get: async (k: string) => kv.get(k),
        set: async (k: string, v: unknown) => {
          kv.set(k, v);
        },
        delete: async (k: string) => {
          kv.delete(k);
        },
      } as never,
      log: () => {},
    });

    const moveProvider = new MoveProviderService({
      kv: {
        get: async (k: string) => kv.get(k),
        set: async (k: string, v: unknown) => {
          kv.set(k, v);
        },
        delete: async (k: string) => {
          kv.delete(k);
        },
      } as never,
      listThreads: async () => [{ ...liveThread }],
      getThreads: async (ids) => (ids.includes(liveThread.id) ? [{ ...liveThread }] : []),
      bots: () => [],
      botThreads: async () => [],
      runnerThreads: () => [],
      leadThreads: async () => [],
      target: async (providerId) => {
        const found = ALL_PROVIDERS.find((p) => p.id === providerId);
        return {
          known: Boolean(found),
          ready: Boolean(found),
          models: found?.models.map((m) => m.model) ?? [],
          defaultModel: found?.models[0]?.model ?? null,
          permissionModes: (found?.capabilities?.permissionModes
            ? [...found.capabilities.permissionModes]
            : ["auto", "full"]) as ("auto" | "accept-edits" | "full")[],
        };
      },
      prepare: (threadId, input) => moveHandoffs.prepare(threadId, input),
      coreMove: async (_threadId, body) => {
        liveThread = { ...liveThread, providerId: body.providerId, model: body.model ?? null };
        return { status: 200, body: { status: "moved" } };
      },
      bbAutomations: async () => [],
      updateBbAutomation: async () => {},
      studioAutomations: () => [],
      setStudioAutomationModel: () => {},
      setBotDefault: async () => {},
      moveEvents: async () => ({ move: null, turnStarted: false, turnCompleted: false }),
    });

    const router = new ModelRouterService({
      store,
      providers: async () => ALL_PROVIDERS,
      accounts: async () =>
        makeAccountsStatus([
          makeAccount({ id: "antigravity", provider: "antigravity" }),
          makeAccount({ id: "codex", provider: "codex" }),
          makeAccount({ id: "deepseek", provider: "deepseek" }),
        ]),
    });

    const updateThreadModel = vi.fn(async () => ({ ok: true }));
    const postNotice = vi.fn(async (_input: { threadId: string; notice: string; reason: string }) => {});
    const migration = new RouterMigrationService({
      router,
      store,
      getThread: async () => ({
        id: liveThread.id,
        providerId: liveThread.providerId ?? null,
        model: liveThread.model ?? null,
        permissionMode: (liveThread.permission as "auto" | "full" | null) ?? null,
        status: liveThread.status ?? "idle",
      }),
      inspectLatestTurn: async () => ({
        turnKey: "text:Scan 500 log lines",
        userText: "Scan 500 log lines",
        assistantText: "Handing off to bulk-tokens",
        toolCallCount: 1,
        lastEventSeq: 3,
      }),
      updateThreadModel,
      moveThreadInPlace: async ({ threadId, toProviderId, toModel, permissionMode }) => {
        const report = await moveProvider.move(
          { ids: [threadId], includeArchived: false, runners: false },
          { to: toProviderId, model: toModel, ...(permissionMode ? { permission: permissionMode } : {}), dryRun: false, noDefer: true, automations: false, botDefaults: false },
        );
        const item = report.threads[0];
        if (item?.result === "moved") {
          return { ok: true, status: "moved", transcriptPath: item.handoff?.transcriptPath ?? null };
        }
        return { ok: false, status: "failed", reason: item?.reason };
      },
      replayTurn: async () => {},
      postNotice,
    });

    // Thread is currently running -> shift to bulk-tokens (codex has none; deepseek lacks "auto" so antigravity/gemini-4-hydrogen wins).
    const queued = await migration.shiftThreadRole({
      threadId: "thr_cross",
      targetRole: "bulk-tokens",
      reason: "high-token log scan",
      trigger: "self_swap",
    });
    expect(queued.action).toBe("queued");
    expect(queued.mode).toBe("move_provider");
    expect(queued.to).toMatchObject({ providerId: "antigravity", model: "gemini-4-hydrogen" });
    expect(liveThread.providerId).toBe("codex"); // Not moved mid-turn!
    expect(updateThreadModel).not.toHaveBeenCalled();

    // Now thread finishes its turn -> onThreadIdle drains the pending move in place.
    liveThread = { ...liveThread, status: "idle" };
    const drained = await migration.onThreadIdle("thr_cross", "Handing off to bulk-tokens");
    expect(drained.action).toBe("migrated");
    expect(drained.mode).toBe("move_provider");
    expect(liveThread.providerId).toBe("antigravity");
    expect(liveThread.model).toBe("gemini-4-hydrogen");
    expect(store.getThreadState("thr_cross")?.role).toBe("bulk-tokens");
    expect(postNotice).toHaveBeenCalledTimes(1);

    // Full history preserved in transcript.md.
    const logEntry = store.listLog({ limit: 5 })[0];
    const transcriptPath = logEntry?.detail?.transcriptPath as string;
    expect(transcriptPath).toBeTruthy();
    const transcript = readFileSync(transcriptPath, "utf8");
    expect(transcript).toContain("Initial task");
    expect(transcript).toContain("Initial reply");
    expect(transcript).toContain("Scan 500 log lines");
  });
});

describe("Model Router Phase 3 — Delegation-First & router_swap Guardrails", () => {
  function createToolsHarness(options: {
    thread: MigrationThreadSnapshot;
    now?: () => number;
    turnKey?: string;
    pinned?: boolean;
  }) {
    const db = makeDb();
    const store = new RouterStore(db, options.now);
    store.ensureThreadState(options.thread.id, { role: "primary", pinned: options.pinned ?? false });
    const currentThread: MigrationThreadSnapshot = { ...options.thread };
    let currentTurnKey = options.turnKey ?? "text:user turn 1";

    const router = new ModelRouterService({
      store,
      providers: async () => ALL_PROVIDERS,
      accounts: async () =>
        makeAccountsStatus([
          makeAccount({ id: "antigravity", provider: "antigravity" }),
          makeAccount({ id: "codex", provider: "codex" }),
          makeAccount({ id: "claude-code", provider: "claude" }),
          makeAccount({ id: "deepseek", provider: "deepseek" }),
        ]),
      now: options.now,
    });

    const updateThreadModel = vi.fn(async ({ model }: { threadId: string; model: string }) => {
      currentThread.model = model;
      return { ok: true };
    });
    const moveThreadInPlace = vi.fn(
      async ({ toProviderId, toModel }: { threadId: string; toProviderId: string; toModel: string }) => {
        currentThread.providerId = toProviderId;
        currentThread.model = toModel;
        return { ok: true, status: "moved" as const, transcriptPath: "/tmp/t.md" };
      },
    );
    const postNotice = vi.fn(async (_input: { threadId: string; notice: string; reason: string }) => {});

    const migration = new RouterMigrationService({
      router,
      store,
      getThread: async () => ({ ...currentThread }),
      inspectLatestTurn: async () => ({
        turnKey: currentTurnKey,
        userText: currentTurnKey.replace(/^text:/, ""),
        assistantText: null,
        toolCallCount: 1,
        lastEventSeq: 1,
      }),
      updateThreadModel,
      moveThreadInPlace,
      replayTurn: async () => {},
      postNotice,
      now: options.now,
    });

    const deps: RouterToolsDeps = {
      router,
      getMigration: () => migration,
      getThreadModel: async () => ({ providerId: currentThread.providerId, model: currentThread.model }),
    };

    return {
      deps,
      store,
      router,
      migration,
      currentThread,
      setTurnKey: (k: string) => {
        currentTurnKey = k;
      },
      updateThreadModel,
      moveThreadInPlace,
      postNotice,
    };
  }

  it("router_delegate resolves second-opinion excluding caller's model family without modifying the primary thread", async () => {
    const h = createToolsHarness({
      thread: {
        id: "thr_primary",
        providerId: "codex",
        model: "gpt-6.2-astra",
        permissionMode: "auto",
        status: "running",
      },
    });

    // Caller is on gpt family (codex/gpt-6.2-astra). Default second-opinion top is codex/gpt-6.2-astra,
    // so router_delegate must automatically exclude "gpt" and return claude-code/claude-opus-5-5.
    const raw = await runRouterDelegate(h.deps, { role: "second-opinion" }, "thr_primary");
    const res = JSON.parse(raw);

    expect(res.ok).toBe(true);
    expect(res.role).toBe("second-opinion");
    expect(res.excludedFamily).toBe("gpt");
    expect(res.family).toBe("claude");
    expect(res.providerId).toBe("claude-code");
    expect(res.model).toBe("claude-opus-5-5");

    // Primary thread was NOT touched.
    expect(h.currentThread.providerId).toBe("codex");
    expect(h.currentThread.model).toBe("gpt-6.2-astra");
    expect(h.updateThreadModel).not.toHaveBeenCalled();
    expect(h.moveThreadInPlace).not.toHaveBeenCalled();
  });

  it("router_swap enforces max 1 self-swap per user turn and 5-minute anti-flapping cooldown", async () => {
    let clock = 1_700_000_000_000;
    const h = createToolsHarness({
      thread: {
        id: "thr_swap_cap",
        providerId: "antigravity",
        model: "gemini-4-neon",
        permissionMode: "auto",
        status: "idle",
      },
      now: () => clock,
      turnKey: "text:turn A",
    });

    // 1st self-swap on turn A succeeds (antigravity/gemini-4-neon -> antigravity/gemini-4-hydrogen for bulk-tokens).
    const first = JSON.parse(
      await runRouterSwap(h.deps, { role: "bulk-tokens", reason: "entire thread is log scanning" }, "thr_swap_cap"),
    );
    expect(first.ok).toBe(true);
    expect(first.action).toBe("migrated");
    expect(first.mode).toBe("same_provider");
    expect(first.to.model).toBe("gemini-4-hydrogen");

    // 2nd self-swap on the SAME user turn is rejected by per-turn cap (max 1/turn).
    const secondSameTurn = JSON.parse(
      await runRouterSwap(h.deps, { role: "design", reason: "changed my mind" }, "thr_swap_cap"),
    );
    expect(secondSameTurn.ok).toBe(false);
    expect(secondSameTurn.action).toBe("capped");
    expect(secondSameTurn.reason).toBe("self_swap_turn_cap");

    // Next user turn 2 minutes later is still within 5-minute anti-flapping cooldown.
    clock += 2 * 60_000;
    h.setTurnKey("text:turn B");
    const duringCooldown = JSON.parse(
      await runRouterSwap(h.deps, { role: "design", reason: "now doing UI" }, "thr_swap_cap"),
    );
    expect(duringCooldown.ok).toBe(false);
    expect(duringCooldown.action).toBe("skipped");
    expect(duringCooldown.reason).toBe("cooldown");

    // After 5-minute cooldown expires, self-swap is allowed again.
    clock += SELF_SWAP_COOLDOWN_MS;
    h.setTurnKey("text:turn C");
    const afterCooldown = JSON.parse(
      await runRouterSwap(h.deps, { role: "primary", reason: "back to architecture" }, "thr_swap_cap"),
    );
    expect(afterCooldown.ok).toBe(true);
    expect(afterCooldown.action).toBe("migrated");
    expect(afterCooldown.to.model).toBe("gemini-4-neon");
  });

  it("router_swap refuses pinned threads and strictly preserves permissionMode: auto", async () => {
    // 1. Pinned thread refusal.
    const pinnedHarness = createToolsHarness({
      thread: {
        id: "thr_pinned",
        providerId: "antigravity",
        model: "gemini-4-neon",
        permissionMode: "auto",
        status: "idle",
      },
      pinned: true,
    });
    const pinnedRes = JSON.parse(
      await runRouterSwap(pinnedHarness.deps, { role: "design", reason: "UI work" }, "thr_pinned"),
    );
    expect(pinnedRes.ok).toBe(false);
    expect(pinnedRes.action).toBe("skipped");
    expect(pinnedRes.reason).toBe("pinned");
    expect(pinnedHarness.updateThreadModel).not.toHaveBeenCalled();
    expect(pinnedHarness.moveThreadInPlace).not.toHaveBeenCalled();

    // 2. permissionMode: "auto" preservation — deepseek only supports "full", so even if caller
    // passes requires: { permissionMode: "full" }, the thread's "auto" mode MUST be preserved and
    // deepseek must be skipped in favor of an "auto"-capable candidate (antigravity/gemini-4-hydrogen).
    const autoHarness = createToolsHarness({
      thread: {
        id: "thr_auto_perm",
        providerId: "codex",
        model: "gpt-6.2-astra",
        permissionMode: "auto",
        status: "idle",
      },
    });
    const autoRes = JSON.parse(
      await runRouterSwap(
        autoHarness.deps,
        { role: "bulk-tokens", reason: "bulk log scan", requires: { permissionMode: "full" } },
        "thr_auto_perm",
      ),
    );
    expect(autoRes.ok).toBe(true);
    expect(autoRes.to.providerId).toBe("antigravity");
    expect(autoRes.to.model).toBe("gemini-4-hydrogen");
    expect(autoHarness.moveThreadInPlace).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thr_auto_perm",
        toProviderId: "antigravity",
        toModel: "gemini-4-hydrogen",
        permissionMode: "auto",
      }),
    );
  });

  it("router_swap from primary -> design and primary -> second-opinion switches cross-provider instead of no-oping on shared fallback", async () => {
    // antigravity/gemini-4-neon appears as a fallback in both design and second-opinion rosters.
    // Swapping primary -> design must move cross-provider to claude-code/claude-opus-5-5.
    const designHarness = createToolsHarness({
      thread: {
        id: "thr_to_design",
        providerId: "antigravity",
        model: "gemini-4-neon",
        permissionMode: "auto",
        status: "idle",
      },
    });
    const toDesign = JSON.parse(
      await runRouterSwap(designHarness.deps, { role: "design", reason: "entire thread is now UI design" }, "thr_to_design"),
    );
    expect(toDesign.ok).toBe(true);
    expect(toDesign.action).toBe("migrated");
    expect(toDesign.mode).toBe("move_provider");
    expect(toDesign.to).toMatchObject({ providerId: "claude-code", model: "claude-opus-5-5" });
    expect(designHarness.moveThreadInPlace).toHaveBeenCalledTimes(1);
    expect(designHarness.updateThreadModel).not.toHaveBeenCalled();

    // Swapping primary (gemini) -> second-opinion must exclude gemini family and move to codex/gpt-6.2-astra.
    const reviewHarness = createToolsHarness({
      thread: {
        id: "thr_to_review",
        providerId: "antigravity",
        model: "gemini-4-neon",
        permissionMode: "auto",
        status: "idle",
      },
    });
    const toReview = JSON.parse(
      await runRouterSwap(reviewHarness.deps, { role: "second-opinion", reason: "need independent critique" }, "thr_to_review"),
    );
    expect(toReview.ok).toBe(true);
    expect(toReview.action).toBe("migrated");
    expect(toReview.mode).toBe("move_provider");
    expect(toReview.to).toMatchObject({ providerId: "codex", model: "gpt-6.2-astra", family: "gpt" });
    expect(reviewHarness.moveThreadInPlace).toHaveBeenCalledTimes(1);
  });

  it("keys self-swap turn cap by turnStartSeq so repeated identical user text across turns does not falsely cap", async () => {
    // Verify inspectLatestTurnFromEvents captures turnStartSeq from client/turn/requested.
    const inspected = inspectLatestTurnFromEvents([
      { seq: 28, type: "item/completed", data: { item: { type: "agentMessage", text: "ok" } } },
      { seq: 25, type: "client/turn/requested", data: { input: [{ type: "text", text: "continue" }] } },
    ]);
    expect(inspected?.turnStartSeq).toBe(25);

    let clock = 1_700_000_000_000;
    let turnStartSeq = 10;
    const db = makeDb();
    const store = new RouterStore(db, () => clock);
    store.ensureThreadState("thr_repeat_text", { role: "primary", pinned: false });
    const currentThread: MigrationThreadSnapshot = {
      id: "thr_repeat_text",
      providerId: "antigravity",
      model: "gemini-4-neon",
      permissionMode: "auto",
      status: "idle",
    };
    const router = new ModelRouterService({
      store,
      providers: async () => ALL_PROVIDERS,
      accounts: async () =>
        makeAccountsStatus([
          makeAccount({ id: "antigravity", provider: "antigravity" }),
          makeAccount({ id: "codex", provider: "codex" }),
          makeAccount({ id: "claude-code", provider: "claude" }),
        ]),
      now: () => clock,
    });
    const migration = new RouterMigrationService({
      router,
      store,
      getThread: async () => ({ ...currentThread }),
      inspectLatestTurn: async () => ({
        turnKey: "text:continue",
        turnStartSeq,
        userText: "continue",
        assistantText: null,
        toolCallCount: 1,
        lastEventSeq: turnStartSeq + 2,
      }),
      updateThreadModel: async ({ model }) => {
        currentThread.model = model;
        return { ok: true };
      },
      moveThreadInPlace: async ({ toProviderId, toModel }) => {
        currentThread.providerId = toProviderId;
        currentThread.model = toModel;
        return { ok: true, status: "moved" as const };
      },
      replayTurn: async () => {},
      postNotice: async () => {},
      now: () => clock,
    });
    const deps: RouterToolsDeps = {
      router,
      getMigration: () => migration,
      getThreadModel: async () => ({ providerId: currentThread.providerId, model: currentThread.model }),
    };

    // Turn 1 ("continue", seq 10): self-swap succeeds.
    const first = JSON.parse(await runRouterSwap(deps, { role: "bulk-tokens", reason: "scan logs" }, "thr_repeat_text"));
    expect(first.ok).toBe(true);
    expect(store.getThreadState("thr_repeat_text")?.selfSwapTurnKey).toBe("turn:10");

    // Advance past 5-minute cooldown, new turn with identical user text ("continue", seq 25).
    clock += SELF_SWAP_COOLDOWN_MS + 1000;
    turnStartSeq = 25;
    const second = JSON.parse(await runRouterSwap(deps, { role: "primary", reason: "back to architecture" }, "thr_repeat_text"));
    expect(second.ok).toBe(true);
    expect(second.action).toBe("migrated");
    expect(store.getThreadState("thr_repeat_text")?.selfSwapTurnKey).toBe("turn:25");
  });

  it("refuses untracked threads in shiftThreadRole / router_swap and preserves queued self_swap during checkProactiveQuota", async () => {
    // 1. Untracked thread (no router_thread_state row) is refused.
    const db = makeDb();
    const store = new RouterStore(db);
    const router = new ModelRouterService({
      store,
      providers: async () => ALL_PROVIDERS,
      accounts: async () =>
        makeAccountsStatus([
          makeAccount({
            id: "antigravity",
            provider: "antigravity",
            windows: [{ id: "session", label: "Session", percent: 97, resetAt: null, rejected: false }],
          }),
          makeAccount({
            id: "codex",
            provider: "codex",
            windows: [{ id: "5h", label: "5h", percent: 10, resetAt: null, rejected: false }],
          }),
          makeAccount({
            id: "claude-code",
            provider: "claude",
            windows: [{ id: "5h", label: "5h", percent: 10, resetAt: null, rejected: false }],
          }),
        ]),
    });
    const updateThreadModel = vi.fn(async () => ({ ok: true }));
    const moveThreadInPlace = vi.fn(async () => ({ ok: true, status: "moved" as const }));
    const threads: Record<string, MigrationThreadSnapshot> = {
      thr_untracked: {
        id: "thr_untracked",
        providerId: "antigravity",
        model: "gemini-4-neon",
        permissionMode: "auto",
        status: "idle",
      },
      thr_queued_swap: {
        id: "thr_queued_swap",
        providerId: "antigravity",
        model: "gemini-4-neon",
        permissionMode: "auto",
        status: "running",
      },
    };
    const migration = new RouterMigrationService({
      router,
      store,
      getThread: async (id) => threads[id] ?? null,
      inspectLatestTurn: async () => ({
        turnKey: "text:work",
        turnStartSeq: 40,
        userText: "work",
        assistantText: null,
        toolCallCount: 1,
        lastEventSeq: 41,
      }),
      updateThreadModel,
      moveThreadInPlace,
      replayTurn: async () => {},
      postNotice: async () => {},
    });
    const deps: RouterToolsDeps = {
      router,
      getMigration: () => migration,
      getThreadModel: async (id) => ({ providerId: threads[id]?.providerId ?? null, model: threads[id]?.model ?? null }),
    };

    const untrackedRes = JSON.parse(await runRouterSwap(deps, { role: "design", reason: "UI work" }, "thr_untracked"));
    expect(untrackedRes.ok).toBe(false);
    expect(untrackedRes.action).toBe("skipped");
    expect(untrackedRes.reason).toBe("pinned");
    expect(moveThreadInPlace).not.toHaveBeenCalled();

    // 2. Queued self_swap must NOT be overwritten by checkProactiveQuota when usage >= 95%.
    store.ensureThreadState("thr_queued_swap", { role: "primary", pinned: false });
    const queuedSwap = await migration.shiftThreadRole({
      threadId: "thr_queued_swap",
      targetRole: "design",
      reason: "switching to UI design",
      trigger: "self_swap",
    });
    expect(queuedSwap.action).toBe("queued");
    expect(store.getThreadState("thr_queued_swap")?.pendingMove?.trigger).toBe("self_swap");
    expect(store.getThreadState("thr_queued_swap")?.pendingMove?.role).toBe("design");

    const proactive = await migration.checkProactiveQuota("thr_queued_swap");
    expect(proactive.action).toBe("skipped");
    expect(proactive.reason).toBe("pending_role_shift");
    expect(store.getThreadState("thr_queued_swap")?.pendingMove?.trigger).toBe("self_swap");
    expect(store.getThreadState("thr_queued_swap")?.pendingMove?.role).toBe("design");
  });
});
