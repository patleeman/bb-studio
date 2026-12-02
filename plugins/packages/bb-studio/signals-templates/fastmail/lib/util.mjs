// Shared helpers for the Fastmail Signals scripts: settings, secrets, state files and output.
// No dependencies beyond Node's standard library.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Exit code that stops a Signals push or poll script until its config changes (EX_CONFIG). */
export const EX_CONFIG = 78;

/** The source folder: Signals runs every script with it as the working directory. */
export const sourceDir = () => resolve(process.env.SIGNALS_DIR || process.cwd());

export const expandHome = (path) => (path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);

/** settings.json in the source folder, over the defaults. */
export function loadSettings(defaults, dir = sourceDir()) {
  const path = join(dir, "settings.json");
  if (!existsSync(path)) return { ...defaults };
  return { ...defaults, ...JSON.parse(readFileSync(path, "utf8")) };
}

/**
 * Reads one KEY=value from a dotenv file. Returns null when the file or key is missing.
 * The value is never logged; callers report only whether it exists.
 */
export function readSecret(file, key) {
  const path = expandHome(file);
  if (!existsSync(path)) return null;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const name = line.slice(0, eq).replace(/^\s*export\s+/, "").trim();
    if (name !== key) continue;
    const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "").replace(/\s+/g, "");
    return value || null;
  }
  return null;
}

/** A small JSON file under <source>/state/, written atomically. */
export function stateFile(name, dir = sourceDir()) {
  const folder = join(dir, "state");
  const path = join(folder, name);
  return {
    path,
    read(fallback) {
      try {
        return JSON.parse(readFileSync(path, "utf8"));
      } catch {
        return fallback;
      }
    },
    write(value) {
      mkdirSync(folder, { recursive: true });
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(value));
      renameSync(tmp, path);
    },
  };
}

/** One line on stdout (an event, a cursor or a status). */
export const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
export const status = (state, note) => emit(note ? { status: state, note: note.slice(0, 300) } : { status: state });
export const log = (...parts) => process.stderr.write(`[${new Date().toISOString()}] ${parts.join(" ")}\n`);

/** Stops the script for a config or credentials problem: a status line, a log line, exit 78. */
export function fatalConfig(note) {
  status("connecting", note);
  log("stopped:", note);
  process.exit(EX_CONFIG);
}

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** An HTTP failure that keeps its status, so callers can tell auth failures (exit 78) from outages. */
export class HttpError extends Error {
  constructor(status, what) {
    super(`${what}: HTTP ${status}`);
    this.status = status;
  }
  get isAuth() {
    return this.status === 401 || this.status === 403;
  }
}

export const clip = (text, max) => {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
};

export const lower = (s) => String(s ?? "").trim().toLowerCase();

/** Reads all of stdin as JSON (rules and action scripts). */
export async function readStdinJson() {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  return JSON.parse(input || "{}");
}

/** A short stable hash (FNV-1a, 32 bit, hex) for event ids built from content. */
export function shortHash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}
