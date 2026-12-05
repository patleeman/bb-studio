// @vitest-environment happy-dom
// The capture serializer runs in the captured page. It fetches only this
// server's own files to inline them; files on any other host stay as they are.
import { afterEach, expect, it, vi } from "vitest";
import { captureScript } from "./pictures";

afterEach(() => { vi.unstubAllGlobals(); document.documentElement.innerHTML = "<head></head><body></body>"; });

/** The function captureScript hands the browser, ready to call here. */
function serializer(): () => Promise<{ chars: number; left: string[] }> {
  const script = captureScript({ url: "http://127.0.0.1:38886/x", frame: { width: 1280, height: 800 }, colorScheme: "dark", maxChars: 400_000 });
  const call = JSON.parse(/page\.evaluate\(("\(async[\s\S]*?\)\(400000\)")\);/.exec(script)![1]!) as string;
  return () => new Function(`return ${call}`)() as Promise<{ chars: number; left: string[] }>;
}

it("inlines files from this server's origin and fetches nothing from other hosts", async () => {
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL("http://127.0.0.1:38886/plugins/studio/studio");
  Object.defineProperty(document, "fonts", { value: [], configurable: true });
  document.body.innerHTML = [
    '<img id="own" src="/api/v1/plugins/studio/assets/a.png">',
    '<img id="lan" src="http://192.168.1.20/admin.png">',
    '<span id="icon" style="mask-image: url(&quot;/api/v1/plugins/studio/assets/icons/home.svg&quot;)"></span>',
    '<span id="far" style="background-image: url(&quot;http://10.0.0.5/secret.svg&quot;)"></span>',
  ].join("");
  const fetched: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => { fetched.push(String(url)); return new Response(new Blob(["x"], { type: "image/png" })); }));
  const result = await serializer()();
  expect(result.chars).toBeGreaterThan(0);
  expect(fetched.sort()).toEqual(["http://127.0.0.1:38886/api/v1/plugins/studio/assets/a.png", "http://127.0.0.1:38886/api/v1/plugins/studio/assets/icons/home.svg"]);
  const html = (window as unknown as { __bbCapture: string }).__bbCapture;
  expect(html).toContain('src="http://192.168.1.20/admin.png"');
  expect(html).toContain("http://10.0.0.5/secret.svg");
  expect(html).not.toContain("/api/v1/plugins/studio/assets/a.png");
});
