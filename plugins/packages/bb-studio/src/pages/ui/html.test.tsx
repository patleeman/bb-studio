// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HTML_CSP, HtmlFrame, htmlSrcDoc } from "./html";

describe("Pages HTML block sandboxing", () => {
  it("injects a restrictive CSP before fragment and full-document HTML", () => {
    const fragment = htmlSrcDoc("<div id='x'>Hello</div>");
    expect(fragment).toContain(`content="${HTML_CSP}"`);
    expect(fragment).toContain("connect-src 'none'");
    expect(fragment).toContain("form-action 'none'");
    expect(fragment).toContain("script-src 'unsafe-inline'");
    expect(fragment).toContain("style-src 'unsafe-inline'");
    expect(fragment).toContain("img-src data: blob:");
    expect(fragment.indexOf("Content-Security-Policy")).toBeLessThan(fragment.indexOf("<div id='x'>"));

    const full = htmlSrcDoc("<!doctype html><html><head><title>Doc</title></head><body><p>Hi</p></body></html>");
    expect(full.indexOf("Content-Security-Policy")).toBeGreaterThan(full.indexOf("<head>"));
    expect(full.indexOf("Content-Security-Policy")).toBeLessThan(full.indexOf("<title>Doc</title>"));
  });

  describe("HtmlFrame", () => {
    let root: Root;
    let container: HTMLDivElement;

    beforeEach(() => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
    });

    afterEach(() => {
      act(() => root.unmount());
      container.remove();
    });

    it("renders an opaque sandboxed iframe with no-referrer policy and CSP in srcDoc", async () => {
      await act(async () => {
        root.render(<HtmlFrame source="<p>Hi</p>" title="Test HTML" />);
      });
      const iframe = container.querySelector("iframe");
      expect(iframe).not.toBeNull();
      expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
      expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");
      expect(iframe?.getAttribute("referrerpolicy")).toBe("no-referrer");
      const doc = iframe?.getAttribute("srcdoc") ?? "";
      expect(doc).toContain("Content-Security-Policy");
      expect(doc).toContain("connect-src 'none'");
      expect(doc.indexOf("Content-Security-Policy")).toBeLessThan(doc.indexOf("<p>Hi</p>"));
    });
  });
});
