// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getPerfSnapshot,
  isPerfHudEnabled,
  PERF_HUD_STORAGE_KEY,
  PERF_RING_CAPACITY,
  percentile,
  recordLiveRpcTiming,
  recordThreadSwitch,
  resetPerfMetrics,
  setPerfHudEnabled,
  togglePerfHud,
  usePerfHudEnabled,
} from "./metrics";
import { PerfHud } from "./PerfHud";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setPerfHudEnabled(false);
  resetPerfMetrics();
  window.localStorage.removeItem(PERF_HUD_STORAGE_KEY);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setPerfHudEnabled(false);
  resetPerfMetrics();
  window.localStorage.removeItem(PERF_HUD_STORAGE_KEY);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("perf metrics", () => {
  it("defaults to off with zero overhead (no rAF, no PerformanceObserver, no recording)", () => {
    const rafSpy = vi.spyOn(globalThis, "requestAnimationFrame");
    const observeSpy = vi.fn();
    class FakeObserver {
      observe = observeSpy;
      disconnect = vi.fn();
    }
    vi.stubGlobal("PerformanceObserver", FakeObserver);

    expect(isPerfHudEnabled()).toBe(false);
    expect(window.__studioPerf).toBeUndefined();

    recordLiveRpcTiming("bot_thread_info", 42);
    recordThreadSwitch(75, "My Thread");

    const snap = getPerfSnapshot();
    expect(snap.enabled).toBe(false);
    expect(snap.rpcs.callsPerMin).toBe(0);
    expect(snap.rpcs.recentCount).toBe(0);
    expect(snap.rpcs.slowest).toBeNull();
    expect(snap.threadSwitch.lastMs).toBeNull();
    expect(snap.threadSwitch.p95Ms).toBeNull();
    expect(snap.threadSwitch.samples).toBe(0);
    expect(rafSpy).not.toHaveBeenCalled();
    expect(observeSpy).not.toHaveBeenCalled();
  });

  it("toggles state, persists to localStorage, attaches/cleans up collectors and window.__studioPerf", async () => {
    const rafSpy = vi.spyOn(globalThis, "requestAnimationFrame").mockReturnValue(1);
    const cancelSpy = vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {});
    const observeSpy = vi.fn();
    const disconnectSpy = vi.fn();
    class FakeObserver {
      observe = observeSpy;
      disconnect = disconnectSpy;
    }
    vi.stubGlobal("PerformanceObserver", FakeObserver);

    function Probe() {
      const on = usePerfHudEnabled();
      return createElement("span", { "data-testid": "perf-on" }, on ? "on" : "off");
    }
    await act(async () => { root.render(createElement(Probe)); });
    expect(host.querySelector('[data-testid="perf-on"]')?.textContent).toBe("off");

    await act(async () => {
      expect(togglePerfHud()).toBe(true);
    });
    expect(isPerfHudEnabled()).toBe(true);
    expect(window.localStorage.getItem(PERF_HUD_STORAGE_KEY)).toBe("true");
    expect(host.querySelector('[data-testid="perf-on"]')?.textContent).toBe("on");
    expect(rafSpy).toHaveBeenCalledTimes(1);
    expect(observeSpy).toHaveBeenCalledWith({ entryTypes: ["longtask"] });
    expect(typeof window.__studioPerf).toBe("function");
    expect(window.__studioPerf?.().enabled).toBe(true);

    await act(async () => {
      expect(togglePerfHud()).toBe(false);
    });
    expect(isPerfHudEnabled()).toBe(false);
    expect(window.localStorage.getItem(PERF_HUD_STORAGE_KEY)).toBe("false");
    expect(host.querySelector('[data-testid="perf-on"]')?.textContent).toBe("off");
    expect(cancelSpy).toHaveBeenCalledWith(1);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    expect(window.__studioPerf).toBeUndefined();
  });

  it("records RPC timings in an O(1) bounded ring buffer and computes thread-switch p95", () => {
    vi.spyOn(globalThis, "requestAnimationFrame").mockReturnValue(1);
    vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {});

    setPerfHudEnabled(true);

    // Overflow the 60-entry ring buffer to verify cap & overwrite behavior.
    for (let i = 1; i <= PERF_RING_CAPACITY + 15; i++) {
      recordLiveRpcTiming(`rpc_${i}`, i === 1 ? 999 : i);
    }
    // Entry 1 (999ms) was evicted when entry 61 overwrote slot 0!
    const snap = getPerfSnapshot();
    expect(snap.rpcs.recentCount).toBe(PERF_RING_CAPACITY);
    expect(snap.rpcs.callsPerMin).toBe(PERF_RING_CAPACITY);
    expect(snap.rpcs.slowest).toEqual({ method: `rpc_${PERF_RING_CAPACITY + 15}`, ms: PERF_RING_CAPACITY + 15 });

    // Record 20 thread switches: 10, 20, ..., 200 -> p95 is 190 (19th of 20), last is 200.
    for (let i = 1; i <= 20; i++) {
      recordThreadSwitch(i * 10, `Thread ${i}`);
    }
    const snap2 = getPerfSnapshot();
    expect(snap2.threadSwitch.samples).toBe(20);
    expect(snap2.threadSwitch.lastMs).toBe(200);
    expect(snap2.threadSwitch.p95Ms).toBe(190);
    expect(snap2.threadSwitch.lastTitle).toBe("Thread 20");
    expect(percentile([], 0.95)).toBeNull();
    expect(percentile([42], 0.95)).toBe(42);
  });

  it("renders PerfHud only when enabled, supports Reset and Close buttons", async () => {
    vi.spyOn(globalThis, "requestAnimationFrame").mockReturnValue(1);
    vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {});

    await act(async () => { root.render(createElement(PerfHud)); });
    expect(host.querySelector('[data-testid="studio-perf-hud"]')).toBeNull();

    await act(async () => {
      setPerfHudEnabled(true);
      recordLiveRpcTiming("bot_thread_info", 14);
      recordThreadSwitch(42, "Design Review");
    });

    const hud = host.querySelector('[data-testid="studio-perf-hud"]');
    expect(hud).not.toBeNull();
    expect(hud?.textContent).toContain("Switch 42ms (p95 42ms)");
    expect(hud?.textContent).toContain("Long >50ms: 0");
    expect(hud?.textContent).toContain("RPCs: 1/m (max 14ms bot_thread_info)");

    // Reset clears counters
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="studio-perf-reset"]')?.click();
    });
    expect(host.querySelector('[data-testid="studio-perf-hud"]')?.textContent).toContain("Switch —");
    expect(host.querySelector('[data-testid="studio-perf-hud"]')?.textContent).toContain("RPCs: 0/m");

    // Close hides HUD and disables tracking
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="studio-perf-close"]')?.click();
    });
    expect(isPerfHudEnabled()).toBe(false);
    expect(host.querySelector('[data-testid="studio-perf-hud"]')).toBeNull();
  });
});
