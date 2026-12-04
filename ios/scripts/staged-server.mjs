#!/usr/bin/env node
/**
 * Fast, isolated staged BB server for iOS UI tests (no Codex/Claude sign-in:
 * empty CODEX_HOME and CLAUDE_CONFIG_DIR of its own; never touches ~/.bb-studio,
 * ~/.bb, /Applications/BB Studio.app, or port 38986).
 *
 *   BB_STAGED_DIR=<tmp> [BB_STAGED_PORT=<free port>] node ios/scripts/staged-server.mjs start
 *   BB_STAGED_DIR=<tmp> node ios/scripts/staged-server.mjs stop
 *
 * Several can start at once, each with its own BB_STAGED_DIR: the steps that
 * share something (the port pair, the bb-app cache, the checkout's plugin
 * install and build) run one start at a time under a lock in the temp folder.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, open, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const iosRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(iosRoot, "..");
const stagedDir = resolve(process.env.BB_STAGED_DIR || join(tmpdir(), "bb-ios-staged"));
const binCacheDir = resolve(process.env.BB_STAGED_BIN_CACHE || join(tmpdir(), "bb-ios-staged-bin"));
const port = Number(process.env.BB_STAGED_PORT || "0");
const releaseFeedUrl = "https://github.com/get-bb/bb/releases/download/desktop-latest/latest-mac.yml";

// Safety: never allow stagedDir to overlap repoRoot, homedir, or ~/.bb*.
{
  const within = (child, parent) => !relative(parent, child).startsWith("..") && !relative(parent, child).startsWith(sep);
  const unsafe = [repoRoot, homedir(), process.cwd()].some((p) => within(p, stagedDir))
    || within(stagedDir, join(homedir(), ".bb"))
    || within(stagedDir, join(homedir(), ".bb-studio"));
  if (unsafe || stagedDir === dirname(stagedDir)) {
    throw new Error(`Refusing unsafe BB_STAGED_DIR: ${stagedDir}`);
  }
}

// Nothing of the caller's BB, and no provider sign-in or API key (Codex, Claude, OpenAI, Anthropic).
const INHERITED = /^(BB_|CLAUDE_|_CLAUDE_|CLAUDECODE$|ANTHROPIC_|CODEX_|OPENAI_)/;
const binDir = join(binCacheDir, "node_modules", ".bin");
const dataDir = join(stagedDir, "data");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Empty provider homes of its own: a staged turn never runs on the owner's Codex or Claude sign-in or lands in their history.
const providerHomes = { CODEX_HOME: join(stagedDir, "codex-home"), CLAUDE_CONFIG_DIR: join(stagedDir, "claude-home") };
function stagedEnv(extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !INHERITED.test(k)));
  return {
    ...env,
    PATH: `${binDir}:${process.env.PATH}`,
    BB_TELEMETRY: "0",
    BB_STUDIO_IMPORT_FROM: "off",
    ...providerHomes,
    ...extra,
  };
}

function run(cmd, args, { cwd = stagedDir, envExtra = {}, quiet = false } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, { cwd, env: stagedEnv(envExtra), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) return resolvePromise(stdout);
      reject(new Error(`${cmd} ${args.join(" ")} failed (${code}): ${stderr || stdout}`));
    });
    if (!quiet) child.stderr.pipe(process.stderr);
  });
}

function listening(candidate) {
  return new Promise((r) => {
    const socket = connect(candidate, "127.0.0.1");
    socket.once("connect", () => { socket.destroy(); r(true); });
    socket.once("error", () => r(false));
  });
}

function portFree(candidate) {
  return new Promise((r) => {
    const s = createServer();
    s.once("error", () => r(false));
    s.listen(candidate, "127.0.0.1", () => s.close(() => r(true)));
  });
}

async function pickPortPair(requested) {
  const candidates = requested ? [requested] : [];
  if (candidates.length === 0) {
    for (let i = 0; i < 30; i++) {
      const p = 49200 + Math.floor(Math.random() * 10000);
      if (p !== 38986 && p + 1 !== 38986) candidates.push(p);
    }
  }
  for (const p of candidates) {
    if (p === 38986 || p + 1 === 38986) throw new Error("Refusing live BB port 38986");
    if ((await portFree(p)) && (await portFree(p + 1))) return p;
  }
  throw new Error("Could not find a free consecutive loopback port pair");
}

// One start at a time through the shared steps: a lock folder in the temp
// folder holding the starter's pid. A lock whose pid is gone, or that still
// has no pid 60 s after it was made (its starter died before writing it), is
// taken over: by one waiter at a time (it makes `takeover` inside the lock),
// and only if the lock is still the one it judged dead (same inode).
const lockDir = join(tmpdir(), "bb-ios-staged-start.lock");
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}
function lockPid() {
  try {
    return Number(readFileSync(join(lockDir, "pid"), "utf8")) || 0;
  } catch {
    return 0;
  }
}
const statOrNull = (path) => stat(path).catch(() => null);

// Moves a dead lock aside; false when it isn't ours to take.
async function takeOver(seen) {
  const claim = join(lockDir, "takeover");
  try {
    await mkdir(claim);
  } catch (err) {
    if (err.code !== "EEXIST") return false;
    // Another waiter is taking over; one that died doing it leaves its claim.
    const old = await statOrNull(claim);
    if (old && Date.now() - old.birthtimeMs > 60_000) await rmdir(claim).catch(() => {});
    return false;
  }
  const now = await statOrNull(lockDir);
  const holder = lockPid();
  if (!now || now.ino !== seen.ino || (holder && alive(holder))) {
    await rmdir(claim).catch(() => {});
    return false;
  }
  const stale = `${lockDir}.stale-${process.pid}-${Date.now()}`;
  await rename(lockDir, stale);
  await rm(stale, { recursive: true, force: true });
  return true;
}

async function withStartLock(fn) {
  const deadline = Date.now() + 15 * 60_000;
  let waiting = false;
  for (;;) {
    try {
      await mkdir(lockDir);
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
    const seen = await statOrNull(lockDir);
    if (!seen) continue;
    const holder = lockPid();
    if (holder ? !alive(holder) : Date.now() - seen.birthtimeMs > 60_000) {
      if (await takeOver(seen)) continue;
    }
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${lockDir} (held by pid ${holder || "?"})`);
    if (!waiting) process.stdout.write(`Waiting for another staged start (pid ${holder || "?"})...\n`);
    waiting = true;
    await sleep(500);
  }
  await writeFile(join(lockDir, "pid"), String(process.pid));
  try {
    return await fn();
  } finally {
    // Only our own lock: a waiter may have taken it over had we looked dead.
    if (lockPid() === process.pid) {
      const done = `${lockDir}.done-${process.pid}-${Date.now()}`;
      await rename(lockDir, done).catch(() => {});
      await rm(done, { recursive: true, force: true });
    }
  }
}

async function ensureBbApp() {
  const bbAppBin = join(binDir, "bb-app");
  if (existsSync(bbAppBin)) return;
  await mkdir(binCacheDir, { recursive: true });
  let version = process.env.BB_STABLE_VERSION;
  if (!version) {
    const res = await fetch(releaseFeedUrl);
    if (!res.ok) throw new Error(`GET ${releaseFeedUrl} failed: ${res.status}`);
    version = /^version:\s*(\S+)\s*$/m.exec(await res.text())?.[1];
    if (!version) throw new Error(`No version in ${releaseFeedUrl}`);
  }
  process.stdout.write(`Installing bb-app@${version} into ${binCacheDir}\n`);
  await run("npm", ["install", "--prefix", binCacheDir, `bb-app@${version}`, "--no-audit", "--no-fund"], { cwd: binCacheDir });
}

async function healthy(serverUrl) {
  try {
    return (await fetch(`${serverUrl}/health`)).ok;
  } catch {
    return false;
  }
}

async function rpc(serverUrl, pluginId, method, body) {
  const res = await fetch(`${serverUrl}/api/v1/plugins/${pluginId}/rpc/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!json.ok) throw new Error(`${pluginId}.${method} failed: ${JSON.stringify(json)}`);
  return json.result;
}

async function stop() {
  const infoPath = join(stagedDir, "instance.json");
  if (existsSync(infoPath)) {
    try {
      const info = JSON.parse(readFileSync(infoPath, "utf8"));
      if (info.launcherPid) {
        try { process.kill(-info.launcherPid, "SIGTERM"); } catch {}
        try { process.kill(info.launcherPid, "SIGTERM"); } catch {}
        await sleep(500);
        try { process.kill(-info.launcherPid, "SIGKILL"); } catch {}
      }
    } catch {}
  }
  await rm(stagedDir, { recursive: true, force: true });
}

async function start() {
  const serverUrl = await withStartLock(boot);
  await seed(serverUrl);
}

// The shared steps, under the lock: until the server listens on both ports
// no other start may pick them, and the plugins build into the checkout.
async function boot() {
  const chosenPort = await pickPortPair(port || 0);
  const serverUrl = `http://127.0.0.1:${chosenPort}`;
  await mkdir(stagedDir, { recursive: true });
  for (const home of Object.values(providerHomes)) await mkdir(home, { recursive: true });
  await ensureBbApp();

  const log = await open(join(stagedDir, "launcher.log"), "a");
  const launcher = spawn(
    join(binDir, "bb-app"),
    ["--bundled", "--data-dir", dataDir, "--server-port", String(chosenPort), "--host-daemon-port", String(chosenPort + 1)],
    { cwd: stagedDir, detached: true, stdio: ["ignore", log.fd, log.fd], env: stagedEnv() },
  );
  await new Promise((res, rej) => {
    launcher.once("spawn", res);
    launcher.once("error", rej);
  });
  launcher.unref();
  await log.close();

  await writeFile(
    join(stagedDir, "instance.json"),
    JSON.stringify({ kind: "bb-ios-staged", directory: stagedDir, dataDir, port: chosenPort, serverUrl, launcherPid: launcher.pid }, null, 2),
  );

  const startedAt = Date.now();
  while (!(await healthy(serverUrl))) {
    if (Date.now() - startedAt > 90_000) {
      throw new Error(`Staged BB did not become healthy; see ${join(stagedDir, "launcher.log")}`);
    }
    await sleep(500);
  }
  // The host daemon's port too: the lock holds until both are taken.
  while (!(await listening(chosenPort + 1))) {
    if (Date.now() - startedAt > 90_000) {
      throw new Error(`Staged BB's host daemon did not listen on ${chosenPort + 1}; see ${join(stagedDir, "launcher.log")}`);
    }
    await sleep(500);
  }

  const bbEnv = { BB_DATA_DIR: dataDir, BB_SERVER_URL: serverUrl };
  const bb = async (...args) => JSON.parse(await run(join(binDir, "bb"), [...args, "--json"], { envExtra: bbEnv, quiet: true }));

  await bb("settings", "general", "onboardingCompletedAt", new Date().toISOString());

  // Install Studio & Mobile plugins from this checkout (packages/*/dist is gitignored).
  const pluginsDir = join(repoRoot, "plugins");
  if (!existsSync(join(pluginsDir, "packages", "bb-studio", "node_modules"))) {
    process.stdout.write("Installing plugin workspace dependencies...\n");
    await run("pnpm", ["install", "--frozen-lockfile"], { cwd: pluginsDir });
  }
  for (const pkg of ["bb-studio", "bb-studio-mobile"]) {
    const pkgDir = join(pluginsDir, "packages", pkg);
    process.stdout.write(`Installing local ${pkg}...\n`);
    await run(join(binDir, "bb"), ["plugin", "install", pkgDir, "--yes"], { envExtra: bbEnv, quiet: true });
  }
  return serverUrl;
}

// This server's own fixtures: no lock.
async function seed(serverUrl) {
  const bbEnv = { BB_DATA_DIR: dataDir, BB_SERVER_URL: serverUrl };
  const bb = async (...args) => JSON.parse(await run(join(binDir, "bb"), [...args, "--json"], { envExtra: bbEnv, quiet: true }));

  // Wait for Studio RPC to be ready after plugin install.
  const rpcStart = Date.now();
  while (true) {
    try {
      await rpc(serverUrl, "studio", "pages.tree", {});
      break;
    } catch {
      if (Date.now() - rpcStart > 30_000) break;
      await sleep(500);
    }
  }

  // Seed a tiny git project + demo thread + page + 3 mini apps.
  const projDir = join(stagedDir, "demo-project");
  await mkdir(projDir, { recursive: true });
  await writeFile(join(projDir, "README.md"), "# Staged QA Project\n\nSeeded for iOS staged UI tests.\n");
  await run("git", ["init", "-q"], { cwd: projDir, quiet: true });
  await run("git", ["add", "README.md"], { cwd: projDir, quiet: true });
  await run("git", ["-c", "user.name=Staged", "-c", "user.email=staged@example.test", "commit", "-qm", "Init"], { cwd: projDir, quiet: true });

  const [machine] = await bb("machine", "list");
  const project = await bb("project", "create", "--name", "Staged QA", "--root", projDir, "--machine", machine.id);
  const thread = await bb("thread", "spawn", "--project", project.id, "--title", "Staged QA Thread", "--prompt", "Staged QA sample thread.", "--send-at", "30d");

  // Seed a second thread with a real sent user message (not scheduled) on a project-checkout
  // environment so message-menu tests, Files & changes, and New Thread workspace choices all work.
  let sentThreadId = "";
  try {
    const res = await fetch(`${serverUrl}/api/v1/threads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectId: project.id,
        origin: "app",
        title: "Staged QA Sent Thread",
        environment: {
          type: "provider",
          environmentProviderId: "project-checkout",
          machine: { type: "existing", hostId: machine.id },
          inputs: {},
        },
        input: [{ type: "text", text: "Staged QA sent message with enough text to inspect sent time.", mentions: [] }],
      }),
    });
    const sent = await res.json();
    sentThreadId = sent?.id || sent?.thread?.id || "";
    // Wait briefly for the project-checkout environment to reach status "ready".
    const envDeadline = Date.now() + 15_000;
    while (Date.now() < envDeadline) {
      const envs = await (await fetch(`${serverUrl}/api/v1/environments?projectId=${encodeURIComponent(project.id)}`)).json();
      if (Array.isArray(envs) && envs.some((e) => e.environmentProviderId === "project-checkout" && e.status === "ready")) break;
      await sleep(300);
    }
  } catch (err) {
    process.stderr.write(`Warning: could not seed sent thread: ${err?.message || err}\n`);
  }

  let botId = "";
  if (process.env.BB_STAGED_SKIP_BOT !== "1") {
    try {
      const bot = await rpc(serverUrl, "studio", "bot_create", {
        name: "Staged Bot",
        avatar: "🤖",
        threadId: thread.id,
      });
      botId = bot?.id || bot?.bot?.id || "";
    } catch {}
  }

  let pageId = "";
  try {
    const created = await rpc(serverUrl, "studio", "pages.create", {
      projectId: null,
      parentId: null,
      title: "Staged QA Page",
      markdown: "# Staged QA Page\n\nShip it",
    });
    pageId = created?.page?.id || created?.id || "";
    if (pageId) {
      const blocksRes = await rpc(serverUrl, "studio", "pages.commentBlocks", { id: pageId });
      const blockId = blocksRes?.blocks?.[0]?.id;
      if (blockId) {
        await rpc(serverUrl, "studio", "pages.commentCreate", {
          id: pageId,
          block: blockId,
          text: "Is this final?",
        });
      }
    }
  } catch {}

  // Seed a playable 2-segment (2 × 35s) M4A recording for playback, Studio paging, and embeds tests.
  let recordingId = "";
  try {
    const wavPath = join(stagedDir, "qa-silence.wav");
    const m4aPath = join(stagedDir, "qa-silence.m4a");
    await run("python3", ["-c", `import wave, sys; w = wave.open(sys.argv[1], "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(8000); w.writeframes(b"\\x00\\x00" * 8000 * 35); w.close()`, wavPath], { quiet: true });
    await run("afconvert", ["-f", "m4af", "-d", "aac", wavPath, m4aPath], { quiet: true });
    const audioBase64 = readFileSync(m4aPath).toString("base64");
    const rec = await rpc(serverUrl, "studio", "recordings.recording_create", { kind: "recording", projectId: project.id, threadId: null });
    recordingId = rec?.id || "";
    if (recordingId) {
      await rpc(serverUrl, "studio", "recordings.recording_rename", { id: recordingId, title: "Staged QA Recording" });
      const now = Date.now();
      for (let i = 0; i < 2; i++) {
        await rpc(serverUrl, "studio", "recordings.segment_put", {
          recordingId,
          sessionId: "qasess01",
          index: i,
          startedAt: now - (2 - i) * 35_000,
          durationMs: 35_000,
          mimeType: "audio/mp4",
          audioBase64,
        });
      }
      // Use "paused" rather than "finishing" so silent audio isn't discarded as an empty recording.
      await rpc(serverUrl, "studio", "recordings.recording_state", { id: recordingId, status: "paused" });
    }
  } catch (err) {
    process.stderr.write(`Warning: could not seed staged recording: ${err?.message || err}\n`);
  }

  // Seed a "Daily" automation for Automations UI tests.
  let automationId = "";
  try {
    const auto = await rpc(serverUrl, "automations", "automations_create", {
      projectId: project.id,
      name: "Daily",
      enabled: true,
      trigger: { triggerType: "schedule", cron: "0 9 * * *", timezone: "UTC" },
      origin: "app",
      execution: {
        mode: "agent",
        prompt: "Staged QA daily check.",
        providerId: "codex",
        model: "gpt-5.4",
        reasoningLevel: "medium",
        permissionMode: "auto",
        environment: { type: "project-default" },
      },
    });
    automationId = auto?.id || auto?.automation?.id || "";
  } catch (err) {
    process.stderr.write(`Warning: could not seed staged automation: ${err?.message || err}\n`);
  }

  let miniIds = "";
  try {
    miniIds = (await run("python3", ["-I", join(iosRoot, "scripts", "seed-staged-minis.py"), serverUrl], { quiet: true })).trim();
  } catch {}

  const firstMini = miniIds.split(",").filter(Boolean)[0] || "";
  await writeFile(
    join(stagedDir, "capture.env"),
    [
      `export BB_SERVER_URL=${serverUrl}`,
      `export BB_DATA_DIR="${dataDir}"`,
      `export TEST_RUNNER_BBGO_QA_SERVER=${serverUrl}`,
      `export TEST_RUNNER_BBGO_QA_THREAD=${thread.id}`,
      sentThreadId ? `export TEST_RUNNER_BBGO_QA_SENT_THREAD=${sentThreadId}` : "",
      botId ? `export TEST_RUNNER_BBGO_QA_BOT=${botId}` : "",
      pageId ? `export TEST_RUNNER_BBGO_QA_PAGE=${pageId}` : "",
      recordingId ? `export TEST_RUNNER_BBGO_QA_RECORDING=${recordingId}` : "",
      miniIds ? `export TEST_RUNNER_BBGO_QA_MINI_IDS=${miniIds}` : "",
      firstMini ? `export TEST_RUNNER_BBGO_QA_MINI=${firstMini}` : "",
    ].filter(Boolean).join("\n") + "\n",
  );
  process.stdout.write(`Staged BB ready at ${serverUrl} (bot=${botId || "none"}, thread=${thread.id}, sent=${sentThreadId || "none"}, page=${pageId || "none"}, rec=${recordingId || "none"}, auto=${automationId || "none"}, minis=${miniIds || "none"})\n`);
}

const cmd = process.argv[2];
if (cmd === "start") {
  start().catch(async (err) => {
    console.error(err);
    await stop().catch(() => {});
    process.exit(1);
  });
} else if (cmd === "stop") {
  stop().catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else {
  console.error("Usage: staged-server.mjs <start|stop>");
  process.exit(2);
}
