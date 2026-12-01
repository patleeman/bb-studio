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
    expect(full.startsWith(`<!doctype html><meta http-equiv="Content-Security-Policy"`)).toBe(true);
    expect(full.indexOf("Content-Security-Policy")).toBeLessThan(full.indexOf("<html>"));
  });

  it("puts the policy before anything that could run, wherever the source puts a <head>", () => {
    const meta = `<meta http-equiv="Content-Security-Policy" content="${HTML_CSP}">`;
    // A script before the first <head>, and a "<head" inside a script or comment, can't get ahead of the policy.
    for (const source of [
      "<script>fetch('https://evil.example')</script><head></head>",
      "<html><script>new Image().src='x'</script><head><title>t</title></head></html>",
      "<!-- <head> --><script>1</script>",
      "<script>var s='<head>'</script><head></head>",
      "<svg onload=\"alert(1)\"></svg><html><head></head></html>",
    ]) {
      const doc = htmlSrcDoc(source);
      expect(doc.startsWith(meta)).toBe(true);
      expect(doc.slice(meta.length + 1, meta.length + 1 + source.length)).toBe(source);
    }
    // Only a leading doctype (whitespace aside) stays ahead of it, so standards mode is kept.
    expect(htmlSrcDoc("  <!DOCTYPE html>\n<p>x</p>").startsWith(`  <!DOCTYPE html>${meta}`)).toBe(true);
    expect(htmlSrcDoc("<p>x</p><!doctype html>").startsWith(meta)).toBe(true);
  });

  it("lets remote images and fonts load but no remote script, connection or form", () => {
    const directives = new Map(HTML_CSP.split(";").map((part) => { const [name, ...values] = part.trim().split(/\s+/); return [name!, values]; }));
    expect(directives.get("img-src")).toEqual(["data:", "blob:", "https:"]);
    expect(directives.get("font-src")).toEqual(["data:", "https:"]);
    expect(directives.get("script-src")).toEqual(["'unsafe-inline'"]);
    expect(directives.get("connect-src")).toEqual(["'none'"]);
    expect(directives.get("default-src")).toEqual(["'none'"]);
    expect(directives.get("form-action")).toEqual(["'none'"]);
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
