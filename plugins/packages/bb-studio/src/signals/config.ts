// Signals' folder and each source's config (docs/signals.md, "Folder layout"
// and "source.json"). Scripts run only from inside their source folder: a
// path that leaves it (.., absolute, a symlink out) is refused.
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { feedFilterList } from "../feed/contract";

export const SOURCE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** Ids the feed keys of the digest and alerts use (signals:digest:…, signals:alert:…). */
export const RESERVED_IDS = new Set(["digest", "alert"]);
export const EX_CONFIG = 78;

const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
const owner = z.string().regex(/^(run|thr)_[A-Za-z0-9_-]{1,100}$/, "Use a runner id (run_…) or a thread id (thr_…).");
const timezone = z.string().max(100).refine((zone) => { try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return true; } catch { return false; } }, "Unknown timezone.");

export const sourceConfigSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  mode: z.enum(["push", "poll"]),
  command: z.array(z.string().min(1).max(1000)).min(1).max(20),
  interval: z.number().int().min(30).max(86_400).default(300),
  timeout: z.number().int().min(5).max(3600).default(60),
  rules: z.string().min(1).max(200).optional(),
  owner: owner.optional(),
  bot: z.string().min(1).max(100).optional(),
  quietHours: z.object({ start: z.string().regex(clock), end: z.string().regex(clock), timezone }).optional(),
  silentAfter: z.number().int().min(60).max(30 * 86_400).optional(),
  maxEventsPerMinute: z.number().int().min(1).max(10_000).default(60),
  enabled: z.boolean().default(true),
  /**
   * The most open cards this source may have on Home (the feed's cap for its cap group), instead of
   * FEED_PUBLISHER_CAP. Values over FEED_GROUP_CAP_MAX count as that (feedGroupCap).
   */
  cardCap: z.number().int().min(1).optional(),
  /** Filter chips on Home for this source's cards (at most 3): { id, name, icon?, match: { kind?, tag? } }. */
  filters: feedFilterList.optional(),
});
export type SourceConfig = z.infer<typeof sourceConfigSchema>;

export interface SourceEntry {
  id: string;
  dir: string;
  config: SourceConfig | null;
  /** Why the config can't be used; the source doesn't run. */
  error: string | null;
}

/** The Signals folder: Studio's own folder in BB's data dir (`bb.server.experimental_dataDir`), like its secrets. */
export const signalsDir = (dataDir: string, pluginId: string) => join(dataDir, "plugins", pluginId, "signals");
export const sourcesDir = (root: string) => join(root, "sources");
export const logsDir = (root: string) => join(root, "logs");

/** The silent threshold in ms: the config's, push sources 6 h by default, none for poll. */
export function silentAfterMs(config: SourceConfig): number | null {
  if (config.silentAfter) return config.silentAfter * 1000;
  return config.mode === "push" ? 6 * 3_600_000 : null;
}

/** Every source folder under `root/sources`, with its parsed config or the reason it can't run. */
export function readSources(root: string): SourceEntry[] {
  const dir = sourcesDir(root);
  if (!existsSync(dir)) return [];
  const entries: SourceEntry[] = [];
  const realRoot = realpathSync(dir);
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (!SOURCE_ID.test(name)) continue;
    // A broken symlink, or a folder (or symlink) that leaves sources/, is listed with why it can't run; it never stops the others.
    let real: string;
    try { real = realpathSync(path); if (!statSync(real).isDirectory()) continue; } catch { entries.push({ id: name, dir: path, config: null, error: "A broken link." }); continue; }
    const inside = relative(realRoot, real);
    if (!inside || inside.startsWith("..") || isAbsolute(inside)) { entries.push({ id: name, dir: path, config: null, error: "Leaves the sources folder." }); continue; }
    if (RESERVED_IDS.has(name)) { entries.push({ id: name, dir: path, config: null, error: `"${name}" is reserved; rename the folder.` }); continue; }
    entries.push(readSource(name, path));
  }
  return entries;
}

export function readSource(id: string, dir: string): SourceEntry {
  const file = join(dir, "source.json");
  if (!existsSync(file)) return { id, dir, config: null, error: "No source.json." };
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, "utf8")); } catch (error) { return { id, dir, config: null, error: `source.json isn't JSON: ${(error as Error).message}` }; }
  const parsed = sourceConfigSchema.safeParse(raw);
  if (!parsed.success) return { id, dir, config: null, error: parsed.error.issues.map((issue) => `${issue.path.join(".") || "source.json"}: ${issue.message}`).join("; ") };
  const script = scriptPath(dir, parsed.data.command[0]!);
  if (typeof script !== "string") return { id, dir, config: parsed.data, error: script.error };
  if (parsed.data.rules) { const rules = scriptPath(dir, parsed.data.rules); if (typeof rules !== "string") return { id, dir, config: parsed.data, error: `rules: ${rules.error}` }; }
  return { id, dir, config: parsed.data, error: null };
}

/**
 * The real path of a script inside `dir`, or why it can't run: it must be a
 * relative path that stays inside the folder (after symlinks), an
 * executable regular file.
 */
export function scriptPath(dir: string, path: string, within: { dir: string; name: string } = { dir, name: "the source folder" }): string | { error: string } {
  if (isAbsolute(path) || path.split(/[\\/]/).includes("..")) return { error: `${path}: use a path inside the source folder.` };
  let real: string;
  let root: string;
  try { root = realpathSync(within.dir); real = realpathSync(join(dir, path)); } catch { return { error: `${path}: not found.` }; }
  const inside = relative(root, real);
  if (!inside || inside.startsWith("..") || isAbsolute(inside) || inside.split(sep)[0] === "..") return { error: `${path}: leaves ${within.name}.` };
  const stat = statSync(real);
  if (!stat.isFile()) return { error: `${path}: not a file.` };
  if ((stat.mode & 0o111) === 0) return { error: `${path}: not executable (chmod +x).` };
  return real;
}

/** An action script's path: `actions/<name>`, a plain name; a link may point only within actions/. */
export function actionPath(dir: string, name: string): string | { error: string } {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(name)) return { error: `${name}: not an action name.` };
  // Inside the source's folder (actions/ itself may not be a link out of it), and inside actions/.
  const inSource = scriptPath(dir, join("actions", name));
  return typeof inSource === "string" ? scriptPath(dir, join("actions", name), { dir: join(dir, "actions"), name: "the actions folder" }) : inSource;
}

/** Turns a source on or off by rewriting `enabled` in its source.json, keeping every other field. */
export function setEnabled(dir: string, enabled: boolean): void {
  const file = join(dir, "source.json");
  const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  raw.enabled = enabled;
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(raw, null, 2)}\n`);
  renameSync(temp, file);
}

/** Names another owner (a runner or thread id) in its source.json, keeping every other field. */
export function setOwner(dir: string, owner: string): void {
  const file = join(dir, "source.json");
  const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  raw.owner = owner;
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(raw, null, 2)}\n`);
  renameSync(temp, file);
}

/** The saved cursor (cursor.json), or null. */
export function readCursor(dir: string): string | null {
  try {
    const value = (JSON.parse(readFileSync(join(dir, "cursor.json"), "utf8")) as { cursor?: unknown }).cursor;
    return typeof value === "string" ? value : null;
  } catch { return null; }
}

export function writeCursor(dir: string, cursor: string, at: number): void {
  const file = join(dir, "cursor.json");
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ cursor, at })}\n`);
  renameSync(temp, file);
}
