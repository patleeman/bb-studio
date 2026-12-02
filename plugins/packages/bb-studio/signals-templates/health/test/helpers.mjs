// Test helpers: install a template into a scratch Signals folder, run its scripts as Signals does
// (docs/signals.md: the source folder as cwd, only the listed environment), and fake commands.
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const TEMPLATES = join(dirname(fileURLToPath(import.meta.url)), "..");
export const scratch = () => mkdtempSync(join(tmpdir(), "signals-health-"));

/** Installs a template; returns its source folder. */
export function install(template, id, settings = {}, { owner = "thr_owner" } = {}) {
  const root = scratch();
  const file = join(root, "settings.in.json");
  writeFileSync(file, JSON.stringify(settings));
  execFileSync(join(TEMPLATES, "install"), ["--signals", root, "--template", template, "--id", id, "--owner", owner, "--settings", file]);
  return join(root, "sources", id);
}

const env = (dir, cursor) => ({ PATH: process.env.PATH, HOME: process.env.HOME ?? "/tmp", USER: "", LANG: "C.UTF-8", TZ: "UTC", TMPDIR: tmpdir(), SIGNALS_SOURCE: "t", SIGNALS_MODE: "poll", SIGNALS_CURSOR: cursor ?? "", SIGNALS_DIR: dir });

export function exec(dir, file, args = [], { cursor = "", input = "" } = {}) {
  return new Promise((done) => {
    const child = spawn(join(dir, file), args, { cwd: dir, env: env(dir, cursor), stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stderr.on("data", (c) => { err += c; });
    child.on("close", (code) => done({ code, out, err }));
    child.stdin.end(input);
  });
}

/** One poll run: {code, events, cursor, err}. The cursor stays when none is printed. */
export async function poll(dir, cursor = "") {
  const r = await exec(dir, "source", [], { cursor });
  const lines = r.out.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  return { code: r.code, events: lines.filter((l) => l.kind && l.kind !== "health.checked"), checked: lines.filter((l) => l.kind === "health.checked"), cursor: lines.filter((l) => "cursor" in l).at(-1)?.cursor ?? cursor, err: r.err };
}

export async function rules(dir, events, config = { owner: "thr_owner", name: "Test" }) {
  const r = await exec(dir, "rules", [], { input: JSON.stringify({ source: "t", now: Date.now(), config, events }) });
  return JSON.parse(r.out).results;
}

export async function action(dir, actionId, event) {
  const r = await exec(dir, "actions/recheck", [actionId], { input: JSON.stringify({ source: "t", action: actionId, edits: {}, event, item: { key: `signals:t:${event.id}` } }) });
  return { code: r.code, said: r.out ? JSON.parse(r.out) : null };
}

/** An HTTP server whose answer per path is set by the test: status, or body for JSON. */
export async function server() {
  const routes = new Map();
  const seen = [];
  const s = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization ?? null });
    const r = routes.get(req.url) ?? { status: 404, body: "" };
    res.writeHead(r.status, { "content-type": "application/json" });
    res.end(r.body ?? "");
  });
  await new Promise((done) => s.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${s.address().port}`;
  return { base, seen, set: (path, status, body = "") => routes.set(path, { status, body }), close: () => new Promise((done) => s.close(done)) };
}

/** A fake command: a node script printing `out` and exiting `code` (or what the state file says). */
export function fakeCommand(dir, name, body) {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}
