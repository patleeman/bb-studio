import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { studioInstructions, WORKER_SPAWN_POINTER } from "../agent-instructions";
import { PERSONAL_PROJECT_ID, ProjectLeads } from "../project-lead";
import { ensureColumns } from "../schema-columns";
import { migratedPluginDb } from "../test/migrated-db";
import { testScheduler } from "../test/scheduler-fixture";
import { BOT_ID, Bots, checkSelfEdit } from "./bot";
import { registerWorkerSpawnTool, WorkerCooldown, type WorkerSpawnSettings } from "./worker-spawn";

const dispose: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of dispose.splice(0)) await fn();
});

async function setupBots() {
  const signedOut = new Set<string>();
  const catalogs = new Map<string, { model: string; label?: string }[]>([
    ["codex", [{ model: "codex-default" }, { model: "gpt-5.4-mini" }]],
    ["claude", [{ model: "claude-opus-4-6" }, { model: "claude-haiku-4-5" }]],
    ["llmgw", [{ model: "qwen3-coder-30b" }]],
  ]);
  const providers = [
    { id: "codex", capabilities: { permissionModes: ["accept-edits", "auto", "full"], reasoningLevels: ["low", "medium", "high"] } },
    { id: "claude", capabilities: { permissionModes: ["accept-edits", "auto", "full"], reasoningLevels: ["low", "medium", "high"] } },
    { id: "llmgw", capabilities: { permissionModes: ["accept-edits", "auto", "full"], reasoningLevels: ["none", "low", "medium", "high"] } },
    { id: "grok", capabilities: { permissionModes: ["full"] } },
  ];

  const { bb, harness } = createFakePluginHost({
    pluginId: "studio",
    sdk: {
      threads: {
        list: async () => [],
        get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: PERSONAL_PROJECT_ID, providerId: "claude" }),
        defaultExecutionOptions: async () => ({ model: "claude-opus-4-6", reasoningLevel: "high", permissionMode: "accept-edits" }),
      },
      providers: {
        list: async () => providers as never,
        catalog: async () => providers as never,
        models: async ({ providerId }: { providerId: string }) => ({ models: catalogs.get(providerId) ?? [] }) as never,
        defaultModel: async () => null,
        authStatus: async ({ providerId }: { providerId: string }) => ({ authenticated: !signedOut.has(providerId) }) as never,
      },
      projects: { list: async () => [], get: async () => ({ id: PERSONAL_PROJECT_ID, name: "Personal" }) },
    } as never,
  });
  dispose.push(() => harness.lifecycle.dispose());
  const db = migratedPluginDb();
  ensureColumns(db);
  const { scheduler } = testScheduler(db, bb.sdk);
  const leads = new ProjectLeads({ db, sdk: bb.sdk, scheduler, changed: () => {} });
  const bots = new Bots({
    db,
    sdk: bb.sdk,
    leads,
    changed: () => {},
    presenceChanged: () => {},
    providerStates: async () => providers.map((p) => ({ providerId: p.id, status: signedOut.has(p.id) ? "signed-out" : "ready" })) as never,
  });
  const now = Date.now();
  db.prepare(
    "INSERT INTO bots (id, name, avatar, state, thread_id, heartbeat_was_on, provider_id, created_at, updated_at) VALUES (?, 'Studio', '🤖', 'active', 'thr_main', 0, 'claude', ?, ?)",
  ).run(BOT_ID, now, now);
  db.prepare(
    "INSERT INTO bots (id, name, avatar, state, thread_id, heartbeat_was_on, provider_id, created_at, updated_at) VALUES (?, 'Architect', '🏛️', 'active', 'thr_arch', 0, 'claude', ?, ?)",
  ).run("bot_arch", now, now);

  return { bb, db, bots, signedOut };
}

describe("Worker Model precedence & validation", () => {
  it("resolves precedence: per-Bot orchestrator opt-out > per-Bot custom > Studio default > null", async () => {
    const { bots } = await setupBots();
    const studioWithWorker = {
      workerProviderId: "llmgw",
      workerModel: "qwen3-coder-30b",
      workerReasoning: "low",
    };
    const studioEmpty = {
      workerProviderId: "",
      workerModel: "",
      workerReasoning: "",
    };

    // Default mode is "inherit": uses Studio default when set, else null.
    expect(bots.workerMode(BOT_ID)).toBe("inherit");
    expect(bots.resolveWorkerModel(BOT_ID, studioWithWorker)).toEqual({
      providerId: "llmgw",
      model: "qwen3-coder-30b",
      reasoning: "low",
    });
    expect(bots.resolveWorkerModel(BOT_ID, studioEmpty)).toBeNull();
    // Non-Bot thread (botId: null) uses Studio default when set.
    expect(bots.resolveWorkerModel(null, studioWithWorker)).toEqual({
      providerId: "llmgw",
      model: "qwen3-coder-30b",
      reasoning: "low",
    });

    // Per-Bot "orchestrator" opt-out returns null even when Studio default is set.
    const optedOut = await bots.setWorkerModel({ botId: "bot_arch", mode: "orchestrator" });
    expect(optedOut.bot?.workerMode).toBe("orchestrator");
    expect(optedOut.bot?.workerModel).toBeNull();
    expect(bots.resolveWorkerModel("bot_arch", studioWithWorker)).toBeNull();

    // Per-Bot "custom" overrides Studio default.
    const custom = await bots.setWorkerModel({
      botId: BOT_ID,
      mode: "custom",
      providerId: "codex",
      model: "gpt-5.4-mini",
      reasoning: "medium",
    });
    expect(custom.bot?.workerMode).toBe("custom");
    expect(custom.bot?.workerModel).toMatchObject({
      providerId: "codex",
      model: "gpt-5.4-mini",
      reasoningLevel: "medium",
    });
    expect(bots.workerModel(BOT_ID)).toEqual({
      providerId: "codex",
      model: "gpt-5.4-mini",
      reasoning: "medium",
    });
    expect(bots.resolveWorkerModel(BOT_ID, studioWithWorker)).toEqual({
      providerId: "codex",
      model: "gpt-5.4-mini",
      reasoning: "medium",
    });

    // Switching back to "inherit" clears custom worker columns and falls back to Studio default.
    const back = await bots.setWorkerModel({ botId: BOT_ID, mode: "inherit" });
    expect(back.bot?.workerMode).toBe("inherit");
    expect(back.bot?.workerModel).toBeNull();
    expect(bots.workerModel(BOT_ID)).toBeNull();
    expect(bots.resolveWorkerModel(BOT_ID, studioWithWorker)).toEqual({
      providerId: "llmgw",
      model: "qwen3-coder-30b",
      reasoning: "low",
    });
  });

  it("validates provider, external kind, auth, and catalog in setWorkerModel", async () => {
    const { bots, signedOut } = await setupBots();
    await expect(bots.setWorkerModel({ botId: BOT_ID, mode: "custom" })).rejects.toThrow(/Choose a provider and model/);
    await expect(bots.setWorkerModel({ botId: BOT_ID, mode: "custom", providerId: "nope", model: "m" })).rejects.toThrow(/isn't an agent provider/);
    await expect(bots.setWorkerModel({ botId: BOT_ID, mode: "custom", providerId: "grok", model: "grok-4" })).rejects.toThrow(/external agent/);
    signedOut.add("codex");
    await expect(bots.setWorkerModel({ botId: BOT_ID, mode: "custom", providerId: "codex", model: "gpt-5.4-mini" })).rejects.toThrow(/isn't signed in/);
    signedOut.delete("codex");
    await expect(bots.setWorkerModel({ botId: BOT_ID, mode: "custom", providerId: "codex", model: "retired-model" })).rejects.toThrow(/doesn't offer retired-model/);
  });

  it("blocks self-editing workerModel fields via USER_ONLY_FIELDS", () => {
    for (const field of ["workerModel", "workerProviderId", "workerReasoning", "workerMode"]) {
      expect(() => checkSelfEdit({ [field]: "custom" })).toThrow(/Only the user can change its worker model/);
    }
  });
});

describe("worker_spawn tool & offline cooldown", () => {
  function setupTool(initialSettings: WorkerSpawnSettings, options?: { cooldownMs?: number }) {
    let nowMs = 1_000_000;
    const settings: WorkerSpawnSettings = { ...initialSettings };
    const spawnCalls: Record<string, unknown>[] = [];
    let spawnBehavior: (args: Record<string, unknown>) => Promise<{ id: string }> = async () => ({
      id: `thr_w_${spawnCalls.length}`,
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "studio",
      sdk: {
        system: {
          config: async () => ({ primaryHostId: "host_primary" }),
        },
        threads: {
          get: async ({ threadId }: { threadId: string }) =>
            makeThreadResponse({
              id: threadId,
              projectId: "proj_app",
              providerId: "claude",
              environmentId: "env_parent",
            }),
          defaultExecutionOptions: async () => ({
            model: "claude-opus-4-6",
            reasoningLevel: "high",
            permissionMode: "accept-edits",
          }),
          spawn: vi.fn(async (args: Record<string, unknown>) => {
            spawnCalls.push(args);
            return spawnBehavior(args);
          }) as never,
        },
      } as never,
    });
    dispose.push(() => harness.lifecycle.dispose());

    const cooldown = new WorkerCooldown({ now: () => nowMs, cooldownMs: options?.cooldownMs });
    let resolvedWorker: { providerId: string; model: string; reasoning: "low" | "medium" | "high" | null } | null =
      initialSettings.workerProviderId && initialSettings.workerModel
        ? { providerId: initialSettings.workerProviderId, model: initialSettings.workerModel, reasoning: "low" }
        : null;

    registerWorkerSpawnTool({
      bb,
      bots: {
        resolveWorkerModel: () => resolvedWorker,
        defaultModel: () => ({ providerId: "claude", model: "claude-opus-4-6", reasoning: "high" }),
      },
      getSettings: () => settings,
      callerBotId: () => BOT_ID,
      cooldown,
    });

    return {
      harness,
      settings,
      spawnCalls,
      cooldown,
      advance: (ms: number) => { nowMs += ms; },
      setWorker: (next: typeof resolvedWorker) => { resolvedWorker = next; },
      setSpawnBehavior: (fn: typeof spawnBehavior) => { spawnBehavior = fn; },
    };
  }

  it("routes default worker tier to configured worker model and frontier tier to parent model", async () => {
    const x = setupTool({
      workerProviderId: "llmgw",
      workerModel: "qwen3-coder-30b",
      workerReasoning: "low",
      workerOfflineFallback: "frontier",
    });

    const outWorker = await x.harness.callAgentTool(
      "worker_spawn",
      { title: "Read tests", prompt: "Inspect vitest setup" },
      { threadId: "thr_parent" },
    );
    expect(outWorker).toContain("@thread:thr_w_1");
    expect(outWorker).toContain("llmgw/qwen3-coder-30b");
    expect(x.spawnCalls[0]).toMatchObject({
      projectId: "proj_app",
      title: "Read tests",
      parentThreadId: "thr_parent",
      parentNotifications: "auto",
      providerId: "llmgw",
      model: "qwen3-coder-30b",
      reasoningLevel: "low",
      environment: { type: "reuse", environmentId: "env_parent" },
    });

    const outFrontier = await x.harness.callAgentTool(
      "worker_spawn",
      { title: "Design API", prompt: "Review architecture", tier: "frontier", newEnvironment: "worktree", baseBranch: "main" },
      { threadId: "thr_parent" },
    );
    expect(outFrontier).toContain("claude/claude-opus-4-6");
    expect(outFrontier).toContain("tier: frontier");
    expect(x.spawnCalls[1]).toMatchObject({
      providerId: "claude",
      model: "claude-opus-4-6",
      reasoningLevel: "high",
      parentThreadId: "thr_parent",
      parentNotifications: "auto",
      environment: {
        type: "host",
        hostId: "host_primary",
        workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "main" } },
      },
    });
  });

  it("falls back to parent model when no worker model is configured", async () => {
    const x = setupTool({
      workerProviderId: "",
      workerModel: "",
      workerReasoning: "",
      workerOfflineFallback: "frontier",
    });

    const out = await x.harness.callAgentTool(
      "worker_spawn",
      { title: "Grep logs", prompt: "Find errors" },
      { threadId: "thr_parent" },
    );
    expect(out).toContain("claude/claude-opus-4-6");
    expect(out).toContain("no worker model configured");
    expect(x.spawnCalls[0]).toMatchObject({ providerId: "claude", model: "claude-opus-4-6" });
  });

  it("cools down after 2 consecutive worker failures and honors frontier vs fail fallback policy", async () => {
    const x = setupTool({
      workerProviderId: "llmgw",
      workerModel: "qwen3-coder-30b",
      workerReasoning: "low",
      workerOfflineFallback: "frontier",
    });

    x.setSpawnBehavior(async (args) => {
      if (args.providerId === "llmgw") throw new Error("ECONNREFUSED");
      return { id: `thr_fb_${x.spawnCalls.length}` };
    });

    // 1st failure: falls back to frontier, not cooled down yet.
    const r1 = await x.harness.callAgentTool("worker_spawn", { title: "Task 1", prompt: "Do 1" }, { threadId: "thr_parent" });
    expect(r1).toContain("fallback after worker model llmgw/qwen3-coder-30b failed: ECONNREFUSED");
    expect(x.cooldown.isCoolingDown("llmgw:qwen3-coder-30b")).toBe(false);
    expect(x.spawnCalls.length).toBe(2);

    // 2nd consecutive failure: triggers 60s cooldown and falls back to frontier.
    const r2 = await x.harness.callAgentTool("worker_spawn", { title: "Task 2", prompt: "Do 2" }, { threadId: "thr_parent" });
    expect(r2).toContain("endpoint marked offline for 60s");
    expect(x.cooldown.isCoolingDown("llmgw:qwen3-coder-30b")).toBe(true);
    expect(x.spawnCalls.length).toBe(4);

    // 3rd call while cooling down: skips llmgw entirely and spawns frontier directly.
    const r3 = await x.harness.callAgentTool("worker_spawn", { title: "Task 3", prompt: "Do 3" }, { threadId: "thr_parent" });
    expect(r3).toContain("fallback: worker model llmgw/qwen3-coder-30b is offline");
    expect(x.spawnCalls.length).toBe(5);
    expect(x.spawnCalls[4]).toMatchObject({ providerId: "claude", model: "claude-opus-4-6" });

    // With workerOfflineFallback === "fail", returns a clear error without spawning.
    x.settings.workerOfflineFallback = "fail";
    const r4 = await x.harness.callAgentTool("worker_spawn", { title: "Task 4", prompt: "Do 4" }, { threadId: "thr_parent" });
    expect(r4).toContain('workerOfflineFallback is set to "fail"');
    expect(x.spawnCalls.length).toBe(5);

    // After 60s cooldown expires and endpoint recovers, worker spawn succeeds again.
    x.advance(60_000);
    expect(x.cooldown.isCoolingDown("llmgw:qwen3-coder-30b")).toBe(false);
    x.setSpawnBehavior(async () => ({ id: "thr_ok" }));
    const r5 = await x.harness.callAgentTool("worker_spawn", { title: "Task 5", prompt: "Do 5" }, { threadId: "thr_parent" });
    expect(r5).toContain("Spawned @thread:thr_ok");
    expect(r5).toContain("llmgw/qwen3-coder-30b (tier: worker)");
  });

  it("does not trip offline cooldown or retry frontier on request validation errors", async () => {
    const x = setupTool({
      workerProviderId: "llmgw",
      workerModel: "qwen3-coder-30b",
      workerReasoning: "low",
      workerOfflineFallback: "frontier",
    });

    x.setSpawnBehavior(async () => {
      throw new Error("Personal folders are only supported for the personal project");
    });

    const r1 = await x.harness.callAgentTool(
      "worker_spawn",
      { title: "Bad env", prompt: "Audit", newEnvironment: "personal" },
      { threadId: "thr_parent" },
    );
    const r2 = await x.harness.callAgentTool(
      "worker_spawn",
      { title: "Bad env 2", prompt: "Audit", newEnvironment: "personal" },
      { threadId: "thr_parent" },
    );

    expect(r1).toBe("Could not spawn worker thread: Personal folders are only supported for the personal project");
    expect(r2).toBe("Could not spawn worker thread: Personal folders are only supported for the personal project");
    expect(x.spawnCalls.length).toBe(2); // never retried frontier
    expect(x.cooldown.isCoolingDown("llmgw:qwen3-coder-30b")).toBe(false);
  });

  it("rejects conflicting environment arguments before spawning and reports dynamic cooldown seconds", async () => {
    const x = setupTool(
      {
        workerProviderId: "llmgw",
        workerModel: "qwen3-coder-30b",
        workerReasoning: "low",
        workerOfflineFallback: "fail",
      },
      { cooldownMs: 15_000 },
    );

    const c1 = await x.harness.callAgentTool(
      "worker_spawn",
      { title: "Conflict 1", prompt: "Test", environmentId: "env_1", newEnvironment: "worktree" },
      { threadId: "thr_parent" },
    );
    const c2 = await x.harness.callAgentTool(
      "worker_spawn",
      { title: "Conflict 2", prompt: "Test", newEnvironment: "personal", baseBranch: "main" },
      { threadId: "thr_parent" },
    );
    expect(c1).toContain("pass either environmentId or newEnvironment");
    expect(c2).toContain('baseBranch cannot be used with newEnvironment "personal"');
    expect(x.spawnCalls.length).toBe(0);

    x.setSpawnBehavior(async () => {
      throw new Error("ECONNREFUSED");
    });
    await x.harness.callAgentTool("worker_spawn", { title: "Fail 1", prompt: "Test" }, { threadId: "thr_parent" });
    const f2 = await x.harness.callAgentTool("worker_spawn", { title: "Fail 2", prompt: "Test" }, { threadId: "thr_parent" });
    expect(f2).toContain("endpoint marked offline for 15s");
  });
});

describe("standing orchestrator worker_spawn instruction", () => {
  it("includes WORKER_SPAWN_POINTER only when workerSpawn is true", () => {
    const base = { bot: "", conversation: "", runner: "", pages: false, minis: false, appCards: false, endOfReply: null, routing: "" };
    expect(studioInstructions(base)).not.toContain(WORKER_SPAWN_POINTER);
    expect(studioInstructions({ ...base, workerSpawn: false })).not.toContain(WORKER_SPAWN_POINTER);
    const withWorker = studioInstructions({ ...base, workerSpawn: true });
    expect(withWorker).toContain(WORKER_SPAWN_POINTER);
    expect(WORKER_SPAWN_POINTER.split("\n")).toHaveLength(3);
  });
});
