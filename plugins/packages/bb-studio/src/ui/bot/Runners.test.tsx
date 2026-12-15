// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RunnerView } from "../../contract";

const runner: RunnerView = { id: "r1", name: "Files", job: "Check files", threadId: "t1", state: "active", adopted: false, schedule: { cadence: "daily", time: "09:00" }, nextRunAt: null, lastRunAt: null, lastLevel: null, lastReport: null, lastReportAt: null };
vi.mock("./ProviderStatusMark", () => ({ ProviderStatusMark: () => null, runnerStatusTone: () => "idle" }));
const { RunnerSidebarRow } = await import("./Runners");
let root: Root, container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

it("shows the remote machine and offline state on sidebar rows, without a server suffix", () => {
  act(() => root.render(<RunnerSidebarRow botName="Dot" runner={{ ...runner, machineName: "homelab", machineOffline: true }} active={false} onOpen={() => {}} providers={[]} />));
  expect(container.textContent).toContain("Files · homelab");
  expect(container.textContent).toContain("offline");
  act(() => root.render(<RunnerSidebarRow botName="Dot" runner={runner} active={false} onOpen={() => {}} providers={[]} />));
  expect(container.textContent).toBe("Files");
});
