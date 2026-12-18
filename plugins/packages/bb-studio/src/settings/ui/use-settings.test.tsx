// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  values: { autoTitle: false } as Record<string, unknown>,
  calls: [] as string[],
  realtimeListeners: new Set<() => void>(),
  client: null as unknown,
}));
vi.mock("@get-bb/plugin-sdk/app", async () => {
  const { useEffect } = await import("react");
  return {
    useRpc: () => (sdk.client ??= {
      call: async (method: string, input: { values?: Record<string, unknown> } | null) => {
        sdk.calls.push(method);
        if (method === "settings.set") sdk.values = { ...sdk.values, ...input!.values };
        return { values: sdk.values, changed: Object.keys(sdk.values), timeZone: "Europe/Paris" };
      },
    }),
    useRealtime: (channel: string, listener: () => void) => {
      useEffect(() => {
        if (channel !== "studio-settings") return;
        sdk.realtimeListeners.add(listener);
        return () => { sdk.realtimeListeners.delete(listener); };
      }, [channel, listener]);
    },
  };
});

import { readStudioSettingsNow, resetStudioSettingsCache, useStudioSettings, type StudioSettingsState } from "./use-settings";

it("loads Studio's settings once per window, saves changes, suppresses local set echoes, coalesces realtime bursts, and serves readStudioSettingsNow from cache", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  resetStudioSettingsCache();
  let seen: StudioSettingsState | null = null;
  const Probe = () => { seen = useStudioSettings(); return null; };
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => { root.render(<><Probe /><Probe /></>); });
    expect(seen!.values).toMatchObject({ autoTitle: false, autoMeetingNotes: false, dictationAudioDays: 1 });
    expect(seen!.timeZone).toBe("Europe/Paris");
    expect(sdk.calls).toEqual(["settings.get"]);

    // Cached readStudioSettingsNow returns without XHR.
    const xhrSpy = vi.spyOn(globalThis, "XMLHttpRequest");
    expect(readStudioSettingsNow().autoTitle).toBe(false);
    expect(xhrSpy).not.toHaveBeenCalled();
    xhrSpy.mockRestore();

    // Local set emits immediately and suppresses the immediate realtime echo.
    await act(async () => { await seen!.set({ dictationAudioDays: 2 }); });
    expect(seen!.values!.dictationAudioDays).toBe(2);
    await act(async () => {
      for (const listener of sdk.realtimeListeners) listener();
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(sdk.calls).toEqual(["settings.get", "settings.set"]);

    // After the local-set suppression window, a realtime burst across both subscribers coalesces into one settings.get.
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    sdk.values = { ...sdk.values, autoTitle: true };
    await act(async () => {
      for (const listener of sdk.realtimeListeners) listener();
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(seen!.values!.autoTitle).toBe(true);
    expect(sdk.calls).toEqual(["settings.get", "settings.set", "settings.get"]);
  } finally {
    act(() => root.unmount());
    resetStudioSettingsCache();
    vi.useRealTimers();
  }
});
