// A headless browser for the design server, from BB's Browser Automation
// plugin: it draws a sketch's marks over its screen for the agent's picture,
// and loads a live Studio page to start a design from. Sessions belong to a
// thread, run on the server's own machine, and are always closed after use.
import { readFile } from "node:fs/promises";
import { z } from "zod";

export const BROWSER_PLUGIN_ID = "browser-automation";
/** Most one run may take (the plugin's own limit). */
export const MAX_RUN_MS = 120_000;
/** Most text one run prints that the plugin returns. */
export const MAX_RUN_TEXT = 150_000;

type CallRpc = (args: { pluginId: string; method: string; input?: never; outputSchema: z.ZodType<unknown>; signal?: AbortSignal }) => Promise<unknown>;

export type BrowserDeps = {
  callRpc: CallRpc;
  /** The server's own machine, where the browser runs and its pictures are read. */
  hostId(): Promise<string | null>;
  readImage?(path: string): Promise<Buffer>;
};

export type RunResult = { text: string; images: Array<{ path: string; mimeType: string; width?: number; height?: number }>; exitCode: number };

const sessionSchema = z.object({ id: z.string().min(1) });
/** The session's id, whether the plugin returns the session or wraps it. */
const sessionId = (value: unknown) => z.object({ session: sessionSchema }).safeParse(value).data?.session.id ?? sessionSchema.parse(value).id;
const runSchema = z.object({
  text: z.string().optional().default(""),
  images: z.array(z.object({ path: z.string(), mimeType: z.string(), width: z.number().optional(), height: z.number().optional() }).passthrough()).optional().default([]),
  exitCode: z.number().optional().default(0),
}).passthrough();

/** Why the browser couldn't be used, in words for the agent or the user. */
export class BrowserUnavailable extends Error {}

/** Opens a headless session for `threadId`, hands `work` a way to run scripts in it, and closes it. */
export async function withBrowser<T>(deps: BrowserDeps, threadId: string, work: (run: (script: string, timeoutMs?: number) => Promise<RunResult>) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const hostId = await deps.hostId();
  if (!hostId) throw new BrowserUnavailable("this BB server has no local machine to run a browser on");
  let id: string;
  try {
    id = sessionId(await deps.callRpc({ pluginId: BROWSER_PLUGIN_ID, method: "open", input: { threadId, selection: { backend: "local", hostId } } as never, outputSchema: z.unknown(), signal }));
  } catch (error) {
    throw new BrowserUnavailable(`Browser Automation couldn't open a browser (${error instanceof Error ? error.message : String(error)})`);
  }
  try {
    return await work(async (script, timeoutMs = 60_000) => {
      const result = runSchema.parse(await deps.callRpc({
        pluginId: BROWSER_PLUGIN_ID,
        method: "run",
        input: { threadId, sessionId: id, script, timeoutMs: Math.min(MAX_RUN_MS, Math.max(1000, timeoutMs)) } as never,
        outputSchema: z.unknown(),
        signal,
      }));
      return { text: result.text, images: result.images, exitCode: result.exitCode };
    });
  } finally {
    await deps.callRpc({ pluginId: BROWSER_PLUGIN_ID, method: "close", input: { threadId, sessionId: id } as never, outputSchema: z.unknown() }).catch(() => undefined);
  }
}

/** A picture the browser saved, as a data URL. */
export async function imageDataUrl(deps: BrowserDeps, image: { path: string; mimeType: string }): Promise<string> {
  const bytes = await (deps.readImage ?? ((path: string) => readFile(path)))(image.path);
  return `data:${image.mimeType || "image/jpeg"};base64,${bytes.toString("base64")}`;
}

/** The last line a script printed that parses as JSON. */
export function lastJson(text: string): unknown {
  const lines = text.trim().split("\n").reverse();
  for (const line of lines) {
    try { return JSON.parse(line); } catch { /* Not the JSON line. */ }
  }
  return null;
}
