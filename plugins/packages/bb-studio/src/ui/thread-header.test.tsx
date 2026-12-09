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

  it("refetches when an in-flight lookup is cancelled by a rapid A -> B -> A switch", async () => {
    let resolveFirstA!: (value: string | null) => void;
    const firstA = new Promise<string | null>((resolve) => { resolveFirstA = resolve; });
    const load = vi.fn((threadId: string) => {
      if (threadId === "thr_a" && load.mock.calls.filter(([id]) => id === "thr_a").length === 1) return firstA;
      return Promise.resolve(`owner:${threadId}`);
    });
    let values!: ReadonlyMap<string, string | null>;

    function Probe({ ids }: { ids: readonly string[] }) {
      values = useThreadLookup(ids, load);
      return null;
    }

    // Start loading A, then switch to B before A resolves (cancelling A's effect).
    await act(async () => root.render(<Probe ids={["thr_a"]} />));
    expect(values.get("thr_a")).toBeUndefined();
    await act(async () => root.render(<Probe ids={["thr_b"]} />));
    expect(values.get("thr_b")).toBe("owner:thr_b");

    // First A settles after its effect was already stopped.
    await act(async () => { resolveFirstA("stale:thr_a"); await firstA; });
    expect(values.get("thr_a")).toBeUndefined();

    // Switching back to A must refetch instead of thinking A was already cached.
    await act(async () => root.render(<Probe ids={["thr_a"]} />));
    expect(load.mock.calls.filter(([id]) => id === "thr_a")).toHaveLength(2);
    expect(values.get("thr_a")).toBe("owner:thr_a");
  });
});
