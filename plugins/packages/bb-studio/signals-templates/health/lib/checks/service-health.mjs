// Service health: JSON health endpoints ({ok, problems: [{kind, message}]}), plain status URLs, and
// the freshness of job audit logs read over ssh. Each finding is one problem line. Read-only.
import { ConfigError, hasCredentials, httpStatus, readSettingsCredentials, run, sshHost } from "../health.mjs";

const SAFE_DIR = /^\/[A-Za-z0-9_./-]+$/;
const SAFE_JOB = /^[A-Za-z0-9_.-]+$/;

async function healthTarget({ name, url }, token, timeoutMs) {
  let body = "";
  try {
    const res = await fetch(`${url.replace(/\/$/, "")}/api/health`, { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(timeoutMs) });
    body = await res.text();
  } catch { /* no answer */ }
  if (!body.trim()) return [`${name} (${url}): no answer from /api/health`];
  let health;
  try { health = JSON.parse(body); } catch { return [`${name}: /api/health returned non-JSON`]; }
  if (health?.ok && !(health.problems?.length)) return [];
  const problems = Array.isArray(health?.problems) && health.problems.length ? health.problems : [{ kind: "unknown", message: "ok=false" }];
  return problems.map((p) => `${name}: [${p?.kind}] ${p?.message || p?.detail || JSON.stringify(p).slice(0, 200)}`);
}

/** The audit freshness check: each job's last successful run must be within its hours. */
export function auditProblems(name, text, jobs, now = Date.now()) {
  const lines = {};
  const out = [];
  let job = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("== ")) {
      job = line.slice(3).trim();
      if (job === "PAUSED") out.push(`${name}: jobs are paused (the PAUSED file is set)`);
      lines[job] ??= [];
    } else if (job && line.trim()) lines[job].push(line);
  }
  for (const [jobName, hours] of Object.entries(jobs)) {
    if (!lines[jobName]?.length) { out.push(`${name}: ${jobName} has no audit log`); continue; }
    let lastOk = null;
    for (const line of lines[jobName]) {
      try { const row = JSON.parse(line); if (row?.ok) lastOk = row.finishedAt || row.startedAt || lastOk; } catch { /* not JSON */ }
    }
    if (!lastOk) { out.push(`${name}: ${jobName} has no recent success`); continue; }
    const age = (now - Date.parse(lastOk)) / 3_600_000;
    if (age > hours) out.push(`${name}: ${jobName} last succeeded ${Math.round(age)}h ago (expected within ${hours}h)`);
  }
  return out;
}

export async function check(settings, { quick = false } = {}) {
  const targets = settings.healthTargets ?? [];
  const statuses = settings.statusChecks ?? [];
  const audit = settings.audit ?? null;
  for (const t of [...targets, ...statuses]) if (typeof t?.name !== "string" || typeof t?.url !== "string" || !/^https?:\/\//.test(t.url)) throw new ConfigError("healthTargets and statusChecks: lists of {name, url}");
  const token = hasCredentials(settings) && settings.tokenKey ? readSettingsCredentials(settings, [settings.tokenKey])[settings.tokenKey] ?? "" : "";
  const auditCheck = async () => {
    if (!audit) return [];
    const jobs = audit.jobs ?? {};
    const host = sshHost(audit.host, "audit.host");
    if (!SAFE_DIR.test(audit.dir ?? "") || audit.dir.split("/").includes("..")) throw new ConfigError("audit.dir: an absolute path of plain names");
    if (!Object.keys(jobs).every((j) => SAFE_JOB.test(j) && j !== "." && j !== "..")) throw new ConfigError("audit.jobs: plain job names (no '/' or '..')");
    const remote = `[ -e ${audit.dir}/PAUSED ] && echo '== PAUSED'; for j in ${Object.keys(jobs).join(" ")}; do echo "== $j"; tail -n 50 ${audit.dir}/audit/$j.jsonl 2>/dev/null; done`;
    const ssh = audit.ssh ?? ["ssh", "-o", "ConnectTimeout=10", "-o", "BatchMode=yes"];
    const r = await run(ssh[0], [...ssh.slice(1), "--", host, remote], { timeoutMs: quick ? 15_000 : 60_000 });
    if (r.code !== 0) return [`${audit.name ?? "audit"}: can't read the audit logs over ssh`];
    return auditProblems(audit.name ?? "audit", r.out, jobs);
  };
  // All at once, so a quick run (Recheck) stays well under Signals' 30 s action limit.
  const results = await Promise.all([
    ...targets.map((t) => healthTarget(t, token, quick ? 8000 : 15_000)),
    ...statuses.map(async ({ name, url, status = 200 }) => {
      const got = await httpStatus(url, { timeoutMs: quick ? 8000 : 10_000 });
      return got === status ? [] : [`${name}: ${new URL(url).host} answered ${got ?? "000"}`];
    }),
    auditCheck(),
  ]);
  return { problems: results.flat().map((text) => ({ text })) };
}
