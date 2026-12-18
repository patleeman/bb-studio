import { useEffect, useState } from "react";
import { getPerfSnapshot, resetPerfMetrics, setPerfHudEnabled, usePerfHudEnabled, type PerfSnapshot } from "./metrics";

const REFRESH_MS = 500;

function PerfHudOverlay() {
  const [snap, setSnap] = useState<PerfSnapshot>(() => getPerfSnapshot());

  useEffect(() => {
    setSnap(getPerfSnapshot());
    const id = setInterval(() => {
      setSnap(getPerfSnapshot());
    }, REFRESH_MS);
    return () => clearInterval(id);
  }, []);

  const fpsColor =
    snap.fps === 0
      ? "text-muted-foreground"
      : snap.fps >= 55
        ? "text-emerald-400"
        : snap.fps >= 35
          ? "text-amber-400"
          : "text-rose-400";

  const longTaskColor =
    snap.longTasks.count60s === 0
      ? "text-foreground/85"
      : snap.longTasks.worstMs >= 150
        ? "text-rose-400"
        : "text-amber-400";

  const switchLabel =
    snap.threadSwitch.lastMs !== null
      ? `Switch ${snap.threadSwitch.lastMs}ms${snap.threadSwitch.p95Ms !== null ? ` (p95 ${snap.threadSwitch.p95Ms}ms)` : ""}`
      : "Switch —";

  const longLabel =
    snap.longTasks.count60s > 0
      ? `Long >50ms: ${snap.longTasks.count60s} (${snap.longTasks.worstMs}ms)`
      : "Long >50ms: 0";

  const rpcLabel = snap.rpcs.slowest
    ? `RPCs: ${snap.rpcs.callsPerMin}/m (max ${snap.rpcs.slowest.ms}ms ${snap.rpcs.slowest.method})`
    : `RPCs: ${snap.rpcs.callsPerMin}/m`;

  return (
    <div
      data-testid="studio-perf-hud"
      aria-live="off"
      className="pointer-events-none fixed bottom-3 left-3.5 z-40 flex max-w-[calc(100vw-2rem)] items-center gap-2 rounded-md border border-border/80 bg-popover/90 px-2.5 py-1 font-mono text-[10.5px] leading-none text-foreground/90 shadow-md backdrop-blur-md"
    >
      <span className={`font-semibold tabular-nums ${fpsColor}`}>FPS {snap.fps}</span>
      <span className="text-border">|</span>
      <span className="tabular-nums text-foreground/85" title={snap.threadSwitch.lastTitle ?? undefined}>
        {switchLabel}
      </span>
      <span className="text-border">|</span>
      <span className={`tabular-nums ${longTaskColor}`}>{longLabel}</span>
      <span className="text-border">|</span>
      <span className="max-w-[260px] truncate tabular-nums text-foreground/85" title={rpcLabel}>
        {rpcLabel}
      </span>
      <span className="pointer-events-auto ml-0.5 flex items-center gap-1 border-l border-border/70 pl-1.5">
        <button
          type="button"
          data-testid="studio-perf-reset"
          title="Reset perf counters"
          aria-label="Reset perf counters"
          onClick={() => {
            resetPerfMetrics();
            setSnap(getPerfSnapshot());
          }}
          className="rounded px-1 py-0.5 text-[10px] text-muted-foreground hover:bg-state-hover hover:text-foreground"
        >
          ↺
        </button>
        <button
          type="button"
          data-testid="studio-perf-close"
          title="Hide Perf HUD"
          aria-label="Hide Perf HUD"
          onClick={() => setPerfHudEnabled(false)}
          className="rounded px-1 py-0.5 text-[11px] leading-none text-muted-foreground hover:bg-state-hover hover:text-foreground"
        >
          ×
        </button>
      </span>
    </div>
  );
}

/** Floating Perf HUD overlay. Returns null immediately with zero hooks/timers when disabled. */
export function PerfHud() {
  const enabled = usePerfHudEnabled();
  if (!enabled) return null;
  return <PerfHudOverlay />;
}
