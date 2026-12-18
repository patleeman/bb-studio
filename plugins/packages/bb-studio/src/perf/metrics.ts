// Lightweight, zero-overhead-when-off performance metrics & timing logger for BB Studio.
import { useSyncExternalStore } from "react";
import { subscribePathname } from "../kit/app/route";

export const PERF_HUD_STORAGE_KEY = "studio:perf-hud";
export const PERF_RING_CAPACITY = 60;
const WINDOW_60S_MS = 60_000;
const LONG_TASK_THRESHOLD_MS = 50;
const PENDING_SWITCH_TTL_MS = 10_000;

export interface RpcTimingEntry {
  method: string;
  ms: number;
  at: number;
}

export interface ThreadSwitchEntry {
  ms: number;
  title?: string;
  at: number;
}

interface LongTaskEntry {
  duration: number;
  at: number;
}

export interface PerfSnapshot {
  enabled: boolean;
  fps: number;
  longTasks: {
    count60s: number;
    worstMs: number;
  };
  threadSwitch: {
    lastMs: number | null;
    p95Ms: number | null;
    lastTitle: string | null;
    samples: number;
  };
  rpcs: {
    callsPerMin: number;
    slowest: { method: string; ms: number } | null;
    recentCount: number;
  };
}

declare global {
  interface Window {
    __studioPerf?: () => PerfSnapshot;
  }
}

function readStoredEnabled(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = window.localStorage.getItem(PERF_HUD_STORAGE_KEY);
    return raw === "true" || raw === "1";
  } catch {
    return false;
  }
}

function writeStoredEnabled(value: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(PERF_HUD_STORAGE_KEY, value ? "true" : "false");
  } catch {
    // Ignore storage errors (private mode / quota).
  }
}

let enabled = readStoredEnabled();
const toggleListeners = new Set<() => void>();

// O(1) fixed-size ring buffers (max 60 entries each).
const rpcBuffer: (RpcTimingEntry | undefined)[] = new Array(PERF_RING_CAPACITY);
let rpcHead = 0;
let rpcCount = 0;

const switchBuffer: (ThreadSwitchEntry | undefined)[] = new Array(PERF_RING_CAPACITY);
let switchHead = 0;
let switchCount = 0;

const longTaskBuffer: (LongTaskEntry | undefined)[] = new Array(PERF_RING_CAPACITY);
let longTaskHead = 0;
let longTaskCount = 0;

// Active collector handles (all null when disabled).
let rafId: number | null = null;
let fpsStartedAt = 0;
const frameTimes: number[] = [];

let longTaskObserver: PerformanceObserver | null = null;

let pendingSwitch: { startMs: number; threadId: string; title?: string } | null = null;
let switchRaf1: number | null = null;
let switchRaf2: number | null = null;
let clickHandler: ((event: MouseEvent) => void) | null = null;
let unsubPathname: (() => void) | null = null;

function nowPerf(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function pruneFrames(now: number): void {
  const cutoff = now - 1000;
  let drop = 0;
  while (drop < frameTimes.length && frameTimes[drop]! < cutoff) drop++;
  if (drop > 0) frameTimes.splice(0, drop);
}

function onRafFrame(now: number): void {
  if (!enabled) {
    rafId = null;
    return;
  }
  frameTimes.push(now);
  pruneFrames(now);
  rafId = requestAnimationFrame(onRafFrame);
}

function cancelSwitchRafs(): void {
  if (switchRaf1 !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(switchRaf1);
  }
  if (switchRaf2 !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(switchRaf2);
  }
  switchRaf1 = null;
  switchRaf2 = null;
}

function startCollectors(): void {
  if (typeof window === "undefined") return;

  // 1. Live FPS (1s rolling rAF window).
  if (rafId === null && typeof requestAnimationFrame === "function") {
    frameTimes.length = 0;
    fpsStartedAt = nowPerf();
    rafId = requestAnimationFrame(onRafFrame);
  }

  // 2. Long Tasks (> 50ms) via PerformanceObserver.
  if (longTaskObserver === null && typeof PerformanceObserver !== "undefined") {
    try {
      const observer = new PerformanceObserver((list) => {
        const at = Date.now();
        for (const entry of list.getEntries()) {
          if (entry.duration > LONG_TASK_THRESHOLD_MS) {
            longTaskBuffer[longTaskHead] = { duration: entry.duration, at };
            longTaskHead = (longTaskHead + 1) % PERF_RING_CAPACITY;
            if (longTaskCount < PERF_RING_CAPACITY) longTaskCount++;
          }
        }
      });
      observer.observe({ entryTypes: ["longtask"] });
      longTaskObserver = observer;
    } catch {
      longTaskObserver = null;
    }
  }

  // 3. Sidebar thread click -> route change -> 2 rAFs click-to-paint timing.
  if (clickHandler === null && typeof document !== "undefined") {
    clickHandler = (event: MouseEvent) => {
      const target = event.target instanceof Element
        ? event.target.closest<HTMLElement>("[data-sidebar-nav-item][data-thread-id]")
        : null;
      const threadId = target?.dataset.threadId;
      if (!target || !threadId) return;
      const titleEl = target.querySelector<HTMLElement>(
        '[data-testid="conversation-title"], [data-testid="worker-title"], [data-testid="unassigned-thread-title"]',
      );
      const title = (titleEl?.textContent || target.textContent || "").trim().replace(/\s+/g, " ") || undefined;
      pendingSwitch = { startMs: nowPerf(), threadId, title };
    };
    document.addEventListener("click", clickHandler, true);
  }

  if (unsubPathname === null) {
    unsubPathname = subscribePathname(() => {
      if (!pendingSwitch) return;
      const now = nowPerf();
      if (now - pendingSwitch.startMs > PENDING_SWITCH_TTL_MS) {
        pendingSwitch = null;
        return;
      }
      const { startMs, title } = pendingSwitch;
      pendingSwitch = null;
      cancelSwitchRafs();
      if (typeof requestAnimationFrame === "function") {
        switchRaf1 = requestAnimationFrame(() => {
          switchRaf1 = null;
          switchRaf2 = requestAnimationFrame(() => {
            switchRaf2 = null;
            recordThreadSwitch(nowPerf() - startMs, title);
          });
        });
      } else {
        recordThreadSwitch(nowPerf() - startMs, title);
      }
    });
  }

  // 4. DevTools JSON snapshot helper.
  window.__studioPerf = getPerfSnapshot;
}

function stopCollectors(): void {
  if (rafId !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(rafId);
  }
  rafId = null;
  frameTimes.length = 0;

  if (longTaskObserver !== null) {
    try {
      longTaskObserver.disconnect();
    } catch {
      // Ignore observer cleanup errors.
    }
    longTaskObserver = null;
  }

  if (clickHandler !== null && typeof document !== "undefined") {
    document.removeEventListener("click", clickHandler, true);
    clickHandler = null;
  }

  if (unsubPathname !== null) {
    unsubPathname();
    unsubPathname = null;
  }

  cancelSwitchRafs();
  pendingSwitch = null;

  if (typeof window !== "undefined") {
    delete window.__studioPerf;
  }
}

// Only attach collectors on boot if the user explicitly persisted it as enabled.
if (enabled) {
  startCollectors();
}

function notifyToggleListeners(): void {
  for (const listener of toggleListeners) listener();
}

function subscribeToggle(listener: () => void): () => void {
  toggleListeners.add(listener);
  return () => { toggleListeners.delete(listener); };
}

/** Ultra-cheap check for hot paths (e.g. live RPC wrapper). */
export function isPerfHudEnabled(): boolean {
  return enabled;
}

export function setPerfHudEnabled(next: boolean): void {
  if (next === enabled) return;
  enabled = next;
  writeStoredEnabled(next);
  if (next) startCollectors();
  else stopCollectors();
  notifyToggleListeners();
}

export function togglePerfHud(): boolean {
  setPerfHudEnabled(!enabled);
  return enabled;
}

export function usePerfHudEnabled(): boolean {
  return useSyncExternalStore(subscribeToggle, isPerfHudEnabled, () => false);
}

/** O(1) ring-buffer recorder for Studio live RPC timings. No-op when Perf HUD is off. */
export function recordLiveRpcTiming(method: string, ms: number): void {
  if (!enabled) return;
  rpcBuffer[rpcHead] = { method, ms, at: Date.now() };
  rpcHead = (rpcHead + 1) % PERF_RING_CAPACITY;
  if (rpcCount < PERF_RING_CAPACITY) rpcCount++;
}

/** Records a click-to-paint thread switch duration in ms. No-op when Perf HUD is off. */
export function recordThreadSwitch(ms: number, title?: string): void {
  if (!enabled) return;
  switchBuffer[switchHead] = { ms, title, at: Date.now() };
  switchHead = (switchHead + 1) % PERF_RING_CAPACITY;
  if (switchCount < PERF_RING_CAPACITY) switchCount++;
}

/** Clears all recorded metrics while keeping the enabled state intact. */
export function resetPerfMetrics(): void {
  rpcBuffer.fill(undefined);
  rpcHead = 0;
  rpcCount = 0;

  switchBuffer.fill(undefined);
  switchHead = 0;
  switchCount = 0;

  longTaskBuffer.fill(undefined);
  longTaskHead = 0;
  longTaskCount = 0;

  frameTimes.length = 0;
  fpsStartedAt = nowPerf();
  pendingSwitch = null;
  cancelSwitchRafs();
}

/** Computes the p-th percentile (0..1) of a numeric sample array using nearest-rank. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx]!;
}

/** Returns a JSON-serializable snapshot of current performance metrics. */
export function getPerfSnapshot(): PerfSnapshot {
  const nowWall = Date.now();
  const cutoff60s = nowWall - WINDOW_60S_MS;

  // FPS
  let fps = 0;
  if (enabled && frameTimes.length > 0) {
    const now = nowPerf();
    pruneFrames(now);
    if (frameTimes.length > 0) {
      const elapsed = Math.min(1000, Math.max(16, now - fpsStartedAt));
      fps = elapsed < 950
        ? Math.round((frameTimes.length / elapsed) * 1000)
        : frameTimes.length;
    }
  }

  // Long tasks in last 60s
  let count60s = 0;
  let worstMs = 0;
  for (let i = 0; i < longTaskCount; i++) {
    const entry = longTaskBuffer[i];
    if (!entry || entry.at < cutoff60s) continue;
    count60s++;
    if (entry.duration > worstMs) worstMs = entry.duration;
  }

  // Thread switches
  const switchValues: number[] = [];
  for (let i = 0; i < switchCount; i++) {
    const entry = switchBuffer[i];
    if (entry) switchValues.push(entry.ms);
  }
  const lastSwitchEntry = switchCount > 0
    ? switchBuffer[(switchHead - 1 + PERF_RING_CAPACITY) % PERF_RING_CAPACITY]
    : undefined;
  const p95 = percentile(switchValues, 0.95);

  // RPCs in last 60s + slowest recent
  let callsPerMin = 0;
  let slowest: { method: string; ms: number } | null = null;
  for (let i = 0; i < rpcCount; i++) {
    const entry = rpcBuffer[i];
    if (!entry) continue;
    if (entry.at >= cutoff60s) {
      callsPerMin++;
      if (!slowest || entry.ms > slowest.ms) {
        slowest = { method: entry.method, ms: Math.round(entry.ms) };
      }
    }
  }

  return {
    enabled,
    fps,
    longTasks: {
      count60s,
      worstMs: Math.round(worstMs),
    },
    threadSwitch: {
      lastMs: lastSwitchEntry ? Math.round(lastSwitchEntry.ms) : null,
      p95Ms: p95 !== null ? Math.round(p95) : null,
      lastTitle: lastSwitchEntry?.title ?? null,
      samples: switchCount,
    },
    rpcs: {
      callsPerMin,
      slowest,
      recentCount: rpcCount,
    },
  };
}
