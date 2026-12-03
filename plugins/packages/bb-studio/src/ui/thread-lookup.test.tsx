// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const { reloadThreadLookups, useThreadLookup } = await import("./thread-header");

afterEach(() => { vi.unstubAllGlobals(); });

it("reloads every shown thread's lookup at once after a change that moves a thread (Make a conversation)", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let kind = "worker";
  const load = vi.fn(async (_threadId: string) => kind);
  const seen: (string | null | undefined)[] = [];
  function Probe() { seen.push(useThreadLookup(["thr_w"], load).get("thr_w")); return null; }
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => { root.render(<Probe />); });
  expect(load).toHaveBeenCalledTimes(1);
  expect(seen.at(-1)).toBe("worker");
  kind = "conversation";
  await act(async () => { reloadThreadLookups(); });
  expect(load).toHaveBeenCalledTimes(2);
  expect(seen.at(-1)).toBe("conversation");
  act(() => root.unmount());
  // Unmounted, a lookup isn't reloaded.
  reloadThreadLookups();
  expect(load).toHaveBeenCalledTimes(2);
});
