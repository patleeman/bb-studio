// The "BB Studio" saved style: Studio's own look as design CSS, so a design
// of a Studio screen starts from the tokens Studio really uses. Generated
// from the theme code (src/theme: the default theme, its resolved look and
// lookTokens, the card gap and radius) every time the plugin starts, so it
// never drifts from the app.
import { BB_DEFAULT } from "../../theme/builtin/classic";
import { resolveLook } from "../../theme/look";
import { CARD_GAP, CARD_RADIUS, lookTokens, type ThemeTokens } from "../../theme/tokens";
import type { Mode } from "../../theme/schema";
import { GENERATED_STYLE_ID, type DesignStore, type StyleRow } from "./store";

export const STUDIO_STYLE_NAME = "BB Studio";

const look = (mode: Mode) => resolveLook(BB_DEFAULT, BB_DEFAULT.defaults, mode);
const block = (selector: string, tokens: ThemeTokens) => `${selector} {\n${Object.entries(tokens).map(([name, value]) => `  ${name}: ${value};`).join("\n")}\n}`;
/** Google Fonts serves the default theme's Inter; screens may load fonts over https. */
const INTER = `@import url("https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap");`;

/** The style's CSS and notes, from the theme code as it is now. */
export function studioStyle(): { name: string; notes: string; css: string } {
  const dark = look("dark");
  const light = look("light");
  const darkColors = BB_DEFAULT.variants.dark!;
  const lightColors = BB_DEFAULT.variants.light!;
  const css = [
    "/* BB Studio: generated from Studio's theme code (default theme, lookTokens). Regenerated at every start; edits here are replaced. */",
    INTER,
    "/* Dark is the default; put data-theme=\"light\" on <html> for light. */",
    block(`:root, [data-theme="dark"]`, lookTokens(dark)),
    block(`[data-theme="light"]`, lookTokens(light)),
    `:root {
  color-scheme: dark;
  /* Studio's layout constants (src/theme/tokens.ts). */
  --studio-card-gap: ${CARD_GAP}px;
  --studio-rule: color-mix(in oklab, var(--ink) 8%, transparent);
  --studio-border: color-mix(in oklab, var(--ink) 12%, transparent);
  --studio-hover: color-mix(in oklab, var(--ink) 6%, transparent);
}
[data-theme="light"] { color-scheme: light; }`,
    `*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; background: var(--canvas); color: var(--ink); font-family: var(--font-sans); font-size: 14px; line-height: 20px; -webkit-font-smoothing: antialiased; }
h1, h2, h3 { font-family: var(--studio-font-heading); font-weight: ${dark.fonts.headingWeight ?? 600}; color: var(--ink); margin: 0; }
h1 { font-size: 24px; line-height: 32px; } h2 { font-size: 18px; line-height: 26px; } h3 { font-size: 14px; line-height: 20px; }
code, pre, kbd { font-family: var(--font-mono); font-size: 12px; }
.studio-sidebar { background: var(--studio-glass-sidebar); backdrop-filter: blur(var(--studio-blur-sidebar)) saturate(var(--studio-glass-saturate)); }
.studio-card { background: var(--studio-glass-main); backdrop-filter: blur(var(--studio-blur-main)) saturate(var(--studio-glass-saturate)); border-radius: var(--studio-card-radius); padding: 16px; }
.studio-stack { display: flex; flex-direction: column; gap: var(--studio-card-gap); }
.studio-muted { color: var(--muted-foreground); } .studio-meta { color: var(--muted-foreground); font-size: 12px; line-height: 16px; }
.studio-rule { border: 0; border-top: 1px solid var(--studio-rule); }
.studio-button { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px; border-radius: var(--radius); border: 1px solid var(--studio-border); background: transparent; color: var(--ink); font: 500 12px/1 var(--font-sans); cursor: pointer; }
.studio-button:hover { background: var(--studio-hover); }
.studio-button.primary { background: var(--primary); color: var(--primary-foreground); border-color: transparent; }
.studio-row { display: flex; align-items: center; gap: 8px; min-height: 32px; padding: 0 8px; border-radius: 6px; }
.studio-row:hover { background: var(--studio-hover); } .studio-row[aria-selected="true"] { background: var(--surface-selected); }
.studio-pill { display: inline-flex; align-items: center; height: 20px; padding: 0 8px; border-radius: 999px; background: var(--studio-hover); color: var(--muted-foreground); font-size: 12px; }
.studio-status-working { color: var(--studio-worker); } .studio-status-needs-you { color: var(--studio-needs-you); } .studio-status-done { color: var(--studio-finished); } .studio-status-error { color: var(--studio-error); }`,
  ].join("\n\n");
  const hex = (colors: typeof darkColors) => `canvas ${colors.canvas}, ink ${colors.ink}, sidebar ${colors.sidebar}, accent ${colors.accent} (text on it ${colors.accentInk}), error ${colors.error}, warning ${colors.warning}, success ${colors.success}`;
  const notes = [
    "Studio's own look, generated from its theme code at every start (the default theme, \"Classic\"); use it for any design of a BB Studio screen, and change it only through the theme code.",
    `Colors, dark (the default): ${hex(darkColors)}. Light (data-theme="light" on <html>): ${hex(lightColors)}. Use the variables, not the hex values: --canvas (page), --ink (text), --muted-foreground (secondary text), --sidebar, --primary and --primary-foreground (the one strong action), --destructive, --warning, --success; status colors --studio-worker (working), --studio-needs-you, --studio-finished, --studio-error.`,
    `Type: ${dark.fonts.body.split(",")[0]} for text and headings (--font-sans, --studio-font-heading), ${dark.fonts.mono.split(",")[0]} and system monospace for code (--font-mono). Body 14px/20px; meta and labels 12px/16px in --muted-foreground; page titles 24px/32px, section heads 18px/26px, weight ${dark.fonts.headingWeight ?? 600}.`,
    `Layout: cards with ${CARD_RADIUS}px corners (--studio-card-radius) ${CARD_GAP}px apart (--studio-card-gap); controls use --radius (${dark.radius}px); rows 32px tall; buttons 28px tall with 12px text; hairline rules in --studio-rule.`,
    "Surfaces: the sidebar and cards use the glass variables (--studio-glass-sidebar, --studio-glass-main, --studio-blur-*, --studio-glass-saturate); in the default theme they are solid. Use the classes studio-card, studio-sidebar, studio-row, studio-button (primary), studio-pill, studio-meta and studio-rule as a start.",
    "Quiet and dense: no gradients or big hero type; one primary action per view; icons 14–16px in --muted-foreground.",
  ].join("\n\n");
  return { name: STUDIO_STYLE_NAME, notes, css };
}

/** The name the generated style takes when a user style already has STUDIO_STYLE_NAME. */
export const STUDIO_STYLE_FALLBACK_NAME = `${STUDIO_STYLE_NAME} (from the theme)`;

/**
 * Saves the style generated from the theme code, under its own id, when it's
 * missing or differs; returns it. A user's style named "BB Studio" is left as
 * it is, and the generated one takes STUDIO_STYLE_FALLBACK_NAME instead.
 */
export function syncStudioStyle(store: Pick<DesignStore, "styles" | "style" | "putStyle">): StyleRow {
  const style = studioStyle();
  const taken = store.styles().some((row) => row.id !== GENERATED_STYLE_ID && row.name.toLowerCase() === style.name.toLowerCase());
  const name = taken ? STUDIO_STYLE_FALLBACK_NAME : style.name;
  const existing = store.style(GENERATED_STYLE_ID);
  if (existing && existing.name === name && existing.css === style.css && existing.notes === style.notes) return existing;
  return store.putStyle(GENERATED_STYLE_ID, { ...style, name });
}
