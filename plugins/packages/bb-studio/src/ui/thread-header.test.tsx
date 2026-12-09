// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";

const { reloadThreadLookups, useThreadLookup } = await import("./thread-header");

installTestPluginRuntime();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("useThreadLookup", () => {
  it("retains recently loaded thread ids across A -> B -> A switches within TTL, and refetches on expiry or reload", async () => {
    const load = vi.fn(async (threadId: string) => `owner:${threadId}`);
    let values!: ReadonlyMap<string, string | null>;

    function Probe({ ids }: { ids: readonly string[] }) {
      values = useThreadLookup(ids, load);
      return null;
    }

    await act(async () => root.render(<Probe ids={["thr_a"]} />));
    expect(load).toHaveBeenCalledTimes(1);
    expect(values.get("thr_a")).toBe("owner:thr_a");

    // Switch to B, then back to A within 60s: A is served from cache without refetching.
    await act(async () => root.render(<Probe ids={["thr_b"]} />));
    expect(load).toHaveBeenCalledTimes(2);
    expect(values.get("thr_b")).toBe("owner:thr_b");

    await act(async () => root.render(<Probe ids={["thr_a"]} />));
    expect(load).toHaveBeenCalledTimes(2);
    expect(values.get("thr_a")).toBe("owner:thr_a");

    // Explicit reloadThreadLookups forces a refetch for active ids.
    await act(async () => reloadThreadLookups());
    expect(load).toHaveBeenCalledTimes(3);

    // After 60s TTL, switching B -> A refetches A.
    await act(async () => root.render(<Probe ids={["thr_b"]} />));
    await act(async () => vi.advanceTimersByTimeAsync(61_000));
    await act(async () => root.render(<Probe ids={["thr_a"]} />));
    expect(load).toHaveBeenCalledWith("thr_a");
    expect(load.mock.calls.filter(([id]) => id === "thr_a").length).toBeGreaterThanOrEqual(3);
  });
});
