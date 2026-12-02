// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SignalsSource } from "../contract";

const state = vi.hoisted(() => ({
  overview: null as unknown,
  call: vi.fn(async (_method: string, _input: unknown) => ({ ok: true }) as unknown),
  refresh: vi.fn(),
  liveInput: null as unknown,
}));
vi.mock("@get-bb/plugin-sdk/app", () => ({ useRealtime: () => {} }));
vi.mock("../../kit/ui/icon", () => ({ Icon: ({ name }: { name: string }) => <i data-icon={name} /> }));
vi.mock("../../ui/live", () => ({
  useCall: () => state.call,
  useLive: (_method: string, input: unknown) => { state.liveInput = input; return { data: state.overview, error: null, loading: false, refresh: state.refresh }; },
}));
vi.mock("../../ui/bot-page", () => ({
  BotPageLayout: ({ children, testId, actions }: { children?: ReactNode; testId?: string; actions?: ReactNode }) => <div data-testid={testId}>{actions}{children}</div>,
  BotPageEmpty: ({ title, hint, testId }: { title?: ReactNode; hint?: ReactNode; testId?: string }) => <div data-testid={testId}>{title}{hint}</div>,
}));

const { default: SignalsPage, health, lagText, todayText } = await import("./SignalsPage");

const source = (overrides: Partial<SignalsSource> = {}): SignalsSource => ({
  id: "mail", name: "Mail", mode: "push", enabled: true, error: null, status: "running", connected: true, note: null,
  lastEventAt: Date.now() - 120_000, lagMs: 1500, nextRunAt: null, failures: 0, owner: "run_comms", today: { wake: 2, drop: 5 }, alerts: [], ...overrides,
});

let root: Root, container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  state.call.mockClear(); state.refresh.mockClear();
});
afterEach(() => { act(() => root.unmount()); container.remove(); });
const render = (node: ReactNode) => act(() => root.render(node));
const click = (element: Element | null) => act(() => { (element as HTMLElement).click(); });

describe("SignalsPage", () => {
  it("lists sources with their health and the recent events with results", () => {
    state.overview = {
      root: "/data/signals",
      sources: [source(), source({ id: "cal", name: "Calendar", mode: "poll", enabled: false, today: {} }), source({ id: "gh", name: "GitHub", alerts: ["down"], status: "stopped", connected: false })],
      events: [
        { source: "mail", id: "M1", kind: "mail.new", summary: "Renewal questions", at: 1, receivedAt: 2, result: "wake", priority: "urgent", status: "done", owner: "run_comms", note: null },
        { source: "mail", id: "M2", kind: "mail.new", summary: "Newsletter", at: 1, receivedAt: 2, result: "wake", priority: "normal", status: "held", owner: "run_comms", note: "Quiet hours" },
      ],
    };
    render(<SignalsPage />);
    const rows = [...container.querySelectorAll("[data-testid=signals-source]")];
    expect(rows.map((row) => row.querySelector("[data-testid=signals-health]")!.textContent)).toEqual(["Connected", "Off", "Down"]);
    expect(rows[0]!.textContent).toMatch(/Last event 2m ago · Lag 2s · 2 wake · 5 drop/);
    const results = [...container.querySelectorAll("[data-testid=signals-event-result]")].map((cell) => cell.textContent);
    expect(results).toEqual(["wake · urgent", "wake · held"]);
    expect(container.textContent).toMatch(/Quiet hours/);
  });

  it("toggles, restarts and filters by source", async () => {
    state.overview = { root: "/data/signals", sources: [source()], events: [] };
    render(<SignalsPage />);
    click(container.querySelector('[role="switch"]'));
    await act(async () => {});
    expect(state.call).toHaveBeenCalledWith("signals.setEnabled", { id: "mail", enabled: false });
    click(container.querySelector('[aria-label="Restart Mail"]'));
    await act(async () => {});
    expect(state.call).toHaveBeenCalledWith("signals.restart", { id: "mail" });
    expect(state.refresh).toHaveBeenCalled();
    click(container.querySelector("[data-source=mail] button[aria-pressed]"));
    expect(state.liveInput).toEqual({ source: "mail", limit: 200 });
  });

  it("shows the folder when there are no sources", () => {
    state.overview = { root: "/data/signals", sources: [], events: [] };
    render(<SignalsPage />);
    expect(container.querySelector("[data-testid=signals-empty]")!.textContent).toMatch("/data/signals/sources");
  });

  it("words health, lag and counts", () => {
    expect(health(source({ error: "bad json" })).label).toBe("Config error");
    expect(health(source({ status: "backoff", connected: false })).label).toBe("Restarting");
    expect(health(source({ mode: "poll", status: "waiting", failures: 2 })).label).toBe("2 failed");
    expect(lagText(null)).toBe("–");
    expect(lagText(90_000)).toBe("2m");
    expect(todayText({})).toBe("None today");
  });
});
