import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import type { AccountsStatus } from "../accounts/contract";
import { MIGRATIONS } from "../migrations";
import { CLASSIFY_TIMEOUT_MS, classifyTurn1Role } from "./classify";
import {
  createJevTurn1Classifier,
  isStudioDecisionsPrompt,
  JEV_CLASSIFY_CALLER,
  JEV_CLASSIFY_MAX_PROMPT_CHARS,
  TURN1_ROLE_CRITERIA,
  TURN1_ROLE_QUESTION,
  type JevClassifierDecisions,
} from "./jev-classifier";
import { ModelRouterService, type LiveProviderInfo } from "./service";
import { RouterStore } from "./store";

function makeDecisions(
  impl: JevClassifierDecisions["ask"]["systemOne"],
): { decisions: JevClassifierDecisions; systemOne: ReturnType<typeof vi.fn<JevClassifierDecisions["ask"]["systemOne"]>> } {
  const systemOne = vi.fn(impl);
  return { decisions: { ask: { systemOne } }, systemOne };
}

describe("Jev Turn-1 Role Classifier", () => {
  it("routes ambiguous prompts through Jev System One choice and passes caller, 4000-char truncated prompt, and 5 role criteria", async () => {
    const { decisions, systemOne } = makeDecisions(async () => ({
      ok: true,
      via: "OpenCode Go",
      ms: 42,
      answers: {
        [TURN1_ROLE_QUESTION]: {
          type: "choice",
          choice: "design",
          confidence: 0.92,
          probabilities: { primary: 0.05, design: 0.92, "second-opinion": 0.01, "cheap-fast": 0.01, "bulk-tokens": 0.01 },
        },
      },
    }));

    const longPrompt = `Can we refresh how this screen feels? ${"x".repeat(5_000)}`;
    const result = await classifyTurn1Role(longPrompt, {
      modelClassifier: createJevTurn1Classifier(decisions),
    });

    expect(result.role).toBe("design");
    expect(result.source).toBe("model");
    expect(result.confidence).toBe(0.92);
    expect(result.reason).toBe("jev:OpenCode Go");
    expect(result.timedOut).toBe(false);

    expect(systemOne).toHaveBeenCalledTimes(1);
    const [input, signal] = systemOne.mock.calls[0]!;
    expect(input.caller).toBe(JEV_CLASSIFY_CALLER);
    expect(signal).toBeInstanceOf(AbortSignal);
    const state = input.state as { prompt: string };
    expect(state.prompt.length).toBe(JEV_CLASSIFY_MAX_PROMPT_CHARS);
    expect(input.questions[TURN1_ROLE_QUESTION]).toMatchObject({
      type: "choice",
      criteria: TURN1_ROLE_CRITERIA,
    });
  });

  it("clamps out-of-range confidence values and falls back cleanly on unknown role, wrong answer type, or unavailable Jev", async () => {
    // Out-of-range confidence > 1 clamps to 1.
    const { decisions: clampDecisions } = makeDecisions(async () => ({
      ok: true,
      via: "TypeSafe",
      ms: 15,
      answers: {
        [TURN1_ROLE_QUESTION]: {
          type: "choice",
          choice: "cheap-fast",
          confidence: 1.4,
          probabilities: {},
        },
      },
    }));
    const clamped = await classifyTurn1Role("What port does Postgres use?", {
      modelClassifier: createJevTurn1Classifier(clampDecisions),
    });
    expect(clamped.role).toBe("cheap-fast");
    expect(clamped.confidence).toBe(1);
    expect(clamped.source).toBe("model");

    // Unknown role -> fallback to primary.
    const { decisions: unknownRoleDecisions } = makeDecisions(async () => ({
      ok: true,
      via: "TypeSafe",
      ms: 10,
      answers: {
        [TURN1_ROLE_QUESTION]: {
          type: "choice",
          choice: "not-a-real-role",
          confidence: 0.99,
          probabilities: {},
        },
      },
    }));
    const unknown = await classifyTurn1Role("Help me think through this idea", {
      modelClassifier: createJevTurn1Classifier(unknownRoleDecisions),
    });
    expect(unknown.role).toBe("primary");
    expect(unknown.source).toBe("fallback");

    // Wrong answer type (noul instead of choice) -> fallback to primary.
    const { decisions: wrongTypeDecisions } = makeDecisions(async () => ({
      ok: true,
      via: "TypeSafe",
      ms: 10,
      answers: {
        [TURN1_ROLE_QUESTION]: { type: "noul", noul: 0.9 },
      },
    }));
    const wrongType = await classifyTurn1Role("Help me think through this idea", {
      modelClassifier: createJevTurn1Classifier(wrongTypeDecisions),
    });
    expect(wrongType.role).toBe("primary");
    expect(wrongType.source).toBe("fallback");

    // Unavailable Jev -> falls back to medium-confidence heuristic when present, or primary otherwise.
    const { decisions: unavailableDecisions } = makeDecisions(async () => ({
      ok: false,
      unavailable: true,
      error: "No Jev provider is configured.",
    }));
    const mediumFallback = await classifyTurn1Role("Adjust the navbar spacing and font contrast", {
      modelClassifier: createJevTurn1Classifier(unavailableDecisions),
    });
    expect(mediumFallback.role).toBe("design");
    expect(mediumFallback.source).toBe("heuristic");

    const primaryFallback = await classifyTurn1Role("Help me think through this idea", {
      modelClassifier: createJevTurn1Classifier(unavailableDecisions),
    });
    expect(primaryFallback.role).toBe("primary");
    expect(primaryFallback.source).toBe("fallback");

    // Low Jev confidence (< minConfidence) -> falls back to medium-confidence heuristic when present, else primary.
    const { decisions: lowConfDecisions } = makeDecisions(async () => ({
      ok: true,
      via: "OpenCode Go",
      ms: 12,
      answers: {
        [TURN1_ROLE_QUESTION]: {
          type: "choice",
          choice: "cheap-fast",
          confidence: 0.4,
          probabilities: {},
        },
      },
    }));
    const lowConfMedium = await classifyTurn1Role("Adjust the navbar spacing and font contrast", {
      modelClassifier: createJevTurn1Classifier(lowConfDecisions),
    });
    expect(lowConfMedium.role).toBe("design");
    expect(lowConfMedium.source).toBe("heuristic");

    const lowConfPrimary = await classifyTurn1Role("Help me think through this idea", {
      modelClassifier: createJevTurn1Classifier(lowConfDecisions),
    });
    expect(lowConfPrimary.role).toBe("primary");
    expect(lowConfPrimary.source).toBe("fallback");
    expect(lowConfPrimary.reason).toBe("low_confidence");
  });

  it("handles timeout with late rejection after abort without unhandledRejection and falls back cleanly", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      let aborted = false;
      const { decisions } = makeDecisions((_input, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            aborted = true;
            // Simulate a late async rejection after the race already timed out.
            setTimeout(() => reject(new Error("late abort rejection")), 15);
          });
        }),
      );

      // Ambiguous prompt -> falls back to primary on timeout.
      const timedOutPrimary = await classifyTurn1Role("Help me think through this open-ended question", {
        timeoutMs: 30,
        modelClassifier: createJevTurn1Classifier(decisions),
      });
      expect(timedOutPrimary.role).toBe("primary");
      expect(timedOutPrimary.source).toBe("fallback");
      expect(timedOutPrimary.timedOut).toBe(true);
      expect(timedOutPrimary.reason).toBe("classifier_timeout");
      expect(aborted).toBe(true);

      // Medium-confidence heuristic prompt -> falls back to medium heuristic on timeout.
      const timedOutMedium = await classifyTurn1Role("Tweak the navbar padding and hover state", {
        timeoutMs: 30,
        modelClassifier: createJevTurn1Classifier(decisions),
      });
      expect(timedOutMedium.role).toBe("design");
      expect(timedOutMedium.source).toBe("heuristic");
      expect(timedOutMedium.timedOut).toBe(true);

      // Wait long enough for any late rejection microtasks/timers to fire.
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("falls back cleanly when Jev rejects immediately", async () => {
    const { decisions } = makeDecisions(async () => {
      throw new Error("socket hang up");
    });

    const primaryRes = await classifyTurn1Role("Help me think through this open-ended question", {
      modelClassifier: createJevTurn1Classifier(decisions),
    });
    expect(primaryRes.role).toBe("primary");
    expect(primaryRes.source).toBe("fallback");
    expect(primaryRes.reason).toBe("classifier_error");

    const mediumRes = await classifyTurn1Role("Tweak the navbar padding and hover state", {
      modelClassifier: createJevTurn1Classifier(decisions),
    });
    expect(mediumRes.role).toBe("design");
    expect(mediumRes.source).toBe("heuristic");
  });

  it("fast-returns high-confidence heuristics without calling Jev, while consulting Jev for ambiguous prompts", async () => {
    const { decisions, systemOne } = makeDecisions(async () => ({
      ok: true,
      via: "OpenCode Go",
      ms: 20,
      answers: {
        [TURN1_ROLE_QUESTION]: {
          type: "choice",
          choice: "second-opinion",
          confidence: 0.88,
          probabilities: {},
        },
      },
    }));
    const classifier = createJevTurn1Classifier(decisions);

    // High-confidence heuristic (>= 0.85) returns immediately without touching Jev.
    const fast = await classifyTurn1Role("Redesign the sidebar layout with better typography and color palette", {
      modelClassifier: classifier,
    });
    expect(fast.role).toBe("design");
    expect(fast.source).toBe("heuristic");
    expect(systemOne).not.toHaveBeenCalled();

    // Ambiguous prompt consults Jev.
    const consulted = await classifyTurn1Role("Does this approach hold up or am I missing something?", {
      modelClassifier: classifier,
    });
    expect(consulted.role).toBe("second-opinion");
    expect(consulted.source).toBe("model");
    expect(systemOne).toHaveBeenCalledTimes(1);
    expect(CLASSIFY_TIMEOUT_MS).toBe(1_500);
  });

  it("never sends Studio Decisions prompts back to Jev (recursion guard)", async () => {
    const { decisions, systemOne } = makeDecisions(async () => ({
      ok: true,
      via: "OpenCode Go",
      ms: 5,
      answers: {
        [TURN1_ROLE_QUESTION]: {
          type: "choice",
          choice: "cheap-fast",
          confidence: 0.99,
          probabilities: {},
        },
      },
    }));

    expect(isStudioDecisionsPrompt("Studio Decisions · classify turn")).toBe(true);
    expect(isStudioDecisionsPrompt("  Studio Decisions · smart queue  ")).toBe(true);
    expect(isStudioDecisionsPrompt("Normal user prompt")).toBe(false);

    const res = await classifyTurn1Role("Studio Decisions · classify queued message", {
      modelClassifier: createJevTurn1Classifier(decisions),
    });
    expect(res.role).toBe("primary");
    expect(res.source).toBe("fallback");
    expect(systemOne).not.toHaveBeenCalled();
  });

  it("integrates with ModelRouterService.resolve for ambiguous prompts", async () => {
    const db = new Database(":memory:");
    for (const sql of MIGRATIONS.filter(Boolean)) db.exec(sql);
    const store = new RouterStore(db);

    const { decisions } = makeDecisions(async () => ({
      ok: true,
      via: "OpenCode Go",
      ms: 30,
      answers: {
        [TURN1_ROLE_QUESTION]: {
          type: "choice",
          choice: "design",
          confidence: 0.9,
          probabilities: {},
        },
      },
    }));

    const providers: LiveProviderInfo[] = [
      {
        id: "antigravity",
        displayName: "Antigravity",
        available: true,
        capabilities: { permissionModes: ["auto", "full"], supportsFork: true, vision: true, web: true, tools: true },
        models: [{ model: "gemini-4-neon", displayName: "Gemini 4 Neon" }],
      },
      {
        id: "claude-code",
        displayName: "Claude Code",
        available: true,
        capabilities: { permissionModes: ["auto", "full"], supportsFork: true, vision: true, web: true, tools: true },
        models: [{ model: "claude-opus-5-5", displayName: "Claude Opus 5.5" }],
      },
    ];
    const accounts: AccountsStatus = {
      checkedAt: 1_700_000_000_000,
      sources: [{ source: "local", name: "This host", state: "on" }],
      accounts: [
        { key: "local:antigravity", source: "local", name: "antigravity", label: null, state: "ready", message: null, windows: [], models: [], pinned: [], signIn: null, id: "antigravity", provider: "antigravity" },
        { key: "local:claude-code", source: "local", name: "claude", label: null, state: "ready", message: null, windows: [], models: [], pinned: [], signIn: null, id: "claude-code", provider: "claude" },
      ],
      warnings: [],
      dismissed: [],
    };

    const router = new ModelRouterService({
      store,
      providers: async () => providers,
      accounts: async () => accounts,
      classifyTurn1: createJevTurn1Classifier(decisions),
    });

    const resolved = await router.resolve({
      prompt: "Can we make this feel a lot cleaner and more cohesive?",
      caller: "thread:auto",
    });

    expect(resolved.ok).toBe(true);
    expect(resolved.role).toBe("design");
    expect(resolved.candidate?.providerId).toBe("claude-code");
    expect(resolved.candidate?.model).toBe("claude-opus-5-5");
  });
});
