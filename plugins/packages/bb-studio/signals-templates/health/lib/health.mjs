// Shared by the health sources (docs/signals-health.md). A check returns the problems it sees now;
// this file turns them into outages: one `health.down` event when a problem first shows, an optional
// `health.worse` when its number grows past `worseFactor`, and one `health.recovered` when it goes.
// Open outages live in the Signals cursor, so Signals saves them only after their events are handled.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CredentialsError, parseEnv, readCredentials } from "./credentials.mjs";

export { hasCredentials } from "./credentials.mjs";

/** A setting or credentials problem: the source exits 78 and Signals stops it until the config changes. */
export class ConfigError extends Error {}

export const CURSOR_MAX = 4000;
const NUM = /\d+(?:\.\d+)?/g;

export const expandHome = (path) => (typeof path === "string" && path.startsWith("~/") ? join(process.env.HOME || homedir(), path.slice(2)) : path);
export const short = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
/** The problem with its numbers masked: "$5.04 spent" and "$5.30 spent" are one problem. */
export const masked = (text) => text.replace(NUM, "#");
export const firstNumber = (text) => { const m = /\d+(?:\.\d+)?/.exec(text); return m ? Number(m[0]) : 0; };
/** A problem's text as it is shown and keyed: one line, at most 900 characters. */
export const clean = (text) => short(String(text ?? "").trim().replace(/\s+/g, " "), 900);
/** An outage's key: the check's own key, or the text with its numbers masked. */
export const problemKey = (problem) => createHash("sha1").update(problem.key ? String(problem.key) : masked(clean(problem.text))).digest("hex").slice(0, 12);

export function loadSettings(defaults = {}) {
  const dir = process.env.SIGNALS_DIR || process.cwd();
  try {
    return { ...defaults, ...JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")) };
  } catch (error) {
    if (error.code === "ENOENT") return { ...defaults };
    throw new ConfigError(`settings.json: ${error.message}`);
  }
}

/** An ssh destination that can't be read as an option. */
export function sshHost(host, what = "host") {
  if (typeof host !== "string" || !/^[A-Za-z0-9_.@:-]+$/.test(host) || host.startsWith("-")) throw new ConfigError(`${what}: a plain ssh destination (user@host), not starting with "-"`);
  return host;
}

/** The values of `keys` from a KEY=VALUE env file (export, quotes and comments allowed). Never log them. */
export function readEnvFile(path, keys) {
  let text;
  try { text = readFileSync(expandHome(path), "utf8"); } catch (error) { throw new ConfigError(`can't read the credentials file (${error.code ?? "error"})`); }
  return parseEnv(text, keys);
}

/**
 * The values of `keys` from `credentialsCommand` (run without a shell) or `credentialsFile` in `s`;
 * the command wins when both are set (lib/credentials.mjs). A failure is a ConfigError (exit 78).
 */
export function readSettingsCredentials(s, keys) {
  try {
    return readCredentials(s, keys, readEnvFile);
  } catch (error) {
    if (error instanceof CredentialsError) throw new ConfigError(error.message);
    throw error;
  }
}

/**
 * Runs a command without a shell: {code, out, err, timedOut}. It stays in the script's process group, so
 * when Signals kills the script (a timeout), the command goes with it.
 */
export function run(cmd, args, { timeoutMs = 30_000, env, cwd } = {}) {
  return new Promise((done) => {
    let out = "", err = "", timedOut = false;
    let child;
    try {
      child = spawn(cmd, args, { env: env ?? process.env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      done({ code: null, out, err: error.message, timedOut });
      return;
    }
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.stdout.on("data", (c) => { out = (out + c).slice(-256_000); });
    child.stderr.on("data", (c) => { err = (err + c).slice(-64_000); });
    child.on("error", (error) => { clearTimeout(timer); done({ code: null, out, err: error.message, timedOut }); });
    child.on("close", (code) => { clearTimeout(timer); done({ code, out, err, timedOut }); });
  });
}

/** An HTTP status (no redirects followed, the body discarded), or null when nothing answered. */
export async function httpStatus(url, { timeoutMs = 15_000, headers } = {}) {
  try {
    const res = await fetch(url, { redirect: "manual", headers, signal: AbortSignal.timeout(timeoutMs) });
    await res.body?.cancel();
    return res.status;
  } catch {
    return null;
  }
}

export function parseCursor(text) {
  try {
    const value = JSON.parse(text || "{}");
    return value && typeof value.o === "object" && value.o ? value.o : {};
  } catch {
    return {};
  }
}

/** Saves open outages in at most CURSOR_MAX characters: texts are cut, then dropped, to fit. */
export function cursorOf(open) {
  for (const max of [80, 40, 0]) {
    const o = Object.fromEntries(Object.entries(open).map(([k, [since, value, n, text]]) => [k, [since, value, n, short(text, Math.max(max, 1)).slice(0, max)]]));
    const text = JSON.stringify({ v: 1, o });
    if (text.length <= CURSOR_MAX) return text;
  }
  // Still too many outages: keep the oldest that fit.
  const entries = Object.entries(open).sort((a, b) => a[1][0] - b[1][0]);
  const o = {};
  for (const [k, [since, value, n]] of entries) {
    o[k] = [since, value, n, ""];
    if (JSON.stringify({ v: 1, o }).length > CURSOR_MAX) { delete o[k]; break; }
  }
  return JSON.stringify({ v: 1, o });
}

const downId = (k, since) => `${k}@${since}`;
const worseIds = (k, since, n) => Array.from({ length: n }, (_, i) => `${k}@${since}.w${i + 1}`);

/**
 * The outage step: the problems seen now against the open outages from the cursor.
 * Returns the events to print and the outages to keep.
 */
export function track(open, problems, now, { worseFactor = null, runbook = null } = {}) {
  const events = [];
  const next = {};
  const extra = runbook ? { runbook } : {};
  for (const problem of problems) {
    const text = clean(problem.text);
    if (!text) continue;
    const k = problemKey(problem);
    if (next[k]) continue;
    const value = firstNumber(text);
    const was = open[k];
    if (!was) {
      next[k] = [now, value, 0, text];
      events.push({ kind: "health.down", id: downId(k, now), at: now, summary: text, data: { key: k, since: now, problem: text, ...extra } });
      continue;
    }
    const [since, reported, n] = was;
    if (worseFactor && reported > 0 && value >= reported * worseFactor) {
      next[k] = [since, value, n + 1, text];
      events.push({ kind: "health.worse", id: `${downId(k, since)}.w${n + 1}`, at: now, summary: `Worse: ${text}`, data: { key: k, since, problem: text, was: reported, ...extra } });
      continue;
    }
    next[k] = was;
  }
  for (const [k, [since, , n, text]] of Object.entries(open)) {
    if (next[k]) continue;
    const minutes = Math.max(1, Math.round((now - since) / 60_000));
    events.push({
      kind: "health.recovered", id: `${downId(k, since)}.ok`, at: now,
      summary: short(`Recovered after ${minutes} min: ${text || "a problem"}`, 1000),
      data: { key: k, since, problem: text, clears: [downId(k, since), ...worseIds(k, since, n)] },
    });
  }
  return { events, next };
}

const print = (value) => process.stdout.write(JSON.stringify(value) + "\n");

/** The body of a source script: run the check, print the events and the cursor. `--check` prints the problems only. */
export async function runSource(check) {
  let settings, result;
  try {
    settings = loadSettings();
    result = await check(settings, { quick: false });
  } catch (error) {
    process.stderr.write(`${error instanceof ConfigError ? "config" : "check failed"}: ${error.message}\n`);
    process.exit(error instanceof ConfigError ? 78 : 1);
  }
  if (process.argv.includes("--check")) { print(result); return; }
  if (result.skip) {
    process.stderr.write(`skipped: ${result.skip}\n`);
    return;
  }
  const { events, next } = track(parseCursor(process.env.SIGNALS_CURSOR), result.problems ?? [], Date.now(), {
    worseFactor: typeof settings.worseFactor === "number" && settings.worseFactor > 1 ? settings.worseFactor : null,
    runbook: typeof settings.runbook === "string" && settings.runbook.trim() ? short(settings.runbook.trim(), 4000) : null,
  });
  for (const event of events) print(event);
  if (settings.logRuns !== false) print(checkedEvent(next, Date.now()));
  print({ cursor: cursorOf(next) });
}

/** One `health.checked` per run (ruled drop): the run shows in the Signals log, and silentAfter catches a stalled source. */
export function checkedEvent(open, now) {
  const texts = Object.values(open).map(([, , , text]) => text).filter(Boolean);
  const n = Object.keys(open).length;
  const summary = n ? short(`${n} open: ${texts.join("; ") || "problems"}`, 1000) : "All clear";
  return { kind: "health.checked", id: `run@${now}`, at: now, summary, data: { open: n } };
}

/** The body of a rules script (docs/signals-health.md, "Rules"). */
export function decide(input, settings) {
  const name = input.config?.name ?? input.source;
  const onDown = settings.onDown === "card" ? "card" : "wake";
  const priority = ["urgent", "normal", "low"].includes(settings.priority) ? settings.priority : "normal";
  const onRecovered = ["wake", "digest", "drop"].includes(settings.onRecovered) ? settings.onRecovered : "digest";
  const results = (input.events ?? []).map((event) => {
    const data = event.data ?? {};
    if (event.kind === "health.down" || event.kind === "health.worse") {
      if (onDown === "wake") return { id: event.id, result: "wake", priority, note: event.kind === "health.worse" ? "Worse" : "Down" };
      const since = new Date(data.since ?? event.at).toISOString().replace(/\.\d+Z$/, "Z");
      const markdown = [`**${event.summary}**`, `Since ${since}.`, data.runbook ? String(data.runbook) : ""].filter(Boolean).join("\n\n");
      return {
        id: event.id, result: "card", priority,
        card: {
          kind: "text", title: short(`${name}: ${event.summary}`, 300), summary: short(event.summary, 1000), reason: `From ${short(name, 200)}`,
          payload: { markdown: short(markdown, 20_000) },
          primary: { id: "recheck", label: "Recheck" },
          ...(settings.link?.label && settings.link?.href ? { link: { label: short(settings.link.label, 60), href: settings.link.href } } : {}),
          action: "recheck",
        },
      };
    }
    if (event.kind === "health.recovered") {
      const clears = Array.isArray(data.clears) ? data.clears.filter((id) => typeof id === "string").slice(0, 20) : [];
      return { id: event.id, result: onRecovered, priority: onRecovered === "wake" ? "normal" : undefined, resolves: clears, note: "Recovered" };
    }
    if (event.kind === "health.checked") return { id: event.id, result: "drop", note: "Checked" };
    return { id: event.id, result: "drop", note: "Unknown kind" };
  });
  return { results: results.map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined))) };
}

export const readStdinJson = () => new Promise((done, fail) => {
  let text = "";
  process.stdin.on("data", (c) => { text += c; });
  process.stdin.on("end", () => { try { done(JSON.parse(text)); } catch (error) { fail(error); } });
});

export async function runRules() {
  const input = await readStdinJson();
  process.stdout.write(JSON.stringify(decide(input, loadSettings())));
}

/** The body of the `recheck` action: runs the check quickly; resolves the card only when the problem is gone. */
export async function runRecheck(check) {
  const input = await readStdinJson();
  const say = (ok, note) => { process.stdout.write(JSON.stringify({ ok, note })); };
  if (input.action !== "recheck") { say(true, null); return; }
  const key = input.event?.data?.key;
  let result;
  try { result = await check(loadSettings(), { quick: true }); } catch (error) { say(false, short(`Couldn't recheck: ${error.message}`, 200)); return; }
  if (result.skip) { say(false, short(`Couldn't recheck: ${result.skip}`, 200)); return; }
  const still = (result.problems ?? []).find((p) => problemKey(p) === key);
  if (still) say(false, short(`Still failing: ${still.text}`, 200));
  else say(true, "Healthy now");
}
