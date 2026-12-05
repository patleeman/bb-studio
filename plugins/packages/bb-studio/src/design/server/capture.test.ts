// Starting a design from a live Studio page: the capture op loads a route of
// this server headless and saves it as a screen, as HTML and CSS when that
// fits, else as a picture.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { designHost } from "../test/host";
import { DesignStore } from "./store";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A browser that "captured" `html`, printed in parts as the plugin returns them. */
function fakeBrowser(html: string, picture?: string) {
  let held = "";
  return vi.fn(async ({ method, input }: { method: string; input: { script?: string } }) => {
    if (method === "open") return { session: { id: "ses_cap" } };
    if (method === "close") return {};
    const script = input.script ?? "";
    if (script.includes("__bbCapture = html")) { held = html; return { text: JSON.stringify({ chars: html.length, left: ["the font Inter"] }), images: [], exitCode: 0 }; }
    const slice = /__bbCapture\.slice\((\d+), (\d+)\)/.exec(script);
    if (slice) return { text: JSON.stringify({ part: held.slice(Number(slice[1]), Number(slice[2])) }), images: [], exitCode: 0 };
    if (script.includes("capture.jpg")) return { text: "", images: picture ? [{ path: picture, mimeType: "image/jpeg" }] : [], exitCode: 0 };
    throw new Error(`unexpected script ${script.slice(0, 80)}`);
  });
}

describe("capturing a live Studio page", () => {
  it("saves the page's HTML and CSS as a screen, in parts as the browser prints them", async () => {
    const { bb, harness } = designHost();
    const store = new DesignStore(bb.storage.database());
    const row = store.create({ name: "", by: "app" });
    const html = `<!doctype html>\n<html data-studio-theme="bb-default"><head><style>:root{--canvas:#151515}</style></head><body>${"<p>row</p>".repeat(15_000)}</body></html>`;
    const browser = fakeBrowser(html);
    harness.sdk.stub("plugins.callRpc", browser as never);
    harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_local" }) as never);
    try {
      const said = await harness.behavior.callAgentTool("design_capture_screen", { designId: row.id, screenId: "1a", route: "/plugins/studio/studio/pages", colorScheme: "light" }, { threadId: "thr_agent" }) as string;
      expect(said).toContain("Captured /plugins/studio/studio/pages at 1280×800 (light) into screen 1a, as its rendered HTML and CSS");
      expect(said).toContain("left out: the font Inter");
      expect(store.screen(row.id, "1a")).toMatchObject({ html, caption: "Captured from /plugins/studio/studio/pages", viewport: "desktop" });
      expect(store.versions(row.id, "1a")[0]).toMatchObject({ version: 1, created_by: "agent", note: "Captured from /plugins/studio/studio/pages" });
      expect(store.get(row.id)!.thread_id).toBe("thr_agent");
      const scripts = browser.mock.calls.map(([call]) => call.input.script ?? "").filter(Boolean);
      expect(scripts[0]).toContain('page.goto("http://127.0.0.1:38886/plugins/studio/studio/pages"');
      expect(scripts[0]).toContain('value: "light"');
      // 150 000 characters come back in three parts.
      expect(scripts.filter((script) => script.includes("__bbCapture.slice"))).toHaveLength(3);
      expect(browser.mock.calls.at(-1)![0].method).toBe("close");
    } finally { await harness.lifecycle.dispose(); }
  });

  it("keeps a picture of the page when its HTML is too large, and says why", async () => {
    const { bb, harness } = designHost();
    const store = new DesignStore(bb.storage.database());
    const row = store.create({ name: "", by: "app" });
    const dir = mkdtempSync(join(tmpdir(), "capture-"));
    dirs.push(dir);
    writeFileSync(join(dir, "capture.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    harness.sdk.stub("plugins.callRpc", fakeBrowser("x".repeat(500_000), join(dir, "capture.jpg")) as never);
    harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_local" }) as never);
    try {
      const said = await harness.behavior.callAgentTool("design_capture_screen", { designId: row.id, screenId: "1b", route: "/plugins/studio/studio/designs", viewport: "mobile" }, { threadId: "thr_agent" }) as string;
      expect(said).toContain("as a picture of the page, because its HTML came to 500,000 characters, over the 400,000 a screen holds");
      expect(store.screen(row.id, "1b")!.html).toContain('src="data:image/jpeg;base64,/9j/2Q=="');
      expect(store.screen(row.id, "1b")!.viewport).toBe("mobile");
    } finally { await harness.lifecycle.dispose(); }
  });

  it("captures only this server's pages, and says so when the browser isn't there", async () => {
    const { bb, harness } = designHost();
    const store = new DesignStore(bb.storage.database());
    const row = store.create({ name: "", by: "app" });
    harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_local" }) as never);
    try {
      await expect(harness.behavior.callAgentTool("design_capture_screen", { designId: row.id, screenId: "1a", route: "//example.com/x" })).rejects.toThrow(/one slash/);
      const failed = await harness.behavior.callAgentTool("design_capture_screen", { designId: row.id, screenId: "1a", route: "/plugins/studio/studio/pages" }) as { isError: boolean; content: Array<{ text: string }> };
      expect(failed.isError).toBe(true);
      expect(failed.content[0]!.text).toMatch(/^Couldn't capture \/plugins\/studio\/studio\/pages: Browser Automation couldn't open a browser/);
      expect(store.screen(row.id, "1a")).toBeNull();
    } finally { await harness.lifecycle.dispose(); }
  });
});
