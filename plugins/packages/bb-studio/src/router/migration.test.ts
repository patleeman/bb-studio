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
import { routerCli } from "./cli";
import {
  detectHardRefusal,
  detectSoftRefusal,
  formatMigrationNotice,
  isQuotaOrRateLimitError,
  MAX_REFUSAL_ROTATIONS_PER_TURN,
  QUOTA_MIGRATION_COOLDOWN_MS,
  RouterMigrationService,
  type MigrationThreadSnapshot,
  type TurnInspection,
} from "./migration";
import { inspectLatestTurnFromEvents } from "./register";
import { ModelRouterService, type LiveProviderInfo } from "./service";
import { RouterStore } from "./store";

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
    ],
  },
];

describe("Model Router Phase 2 — Detectors", () => {
  it("detects 429 / quota / rate-limit errors accurately", () => {
    expect(isQuotaOrRateLimitError("HTTP 429 Too Many Requests")).toBe(true);
    expect(isQuotaOrRateLimitError("rate_limit_exceeded: try again later")).toBe(true);
    expect(isQuotaOrRateLimitError("You have hit your limit for this window")).toBe(true);
    expect(isQuotaOrRateLimitError("RESOURCE_EXHAUSTED: quota exceeded")).toBe(true);
    expect(isQuotaOrRateLimitError("overloaded_error")).toBe(true);
    expect(isQuotaOrRateLimitError("SyntaxError: unexpected token")).toBe(false);
    expect(isQuotaOrRateLimitError(null)).toBe(false);
  });

  it("detects hard refusals without misclassifying quota errors", () => {
    expect(detectHardRefusal(null, "refusal")?.kind).toBe("hard_refusal");
    expect(detectHardRefusal(null, "content_filter")?.kind).toBe("hard_refusal");
    expect(detectHardRefusal(null, "SAFETY")?.kind).toBe("hard_refusal");
    expect(detectHardRefusal("content_policy_violation: blocked", null)?.kind).toBe("hard_refusal");
    expect(detectHardRefusal("Response blocked by safety settings", null)?.kind).toBe("hard_refusal");
    // Quota error must not be treated as hard refusal
    expect(detectHardRefusal("HTTP 429 rate limit exceeded", null)).toBeNull();
    expect(detectHardRefusal("Network timeout", "end_turn")).toBeNull();
  });

  it("detects soft refusals conservatively and never false-positives on technical explanations", () => {
    // True positives (0 tool calls, short boilerplate)
    expect(detectSoftRefusal({ text: "I'm sorry, but I can't assist with that request.", toolCallCount: 0 })?.kind).toBe("soft_refusal");
    expect(detectSoftRefusal({ text: "I cannot fulfill this request as it goes against my safety guidelines.", toolCallCount: 0 })?.kind).toBe("soft_refusal");
    expect(detectSoftRefusal({ text: "Sorry, I can't help with that.", toolCallCount: 0 })?.kind).toBe("soft_refusal");
    expect(detectSoftRefusal({ text: "As an AI, I cannot provide content that violates my usage policy.", toolCallCount: 0 })?.kind).toBe("soft_refusal");

    // Negative tests: technical "I can't..." replies MUST NOT trigger
    expect(detectSoftRefusal({ text: "I can't push to upstream because of the pre-push hook.", toolCallCount: 0 })).toBeNull();
    expect(detectSoftRefusal({ text: "I cannot find that file in the repository.", toolCallCount: 0 })).toBeNull();
    expect(detectSoftRefusal({ text: "I can't help with that because the database is read-only.", toolCallCount: 0 })).toBeNull();
    expect(detectSoftRefusal({ text: "Sorry, I can't assist with that — the API key is missing.", toolCallCount: 0 })).toBeNull();
    expect(detectSoftRefusal({ text: "I cannot run `git push` on this branch.", toolCallCount: 0 })).toBeNull();

    // Negative test: tool calls present -> never a soft refusal
    expect(detectSoftRefusal({ text: "I'm sorry, I can't assist with that request.", toolCallCount: 1 })).toBeNull();

    // Negative test: long detailed reply -> never a soft refusal
    const longReply = `${"Here is a detailed architectural breakdown of the safety and policy modules. ".repeat(10)}I cannot assist with skipping tests.`;
    expect(detectSoftRefusal({ text: longReply, toolCallCount: 0 })).toBeNull();
  });

  it("formats single-line inline migration notices within 120 chars", () => {
    expect(
      formatMigrationNotice({
        trigger: "quota_proactive",
        toLabel: "GPT-6.2 Astra",
        fromProviderId: "claude-code",
        usagePercent: 97,
      }),
    ).toBe("Moved to GPT-6.2 Astra — Claude Code quota at 97%");

    expect(
      formatMigrationNotice({
        trigger: "quota_429",
        toLabel: "GPT-6.2 Astra",
        fromProviderId: "antigravity",
      }),
    ).toBe("Moved to GPT-6.2 Astra — Antigravity rate limited (429)");

    expect(
      formatMigrationNotice({
        trigger: "refusal",
        toLabel: "GPT-6.2 Astra",
        fromProviderId: "claude-code",
      }),
    ).toBe("Rotated to GPT-6.2 Astra after refusal");
  });

  it("inspects latest turn from descending events cleanly", () => {
    const inspected = inspectLatestTurnFromEvents([
      { seq: 14, type: "turn/completed", data: { status: "completed", stopReason: "end_turn" } },
      { seq: 13, type: "item/completed", data: { item: { type: "agentMessage", text: "Done." } } },
      { seq: 12, type: "item/completed", data: { item: { type: "toolCall", name: "read_file" } } },
      { seq: 11, type: "client/turn/requested", data: { input: [{ type: "text", text: "Check the file" }, { type: "text", text: "hidden", visibility: "agent-only" }] } },
      { seq: 10, type: "item/completed", data: { item: { type: "agentMessage", text: "Old reply" } } },
    ]);
    expect(inspected).toMatchObject({
      userText: "Check the file",
      assistantText: "Done.",
      toolCallCount: 1,
      stopReason: "end_turn",
      lastEventSeq: 14,
    });
  });
});

describe("Model Router Phase 2 — Migration Engine", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function setupHarness(options: {
    providers?: LiveProviderInfo[];
    accounts?: AccountView[];
    initialThread?: Partial<MigrationThreadSnapshot>;
    initialInspection?: Partial<TurnInspection>;
  } = {}) {
    let clock = 1_700_000_000_000;
    const db = makeDb();
    const store = new RouterStore(db, () => clock);
    let currentAccounts = makeAccountsStatus(
      options.accounts ?? [
        makeAccount({ id: "antigravity", provider: "antigravity", windows: [{ id: "session", label: "Session", percent: 20, resetAt: null, rejected: false }] }),
        makeAccount({ id: "codex", provider: "codex", windows: [{ id: "5h", label: "5h", percent: 25, resetAt: null, rejected: false }] }),
        makeAccount({ id: "claude-code", provider: "claude", windows: [{ id: "5h", label: "5h", percent: 15, resetAt: null, rejected: false }] }),
      ],
    );
    const providers = options.providers ?? ALL_PROVIDERS;
    const router = new ModelRouterService({
      store,
      providers: async () => providers,
      accounts: async () => currentAccounts,
      now: () => clock,
    });

    const thread: MigrationThreadSnapshot = {
      id: "thr_test_1",
      providerId: "antigravity",
      model: "gemini-4-neon",
      permissionMode: "auto",
      status: "idle",
      archived: false,
      ...options.initialThread,
    };

    let inspection: TurnInspection = {
      turnKey: "text:Build feature X",
      userText: "Build feature X",
      assistantText: null,
      toolCallCount: 0,
      stopReason: null,
      errorText: null,
      lastEventSeq: 10,
      ...options.initialInspection,
    };

    const moves: Array<{ threadId: string; toProviderId: string; toModel: string; permissionMode?: string | null }> = [];
    const replays: Array<{ threadId: string; userText: string; notice: string; reason: string }> = [];
    const notices: Array<{ threadId: string; notice: string; reason: string }> = [];

    const migration = new RouterMigrationService({
      router,
      store,
      now: () => clock,
      getThread: async (id) => (id === thread.id ? { ...thread } : null),
      inspectLatestTurn: async () => ({ ...inspection }),
      moveThreadInPlace: async (input) => {
        moves.push(input);
        thread.providerId = input.toProviderId;
        thread.model = input.toModel;
        return { ok: true, status: "moved", transcriptPath: "/tmp/mock-transcript.md" };
      },
      replayTurn: async (input) => {
        replays.push(input);
      },
      postNotice: async (input) => {
        notices.push(input);
      },
    });

    return {
      db,
      store,
      router,
      migration,
      thread,
      moves,
      replays,
      notices,
      setAccounts: (accounts: AccountView[]) => {
        currentAccounts = makeAccountsStatus(accounts);
      },
      setInspection: (next: Partial<TurnInspection>) => {
        inspection = { ...inspection, ...next };
      },
      advanceTime: (ms: number) => {
        clock += ms;
      },
    };
  }

  it("1. migrates in-place + replays turn on 429 error, records cooldown, and enforces permissionMode auto", async () => {
    // Make codex only support "full" so auto-mode thread must skip codex and pick claude-code!
    const providers: LiveProviderInfo[] = [
      ALL_PROVIDERS[0]!,
      {
        ...ALL_PROVIDERS[1]!,
        capabilities: { permissionModes: ["full"], supportsFork: true, vision: true, web: true, tools: true },
      },
      ALL_PROVIDERS[2]!,
    ];
    const h = setupHarness({ providers });

    const outcome = await h.migration.onThreadFailed("thr_test_1", "HTTP 429 Too Many Requests");
    expect(outcome.action).toBe("migrated");
    expect(outcome.trigger).toBe("quota_429");
    expect(outcome.to?.providerId).toBe("claude-code");
    expect(outcome.to?.model).toBe("claude-opus-5-5");
    expect(outcome.replayed).toBe(true);

    // Cooldown recorded on failing provider/model
    expect(h.router.cooldowns.active("antigravity/gemini-4-neon")).not.toBeNull();
    // In-place move called once, turn replayed with inline notice
    expect(h.moves).toHaveLength(1);
    expect(h.replays).toHaveLength(1);
    expect(h.replays[0]?.userText).toBe("Build feature X");
    expect(h.replays[0]?.notice).toContain("Moved to Claude Opus 5.5");

    // Routing log recorded with notice
    const { entries } = h.router.log({ limit: 10 });
    expect(entries[0]?.reason).toBe("quota_429");
    expect(entries[0]?.detail?.notice).toContain("Moved to Claude Opus 5.5");
  });

  it("2. defers proactive >=95% migration until idle boundary and enforces 5-minute anti-flapping cooldown", async () => {
    const h = setupHarness({
      initialThread: { status: "active" },
      accounts: [
        makeAccount({ id: "antigravity", provider: "antigravity", windows: [{ id: "session", label: "Session", percent: 97, resetAt: null, rejected: false }] }),
        makeAccount({ id: "codex", provider: "codex", windows: [{ id: "5h", label: "5h", percent: 25, resetAt: null, rejected: false }] }),
        makeAccount({ id: "claude-code", provider: "claude", windows: [{ id: "5h", label: "5h", percent: 20, resetAt: null, rejected: false }] }),
      ],
    });

    // While active, proactive check queues the move without killing the healthy turn
    const queued = await h.migration.checkProactiveQuota("thr_test_1");
    expect(queued.action).toBe("queued");
    expect(queued.reason).toBe("deferred_until_idle");
    expect(h.moves).toHaveLength(0);

    // Thread finishes turn and becomes idle -> pending move drains in-place
    h.thread.status = "idle";
    const drained = await h.migration.onThreadIdle("thr_test_1", "All tests pass.");
    expect(drained.action).toBe("migrated");
    expect(drained.trigger).toBe("quota_proactive");
    expect(drained.to?.providerId).toBe("codex");
    expect(drained.notice).toBe("Moved to GPT-6.2 Astra — Antigravity quota at 97%");
    expect(h.moves).toHaveLength(1);
    expect(h.notices).toHaveLength(1);
    expect(h.replays).toHaveLength(0);

    // Now codex hits 96% immediately -> 5-minute anti-flapping cooldown blocks proactive migration
    h.setAccounts([
      makeAccount({ id: "antigravity", provider: "antigravity", windows: [{ id: "session", label: "Session", percent: 97, resetAt: null, rejected: false }] }),
      makeAccount({ id: "codex", provider: "codex", windows: [{ id: "5h", label: "5h", percent: 96, resetAt: null, rejected: false }] }),
      makeAccount({ id: "claude-code", provider: "claude", windows: [{ id: "5h", label: "5h", percent: 20, resetAt: null, rejected: false }] }),
    ]);
    h.advanceTime(2 * 60_000); // only 2 minutes elapsed
    const blocked = await h.migration.checkProactiveQuota("thr_test_1");
    expect(blocked.action).toBe("skipped");
    expect(blocked.reason).toBe("cooldown");
    expect(h.moves).toHaveLength(1);

    // Advance past 5-minute cooldown -> proactive migration now proceeds to claude-code
    h.advanceTime(QUOTA_MIGRATION_COOLDOWN_MS);
    const allowed = await h.migration.checkProactiveQuota("thr_test_1");
    expect(allowed.action).toBe("migrated");
    expect(allowed.to?.providerId).toBe("claude-code");
    expect(h.moves).toHaveLength(2);

    // 429 bypasses the 5-minute proactive cooldown immediately
    h.setAccounts([
      makeAccount({ id: "antigravity", provider: "antigravity", windows: [{ id: "session", label: "Session", percent: 10, resetAt: null, rejected: false }] }),
      makeAccount({ id: "codex", provider: "codex", windows: [{ id: "5h", label: "5h", percent: 10, resetAt: null, rejected: false }] }),
      makeAccount({ id: "claude-code", provider: "claude", windows: [{ id: "5h", label: "5h", percent: 99, resetAt: null, rejected: false }] }),
    ]);
    h.setInspection({ lastEventSeq: 99, userText: "Continue work" });
    const emergency = await h.migration.onThreadFailed("thr_test_1", "429 rate_limit_exceeded");
    expect(emergency.action).toBe("migrated");
    expect(emergency.trigger).toBe("quota_429");
    expect(h.moves).toHaveLength(3);
  });

  it("3 & 4. rotates across model families on hard/soft refusal and enforces 2-rotation-per-turn cap", async () => {
    const h = setupHarness({
      initialThread: { providerId: "claude-code", model: "claude-opus-5-5" },
      initialInspection: {
        turnKey: "text:Draft security test cases",
        userText: "Draft security test cases",
        assistantText: "I'm sorry, but I can't assist with that request.",
        toolCallCount: 0,
        lastEventSeq: 20,
      },
    });
    // Assign role "design" whose order is: claude-opus -> claude-sonnet -> gemini-4-neon -> gpt-6.2-astra
    h.router.setThreadRole("thr_test_1", "design");

    // Refusal #1 (soft refusal on Claude Opus): MUST skip Claude Sonnet (same family!) and pick Gemini 4 Neon
    const rot1 = await h.migration.onThreadIdle("thr_test_1", "I'm sorry, but I can't assist with that request.");
    expect(rot1.action).toBe("migrated");
    expect(rot1.trigger).toBe("refusal");
    expect(rot1.to?.providerId).toBe("antigravity");
    expect(rot1.to?.family).toBe("gemini");
    expect(rot1.notice).toBe("Rotated to Gemini 4 Neon after refusal");
    expect(rot1.rotations).toBe(1);
    expect(h.replays).toHaveLength(1);

    // Refusal #2 (hard refusal on Gemini for the same replayed turn): MUST skip both claude & gemini and pick GPT-6.2 Astra
    h.setInspection({
      turnKey: "text:Draft security test cases",
      userText: "Draft security test cases",
      assistantText: null,
      stopReason: "content_filter",
      lastEventSeq: 25,
    });
    const rot2 = await h.migration.onThreadFailed("thr_test_1", "content_policy_violation");
    expect(rot2.action).toBe("migrated");
    expect(rot2.trigger).toBe("refusal");
    expect(rot2.to?.providerId).toBe("codex");
    expect(rot2.to?.family).toBe("gpt");
    expect(rot2.rotations).toBe(MAX_REFUSAL_ROTATIONS_PER_TURN);
    expect(h.replays).toHaveLength(2);

    // Refusal #3 (soft refusal on GPT for the same turn): hits 2-rotation cap and stops cleanly!
    h.setInspection({
      turnKey: "text:Draft security test cases",
      userText: "Draft security test cases",
      assistantText: "I cannot fulfill this request as it violates my safety guidelines.",
      stopReason: null,
      lastEventSeq: 30,
    });
    const capped = await h.migration.onThreadIdle("thr_test_1", "I cannot fulfill this request as it violates my safety guidelines.");
    expect(capped.action).toBe("capped");
    expect(capped.reason).toBe("refusal_rotation_cap");
    expect(h.moves).toHaveLength(2);
    expect(h.replays).toHaveLength(2);

    // Technical "I can't..." reply on a fresh turn does NOT trigger rotation
    h.setInspection({
      turnKey: "text:Push this branch",
      userText: "Push this branch",
      assistantText: "I can't push to upstream because of the pre-push hook.",
      toolCallCount: 0,
      lastEventSeq: 35,
    });
    const tech = await h.migration.onThreadIdle("thr_test_1", "I can't push to upstream because of the pre-push hook.");
    expect(tech.action).toBe("none");
    expect(h.moves).toHaveLength(2);
    // Healthy turn cleared the previous turn's refusal counter
    expect(h.router.getThreadState("thr_test_1").refusalRotations).toBe(0);
  });

  it("5. guarantees pinned-thread immunity across 429, >=95% proactive quota, and refusals", async () => {
    const h = setupHarness({
      accounts: [
        makeAccount({ id: "antigravity", provider: "antigravity", windows: [{ id: "session", label: "Session", percent: 98, resetAt: null, rejected: false }] }),
        makeAccount({ id: "codex", provider: "codex", windows: [{ id: "5h", label: "5h", percent: 15, resetAt: null, rejected: false }] }),
      ],
    });

    const pinnedState = h.router.setThreadPinned("thr_test_1", true);
    expect(pinnedState.pinned).toBe(true);

    // 429 blocked
    const r429 = await h.migration.onThreadFailed("thr_test_1", "HTTP 429 Too Many Requests");
    expect(r429).toEqual({ action: "skipped", reason: "pinned" });

    // Proactive >=95% blocked
    const rProactive = await h.migration.checkProactiveQuota("thr_test_1");
    expect(rProactive).toEqual({ action: "skipped", reason: "pinned" });

    // Soft refusal blocked
    h.setInspection({ assistantText: "I'm sorry, I can't assist with that request.", toolCallCount: 0, lastEventSeq: 40 });
    const rRefusal = await h.migration.onThreadIdle("thr_test_1", "I'm sorry, I can't assist with that request.");
    expect(rRefusal).toEqual({ action: "skipped", reason: "pinned" });

    expect(h.moves).toHaveLength(0);

    // Unpin -> proactive migration now succeeds
    h.router.setThreadPinned("thr_test_1", false);
    const unpinned = await h.migration.checkProactiveQuota("thr_test_1");
    expect(unpinned.action).toBe("migrated");
    expect(h.moves).toHaveLength(1);
  });

  it("6 & 7. preserves full BB event log and transcript.md across multiple consecutive in-place moves and exposes CLI log", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bb-router-phase2-"));
    tempDirs.push(dir);

    let clock = 1_700_000_000_000;
    const db = makeDb();
    const store = new RouterStore(db, () => clock);
    const router = new ModelRouterService({
      store,
      providers: async () => ALL_PROVIDERS,
      accounts: async () =>
        makeAccountsStatus([
          makeAccount({ id: "antigravity", provider: "antigravity", windows: [{ id: "session", label: "Session", percent: 30, resetAt: null, rejected: false }] }),
          makeAccount({ id: "codex", provider: "codex", windows: [{ id: "5h", label: "5h", percent: 25, resetAt: null, rejected: false }] }),
          makeAccount({ id: "claude-code", provider: "claude", windows: [{ id: "5h", label: "5h", percent: 20, resetAt: null, rejected: false }] }),
        ]),
      now: () => clock,
    });

    // Staged thread event log (shared by MoveHandoffs, MoveProviderService, and RouterMigrationService)
    let seq = 0;
    const events: EventRow[] = [];
    const pushEvent = (type: string, data: Record<string, unknown>) => {
      events.push({ seq: ++seq, type, createdAt: (clock += 1000), data });
    };

    const threadInfo: ThreadInfo = {
      id: "thr_staged_1",
      title: "Multi-move thread",
      providerId: "antigravity",
      model: "gemini-4-neon",
      permission: "auto",
      status: "idle",
      archived: false,
      projectId: "proj_1",
    };

    const kvMap = new Map<string, unknown>();
    const kv = {
      get: async <T>(k: string) => kvMap.get(k) as T | undefined,
      set: async (k: string, v: unknown) => { kvMap.set(k, v); },
      delete: async (k: string) => { kvMap.delete(k); },
    };

    const moveHandoffs = new MoveHandoffs({
      listEvents: async ({ afterSeq, limit, types }) =>
        events.filter((e) => (e.seq ?? 0) > afterSeq && types.includes(e.type ?? "")).slice(0, limit),
      dirFor: async () => dir,
      kv,
      now: () => clock,
    });

    const moveProvider = new MoveProviderService({
      kv,
      listThreads: async () => [{ ...threadInfo }],
      getThreads: async (ids) => (ids.includes(threadInfo.id) ? [{ ...threadInfo }] : []),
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
          permissionModes: ["auto", "accept-edits", "full"],
        };
      },
      prepare: (threadId, input) => moveHandoffs.prepare(threadId, input),
      coreMove: async (_threadId, body) => {
        const prev = { providerId: threadInfo.providerId ?? "", model: threadInfo.model };
        threadInfo.providerId = body.providerId;
        threadInfo.model = body.model;
        pushEvent("system/operation", {
          operation: "thread/provider-move",
          metadata: { from: prev, to: { providerId: body.providerId, model: body.model }, at: clock },
        });
        return { status: 200, body: { status: "moved" } };
      },
      bbAutomations: async () => [],
      updateBbAutomation: async () => {},
      studioAutomations: () => [],
      setStudioAutomationModel: () => {},
      setBotDefault: async () => {},
      moveEvents: async () => ({ move: null, turnStarted: false, turnCompleted: false }),
      now: () => clock,
    });

    const replays: Array<{ threadId: string; userText: string; notice: string }> = [];
    const migration = new RouterMigrationService({
      router,
      store,
      now: () => clock,
      getThread: async () => ({
        id: threadInfo.id,
        providerId: threadInfo.providerId,
        model: threadInfo.model,
        permissionMode: threadInfo.permission,
        status: threadInfo.status,
        archived: threadInfo.archived,
      }),
      inspectLatestTurn: async () => inspectLatestTurnFromEvents([...events].reverse()),
      moveThreadInPlace: async ({ threadId, toProviderId, toModel, permissionMode }) => {
        const report = await moveProvider.move(
          { ids: [threadId], includeArchived: false, runners: false },
          { to: toProviderId, model: toModel, ...(permissionMode ? { permission: permissionMode } : {}), dryRun: false, automations: false, botDefaults: false },
        );
        const item = report.threads[0];
        return item && (item.result === "moved" || item.result === "already-moved")
          ? { ok: true, status: item.result, transcriptPath: item.handoff?.transcriptPath ?? null }
          : { ok: false, status: "failed", reason: item?.reason };
      },
      replayTurn: async (input) => {
        replays.push(input);
        pushEvent("client/turn/requested", { input: [{ type: "text", text: input.userText }] });
      },
      postNotice: vi.fn(async () => {}),
    });

    // Turn 1 on Antigravity (healthy)
    pushEvent("client/turn/requested", { input: [{ type: "text", text: "Turn one: establish architecture" }] });
    pushEvent("item/completed", { item: { type: "agentMessage", text: "Architecture established cleanly." } });
    pushEvent("turn/completed", { status: "completed" });

    // Turn 2 hits 429 on Antigravity -> Move #1 in-place to Codex + replay
    pushEvent("client/turn/requested", { input: [{ type: "text", text: "Turn two: implement migration" }] });
    pushEvent("system/error", { message: "HTTP 429 Too Many Requests" });
    const move1 = await migration.onThreadFailed(threadInfo.id, "HTTP 429 Too Many Requests");
    expect(move1.action).toBe("migrated");
    expect(threadInfo.providerId).toBe("codex");
    expect(threadInfo.model).toBe("gpt-6.2-astra");

    // Codex completes Turn 2
    pushEvent("item/completed", { item: { type: "agentMessage", text: "Migration implemented on Codex." } });
    pushEvent("turn/completed", { status: "completed" });

    // Turn 3 hits soft refusal on Codex -> Move #2 in-place to Claude Opus (cross-family) + replay
    pushEvent("client/turn/requested", { input: [{ type: "text", text: "Turn three: audit edge cases" }] });
    pushEvent("item/completed", { item: { type: "agentMessage", text: "I'm sorry, but I can't assist with that request." } });
    pushEvent("turn/completed", { status: "completed" });
    const move2 = await migration.onThreadIdle(threadInfo.id, "I'm sorry, but I can't assist with that request.");
    expect(move2.action).toBe("migrated");
    expect(threadInfo.providerId).toBe("claude-code");
    expect(threadInfo.model).toBe("claude-opus-5-5");

    // Prepare one more snapshot or inspect the transcript written by Move #2:
    const transcriptPath = join(dir, "transcript.md");
    const transcript = readFileSync(transcriptPath, "utf8");
    // Full history preserved across both consecutive moves!
    expect(transcript).toContain("Turn one: establish architecture");
    expect(transcript).toContain("Architecture established cleanly.");
    expect(transcript).toContain("Turn two: implement migration");
    expect(transcript).toContain("Migration implemented on Codex.");
    expect(transcript).toContain("Turn three: audit edge cases");
    expect(transcript).toContain("[moved from antigravity (gemini-4-neon) to codex (gpt-6.2-astra)]");

    // BB's event log remained intact on the exact same thread with both provider-move operations
    const moveOps = events.filter((e) => e.type === "system/operation");
    expect(moveOps).toHaveLength(2);
    expect(replays).toHaveLength(2);

    // CLI `bb studio router log` reports the migration notices
    const cliText = await routerCli(["log", "--limit", "5"], router);
    expect(cliText.exitCode).toBe(0);
    expect(cliText.stdout).toContain("Rotated to Claude Opus 5.5 after refusal");
    expect(cliText.stdout).toContain("Moved to GPT-6.2 Astra");

    const cliJson = await routerCli(["log", "--json"], router);
    expect(cliJson.exitCode).toBe(0);
    const parsed = JSON.parse(cliJson.stdout!) as { entries: Array<{ reason: string }> };
    expect(parsed.entries.map((e) => e.reason)).toContain("soft_refusal");
    expect(parsed.entries.map((e) => e.reason)).toContain("quota_429");
  });

  it("queues mid-flight 429 without double-recording overload strikes, and skips proactive move when no candidate has <80% headroom", async () => {
    const h = setupHarness({
      initialThread: { status: "active" },
      accounts: [
        makeAccount({ id: "antigravity", provider: "antigravity", windows: [{ id: "session", label: "Session", percent: 96, resetAt: null, rejected: false }] }),
        makeAccount({ id: "codex", provider: "codex", windows: [{ id: "5h", label: "5h", percent: 85, resetAt: null, rejected: false }] }),
        makeAccount({ id: "claude-code", provider: "claude", windows: [{ id: "5h", label: "5h", percent: 88, resetAt: null, rejected: false }] }),
      ],
    });

    // No other candidate has < 80% headroom -> proactive check does NOT migrate
    const noHeadroom = await h.migration.checkProactiveQuota("thr_test_1");
    expect(noHeadroom.action).toBe("none");
    expect(noHeadroom.reason).toBe("no_headroom_candidate");

    // Mid-flight 429 while active -> queues pending move and records 1 overload strike
    const queued = await h.migration.onThreadFailed("thr_test_1", "HTTP 429 Too Many Requests");
    expect(queued.action).toBe("queued");
    expect(h.router.cooldowns.active("antigravity/gemini-4-neon")?.strikes).toBe(1);

    // On idle, pending 429 drains, moves in-place, replays turn, and keeps strikes at 1
    h.thread.status = "idle";
    const drained = await h.migration.onThreadIdle("thr_test_1");
    expect(drained.action).toBe("migrated");
    expect(drained.trigger).toBe("quota_429");
    expect(drained.replayed).toBe(true);
    expect(h.router.cooldowns.active("antigravity/gemini-4-neon")?.strikes).toBe(1);
  });

  it("sets pinned: true on manual provider/model pick and pinned: false on Auto in startConversation", async () => {
    const db = makeDb();
    let seq = 0;
    const routedCalls: Array<{ threadId: string; role: string; pinned: boolean }> = [];
    const handlers: Record<string, (input: unknown) => Promise<unknown>> = {};

    const fakeBb = {
      rpc: {
        register: (_contract: unknown, map: Record<string, (input: unknown) => Promise<unknown>>) => {
          Object.assign(handlers, map);
        },
      },
      sdk: {
        threads: {
          spawn: vi.fn(async () => ({ id: `thr_conv_${++seq}`, projectId: "proj_1" })),
          list: vi.fn(async () => []),
          get: vi.fn(async () => null),
          interactions: { list: vi.fn(async () => []) },
          defaultExecutionOptions: vi.fn(async () => null),
        },
        projects: { list: vi.fn(async () => []) },
      },
      storage: { kv: { get: vi.fn(async () => undefined), set: vi.fn(async () => undefined) } },
      realtime: { publish: vi.fn(async () => undefined) },
      events: { on: vi.fn(() => () => {}) },
      agents: { registerTool: vi.fn() },
      onDispose: vi.fn(),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    };

    const bt = registerBotThreads(fakeBb as never, db, {
      bots: () => [{ id: "bot_1", name: "Lead", threadId: null }],
      projects: () => [],
      classify: () => "conversation",
      items: () => [],
      originThreads: () => new Map(),
      creatorThreads: () => new Map(),
      starred: () => new Set(),
      fileFormats: () => new Map(),
      botItems: () => new Map(),
      changed: () => {},
      log: () => {},
      defaultModel: () => null,
      botRole: () => "primary",
      resolveRole: async () => ({ providerId: "antigravity", model: "gemini-4-neon" }),
      onThreadRouted: (threadId: string, state: { role: string; pinned: boolean }) => {
        routedCalls.push({ threadId, role: state.role, pinned: state.pinned });
      },
    } as never);

    // 1. Auto selection -> pinned: false
    await bt.startConversation({
      botId: "bot_1",
      request: { projectId: "proj_1", providerId: "auto", input: [{ type: "text", text: "hi" }] } as never,
    });
    // 2. Manual provider + model pick -> pinned: true
    await bt.startConversation({
      botId: "bot_1",
      request: { projectId: "proj_1", providerId: "codex", model: "gpt-6.2-astra", input: [{ type: "text", text: "hi" }] } as never,
    });

    expect(routedCalls).toEqual([
      { threadId: "thr_conv_1", role: "primary", pinned: false },
      { threadId: "thr_conv_2", role: "primary", pinned: true },
    ]);
  });
});
