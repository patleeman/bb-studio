import { describe, expect, it } from "vitest";
import { isSingleThreadBot, isSingleThreadProvider } from "./single-thread";

describe("single-thread bot helpers", () => {
  it("recognizes chatgpt-dot as a single-thread provider", () => {
    expect(isSingleThreadProvider("chatgpt-dot")).toBe(true);
    expect(isSingleThreadProvider("claude-code")).toBe(false);
    expect(isSingleThreadProvider("codex")).toBe(false);
    expect(isSingleThreadProvider("antigravity")).toBe(false);
    expect(isSingleThreadProvider("pi")).toBe(false);
    expect(isSingleThreadProvider(null)).toBe(false);
    expect(isSingleThreadProvider(undefined)).toBe(false);
  });

  it("detects single-thread bots from providerId, defaultModel.providerId, or singleThread flag", () => {
    expect(isSingleThreadBot({ providerId: "chatgpt-dot" })).toBe(true);
    expect(isSingleThreadBot({ providerId: null, defaultModel: { providerId: "chatgpt-dot" } })).toBe(true);
    expect(isSingleThreadBot({ singleThread: true })).toBe(true);
    expect(isSingleThreadBot({ providerId: "claude-code", defaultModel: { providerId: "claude-code" } })).toBe(false);
    expect(isSingleThreadBot({ providerId: null, defaultModel: null })).toBe(false);
    expect(isSingleThreadBot(null)).toBe(false);
    expect(isSingleThreadBot(undefined)).toBe(false);
  });
});
