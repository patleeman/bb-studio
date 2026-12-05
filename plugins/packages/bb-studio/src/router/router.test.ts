import Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountsStatus, AccountView } from "../accounts/contract";
import { defaultProfiles } from "../ask/profiles";
import { AskService, type AskSdk } from "../ask/service";
import { AskStore } from "../ask/store";
import { MIGRATIONS } from "../migrations";
import { routerCli } from "./cli";
import { CooldownTracker } from "./cooldown";
import { ModelRouterService, type LiveProviderInfo } from "./service";
import { RouterStore } from "./store";

function createRouterDb(): Database.Database {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS.filter(Boolean)) db.exec(sql);
  return db;
}

function makeAccount(over: Partial<AccountView> & { id: string; provider: string }): AccountView {
  return {
    key: `local:${over.id}`,
    source: "local",
    name: over.provider,
    label: null,
    state: "ready",
    message: null,
    windows: [],
    models: [],
    pinned: [],
    signIn: null,
    ...over,
  };
}

function makeAccountsStatus(accounts: AccountView[], now = 1_700_000_000_000): AccountsStatus {
  return {
    checkedAt: now,
    sources: [{ source: "local", name: "This host", state: "on" }],
    accounts,
    warnings: [],
    dismissed: [],
  };
}

const FULL_PROVIDERS: LiveProviderInfo[] = [
  {
    id: "antigravity",
    displayName: "Google Antigravity",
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
    capabilities: { permissionModes: ["auto", "accept-edits"], supportsFork: false, vision: false, web: false, tools: true },
    models: [{ model: "deepseek-v4.1-flash", displayName: "DeepSeek v4.1 Flash" }],
  },
  {
    id: "ollama",
    displayName: "Ollama",
    available: true,
    capabilities: { permissionModes: ["auto", "accept-edits", "full"], supportsFork: false, vision: false, web: false, tools: true },
    models: [{ model: "qwen4-35b-a3b", displayName: "Local Qwen4 35B-A3B" }],
  },
];

describe("Capability & Usage Model Router", () => {
  let db: Database.Database;
  let now: number;

  beforeEach(() => {
    db = createRouterDb();
    now = 1_700_000_000_000;
  });

  function makeRouter(opts: {
    providers?: LiveProviderInfo[];
    accounts?: AccountView[];
    checkLocalReachable?: (providerId: string) => Promise<boolean>;
  } = {}) {
    const store = new RouterStore(db, () => now);
    const cooldowns = new CooldownTracker(() => now);
    const providers = opts.providers ?? FULL_PROVIDERS;
    const accounts = opts.accounts ?? [];
    const router = new ModelRouterService({
      store,
      cooldowns,
      providers: async () => providers,
      accounts: async () => makeAccountsStatus(accounts, now),
      checkLocalReachable: opts.checkLocalReachable,
      now: () => now,
    });
    return { router, store, cooldowns };
  }

  it("uses zero-config role defaults and resolves provider aliases (acp-antigravity, ollama)", async () => {
    const aliasedProviders: LiveProviderInfo[] = [
      {
        ...FULL_PROVIDERS[0]!,
        id: "acp-antigravity",
      },
      ...FULL_PROVIDERS.slice(1),
    ];
    const { router } = makeRouter({ providers: aliasedProviders });

    const primary = await router.resolve({ role: "primary", caller: "test" });
    expect(primary.ok).toBe(true);
    expect(primary.candidate).toMatchObject({ providerId: "acp-antigravity", model: "gemini-4-neon", family: "gemini" });

    const design = await router.resolve({ role: "design", caller: "test" });
    expect(design.candidate).toMatchObject({ providerId: "claude-code", model: "claude-opus-5-5", family: "claude" });

    const cheap = await router.resolve({ role: "cheap-fast", caller: "test" });
    expect(cheap.candidate).toMatchObject({ providerId: "deepseek", model: "deepseek-v4.1-flash", family: "deepseek" });

    const bulk = await router.resolve({ role: "bulk-tokens", caller: "test" });
    expect(bulk.candidate).toMatchObject({ providerId: "ollama", model: "qwen4-35b-a3b", family: "qwen" });
  });

  it("enforces the hard permission rule: permissionMode 'auto' never falls back to 'full'", async () => {
    const fullOnlyProviders: LiveProviderInfo[] = [
      {
        id: "antigravity",
        available: true,
        capabilities: { permissionModes: ["full"] },
        models: [{ model: "gemini-4-neon" }],
      },
      {
        id: "codex",
        available: true,
        capabilities: { permissionModes: ["full"] },
        models: [{ model: "gpt-6.2-astra" }],
      },
      {
        id: "claude-code",
        available: true,
        capabilities: { permissionModes: ["accept-edits", "full"] },
        models: [{ model: "claude-opus-5-5" }],
      },
    ];
    const { router } = makeRouter({ providers: fullOnlyProviders });

    const res = await router.resolve({
      role: "primary",
      caller: "ask",
      requires: { permissionMode: "auto" },
    });
    expect(res.ok).toBe(false);
    expect(res.candidate).toBeNull();
    expect(res.reason).toBe("no_eligible_candidate");
    expect(res.skipped.filter((s) => s.reason === "missing_permission_mode:auto")).toHaveLength(3);

    // When one candidate supports "auto", pick it instead of higher-priority "full"-only candidates.
    const mixedProviders: LiveProviderInfo[] = [
      {
        id: "antigravity",
        available: true,
        capabilities: { permissionModes: ["full"] },
        models: [{ model: "gemini-4-neon" }],
      },
      {
        id: "codex",
        available: true,
        capabilities: { permissionModes: ["auto", "full"] },
        models: [{ model: "gpt-6.2-astra" }],
      },
    ];
    const { router: mixed } = makeRouter({ providers: mixedProviders });
    const picked = await mixed.resolve({
      role: "primary",
      caller: "ask",
      requires: { permissionMode: "auto" },
    });
    expect(picked.ok).toBe(true);
    expect(picked.candidate).toMatchObject({ providerId: "codex", model: "gpt-6.2-astra" });
  });

  it("steers away from >= 80% window usage when another candidate has headroom, and falls back when exhausted/signed-out/unreachable", async () => {
    const { router } = makeRouter({
      accounts: [
        makeAccount({
          id: "antigravity",
          provider: "antigravity",
          state: "ready",
          windows: [{ id: "5h", label: "5h", percent: 85, resetAt: now + 3_600_000, rejected: false }],
        }),
        makeAccount({
          id: "codex",
          provider: "codex",
          state: "ready",
          windows: [{ id: "5h", label: "5h", percent: 25, resetAt: now + 3_600_000, rejected: false }],
        }),
        makeAccount({
          id: "claude-code",
          provider: "claude",
          state: "signed_out",
        }),
      ],
    });

    const steered = await router.resolve({ role: "primary", caller: "thread:auto" });
    expect(steered.ok).toBe(true);
    expect(steered.reason).toBe("headroom_steered");
    expect(steered.candidate).toMatchObject({ providerId: "codex", model: "gpt-6.2-astra", usagePercent: 25 });
    expect(steered.skipped).toContainEqual(expect.objectContaining({ providerId: "claude-code", reason: "signed_out" }));

    // If all remaining eligible candidates are >= 80% (but < 100%), pick by role priority.
    const { router: allHigh } = makeRouter({
      providers: FULL_PROVIDERS.slice(0, 2),
      accounts: [
        makeAccount({
          id: "antigravity",
          provider: "antigravity",
          state: "ready",
          windows: [{ id: "5h", label: "5h", percent: 84, resetAt: null, rejected: false }],
        }),
        makeAccount({
          id: "codex",
          provider: "codex",
          state: "ready",
          windows: [{ id: "5h", label: "5h", percent: 88, resetAt: null, rejected: false }],
        }),
      ],
    });
    const highFallback = await allHigh.resolve({ role: "primary", caller: "thread:auto" });
    expect(highFallback.ok).toBe(true);
    expect(highFallback.reason).toBe("high_usage_fallback");
    expect(highFallback.candidate).toMatchObject({ providerId: "antigravity", model: "gemini-4-neon" });

    // Exhausted (100% or rejected) is skipped completely.
    const { router: exhausted } = makeRouter({
      providers: FULL_PROVIDERS.slice(0, 2),
      accounts: [
        makeAccount({
          id: "antigravity",
          provider: "antigravity",
          state: "ready",
          windows: [{ id: "5h", label: "5h", percent: 100, resetAt: null, rejected: true }],
        }),
        makeAccount({
          id: "codex",
          provider: "codex",
          state: "ready",
          windows: [{ id: "5h", label: "5h", percent: 10, resetAt: null, rejected: false }],
        }),
      ],
    });
    const afterExhaust = await exhausted.resolve({ role: "primary", caller: "thread:auto" });
    expect(afterExhaust.ok).toBe(true);
    expect(afterExhaust.candidate).toMatchObject({ providerId: "codex", model: "gpt-6.2-astra" });
    expect(afterExhaust.skipped).toContainEqual(expect.objectContaining({ providerId: "antigravity", reason: "quota_exhausted" }));

    // Unreachable local provider is skipped in bulk-tokens.
    const { router: localDown } = makeRouter({
      checkLocalReachable: async () => false,
    });
    const bulk = await localDown.resolve({ role: "bulk-tokens", caller: "runner" });
    expect(bulk.ok).toBe(true);
    expect(bulk.candidate).toMatchObject({ providerId: "deepseek", model: "deepseek-v4.1-flash" });
    expect(bulk.skipped).toContainEqual(expect.objectContaining({ key: "local/qwen4-35b-a3b", reason: "unreachable" }));
  });

  it("applies exponential overload cooldowns and expires them cleanly", async () => {
    const { router, cooldowns } = makeRouter();
    const first = cooldowns.record("antigravity/gemini-4-neon", "429");
    expect(first.until - now).toBe(2 * 60_000);

    const res = await router.resolve({ role: "primary", caller: "test" });
    expect(res.candidate).toMatchObject({ providerId: "codex", model: "gpt-6.2-astra" });
    expect(res.skipped).toContainEqual(expect.objectContaining({ key: "antigravity/gemini-4-neon", reason: "cooldown" }));

    // Second strike escalates to 5 min.
    now += 60_000;
    const second = cooldowns.record("antigravity/gemini-4-neon", "429 again");
    expect(second.until - now).toBe(5 * 60_000);

    // After cooldown expires, Gemini 4 Neon is eligible again.
    now += 5 * 60_000 + 1;
    const recovered = await router.resolve({ role: "primary", caller: "test" });
    expect(recovered.candidate).toMatchObject({ providerId: "antigravity", model: "gemini-4-neon" });
  });

  it("supports excludeFamily for second-opinion cross-family reviews", async () => {
    const { router } = makeRouter();

    const reviewByNonGpt = await router.resolve({
      role: "second-opinion",
      caller: "review",
      excludeFamily: "gpt",
    });
    expect(reviewByNonGpt.ok).toBe(true);
    expect(reviewByNonGpt.reason).toBe("cross_family");
    expect(reviewByNonGpt.candidate).toMatchObject({ providerId: "claude-code", model: "claude-opus-5-5", family: "claude" });

    const reviewByNonClaude = await router.resolve({
      role: "second-opinion",
      caller: "review",
      excludeFamily: "claude",
    });
    expect(reviewByNonClaude.candidate).toMatchObject({ providerId: "codex", model: "gpt-6.2-astra", family: "gpt" });

    // If only the excluded family is installed, strictExcludeFamily returns null while default falls back.
    const { router: geminiOnly } = makeRouter({ providers: [FULL_PROVIDERS[0]!] });
    const strict = await geminiOnly.resolve({
      role: "second-opinion",
      excludeFamily: "gemini",
      strictExcludeFamily: true,
    });
    expect(strict.ok).toBe(false);
    const soft = await geminiOnly.resolve({
      role: "second-opinion",
      excludeFamily: "gemini",
    });
    expect(soft.ok).toBe(true);
    expect(soft.reason).toBe("same_family_fallback");
    expect(soft.candidate).toMatchObject({ family: "gemini" });
  });

  it("persists role order, provider/model enable toggles, and bounded routing log", async () => {
    const { router } = makeRouter();

    // Custom role order persists across service instances sharing the same SQLite DB.
    router.setRoleOrder("primary", [
      "claude-code/claude-opus-5-5",
      "codex/gpt-6.2-astra",
      "antigravity/gemini-4-neon",
    ]);
    router.setProviderEnabled("claude-code", false);

    const { router: reloaded } = makeRouter();
    const res = await reloaded.resolve({ role: "primary", caller: "bot:main" });
    expect(res.ok).toBe(true);
    expect(res.candidate).toMatchObject({ providerId: "codex", model: "gpt-6.2-astra" });
    expect(res.skipped).toContainEqual(expect.objectContaining({ providerId: "claude-code", reason: "disabled" }));

    // Re-enable provider -> now custom #1 (Claude Opus 5.5) wins.
    reloaded.setProviderEnabled("claude-code", true);
    const res2 = await reloaded.resolve({ role: "primary", caller: "bot:main" });
    expect(res2.candidate).toMatchObject({ providerId: "claude-code", model: "claude-opus-5-5" });

    // Reset role order with empty array -> back to built-in default (Gemini 4 Neon).
    reloaded.setRoleOrder("primary", []);
    const res3 = await reloaded.resolve({ role: "primary", caller: "bot:main" });
    expect(res3.candidate).toMatchObject({ providerId: "antigravity", model: "gemini-4-neon" });

    // Routing log recorded all 3 non-dryRun resolutions.
    const { entries } = reloaded.log({ limit: 10 });
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({ caller: "bot:main", role: "primary", model: "gemini-4-neon" });
  });

  it("CLI supports status and resolve with flags and --json", async () => {
    const { router } = makeRouter();

    const statusOut = await routerCli(["status"], router);
    expect(statusOut.exitCode).toBe(0);
    expect(statusOut.stdout).toContain("primary");
    expect(statusOut.stdout).toContain("Gemini 4 Neon");

    const resolveOut = await routerCli(
      ["resolve", "--role", "second-opinion", "--exclude-family", "gpt", "--require-auto", "--json"],
      router,
    );
    expect(resolveOut.exitCode).toBe(0);
    const parsed = JSON.parse(resolveOut.stdout!);
    expect(parsed).toMatchObject({
      ok: true,
      role: "second-opinion",
      candidate: { providerId: "claude-code", model: "claude-opus-5-5", family: "claude" },
    });

    const badRole = await routerCli(["resolve", "--role", "bogus"], router);
    expect(badRole.exitCode).toBe(1);
    expect(badRole.stderr).toContain("Unknown role");
  });

  it("routes Ask Instant chats through ModelRouterService with permissionMode 'auto'", async () => {
    const { router } = makeRouter({
      providers: FULL_PROVIDERS,
    });
    const spawn = vi.fn(async (args: Record<string, unknown>) => ({
      id: "thr_ask_1",
      projectId: "proj_personal",
      providerId: args.providerId,
      model: args.model,
    }));
    const sdk: AskSdk = {
      threads: {
        spawn,
        send: vi.fn(async () => ({})),
        get: vi.fn(async () => ({ id: "thr_ask_1", providerId: "codex", status: "idle" })),
        update: vi.fn(async () => ({})),
        archive: vi.fn(async () => ({})),
        interactions: { list: vi.fn(async () => []) },
        timeline: vi.fn(async () => ({ rows: [] })),
        events: { list: vi.fn(async () => ({ events: [] })) },
      },
      providers: {
        list: vi.fn(async () =>
          FULL_PROVIDERS.map((p) => ({
            id: p.id,
            available: p.available,
            capabilities: p.capabilities,
            reasoningLevels: [{ id: "low" }, { id: "max" }],
          })),
        ),
        models: vi.fn(async ({ providerId }: { providerId: string }) => ({
          models: FULL_PROVIDERS.find((p) => p.id === providerId)?.models ?? [],
        })),
      },
      system: { config: vi.fn(async () => ({ primaryHostId: "host_1" })) },
    };

    const askService = new AskService({
      sdk,
      store: new AskStore(db),
      profiles: async () => defaultProfiles(),
      bots: () => [{ id: "bot_1", name: "Bot" }],
      botModel: () => null,
      botProject: async () => "proj_personal",
      startBotConversation: vi.fn(async () => "thr_work_1"),
      adopt: vi.fn(async () => {}),
      changed: () => {},
      router,
    });

    const started = await askService.start({ text: "What is 18 oz in grams?", origin: "new" });
    expect(started.threadId).toBe("thr_ask_1");
    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "codex",
        model: "gpt-6.2-astra",
        permissionMode: "auto",
      }),
    );

    // If Codex only supports "full" (no "auto"), Ask must refuse rather than fall back to "full".
    const { router: fullOnlyCodex } = makeRouter({
      providers: FULL_PROVIDERS.map((p) =>
        p.id === "codex" ? { ...p, capabilities: { ...p.capabilities, permissionModes: ["full"] } } : p,
      ),
    });
    const askRefused = new AskService({
      sdk,
      store: new AskStore(db),
      profiles: async () => defaultProfiles(),
      bots: () => [{ id: "bot_1", name: "Bot" }],
      botModel: () => null,
      botProject: async () => "proj_personal",
      startBotConversation: vi.fn(async () => "thr_work_1"),
      adopt: vi.fn(async () => {}),
      changed: () => {},
      router: fullOnlyCodex,
    });
    await expect(askRefused.start({ text: "What is 18 oz in grams?", origin: "new" })).rejects.toThrow(/Codex/i);
  });
});
