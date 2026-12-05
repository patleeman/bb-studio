// The "BB Studio" style is Studio's theme code as design CSS, saved at every
// start so it never drifts from the app.
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { BB_DEFAULT } from "../../theme/builtin/classic";
import { resolveLook } from "../../theme/look";
import { CARD_GAP, CARD_RADIUS, lookTokens } from "../../theme/tokens";
import { designHost } from "../test/host";
import { DesignStore, MIGRATIONS } from "./store";
import { STUDIO_STYLE_NAME, studioStyle, syncStudioStyle } from "./studio-style";

describe("the BB Studio style", () => {
  it("carries every token the theme code gives the default look, dark and light, and Studio's card spacing", () => {
    const { css, notes } = studioStyle();
    for (const mode of ["dark", "light"] as const) {
      for (const [name, value] of Object.entries(lookTokens(resolveLook(BB_DEFAULT, BB_DEFAULT.defaults, mode)))) expect(css).toContain(`  ${name}: ${value};`);
    }
    expect(css).toContain(`--studio-card-gap: ${CARD_GAP}px;`);
    expect(css).toContain(`--studio-card-radius: ${CARD_RADIUS}px;`);
    expect(css).toContain('[data-theme="light"] {');
    expect(notes).toContain(BB_DEFAULT.variants.dark!.canvas);
    expect(notes).toContain(BB_DEFAULT.variants.light!.accent);
  });

  it("is saved once, kept while it matches the theme code, and put back when it doesn't", () => {
    const db = new Database(":memory:");
    for (const statement of MIGRATIONS) db.exec(statement);
    let clock = 100;
    const store = new DesignStore(db, () => clock++);
    const first = syncStudioStyle(store);
    expect(syncStudioStyle(store)).toEqual(first);
    db.prepare("UPDATE design_styles SET css = 'body { color: red }' WHERE id = ?").run(first.id);
    const again = syncStudioStyle(store);
    expect(again.id).toBe(first.id);
    expect(again.css).toBe(studioStyle().css);
    expect(again.updated_at).toBeGreaterThan(first.updated_at);
    expect(store.styles().filter((style) => style.name === STUDIO_STYLE_NAME)).toHaveLength(1);
  });

  it("is there for the agent as soon as Studio starts", async () => {
    const { harness } = designHost();
    try {
      const listed = await harness.behavior.callAgentTool("design_styles", {}) as string;
      expect(listed).toContain(`- ${STUDIO_STYLE_NAME} (id dst_`);
    } finally { await harness.lifecycle.dispose(); }
  });
});
