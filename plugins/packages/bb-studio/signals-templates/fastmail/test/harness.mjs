// A local stand-in for the Signals runner, following docs/signals.md: scripts run from their
// source folder with only the listed environment, stdin closed (or one JSON object for rules and
// actions), stdout read line by line. Used by the end-to-end tests until the core runner exists.
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";

function env(dir, id, mode, cursor, extra = {}) {
  return {
    PATH: process.env.PATH, HOME: extra.HOME ?? process.env.HOME, USER: process.env.USER ?? "", LANG: "C.UTF-8", TZ: "UTC",
    TMPDIR: process.env.TMPDIR ?? "/tmp", SIGNALS_SOURCE: id, SIGNALS_MODE: mode, SIGNALS_CURSOR: cursor ?? "", SIGNALS_DIR: dir,
  };
}

const parseLines = (text) => text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));

/** Runs a poll source once: {code, lines, events, cursor, stderr}. */
export function runPoll(dir, { id = "fastmail-calendar", cursor = "", home } = {}) {
  const r = spawnSync("./source", [], { cwd: dir, env: env(dir, id, "poll", cursor, { HOME: home }), input: "", encoding: "utf8", timeout: 30_000 });
  const lines = parseLines(r.stdout);
  const cursors = lines.filter((l) => "cursor" in l);
  return { code: r.status, lines, events: lines.filter((l) => l.kind), cursor: cursors.at(-1)?.cursor ?? cursor, stderr: r.stderr };
}

/** Starts a push source: {lines, next(predicate, ms), stop(), exited}. */
export function startPush(dir, { id = "fastmail-mail", cursor = "", home } = {}) {
  const child = spawn("./source", [], { cwd: dir, env: env(dir, id, "push", cursor, { HOME: home }), stdio: ["ignore", "pipe", "pipe"] });
  const lines = [];
  const waiters = [];
  let stderr = "";
  child.stderr.on("data", (c) => (stderr += c));
  createInterface({ input: child.stdout }).on("line", (line) => {
    const obj = JSON.parse(line);
    lines.push(obj);
    for (const w of [...waiters]) if (w.pred(obj)) {
      waiters.splice(waiters.indexOf(w), 1);
      w.done(obj);
    }
  });
  const exited = new Promise((done) => child.on("exit", (code) => done(code)));
  return {
    lines,
    exited,
    get stderr() {
      return stderr;
    },
    /** The first line (already printed or still to come) matching pred, after index `from`. */
    next(pred, ms = 5000, from = 0) {
      const hit = lines.slice(from).find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((done, fail) => {
        const w = { pred, done: (v) => { clearTimeout(t); done(v); } };
        const t = setTimeout(() => {
          waiters.splice(waiters.indexOf(w), 1);
          fail(new Error(`timed out; lines: ${JSON.stringify(lines).slice(0, 2000)}; stderr: ${stderr.slice(-1000)}`));
        }, ms);
        waiters.push(w);
      });
    },
    stop() {
      child.kill("SIGTERM");
      return exited;
    },
  };
}

/** Runs a source's rules script on a batch: the parsed results. */
export function runRules(dir, events, { id = "fastmail-mail", now = Date.now(), config = {} } = {}) {
  const input = JSON.stringify({ source: id, now, config, events });
  const r = spawnSync("./rules", [], { cwd: dir, env: env(dir, id, "push", ""), input, encoding: "utf8", timeout: 10_000 });
  if (r.status !== 0) throw new Error(`rules failed: ${r.stderr}`);
  return JSON.parse(r.stdout).results;
}

/** Runs an action script: {code, out, stderr}. */
export function runAction(dir, name, input, { id = "fastmail-calendar", home } = {}) {
  const r = spawnSync(`./actions/${name}`, [input.action], { cwd: dir, env: env(dir, id, "poll", "", { HOME: home }), input: JSON.stringify(input), encoding: "utf8", timeout: 30_000 });
  return { code: r.status, out: r.stdout ? JSON.parse(r.stdout) : null, stderr: r.stderr };
}
