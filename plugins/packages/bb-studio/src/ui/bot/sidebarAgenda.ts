import type { BotAutomationView, BotScheduledView } from "../../contract";

/** Only the owning Bot's exact prefix is redundant in its sidebar. */
export function botItemName(name: string, botName: string): string {
  const prefix = `${botName} · `;
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

export function sidebarTime(at: number, now = Date.now()): string {
  const date = new Date(at);
  return date.toLocaleString(undefined, {
    ...(date.toDateString() === new Date(now).toDateString() ? {} : { weekday: "short" as const }),
    hour: "numeric", minute: "2-digit",
  });
}

export type SidebarAgendaItem = Pick<BotAutomationView, "id" | "name" | "nextRunAt" | "state" | "lastRunAt" | "scheduleText" | "machineName" | "machineOffline"> & {
  kind: BotAutomationView["kind"] | BotScheduledView["kind"];
  schedule: BotAutomationView["schedule"] | null;
};

/** Studio schedules can own several BB automations. Prefer the Studio row,
 * then retain plain BB jobs targeting the Bot or its owned threads. */
export function sidebarAgenda(items: BotAutomationView[], scheduled: BotScheduledView[] = []) {
  const represented = new Set(items.flatMap(item => [item.id, ...(item.bbIds ?? [])]));
  const merged: SidebarAgendaItem[] = [...items];
  for (const item of scheduled) {
    if (represented.has(item.id) || (item.kind === "heartbeat" && items.some(studio => studio.original))) continue;
    represented.add(item.id);
    merged.push({
      id: item.id, kind: item.kind, name: item.name,
      nextRunAt: item.enabled ? item.nextRunAt : null,
      state: item.enabled ? "active" : "paused", lastRunAt: null,
      schedule: null, scheduleText: item.cron ?? "",
    });
  }
  const done = (item: SidebarAgendaItem) => item.kind === "reminder" && item.schedule?.type === "once" && item.state !== "active";
  return {
    upcoming: merged.filter(item => !done(item)).sort((a, b) => (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity) || a.name.localeCompare(b.name)),
    done: merged.filter(done).sort((a, b) => (b.lastRunAt ?? 0) - (a.lastRunAt ?? 0)),
  };
}

export type RunnerOutcome = "paused" | "failed" | "reported" | "quiet" | null;

/**
 * A runner's last run: `text` in one line ("ran 9:05 AM · reported"; "ran"
 * so it doesn't read as the next run), and its parts.
 */
export function runnerLastRun(runner: { state: string; lastRunStatus?: string | null; lastRunAt: number | null; lastReportAt: number | null; lastLevel: string | null }): { text: string; failed: boolean; outcome: RunnerOutcome; at: number | null } {
  if (runner.state === "paused") return { text: "paused", failed: false, outcome: "paused", at: null };
  const failed = /fail|error/i.test(runner.lastRunStatus ?? "");
  if (!runner.lastRunAt) return { text: failed ? "failed" : "", failed, outcome: failed ? "failed" : null, at: null };
  // A previous report does not describe a later silent run.
  const reported = (runner.lastReportAt ?? 0) >= runner.lastRunAt && (runner.lastLevel === "tell" || runner.lastLevel === "urgent");
  const outcome = failed ? "failed" : reported ? "reported" : "quiet";
  return { text: `ran ${sidebarTime(runner.lastRunAt)} · ${outcome}`, failed, outcome, at: runner.lastRunAt };
}
