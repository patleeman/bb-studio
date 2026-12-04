import { describe, expect, it } from "vitest";
import { chooseAskModel, modelForTier, parseModelSetting, routeQuestion, type InstalledModels } from "./route";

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

  it("defaults each tier to the first installed preference: Codex's GPT-6-Luna, low for fast and max for strong", () => {
    const models = installed({ antigravity: ["claude-sonnet-5-5", "claude-opus-5-5", "gemini-4-hydrogen"], codex: ["gpt-6-luna", "gpt-6.2-sol"] });
    expect(modelForTier("fast", "", models)).toEqual({ providerId: "codex", model: "gpt-6-luna", reasoningLevel: "low" });
    expect(modelForTier("strong", "", models)).toEqual({ providerId: "codex", model: "gpt-6-luna", reasoningLevel: "max" });
    // Without Codex: Antigravity's.
    const antigravity = installed({ antigravity: ["claude-sonnet-5-5", "claude-opus-5-5", "gemini-4-hydrogen"] });
    expect(modelForTier("fast", null, antigravity)).toMatchObject({ providerId: "antigravity", model: "claude-sonnet-5-5" });
    expect(modelForTier("strong", null, antigravity)).toMatchObject({ providerId: "antigravity", model: "claude-opus-5-5" });
  });

  it("uses the setting when it names an installed model, and ignores it otherwise", () => {
    const models = installed({ antigravity: ["claude-sonnet-5-5", "gemini-4-hydrogen"] });
    expect(modelForTier("fast", "antigravity/gemini-4-hydrogen", models)?.model).toBe("gemini-4-hydrogen");
    expect(modelForTier("fast", "codex/gpt-6-luna", models)?.model).toBe("claude-sonnet-5-5");
  });

  it("falls back to any installed model, and to none without a provider", () => {
    expect(modelForTier("fast", "", installed({ pi: ["local-7b"] }))).toEqual({ providerId: "pi", model: "local-7b", reasoningLevel: null });
    expect(modelForTier("fast", "", installed({}))).toBeNull();
  });

  it("chooses per ask: a pick, else the picked tier, else the question's", () => {
    const models = installed({ antigravity: ["claude-sonnet-5-5", "claude-opus-5-5"] });
    const settings = {};
    expect(chooseAskModel({ text: "18 oz in grams", settings, installed: models })).toMatchObject({ tier: "fast", model: { model: "claude-sonnet-5-5" } });
    expect(chooseAskModel({ text: "Why is the sky blue?", settings, installed: models })).toMatchObject({ tier: "strong", model: { model: "claude-opus-5-5" } });
    expect(chooseAskModel({ text: "18 oz in grams", tier: "strong", settings, installed: models })?.model.model).toBe("claude-opus-5-5");
    expect(chooseAskModel({ text: "18 oz in grams", pick: { providerId: "antigravity", model: "claude-opus-5-5" }, settings, installed: models })?.model.model).toBe("claude-opus-5-5");
    // A pick that isn't installed falls back to the tier's model.
    expect(chooseAskModel({ text: "18 oz in grams", pick: { providerId: "codex", model: "gpt-6-luna" }, settings, installed: models })?.model.model).toBe("claude-sonnet-5-5");
    expect(chooseAskModel({ text: "hi", settings, installed: installed({}) })).toBeNull();
  });
});
