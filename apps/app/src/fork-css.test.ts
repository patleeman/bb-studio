import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(join(here, "fork.css"), "utf8");
const main = readFileSync(join(here, "main.tsx"), "utf8");

function block(selectorStart: string): string {
  const at = css.indexOf(selectorStart);
  if (at === -1) throw new Error(`no rule starting ${selectorStart}`);
  const open = css.indexOf("{", at);
  return css.slice(open + 1, css.indexOf("}", open));
}

describe("fork.css", () => {
  it("loads after bb's app.css, so its unlayered rules win", () => {
    expect(main.indexOf('import "./fork.css"')).toBeGreaterThan(
      main.indexOf('import "./app.css"'),
    );
    expect(css).not.toMatch(/@layer\b/u);
  });

  it("draws one quiet focus ring, only for keyboard focus", () => {
    const visible = block(":focus-visible:not(");
    expect(visible).toContain(
      "outline: 1px solid color-mix(in oklab, var(--ring) 50%, transparent)",
    );
    expect(visible).toContain("outline-offset: 2px");
    expect(visible).toContain("--tw-ring-shadow: 0 0 #0000");
    const pointer = block(":focus:not(:focus-visible)");
    expect(pointer).toContain("outline: none");
    expect(pointer).toContain("--tw-ring-shadow: 0 0 #0000");
  });

  it("makes the sidebar's header row 38px, so a 30px control sits at y=4", () => {
    expect(
      block('[data-testid="app-layout-root"]:not([data-framed])'),
    ).toContain("--bb-app-chrome-row-height: 38px");
  });

  it("makes the sidebar a 320px overlay drawer below 768px with a mouse, and leaves phones alone", () => {
    expect(css).toContain("@media (width < 48rem) and (pointer: fine)");
    const closed = block(
      '[data-sidebar="panel"][data-vaul-drawer-direction="left"] {',
    );
    expect(closed).toContain(
      "--sidebar-width-mobile: min(320px, calc(100vw - 48px)) !important",
    );
    expect(closed).toContain("translate: -100% 0");
    expect(closed).toContain("visibility: hidden");
    expect(closed).toContain("z-index: 45");
    const open = block(
      '[data-sidebar="panel"][data-vaul-drawer-direction="left"][data-state="open"]',
    );
    expect(open).toContain("translate: 0 0");
    expect(open).toContain("visibility: visible");
    expect(block('[data-sidebar="inset"][data-sidebar-shelf],')).toContain(
      "translate: none !important",
    );
  });

  describe("the browser sidebar toggle under cards", () => {
    // Whitespace-insensitive: every run of whitespace is one space.
    const flat = css.replace(/\s+/gu, " ");
    const root =
      'html[data-fork-cards] [data-testid="app-layout-root"]:not([data-framed])';
    const overlay = '[data-testid="app-sidebar-trigger-overlay"]';
    const headerRow = "calc(var(--fork-cards-gap) + (3rem - 38px) / 2)";
    const rules = [...flat.matchAll(/([^{}]*)\{([^{}]*)\}/gu)].map(
      (match) => {
        let depth = 0;
        let media = "";
        for (let i = (match.index ?? 0) - 1; i >= 0; i -= 1) {
          if (flat[i] === "}") depth += 1;
          if (flat[i] === "{") {
            if (depth === 0) {
              media = flat.slice(flat.lastIndexOf("@media", i), i).trim();
              break;
            }
            depth -= 1;
          }
        }
        return { selector: match[1]!.trim(), body: match[2]!.trim(), media };
      },
    );
    const rule = (selector: string) => {
      const found = rules.find((each) => each.selector === selector);
      if (found === undefined) throw new Error(`no rule ${selector}`);
      return found;
    };

    it("sits one card gap down everywhere, phones included: the rail's slot and the header row are both there", () => {
      const base = rule(`${root} > ${overlay}`);
      expect(base.media).toBe("");
      expect(base.body).toBe("translate: 0 var(--fork-cards-gap);");
    });

    it("moves onto the header row, inside the card, when the sidebar is hidden with no rail: a wide window's offcanvas sidebar or the narrow drawer closed", () => {
      const hidden = rule(
        `${root} > [data-variant="sidebar"][data-side="left"][data-state="collapsed"][data-collapsible="offcanvas"] ~ ${overlay}`,
      );
      expect(hidden.media).toBe(
        "@media not ((width < 48rem) and (pointer: coarse))",
      );
      expect(hidden.body).toBe(
        `translate: var(--fork-cards-gap) ${headerRow};`,
      );
      const closed = rule(
        `${root} > [data-sidebar="panel"][data-side="left"][data-state="closed"] ~ ${overlay}`,
      );
      expect(closed.media).toBe("@media (width < 48rem) and (pointer: fine)");
      expect(closed.body).toBe(hidden.body);
    });

    it("stays in the rail's slot when the sidebar collapses to its rail", () => {
      const movers = rules.filter(
        (each) =>
          each.selector.includes(overlay) && each.body.startsWith("translate:"),
      );
      expect(movers).toHaveLength(3);
      for (const each of movers) {
        if (each.selector.includes('[data-state="collapsed"]')) {
          expect(each.selector).toContain('[data-collapsible="offcanvas"]');
        }
        expect(each.selector).not.toContain('[data-collapsible="rail"]');
      }
    });

    it("leaves the framed desktop window's own title bar toggle alone, and phones' drawer states", () => {
      for (const each of rules.filter((rule) =>
        rule.selector.includes(overlay),
      )) {
        if (!each.selector.startsWith("html[data-fork-cards]")) continue;
        expect(each.selector).toContain(':not([data-framed])');
        expect(each.media).not.toBe(
          "@media (width < 48rem) and (pointer: coarse)",
        );
      }
    });

    it("animates its move only when motion is welcome", () => {
      const moves = rules.filter(
        (each) =>
          each.selector.includes(overlay) && each.body.includes("transition"),
      );
      expect(moves).toHaveLength(1);
      expect(moves[0]!.media).toBe(
        "@media (prefers-reduced-motion: no-preference)",
      );
      expect(moves[0]!.body).toBe(
        "transition: translate 220ms cubic-bezier(0.32, 0.72, 0, 1);",
      );
    });
  });

  it("uses no achromatic color literals", () => {
    expect(css).not.toMatch(/oklch\([^)]*\s0\s+0\)/u);
  });
});
