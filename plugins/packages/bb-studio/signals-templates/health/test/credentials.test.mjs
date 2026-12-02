// credentialsCommand (lib/credentials.mjs): the shared helper on its own, then through installed sources.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { COMMAND_MAX_BYTES, CredentialsError, commandArgv, hasCredentials, parseEnv, readCredentials, readEnvCommand } from "../lib/credentials.mjs";
import { readSecret, readSecrets } from "../../fastmail/lib/util.mjs";
import { ConfigError, readEnvFile, readSettingsCredentials } from "../lib/health.mjs";
import { fakeCommand, install, poll, scratch, server, TEMPLATES } from "./helpers.mjs";

const SECRET = "s3cret-value-9f1";
const ENV_TEXT = `# from the store\nexport HEALTH_TOKEN='${SECRET}'\nGO_KEY="go ${SECRET}"\nPLAIN=v1   # comment\n  OTHER = x\nnot a line\n`;
const servers = [];
after(() => Promise.all(servers.map((s) => s.close())));

/** A fake `secret env` command: prints KEY=VALUE lines, or fails or hangs as told. */
function secretCommand(root, name = "secret") {
  return fakeCommand(root, name, `
const mode = process.argv[2];
if (mode === "fail") { console.log("HEALTH_TOKEN=${SECRET}"); console.error("stderr ${SECRET}"); process.exit(3); }
if (mode === "hang") setTimeout(() => {}, 60_000);
else if (mode === "big") process.stdout.write("X=" + "a".repeat(${COMMAND_MAX_BYTES * 2}) + "\\n");
else if (mode === "args") process.stdout.write(process.argv.slice(3).map((a, i) => "ARG" + i + "='" + a + "'").join("\\n") + "\\n");
else process.stdout.write(${JSON.stringify(ENV_TEXT)});`);
}

test("the two copies of credentials.mjs are identical", () => {
  assert.equal(readFileSync(join(TEMPLATES, "lib", "credentials.mjs"), "utf8"), readFileSync(join(TEMPLATES, "..", "fastmail", "lib", "credentials.mjs"), "utf8"));
});

test("a command's KEY=VALUE output parses exactly as the file does (export, quotes, comments)", () => {
  const root = scratch();
  const cmd = secretCommand(root);
  const keys = ["HEALTH_TOKEN", "GO_KEY", "PLAIN", "OTHER", "MISSING"];
  const fromCommand = readEnvCommand([cmd, "env", "x"], keys);
  assert.deepEqual(fromCommand, { HEALTH_TOKEN: SECRET, GO_KEY: `go ${SECRET}`, PLAIN: "v1", OTHER: "x" });
  const file = join(root, "same.env");
  writeFileSync(file, ENV_TEXT);
  assert.deepEqual(readEnvFile(file, keys), fromCommand);
  assert.deepEqual(parseEnv("A=1\n", ["A"]), { A: "1" });
});

test("a failing command: basename and exit code only, never its stdout or stderr", () => {
  const root = scratch();
  const cmd = secretCommand(root, "secret-store");
  assert.throws(() => readEnvCommand([cmd, "fail"], ["HEALTH_TOKEN"]), (error) => {
    assert.ok(error instanceof CredentialsError);
    assert.equal(error.message, "the credentials command secret-store failed: exit 3");
    assert.doesNotMatch(error.message, new RegExp(`${SECRET}|${root}`));
    return true;
  });
  assert.throws(() => readEnvCommand([join(root, "nope")], ["A"]), /the credentials command nope failed: couldn't start \(ENOENT\)/);
});

test("a hanging command is killed at the timeout", () => {
  const cmd = secretCommand(scratch());
  const started = Date.now();
  assert.throws(() => readEnvCommand([cmd, "hang"], ["A"], { timeoutMs: 300 }), /the credentials command secret failed: timed out/);
  assert.ok(Date.now() - started < 10_000);
});

test("too much output is refused", () => {
  const cmd = secretCommand(scratch());
  assert.throws(() => readEnvCommand([cmd, "big"], ["X"]), /printed more than \d+ bytes/);
});

test("argv goes to the command as is: no shell, so ; and $() do nothing", () => {
  const root = scratch();
  const cmd = secretCommand(root);
  const marker = join(root, "pwned");
  const hostile = [`; touch ${marker}`, `$(touch ${marker})`, `\`touch ${marker}\``, "| cat", "&& echo hi"];
  const got = readEnvCommand([cmd, "args", ...hostile], hostile.map((_, i) => `ARG${i}`));
  assert.deepEqual(Object.values(got), hostile);
  assert.equal(existsSync(marker), false);
  // A whole shell line as argv[0] is not run either: it isn't a file.
  assert.throws(() => readEnvCommand([`/bin/sh -c 'touch ${marker}'`], ["A"]), /couldn't start/);
  assert.equal(existsSync(marker), false);
});

test("credentialsCommand must be a list whose first item is an absolute path", () => {
  for (const bad of ["/usr/bin/env secret", [], ["secret", "env"], ["./secret"], ["~/bin/secret"], [1], ["/bin/x\0y"]]) {
    assert.throws(() => commandArgv(bad), CredentialsError, JSON.stringify(bad));
  }
  assert.deepEqual(commandArgv(["/bin/echo", "x"]), ["/bin/echo", "x"]);
});

test("the command wins over credentialsFile; neither gives {}; failures are ConfigErrors in health", () => {
  const root = scratch();
  const cmd = secretCommand(root);
  let fileRead = false;
  const readFile = () => { fileRead = true; return { HEALTH_TOKEN: "from-file" }; };
  assert.deepEqual(readCredentials({ credentialsCommand: [cmd], credentialsFile: "/nonexistent.env" }, ["HEALTH_TOKEN"], readFile), { HEALTH_TOKEN: SECRET });
  assert.equal(fileRead, false);
  assert.deepEqual(readCredentials({ credentialsFile: "/x.env" }, ["HEALTH_TOKEN"], readFile), { HEALTH_TOKEN: "from-file" });
  assert.deepEqual(readCredentials({}, ["HEALTH_TOKEN"], readFile), {});
  assert.throws(() => readSettingsCredentials({ credentialsCommand: [cmd, "fail"] }, ["HEALTH_TOKEN"]), ConfigError);
  assert.throws(() => readSettingsCredentials({ credentialsCommand: ["secret"] }, ["HEALTH_TOKEN"]), ConfigError);
});

test("service-health: the token comes from credentialsCommand; a failing command exits 78 without leaking", async () => {
  const s = await server();
  servers.push(s);
  s.set("/api/health", 200, JSON.stringify({ ok: true, problems: [] }));
  const root = scratch();
  const cmd = secretCommand(root, "secret");
  const dir = install("service-health", "svc", {
    credentialsCommand: [cmd, "env", "health"], credentialsFile: join(root, "missing.env"), tokenKey: "HEALTH_TOKEN",
    healthTargets: [{ name: "hub", url: s.base }], statusChecks: [],
  });
  let r = await poll(dir);
  assert.equal(r.code, 0, r.err);
  assert.equal(s.seen.find((x) => x.url === "/api/health").auth, `Bearer ${SECRET}`);
  assert.doesNotMatch(JSON.stringify(r), new RegExp(SECRET));

  const settingsPath = join(dir, "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  writeFileSync(settingsPath, JSON.stringify({ ...settings, credentialsCommand: [cmd, "fail"] }));
  r = await poll(dir);
  assert.equal(r.code, 78);
  assert.equal(r.err.trim(), "config: the credentials command secret failed: exit 3");
  assert.doesNotMatch(JSON.stringify(r), new RegExp(SECRET));

  writeFileSync(settingsPath, JSON.stringify({ ...settings, credentialsCommand: ["secret", "env"] }));
  r = await poll(dir);
  assert.equal(r.code, 78);
  assert.match(r.err, /absolute path/);
});

test("heartbeat: envMap values from credentialsCommand reach the usage CLI", async () => {
  const root = scratch();
  const cmd = secretCommand(root);
  const cli = fakeCommand(root, "usage", `if (process.env.API_KEY !== "go ${SECRET}") { console.error("401"); process.exit(1); }
console.log("5-hour: 80% left\\nWeekly: 60% left");`);
  // failedRuns off: the template's default db is under HOME, which a clean env lacks.
  const dir = install("heartbeat", "hb", { usage: { label: "Go", command: [cli], credentialsCommand: [cmd], envMap: { API_KEY: "GO_KEY" } }, failedRuns: null });
  const r = await poll(dir);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.events, []);
  assert.doesNotMatch(JSON.stringify(r), new RegExp(SECRET));
});

test('an empty credentialsCommand ("" or []) counts as unset: the file is read', () => {
  const readFile = () => ({ A: "from-file" });
  for (const empty of ["", [], null, undefined]) {
    assert.deepEqual(readCredentials({ credentialsCommand: empty, credentialsFile: "/x.env" }, ["A"], readFile), { A: "from-file" });
    assert.deepEqual(readCredentials({ credentialsCommand: empty }, ["A"], readFile), {});
    assert.equal(hasCredentials({ credentialsCommand: empty }), false);
  }
  assert.equal(hasCredentials({ credentialsCommand: ["/bin/x"] }), true);
});

test("Fastmail files keep readSecret's rules; only command output uses parseEnv (docs/signals-fastmail.md)", () => {
  const root = scratch();
  const file = join(root, "fm.env");
  writeFileSync(file, `export TOKEN='abc'\nQUOTED="x y"\nCOMMENTED=v1 # note\nEMPTY=\n`);
  // Unchanged file behaviour: quotes stripped, every space removed, no comment handling, empty is null.
  assert.equal(readSecret(file, "TOKEN"), "abc");
  assert.deepEqual(readSecrets({ credentialsFile: file }, ["TOKEN", "QUOTED", "COMMENTED", "EMPTY", "MISSING"]), { TOKEN: "abc", QUOTED: "xy", COMMENTED: "v1#note", EMPTY: null, MISSING: null });
  // The same text from a command follows readEnvFile's rules.
  const cmd = fakeCommand(root, "fm-secret", `process.stdout.write(${JSON.stringify("export TOKEN='abc'\nQUOTED=\"x y\"\nCOMMENTED=v1 # note\nEMPTY=\n")});`);
  assert.deepEqual(readSecrets({ credentialsCommand: [cmd], credentialsFile: file }, ["TOKEN", "QUOTED", "COMMENTED", "EMPTY"]), { TOKEN: "abc", QUOTED: "x y", COMMENTED: "v1", EMPTY: null });
});
