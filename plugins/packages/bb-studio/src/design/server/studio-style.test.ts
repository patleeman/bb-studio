// The "BB Studio" style is Studio's theme code as design CSS, saved at every
// start so it never drifts from the app.
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { BB_DEFAULT } from "../../theme/builtin/classic";
import { resolveLook } from "../../theme/look";
import { CARD_GAP, CARD_RADIUS, lookTokens } from "../../theme/tokens";
import { designHost } from "../test/host";
import { DesignStore, GENERATED_STYLE_ID, MIGRATIONS } from "./store";
import { STUDIO_STYLE_FALLBACK_NAME, STUDIO_STYLE_NAME, studioStyle, syncStudioStyle } from "./studio-style";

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

  it("leaves a user's own style named \"BB Studio\" alone and takes another name", () => {
    const db = new Database(":memory:");
    for (const statement of MIGRATIONS) db.exec(statement);
    const store = new DesignStore(db);
    const mine = store.saveStyle({ name: "bb studio", notes: "Mine", css: "body { color: teal }" });
    const generated = syncStudioStyle(store);
    expect(generated).toMatchObject({ id: GENERATED_STYLE_ID, name: STUDIO_STYLE_FALLBACK_NAME, css: studioStyle().css });
    expect(store.style(mine.id)).toMatchObject({ name: "bb studio", notes: "Mine", css: "body { color: teal }" });
    expect(syncStudioStyle(store)).toEqual(generated);
    // With the user's style gone, the generated one takes the name back, under the same id.
    store.deleteStyle(mine.id);
    expect(syncStudioStyle(store)).toMatchObject({ id: GENERATED_STYLE_ID, name: STUDIO_STYLE_NAME });
    // A user save under that name makes the user's own style, never the generated one.
    const saved = store.saveStyle({ name: "BB Studio", notes: "Again", css: "p {}" });
    expect(saved.id).not.toBe(GENERATED_STYLE_ID);
    expect(store.style(GENERATED_STYLE_ID)!.css).toBe(studioStyle().css);
  });

  it("is there for the agent as soon as Studio starts, and the agent can't overwrite it", async () => {
    const { harness } = designHost();
    try {
      const listed = await harness.behavior.callAgentTool("design_styles", {}) as string;
      expect(listed).toContain(`- ${STUDIO_STYLE_NAME} (id ${GENERATED_STYLE_ID})`);
      const refused = await harness.behavior.callAgentTool("design_save_style", { name: "bb studio", notes: "x", css: "p {}" }) as { isError: boolean; content: Array<{ text: string }> };
      expect(refused.isError).toBe(true);
      expect(refused.content[0]!.text).toContain("Save under another name");
    } finally { await harness.lifecycle.dispose(); }
  });
});
