import { highlight } from "sugar-high";
import { describe, expect, it, vi } from "vitest";
import { highlightMarkdownCode } from "./markdown-code-highlight.js";

vi.mock("sugar-high", async (importOriginal) => {
  const actual = await importOriginal<typeof import("sugar-high")>();
  return { ...actual, highlight: vi.fn(actual.highlight) };
});

describe("highlightMarkdownCode skipCache (streaming)", () => {
  it("does not insert streaming prefixes into the global cache or evict settled entries", () => {
    const settled = "const settledBlock = 'keep-me-cached';";
    highlightMarkdownCode({ code: settled, language: "ts" });
    vi.mocked(highlight).mockClear();

    for (let i = 0; i < 1_100; i += 1) {
      highlightMarkdownCode({
        code: `const streamingPrefix = ${i};`,
        language: "ts",
        skipCache: true,
      });
    }

    expect(highlight).toHaveBeenCalledTimes(1_100);
    vi.mocked(highlight).mockClear();

    // Settled entry must still be cached despite >1024 streaming prefix highlights.
    highlightMarkdownCode({ code: settled, language: "ts" });
    expect(highlight).not.toHaveBeenCalled();

    // Streaming prefixes were not cached; calling with skipCache: false highlights & caches once.
    const finalBlock = "const streamingPrefix = 1099;";
    highlightMarkdownCode({ code: finalBlock, language: "ts" });
    expect(highlight).toHaveBeenCalledTimes(1);
    highlightMarkdownCode({ code: finalBlock, language: "ts" });
    expect(highlight).toHaveBeenCalledTimes(1);
  });
});
