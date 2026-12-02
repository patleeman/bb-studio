// Heartbeat: a usage meter's 5-hour window (through a CLI that prints "5-hour: N% left" and
// "Weekly:"), and failed automation runs in a recent window (bb's automations database, read-only).
import { ConfigError, expandHome, hasCredentials, readSettingsCredentials, run } from "../health.mjs";

export function usageProblems(label, output, minPercent) {
  if (!/Weekly:/.test(output)) return [`${label} usage check failed: ${output.trim().split("\n").slice(-2).join(" ").slice(0, 300) || "no output"}`];
  const m = /^5-hour: (\d+)% left/m.exec(output);
  return m && Number(m[1]) < minPercent ? [`${label} 5-hour window: only ${m[1]}% left`] : [];
}

async function usage(u, quick) {
  if (!Array.isArray(u.command) || !u.command.length) throw new ConfigError("usage.command: a command list");
  const env = { ...process.env };
  const map = u.envMap ?? {};
  if (hasCredentials(u) && Object.keys(map).length) {
    const values = readSettingsCredentials(u, Object.values(map));
    for (const [to, from] of Object.entries(map)) if (values[from]) env[to] = values[from];
  }
  const r = await run(u.command[0], u.command.slice(1), { env, timeoutMs: (quick ? 15 : u.timeoutSeconds ?? 60) * 1000 });
  const output = r.timedOut ? "timed out" : `${r.out}\n${r.err}`;
  return usageProblems(u.label ?? "Usage", output, u.fiveHourMinPercent ?? 20).map((text) => ({ text }));
}

async function failedRuns(f, now, quick) {
  const since = now - (f.windowMinutes ?? 120) * 60_000;
  const limit = Math.max(1, Math.min(50, f.limit ?? 8));
  const sql = `select a.id as id, a.name as name, substr(coalesce(r.error, r.output, ''), 1, 120) as why
    from automation_runs r join automations a on a.id = r.automation_id
    where r.status = 'failed' and r.started_at > ${Math.floor(since)} and r.started_at = (
      select max(r2.started_at) from automation_runs r2 where r2.automation_id = a.id and r2.status = 'failed')
    order by r.started_at desc limit ${limit}`;
  const r = await run(f.sqlite ?? "sqlite3", ["-readonly", "-json", expandHome(f.db), sql], { timeoutMs: quick ? 10_000 : 20_000 });
  if (r.code !== 0) return [{ key: "failed-runs:unreadable", text: `Automation runs can't be read: ${r.err.trim().split("\n").at(-1)?.slice(0, 200) ?? "error"}` }];
  const rows = r.out.trim() ? JSON.parse(r.out) : [];
  return rows.map((row) => ({ key: `failed-run:${row.id}`, text: `Automation run failed: ${row.name} (${row.id}): ${String(row.why).replace(/\s+/g, " ").trim()}` }));
}

export async function check(settings, { quick = false } = {}) {
  // Both at once, so a quick run (Recheck) stays well under Signals' 30 s action limit.
  const [a, b] = await Promise.all([
    settings.usage ? usage(settings.usage, quick) : [],
    settings.failedRuns?.db ? failedRuns(settings.failedRuns, Date.now(), quick) : [],
  ]);
  return { problems: [...a, ...b] };
}
