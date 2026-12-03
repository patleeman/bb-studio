// Shared helpers for the Fastmail Signals scripts: settings, secrets, state files and output.
// No dependencies beyond Node's standard library.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readCredentials } from "./credentials.mjs";

export { CredentialsError, credentialsWhere } from "./credentials.mjs";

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

/**
 * The values of `keys` (null when missing or empty) from settings.credentialsCommand (run without a
 * shell; lib/credentials.mjs) or settings.credentialsFile (read as readSecret does). The command wins
 * when both are set. Throws a CredentialsError when the command fails; never logs the values.
 */
export function readSecrets(settings, keys) {
  const fromFile = (file, wanted) => Object.fromEntries(wanted.map((k) => [k, readSecret(file, k)]));
  const values = readCredentials(settings, keys, fromFile);
  return Object.fromEntries(keys.map((k) => [k, values[k] ? values[k] : null]));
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
      // Personal data (addresses, event titles): readable by the user only.
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      chmodSync(folder, 0o700);
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, path);
    },
  };
}

/**
 * The source's cards still on Home, from cards.json (Signals writes it before each run, after each
 * batch and once a minute): [{id, kind, key, state, unread, working, at, title, payload, data}].
 * `id` is the event that made the card; `payload` is the card as it shows now. [] when there's none.
 */
export function readCards(dir = sourceDir()) {
  try {
    const file = JSON.parse(readFileSync(join(dir, "cards.json"), "utf8"));
    return Array.isArray(file?.cards) ? file.cards.filter((c) => c && typeof c.id === "string" && c.ref && typeof c.ref === "object") : [];
  } catch {
    return [];
  }
}

/**
 * The source's cards closed in the last 3 days (cards.json's `closed`, not expired ones):
 * [{id, kind, key, how, outcome, at, ref}]. `how` is the feed state (done, dismissed, wont_do);
 * `outcome` what it closed as (a rule's cancelled, the user's wont_do…). [] when there's none.
 */
export function readClosedCards(dir = sourceDir()) {
  try {
    const file = JSON.parse(readFileSync(join(dir, "cards.json"), "utf8"));
    return Array.isArray(file?.closed) ? file.closed.filter((c) => c && typeof c.id === "string" && c.ref && typeof c.ref === "object") : [];
  } catch {
    return [];
  }
}

/** A short hash of a card's place, so cards.json can tell a new place without holding it. */
export const placeHash = (place) => shortHash(String(place ?? ""));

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

const FASTMAIL_HOST = /(^|\.)fastmail\.com$/i;
/** Fastmail's own hosts a JMAP session may point at: its API and its content domain (downloads). */
const FASTMAIL_SESSION_HOST = /(^|\.)(fastmail\.com|fastmailusercontent\.com)$/i;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * A configured endpoint that gets credentials: https on a fastmail.com host, or a loopback
 * address (the tests' fake server). Anything else is refused before a request is made.
 */
/** A URL refused before any request: callers stop (exit 78) rather than retry. */
export class RefusedUrl extends Error {
  constructor(message) {
    super(message);
    this.refused = true;
  }
}

export function trustedEndpoint(raw, what) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new RefusedUrl(`${what} isn't a URL`);
  }
  const fastmail = url.protocol === "https:" && FASTMAIL_HOST.test(url.hostname);
  const loopback = LOOPBACK.has(url.hostname) && (url.protocol === "http:" || url.protocol === "https:");
  if (!fastmail && !loopback) throw new RefusedUrl(`${what} must be an https Fastmail URL, not ${url.origin}`);
  return url;
}

/**
 * A URL a server handed us (a JMAP session's apiUrl, an href in CalDAV XML, an event's href),
 * resolved against `base`: it must stay on `base`'s origin, or (for JMAP) on an https
 * fastmail.com or fastmailusercontent.com host. Refused before any request carries the credentials.
 */
export function sameOrigin(raw, base, what, { fastmailOk = false } = {}) {
  let url;
  try {
    url = new URL(raw, base);
  } catch {
    throw new RefusedUrl(`${what} isn't a URL`);
  }
  if (url.origin === new URL(base).origin) return url;
  if (fastmailOk && url.protocol === "https:" && FASTMAIL_SESSION_HOST.test(url.hostname)) return url;
  throw new RefusedUrl(`refusing ${what} outside ${new URL(base).origin}: ${url.origin}`);
}

/**
 * Authenticated requests never follow redirects (the credentials would go along). They use
 * redirect "manual", not "error": Node's fetch ignores an abort on a long-lived stream opened
 * with "error" (seen on the JMAP EventSource), which would hang the push source's reconnect.
 * A 3xx comes back as a response; this refuses it.
 */
export function refuseRedirect(res, what) {
  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
    throw new RefusedUrl(`${what} answered with a redirect (HTTP ${res.status}); not following it with credentials`);
  }
  return res;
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
