// The Bot's runners (src/runners.ts) in its sidebar and Info tab: each
// runner's name, schedule, next run, state and last report; pause or resume,
// Run now, edit (name, job, schedule), delete; New runner; and Adopt as
// runner for threads the Bot started that an automation wakes. Opening a
// runner opens its thread as a BB thread.
import type { RunnerView } from "../../contract";
import { describeCron } from "../../schedule";
import { useLive, type Cadence } from "../live";
import { Elapsed, ProviderStatusMark, runnerStatusTone, runningLabel, type ProviderCatalogEntry } from "./ProviderStatusMark";

import { botItemName, runnerLastRun, sidebarTime, type RunnerOutcome } from "./sidebarAgenda";

export const useRunners = (botId: string) => useLive("bot_runners", { botId }, { pollMs: 15_000 });

const CADENCE: Record<Cadence, string> = {
  every5minutes: "Every 5 min", every15minutes: "Every 15 min", every30minutes: "Every 30 min", hourly: "Hourly", every2hours: "Every 2 h",
  every6hours: "Every 6 h", daily: "Daily", weekdays: "Weekdays", weekly: "Mondays", custom: "Custom",
};
export function scheduleLabel(schedule: RunnerView["schedule"]): string {
  if (schedule.cadence === "custom") return schedule.cron ? describeCron(schedule.cron) : "Custom";
  return ["daily", "weekdays", "weekly"].includes(schedule.cadence) ? `${CADENCE[schedule.cadence]} ${schedule.time}` : CADENCE[schedule.cadence];
}
const at = (time: number) => new Date(time).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
const LEVEL: Record<NonNullable<RunnerView["lastLevel"]>, string> = { log: "Logged", tell: "Told you", urgent: "Urgent" };
/** Hover text: schedule, next run, last report. */
export function runnerTitle(runner: RunnerView): string {
  return [
    `${runner.name}: ${scheduleLabel(runner.schedule)}${runner.state === "paused" ? " (paused)" : ""}`,
    runner.nextRunAt ? `Next run ${at(runner.nextRunAt)}` : null,
    runner.lastReport ? `${LEVEL[runner.lastLevel ?? "log"]}${runner.lastReportAt ? ` ${at(runner.lastReportAt)}` : ""}: ${runner.lastReport}` : runner.lastRunAt ? `Last run ${at(runner.lastRunAt)}, nothing to report` : null,
  ].filter(Boolean).join("\n");
}

const OUTCOME_TEXT: Record<NonNullable<RunnerOutcome>, string> = { paused: "text-muted-foreground", quiet: "text-muted-foreground", reported: "text-muted-foreground", failed: "text-destructive" };

/** The runner's state, the same in the sidebar and Bot info: running only mid-run; failed when its last run did. */
export function runnerTone(runner: RunnerView) {
  if (runner.machineOffline) return "waiting" as const;
  const tone = runnerStatusTone(runner.state, runner.running);
  return tone === "idle" && runner.state === "active" && runnerLastRun(runner).failed ? "failed" as const : tone;
}

/** What a runner's row says on its right, and to a screen reader. */
export function runnerSummary(runner: RunnerView): { label: string; next: string | null; outcome: RunnerOutcome } {
  const last = runnerLastRun(runner);
  if (runner.machineOffline) return { label: `${runner.machineName ?? "Its machine"} is offline`, next: null, outcome: null };
  if (runner.state === "paused") return { label: "Paused", next: null, outcome: "paused" };
  const outcome = last.outcome === "paused" ? null : last.outcome;
  const next = runner.nextRunAt ? sidebarTime(runner.nextRunAt) : null;
  const label = [next ? `Next run ${next}` : null, outcome ? `last run ${outcome}` : null].filter(Boolean).join(", ") || "Idle";
  return { label: label[0]!.toUpperCase() + label.slice(1), next, outcome };
}

/** The right side of a runner's row: running (a ticking clock), offline, paused, or "next 5:15 PM · quiet". */
function RunnerState({ runner, running }: { runner: RunnerView; running: boolean }) {
  if (running) return runner.runningSince ? <Elapsed since={runner.runningSince} className="text-success" /> : <span className="shrink-0 text-success">running</span>;
  if (runner.machineOffline) return <span className="shrink-0 text-warning">offline</span>;
  const summary = runnerSummary(runner);
  if (summary.outcome === "paused") return <span className="shrink-0 text-muted-foreground">paused</span>;
  return (
    <span className="flex min-w-0 shrink-0 items-baseline gap-1 tabular-nums text-muted-foreground">
      {/* The name keeps the room: on a narrow row "next 10:00 PM · quiet" is "10:00 PM", and only a failure stays; the rest is in the tooltip. */}
      {summary.next ? <span className="text-foreground/70"><span className="@max-[19rem]/runner:hidden">next </span>{summary.next}</span> : null}
      {summary.outcome ? <span className={`${OUTCOME_TEXT[summary.outcome]} ${summary.outcome === "failed" || !summary.next ? "" : "@max-[19rem]/runner:hidden"}`}>{summary.next ? "· " : ""}{summary.outcome}</span> : null}
    </span>
  );
}

/**
 * A runner in the Bots sidebar, under Runners.
 * Between runs: a dimmed logo and "next 5:15 PM · quiet". Mid-run it looks
 * like a running thread: the turning ring and a ticking clock.
 */
export function RunnerSidebarRow({ runner, active, onOpen, providers, fallbackProviderId, botName }: { botName: string; runner: RunnerView; active: boolean; onOpen(runner: RunnerView): void; providers: readonly ProviderCatalogEntry[]; fallbackProviderId?: string | null }) {
  const tone = runnerTone(runner);
  const running = tone === "running";
  return (
    <button type="button" data-runner={runner.id} aria-current={active ? "true" : undefined} title={runnerTitle(runner)} disabled={!runner.threadId} onClick={() => onOpen(runner)}
      className="@container/runner flex h-7 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-[13px] hover:bg-state-hover disabled:hover:bg-transparent aria-[current]:bg-state-active">
      <ProviderStatusMark providerId={runner.providerId ?? fallbackProviderId} tone={tone} providers={providers} label={running ? runningLabel(runner.runningSince) : runnerSummary(runner).label} />
      <span className={`min-w-0 flex-1 truncate ${tone === "idle" || tone === "waiting" ? "text-muted-foreground" : ""}`}>{botItemName(runner.name, botName)}{runner.machineName ? <span className="text-muted-foreground"> · {runner.machineName}</span> : null}</span>
      <span className="flex shrink-0 text-[11px]"><RunnerState runner={runner} running={running} /></span>
    </button>
  );
}

/** Opens a runner's thread. */
export function useOpenRunner(open: (threadId: string) => void) {
  return (runner: RunnerView) => {
    if (runner.threadId) open(runner.threadId);
  };
}
