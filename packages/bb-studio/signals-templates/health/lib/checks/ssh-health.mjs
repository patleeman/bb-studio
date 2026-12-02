// A remote health command over ssh: exit 0 is healthy; otherwise each output line is a problem.
// When the busy check exits 0 (a backup is running, say), the run is skipped.
import { ConfigError, run, sshHost } from "../health.mjs";

export async function check(settings, { quick = false } = {}) {
  const ssh = settings.ssh ?? ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15"];
  const host = sshHost(settings.host);
  if (typeof settings.command !== "string" || !settings.command) throw new ConfigError("command is required");
  // Quick (Recheck, under Signals' 30 s action limit): 15 s for the command and 8 s for the busy check.
  const seconds = quick ? 15 : settings.timeoutSeconds ?? 100;
  const r = await run(ssh[0], [...ssh.slice(1), "--", host, settings.command], { timeoutMs: seconds * 1000 });
  if (r.code === 0 && !r.timedOut) return { problems: [] };
  const lines = r.timedOut
    ? [`health: the health command did not answer within ${seconds} s (the host busy, or its database waiting on a lock)`]
    : `${r.out}\n${r.err}`.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!lines.length) lines.push(`health: the health command exited ${r.code}`);
  if (settings.busyCheck) {
    const busy = await run(ssh[0], [...ssh.slice(1), "--", host, settings.busyCheck], { timeoutMs: quick ? 8000 : 20_000 });
    if (busy.code === 0) return { skip: `busy check matched; not reporting: ${lines.join(" | ").slice(0, 300)}` };
  }
  return { problems: lines.map((text) => ({ text })) };
}
