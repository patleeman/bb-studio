import { describe, expect, it } from "vitest";
import { ASK_PROVIDERS, chooseAskModel, modelForTier, parseModelSetting, routeQuestion, type InstalledModels } from "./route";

const installed = (entries: Record<string, string[]>): InstalledModels => new Map(Object.entries(entries).map(([id, models]) => [id, new Set(models)]));

describe("Ask's model routing", () => {
  it("sends short facts to the fast tier and reasoning, code and long questions to the strong one", () => {
    expect(routeQuestion("Convert 18 oz to grams")).toBe("fast");
    expect(routeQuestion("Is the bakery on Rue Cler open Sundays?")).toBe("fast");
    expect(routeQuestion("How do I say thank you in Japanese?")).toBe("fast");
    expect(routeQuestion("Why does my sourdough collapse in the oven?")).toBe("strong");
    expect(routeQuestion("Compare the two rain jackets for travel")).toBe("strong");
    expect(routeQuestion("What does `const x = a ?? b;` do")).toBe("strong");
    expect(routeQuestion("x".repeat(281))).toBe("strong");
    expect(routeQuestion("")).toBe("fast");
  });

  it("reads a provider/model setting", () => {
    expect(parseModelSetting("antigravity/claude-sonnet-5-5")).toEqual({ providerId: "antigravity", model: "claude-sonnet-5-5", reasoningLevel: null });
    expect(parseModelSetting("codex/gpt-6.2-sol")?.model).toBe("gpt-6.2-sol");
    expect(parseModelSetting("")).toBeNull();
    expect(parseModelSetting("no-slash")).toBeNull();
    expect(parseModelSetting("trailing/")).toBeNull();
  });

  it("defaults each tier to the first installed preferred model across providers", () => {
    const models = installed({ "acp-antigravity": ["gemini-4-flash", "gemini-4-neon"], codex: ["gpt-6-luna", "gpt-6.2-sol"] });
    expect(modelForTier("fast", "", models)).toEqual({ providerId: "acp-antigravity", model: "gemini-4-flash", reasoningLevel: "low" });
    expect(modelForTier("strong", "", models)).toEqual({ providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "medium" });
    // Any enabled provider can run an Instant chat.
    expect(modelForTier("fast", null, installed({ antigravity: ["claude-sonnet-5-5"], "claude-code": ["claude-haiku-5-5"], pi: ["local-7b"] }))).toEqual({
      providerId: "antigravity",
      model: "claude-sonnet-5-5",
      reasoningLevel: null,
    });
    expect(ASK_PROVIDERS.size).toBeGreaterThan(1);
  });

  it("uses the setting when it names any installed provider/model, and falls back otherwise", () => {
    const models = installed({ antigravity: ["claude-sonnet-5-5", "gemini-4-hydrogen"], codex: ["gpt-6-luna", "gpt-6.2-sol"] });
    expect(modelForTier("fast", "codex/gpt-6.2-sol", models)?.model).toBe("gpt-6.2-sol");
    expect(modelForTier("fast", "codex/gpt-9", models)?.model).toBe("gpt-6.2-sol");
    expect(modelForTier("fast", "antigravity/gemini-4-hydrogen", models)).toMatchObject({ providerId: "antigravity", model: "gemini-4-hydrogen" });
  });

  it("falls back to any installed model when none of the preferences match, and null when empty", () => {
    expect(modelForTier("fast", "", installed({ pi: ["local-7b"], codex: ["gpt-7-nova"] }))).toEqual({ providerId: "pi", model: "local-7b", reasoningLevel: null });
    expect(modelForTier("fast", "", installed({ codex: ["gpt-6-luna"] }), (id) => id !== "codex")).toBeNull();
    expect(modelForTier("fast", "", installed({}))).toBeNull();
  });

  it("chooses per ask: the tier the question needs, across any installed provider", () => {
    const models = installed({ antigravity: ["claude-sonnet-5-5", "claude-opus-5-5"], codex: ["gpt-6-luna", "gpt-6.2-sol"] });
    const settings = {};
    expect(chooseAskModel({ text: "18 oz in grams", settings, installed: models })).toMatchObject({ tier: "fast", model: { model: "gpt-6.2-sol", reasoningLevel: "low" } });
    expect(chooseAskModel({ text: "Why is the sky blue?", settings, installed: models })).toMatchObject({ tier: "strong", model: { model: "gpt-6.2-sol", reasoningLevel: "medium" } });
    expect(chooseAskModel({ text: "Why is the sky blue?", settings: { strong: "codex/gpt-6-luna" }, installed: models })?.model.model).toBe("gpt-6-luna");
    expect(chooseAskModel({ text: "hi", settings, installed: installed({ antigravity: ["claude-sonnet-5-5"] }) })).toMatchObject({
      tier: "fast",
      model: { providerId: "antigravity", model: "claude-sonnet-5-5" },
    });
  });
});
