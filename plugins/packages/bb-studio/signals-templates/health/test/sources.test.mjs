// Each template installed and run as Signals runs it, against a local HTTP server and fake commands.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { action, fakeCommand, install, poll, rules, scratch, server } from "./helpers.mjs";

const servers = [];
after(() => Promise.all(servers.map((s) => s.close())));
const up = async () => { const s = await server(); servers.push(s); return s; };

test("uptime: down once, quiet while down, recheck fails then passes, recovery resolves it", async () => {
  const s = await up();
  s.set("/", 200); s.set("/api/health", 200); s.set("/probe", 200);
  const dir = install("uptime", "site", { urls: [{ url: `${s.base}/`, status: 200 }, { url: `${s.base}/api/health`, status: 200 }], offlineProbe: `${s.base}/probe`, tries: 2, gapSeconds: 0.01 });
  let r = await poll(dir);
  assert.equal(r.code, 0);
  assert.deepEqual(r.events, []);
  assert.deepEqual(r.checked.map((e) => e.summary), ["All clear"]);
  s.set("/api/health", 503);
  r = await poll(dir, r.cursor);
  assert.equal(r.events.length, 1);
  const down = r.events[0];
  assert.equal(down.kind, "health.down");
  assert.equal(down.summary, `${s.base}/api/health answered 503`);
  assert.ok(s.seen.every((x) => x.method === "GET"));
  const results = await rules(dir, [down]);
  assert.deepEqual(results[0], { id: down.id, result: "wake", priority: "urgent", note: "Down" });
  assert.deepEqual((await action(dir, "recheck", down)).said, { ok: false, note: `Still failing: ${s.base}/api/health answered 503` });
  r = await poll(dir, r.cursor);
  assert.deepEqual(r.events, []);
  assert.deepEqual(r.checked.map((e) => e.summary), [`1 open: ${s.base}/api/health answered 503`]);
  assert.equal((await rules(dir, r.checked))[0].result, "drop");
  const before = r.cursor;
  s.set("/api/health", 200);
  assert.deepEqual((await action(dir, "recheck", down)).said, { ok: true, note: "Healthy now" });
  r = await poll(dir, before);
  assert.deepEqual(r.events.map((e) => e.kind), ["health.recovered"]);
  assert.deepEqual(r.events[0].data.clears, [down.id]);
  const res = await rules(dir, r.events);
  assert.deepEqual(res[0].resolves, [down.id]);
  assert.equal(res[0].result, "digest");
});

test("uptime: an unreachable probe skips the run", async () => {
  const dir = install("uptime", "site", { urls: [{ url: "http://127.0.0.1:9/", status: 200 }], offlineProbe: "http://127.0.0.1:9/", tries: 1 });
  const r = await poll(dir, "keep");
  assert.equal(r.code, 0);
  assert.deepEqual(r.events, []);
  assert.equal(r.cursor, "keep");
  assert.deepEqual(r.checked, [], "a skipped run prints nothing");
  assert.match(r.err, /skipped: offline/);
});

test("uptime: bad settings exit 78", async () => {
  const dir = install("uptime", "site", { urls: [] });
  assert.equal((await poll(dir)).code, 78);
});

test("service-health: health endpoints with a bearer token, a status URL and audit logs over ssh", async () => {
  const s = await up();
  const root = scratch();
  writeFileSync(join(root, "keys.env"), "export HEALTH_TOKEN='tok-123'\nOTHER=x\n", { mode: 0o600 });
  const audit = fakeCommand(root, "ssh", `import { readFileSync } from "node:fs";
const mode = readFileSync(${JSON.stringify(join(root, "audit-mode"))}, "utf8").trim();
if (mode === "down") { console.error("Connection timed out"); process.exit(255); }
const now = new Date().toISOString();
console.log("== sync"); console.log(JSON.stringify({ ok: mode !== "stale", finishedAt: now }));`);
  writeFileSync(join(root, "audit-mode"), "fresh");
  s.set("/api/health", 200, JSON.stringify({ ok: true, problems: [] }));
  s.set("/status", 200);
  const dir = install("service-health", "svc", {
    credentialsFile: join(root, "keys.env"), tokenKey: "HEALTH_TOKEN",
    healthTargets: [{ name: "hub", url: s.base }], statusChecks: [{ name: "api", url: `${s.base}/status` }],
    audit: { name: "jobs", ssh: [audit], host: "user@host", dir: "/data", jobs: { sync: 3 } },
  });
  let r = await poll(dir);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.events, []);
  assert.equal(s.seen.find((x) => x.url === "/api/health").auth, "Bearer tok-123");
  assert.doesNotMatch(r.err, /tok-123/);
  s.set("/api/health", 200, JSON.stringify({ ok: false, problems: [{ kind: "sync", message: "3 sessions behind" }] }));
  s.set("/status", 502);
  writeFileSync(join(root, "audit-mode"), "stale");
  r = await poll(dir, r.cursor);
  assert.deepEqual(r.events.map((e) => e.summary).sort(), ["api: 127.0.0.1:" + new URL(s.base).port + " answered 502", "hub: [sync] 3 sessions behind", "jobs: sync has no recent success"].sort());
  writeFileSync(join(root, "audit-mode"), "down");
  s.set("/api/health", 200, "<html>");
  r = await poll(dir, r.cursor);
  const kinds = r.events.map((e) => `${e.kind} ${e.summary}`);
  assert.ok(kinds.includes("health.down jobs: can't read the audit logs over ssh"));
  assert.ok(kinds.includes("health.down hub: /api/health returned non-JSON"));
  assert.ok(kinds.some((k) => k.startsWith("health.recovered") && k.includes("hub: [sync]")));
});

test("heartbeat: usage meter through a fake CLI with a mapped key, and failed automation runs", async (t) => {
  try { execFileSync("sqlite3", ["-version"]); } catch { t.skip("no sqlite3"); return; }
  const root = scratch();
  writeFileSync(join(root, "keys.env"), "GO_KEY=secret-go\n", { mode: 0o600 });
  writeFileSync(join(root, "five"), "80");
  const cli = fakeCommand(root, "usage", `import { readFileSync } from "node:fs";
if (process.env.API_KEY !== "secret-go") { console.error("401 unauthorized"); process.exit(1); }
console.log("5-hour: " + readFileSync(${JSON.stringify(join(root, "five"))}, "utf8").trim() + "% left\\nWeekly: 60% left");`);
  const db = join(root, "automations.db");
  execFileSync("sqlite3", [db, "create table automations (id text, name text); create table automation_runs (automation_id text, status text, started_at integer, error text, output text); insert into automations values ('auto_a', 'Nightly sync');"]);
  const dir = install("heartbeat", "hb", {
    usage: { label: "Go", command: [cli], credentialsFile: join(root, "keys.env"), envMap: { API_KEY: "GO_KEY" }, fiveHourMinPercent: 20 },
    failedRuns: { db, windowMinutes: 120 },
  });
  let r = await poll(dir);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.events, []);
  writeFileSync(join(root, "five"), "12");
  execFileSync("sqlite3", [db, `insert into automation_runs values ('auto_a', 'failed', ${Date.now() - 60_000}, 'exit 1: boom', null);`]);
  r = await poll(dir, r.cursor);
  assert.deepEqual(r.events.map((e) => e.summary), ["Go 5-hour window: only 12% left", "Automation run failed: Nightly sync (auto_a): exit 1: boom"]);
  assert.doesNotMatch(JSON.stringify(r) , /secret-go/);
  writeFileSync(join(root, "five"), "15");
  r = await poll(dir, r.cursor);
  assert.deepEqual(r.events, [], "the same problems with other numbers are the same outage");
});

test("ssh-health: exit 0 is healthy, lines are problems, worse past 1.4x, the busy check skips, recovery wakes", async () => {
  const root = scratch();
  const state = join(root, "state");
  writeFileSync(state, JSON.stringify({ code: 0, out: "" }));
  const ssh = fakeCommand(root, "ssh", `import { readFileSync } from "node:fs";
const s = JSON.parse(readFileSync(${JSON.stringify(state)}, "utf8"));
const cmd = process.argv.at(-1);
if (cmd === "busy?") process.exit(s.busy ? 0 : 1);
if (s.out) console.log(s.out);
process.exit(s.code);`);
  const dir = install("ssh-health", "remote", { ssh: [ssh], host: "user@host", command: "health", busyCheck: "busy?" });
  let r = await poll(dir);
  assert.deepEqual(r.events, []);
  writeFileSync(state, JSON.stringify({ code: 1, out: "writer: spent $5.00 today\nqueue: stuck" }));
  r = await poll(dir, r.cursor);
  assert.deepEqual(r.events.map((e) => e.kind), ["health.down", "health.down"]);
  const first = r.events[0].id;
  writeFileSync(state, JSON.stringify({ code: 1, out: "writer: spent $7.20 today\nqueue: stuck" }));
  r = await poll(dir, r.cursor);
  assert.deepEqual(r.events.map((e) => [e.kind, e.id]), [["health.worse", `${first}.w1`]]);
  writeFileSync(state, JSON.stringify({ code: 0, out: "", busy: false }));
  const busy = r.cursor;
  writeFileSync(state, JSON.stringify({ code: 1, out: "container stopped", busy: true }));
  r = await poll(dir, busy);
  assert.deepEqual(r.events, []);
  assert.equal(r.cursor, busy);
  writeFileSync(state, JSON.stringify({ code: 0, out: "" }));
  r = await poll(dir, busy);
  assert.deepEqual(r.events.map((e) => e.kind), ["health.recovered", "health.recovered"]);
  const res = await rules(dir, r.events);
  assert.equal(res[0].result, "wake");
  assert.deepEqual(res[0].resolves, [first, `${first}.w1`]);
  const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
  assert.equal(settings.worseFactor, 1.4);
});

test("ssh hardening: a host read as an option or a job name with a path is refused (exit 78); '--' goes before the host", async () => {
  const root = scratch();
  const seen = join(root, "argv.json");
  const ssh = fakeCommand(root, "ssh", `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)));`);
  const bad = install("ssh-health", "remote", { ssh: [ssh], host: "-oProxyCommand=touch /tmp/x", command: "health" });
  assert.equal((await poll(bad)).code, 78);
  const ok = install("ssh-health", "remote", { ssh: [ssh, "-o", "BatchMode=yes"], host: "user@host", command: "health" });
  assert.equal((await poll(ok)).code, 0);
  assert.deepEqual(JSON.parse(readFileSync(seen, "utf8")), ["-o", "BatchMode=yes", "--", "user@host", "health"]);
  for (const audit of [
    { host: "-oProxyCommand=x", dir: "/data", jobs: { sync: 3 } },
    { host: "user@host", dir: "/data", jobs: { "../../etc/passwd": 3 } },
    { host: "user@host", dir: "/data", jobs: { "a/b": 3 } },
    { host: "user@host", dir: "/data/../etc", jobs: { sync: 3 } },
  ]) {
    const dir = install("service-health", "svc", { healthTargets: [], statusChecks: [], audit: { name: "jobs", ssh: [ssh], ...audit } });
    assert.equal((await poll(dir)).code, 78, JSON.stringify(audit));
  }
});
