// @vitest-environment happy-dom
import { act, Component, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, expectTypeOf, it, vi } from "vitest";
import { LIVE_IDLE_TTL_MS, peekLive, resetLiveCache, shouldRefreshForSignal, useCall, useLive } from "./live";

const rpc = vi.hoisted(() => ({ call: vi.fn() }));
const realtime = vi.hoisted(() => ({ listeners: new Set<(payload?: unknown) => void>(), connection: "connected" }));
vi.mock("@get-bb/plugin-sdk/app", async () => {
  const { useEffect } = await import("react");
  return { useRealtimeConnectionState: () => realtime.connection, useRpc: () => rpc, useRealtime: (_channel: string, handler: (payload?: unknown) => void) => {
    useEffect(() => { realtime.listeners.add(handler); return () => { realtime.listeners.delete(handler); }; }, [handler]);
  } };
});
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
};

it("shares the initial load, one polling timer, retains briefly after unmount, and evicts after the grace period", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  resetLiveCache();
  const pending = deferred<unknown>();
  rpc.call.mockReset().mockReturnValueOnce(pending.promise).mockResolvedValue({ botId: "fresh" });
  let api!: ReturnType<typeof useLive<"bot_thread_owner">>;
  function Reader() { api = useLive("bot_thread_owner", { threadId: "shared" }, { pollMs: 1000 }); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<><Reader /><Reader /></>));
    expect(rpc.call).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => pending.resolve({ botId: "first" }));
    // Joining the pending request must not queue a second fetch.
    expect(rpc.call).toHaveBeenCalledTimes(1);
    expect(api.data?.botId).toBe("first");
    await act(async () => vi.advanceTimersByTimeAsync(1250));
    expect(rpc.call).toHaveBeenCalledTimes(2);
    expect(api.data?.botId).toBe("fresh");
    await act(async () => root.render(null));
    // Polling and realtime listeners stop immediately; only the idle eviction timer remains.
    expect(vi.getTimerCount()).toBe(1);
    expect(realtime.listeners.size).toBe(0);
    // Remounting within the freshness window reuses cached data without a refetch.
    await act(async () => root.render(<Reader />));
    expect(api.data?.botId).toBe("fresh");
    expect(rpc.call).toHaveBeenCalledTimes(2);
    // Unmounting and waiting out the grace period evicts the entry completely.
    await act(async () => root.render(null));
    await act(async () => vi.advanceTimersByTimeAsync(LIVE_IDLE_TTL_MS));
    expect(vi.getTimerCount()).toBe(0);
    expect(peekLive("bot_thread_owner", { threadId: "shared" })).toBeNull();
    await act(async () => root.render(<Reader />));
    expect(rpc.call).toHaveBeenCalledTimes(3);
  } finally { act(() => root.unmount()); resetLiveCache(); vi.useRealTimers(); }
});

it("disabled readers do not subscribe or load, and abandoned responses cannot populate a new entry", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const pending = deferred<unknown>();
  rpc.call.mockReset().mockReturnValueOnce(pending.promise).mockResolvedValue({ botId: "new" });
  let api!: ReturnType<typeof useLive<"bot_thread_owner">>;
  function Reader({ enabled }: { enabled: boolean }) { api = useLive("bot_thread_owner", { threadId: "abandoned" }, { enabled }); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Reader enabled={false} />));
    expect(rpc.call).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => root.render(<Reader enabled />));
    await act(async () => root.render(null));
    await act(async () => root.render(<Reader enabled />));
    expect(api.data?.botId).toBe("new");
    await act(async () => pending.resolve({ botId: "old" }));
    expect(api.data?.botId).toBe("new");
  } finally { act(() => root.unmount()); vi.useRealTimers(); }
});

// Checked by tsc; this function is never rendered or invoked.
function contractTypes() {
  const live = useLive("bot_thread_owner", { threadId: "thread" });
  expectTypeOf(live.data).toEqualTypeOf<{ botId: string | null } | null>();
  // @ts-expect-error unknown method
  useLive("missing_method", {});
  // @ts-expect-error wrong input for method
  useLive("bot_thread_owner", { projectId: "project" });
  // @ts-expect-error callers cannot choose a response shape
  useLive<{ invented: boolean }>("bot_get", {});
  const call = useCall();
  // @ts-expect-error missing thread id
  void call("bot_thread_owner", {});
}
void contractTypes;


it("refreshes create, update and delete signals, and reconciles missed signals on reconnect", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  let automations: { id: string; name: string }[] = [];
  rpc.call.mockReset().mockImplementation(async () => ({ automations }));
  let api!: ReturnType<typeof useLive<"bot_automations">>;
  function Reader() { api = useLive("bot_automations", { botId: "automation-refresh" }, { pollMs: 0 }); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Reader />));
    expect(api.data?.automations).toEqual([]);
    for (const next of [[{ id: "security", name: "Security" }], [{ id: "security", name: "Security audit" }], []]) {
      automations = next;
      await act(async () => { for (const listener of realtime.listeners) listener(); await vi.advanceTimersByTimeAsync(250); });
      expect(api.data?.automations).toEqual(next);
    }
    realtime.connection = "reconnecting";
    await act(async () => root.render(<Reader />));
    automations = [{ id: "missed", name: "Created while disconnected" }];
    realtime.connection = "connected";
    await act(async () => { root.render(<Reader />); });
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(api.data?.automations).toEqual(automations);
  } finally { act(() => root.unmount()); realtime.connection = "connected"; vi.useRealTimers(); }
});

it("a signal whose refetch returns the same data does not render the readers again", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  let automations = [{ id: "security", name: "Security" }];
  rpc.call.mockReset().mockImplementation(async () => ({ automations: automations.map((each) => ({ ...each })) }));
  let renders = 0;
  let api!: ReturnType<typeof useLive<"bot_automations">>;
  function Reader() { renders++; api = useLive("bot_automations", { botId: "same-data" }, { pollMs: 0 }); return null; }
  const root = createRoot(document.createElement("div"));
  const signal = () => act(async () => { for (const listener of realtime.listeners) listener(); await vi.advanceTimersByTimeAsync(250); });
  try {
    await act(async () => root.render(<Reader />));
    const shown = api.data;
    const settled = renders;
    for (let i = 0; i < 5; i++) await signal();
    expect(rpc.call).toHaveBeenCalledTimes(6);
    expect(renders).toBe(settled);
    expect(api.data).toBe(shown);
    automations = [{ id: "security", name: "Security audit" }];
    await signal();
    expect(renders).toBe(settled + 1);
    expect(api.data?.automations).toEqual(automations);
  } finally { act(() => root.unmount()); vi.useRealTimers(); }
});

it("keeps one polling timer without recreating it as readers with the same pollMs join and leave", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
  rpc.call.mockReset().mockResolvedValue({ botId: "steady" });
  function Reader() { useLive("bot_thread_owner", { threadId: "steady-poll" }, { pollMs: 5000 }); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<><Reader /><Reader /><Reader /></>));
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    await act(async () => root.render(<Reader />));
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
  } finally { act(() => root.unmount()); setIntervalSpy.mockRestore(); vi.useRealTimers(); }
});

it("does not leak live entries or timers when a render aborts before commit", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  rpc.call.mockReset().mockResolvedValue({ botId: "never" });
  class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
    state = { failed: false };
    static getDerivedStateFromError() { return { failed: true }; }
    render() { return this.state.failed ? null : this.props.children; }
  }
  function Aborted(): ReactNode {
    useLive("bot_thread_owner", { threadId: "aborted-render" }, { pollMs: 1000 });
    throw new Error("render aborted");
  }
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Boundary><Aborted /></Boundary>));
    expect(rpc.call).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(peekLive("bot_thread_owner", { threadId: "aborted-render" })).toBeNull();
  } finally { act(() => root.unmount()); errorSpy.mockRestore(); vi.useRealTimers(); }
});

it("scopes studio-changed realtime refreshes by topics while preserving backward compatibility without topics", async () => {
  // Unit checks for shouldRefreshForSignal
  expect(shouldRefreshForSignal("bot_threads_view", { pluginId: "studio", topics: ["threads"] })).toBe(true);
  expect(shouldRefreshForSignal("councils.list", { pluginId: "studio", topics: ["threads"] })).toBe(false);
  expect(shouldRefreshForSignal("accounts.status", { pluginId: "studio", topics: ["threads"] })).toBe(false);
  expect(shouldRefreshForSignal("loops.scheduled", { pluginId: "studio", topics: ["threads"] })).toBe(false);
  expect(shouldRefreshForSignal("councils.list", { pluginId: "studio", topics: ["councils"] })).toBe(true);
  expect(shouldRefreshForSignal("accounts.status", { pluginId: "studio", topics: ["accounts"] })).toBe(true);
  expect(shouldRefreshForSignal("loops.scheduled", { pluginId: "studio", topics: ["tasks"] })).toBe(true);
  expect(shouldRefreshForSignal("needsYou.of", { pluginId: "studio", topics: ["threads"] })).toBe(true);
  expect(shouldRefreshForSignal("needsYou.of", { pluginId: "studio", topics: ["tasks"] })).toBe(true);
  expect(shouldRefreshForSignal("bot_library", { pluginId: "pages", topics: ["items", "pages"] })).toBe(true);
  expect(shouldRefreshForSignal("bot_threads_view", { pluginId: "pages", topics: ["items", "pages"] })).toBe(false);
  // Backward compatibility: signals without topics still refresh all Studio queries
  expect(shouldRefreshForSignal("councils.list", { pluginId: "studio" })).toBe(true);
  expect(shouldRefreshForSignal("accounts.status", { pluginId: "studio" })).toBe(true);

  // End-to-end useLive check: unrelated topic does not trigger RPC; matching topic and untagged signal do.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  resetLiveCache();
  rpc.call.mockReset().mockResolvedValue({ botId: "dot" });
  function Reader() { useLive("bot_thread_owner", { threadId: "topic-test" }, { pollMs: 0 }); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Reader />));
    expect(rpc.call).toHaveBeenCalledTimes(1);

    // Unrelated topic ("councils") -> ignored
    await act(async () => {
      for (const listener of realtime.listeners) listener({ pluginId: "studio", topics: ["councils"] });
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(rpc.call).toHaveBeenCalledTimes(1);

    // Matching topic ("threads") -> refetches
    await act(async () => {
      for (const listener of realtime.listeners) listener({ pluginId: "studio", topics: ["threads"] });
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(rpc.call).toHaveBeenCalledTimes(2);

    // Legacy signal without topics -> refetches
    await act(async () => {
      for (const listener of realtime.listeners) listener({ pluginId: "studio" });
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(rpc.call).toHaveBeenCalledTimes(3);
  } finally { act(() => root.unmount()); resetLiveCache(); vi.useRealTimers(); }
});
