import { describe, expect, it } from "vitest";
import { codeLanguageId, createHighlighter } from "./code";

describe("Shiki lazy highlighter", () => {
  it("returns a shared singleton with themes loaded and zero grammars eagerly compiled", async () => {
    const first = createHighlighter();
    const second = createHighlighter();
    expect(first).toBe(second);

    const highlighter = await first;
    expect(highlighter.getLoadedThemes()).toEqual(expect.arrayContaining(["github-light", "github-dark"]));
    expect(highlighter.getLoadedLanguages()).toEqual([]);
  });

  it("loads individual languages lazily on demand and rejects unsupported languages", async () => {
    const highlighter = await createHighlighter();
    await highlighter.loadLanguage("typescript" as never);
    expect(highlighter.getLoadedLanguages()).toContain("typescript");
    expect(highlighter.getLoadedLanguages()).toContain("ts");
    expect(highlighter.getLoadedLanguages()).not.toContain("python");

    await highlighter.loadLanguage("bash" as never);
    expect(highlighter.getLoadedLanguages()).toContain("bash");

    await expect(highlighter.loadLanguage("ruby" as never)).rejects.toThrow(/Unsupported code language/);
  });

  it("maps fence aliases to canonical language ids", () => {
    expect(codeLanguageId("ts")).toBe("typescript");
    expect(codeLanguageId("bash")).toBe("shellscript");
    expect(codeLanguageId("docker")).toBe("dockerfile");
    expect(codeLanguageId("unknown")).toBe("text");
  });
});
