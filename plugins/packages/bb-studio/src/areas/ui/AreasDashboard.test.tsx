// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AreasDashboardOutput } from "../contract";

const state = vi.hoisted(() => ({
  dashboard: null as AreasDashboardOutput | null,
  dashboardError: null as string | null,
  log: { areas: [] as { id: string; name: string }[], events: [] as unknown[] },
  feed: null as unknown,
  spaces: null as unknown,
  sendShouldFail: false,
  call: vi.fn(async (method: string, input: unknown) => {
    if (method === "areas.send") {
      if (state.sendShouldFail) throw new Error("Send failed");
      return { ok: true, threadId: (input as { threadId: string }).threadId, messageSeq: 77 };
    }
    if (method === "areas.pin") return input;
    return { probation: false };
  }),
  refresh: vi.fn(),
  open: vi.fn(async (_link: string, _options: unknown) => ({ via: "workbench" })),
  openAppPath: vi.fn(),
}));

vi.mock("@get-bb/plugin-sdk/app", () => ({
  Markdown: ({ content }: { content: string }) => <div>{content}</div>,
  useRealtime: () => {},
}));
vi.mock("../../kit/app/index", () => ({ openAppPath: state.openAppPath }));
vi.mock("../../kit/ui/icon", () => ({ Icon: ({ name }: { name: string }) => <i data-icon={name} /> }));
vi.mock("../../ui/live", () => ({
  useCall: () => state.call,
  useLive: (method: string) => ({
    data: method === "areas.dashboard" ? state.dashboard : method === "areas.activityLog" ? state.log : method === "bot_spaces" ? state.spaces : state.feed,
    error: method === "areas.dashboard" ? state.dashboardError : null,
    loading: false,
    refresh: state.refresh,
  }),
}));
vi.mock("../../links/open", () => ({ useOpenLink: () => state.open }));
vi.mock("../../ui/bot-page", () => ({
  BotPageLayout: ({ children, testId, actions, toolbar }: { children?: ReactNode; testId?: string; actions?: ReactNode; toolbar?: ReactNode }) => (
    <div data-testid={testId}>{actions}{toolbar}{children}</div>
  ),
}));
vi.mock("../../ask/ui/AskView", () => ({ AskView: () => <div data-testid="ask-pane" /> }));

const { default: FeedPage } = await import("../../feed/ui/FeedPage");

const NOW = Date.UTC(2026, 11, 9, 15, 30);

function sampleDashboard(): AreasDashboardOutput {
  return {
    updatedAt: NOW,
    areas: [
      {
        id: "systems",
        name: "Systems",
        covers: "Machines, model providers, and routing",
        kind: "systems",
        status: "ok",
        pinned: true,
        quiet: false,
        needsYouCount: 0,
        activeCount: 0,
        now: null,
        bullets: [],
        threads: [],
        feedItems: [],
        recentlyFinished: [],
        machines: [{ id: "m_lab", name: "homelab", status: "healthy", activeCount: 2, note: "2 active" }],
        providers: [{ key: "agy/neon", label: "Neon", providerId: "agy", model: "neon", usagePercent: 24, status: "primary", note: "primary" }],
        updatedAt: NOW,
      },
      {
        id: "area_studio",
        name: "BB Studio",
        covers: "Desktop app and plugins",
        kind: "engineering",
        status: "flagged",
        pinned: false,
        quiet: false,
        needsYouCount: 1,
        activeCount: 1,
        now: null,
        bullets: [],
        threads: [
          {
            threadId: "thr_studio",
            title: "BB Studio",
            status: "needs-input",
            needsReason: "Approve Home tabs",
            summaryBullets: ["Built Areas dashboard"],
            nextPills: [{ kind: "reply", emoji: "👍", label: "Looks good" }],
            subagents: [
              { threadId: "thr_sub1", title: "Dashboard worker", status: "running", updatedAt: NOW - 5_000, tag: "bb-studio", branch: "bb/areas", messageSeq: 12 },
            ],
            updatedAt: NOW - 10_000,
            messageSeq: 41,
            hostName: "homelab",
            modelName: "Neon",
            isMain: false,
          },
        ],
        feedItems: [],
        recentlyFinished: [
          { id: "fin_1", title: "Shipped icons", summary: "Completed", finishedAt: NOW - 60_000, threadId: "thr_fin1", messageSeq: 19, kind: "worker" },
        ],
        updatedAt: NOW - 10_000,
      },
      {
        id: "area_bufo",
        name: "bufo.cards",
        covers: "Card site",
        kind: "content",
        status: "ok",
        pinned: false,
        quiet: false,
        needsYouCount: 0,
        activeCount: 0,
        now: null,
        bullets: [],
        threads: [],
        feedItems: [
          {
            id: "fd_bufo",
            title: "Publish holiday deck",
            summary: "Ready for release",
            kind: "task",
            urgency: "normal",
            publisher: "Publisher",
            createdAt: NOW - 100_000,
            updatedAt: NOW - 100_000,
            doneActionId: "done",
            openHref: "https://bufo.cards",
            openLabel: "Open",
            threadId: null,
          },
        ],
        recentlyFinished: [],
        updatedAt: NOW - 100_000,
      },
      {
        id: "area_quiet",
        name: "Taxes",
        covers: "Annual filings",
        kind: "general",
        status: "ok",
        pinned: false,
        quiet: true,
        needsYouCount: 0,
        activeCount: 0,
        now: null,
        bullets: ["All filed"],
        threads: [],
        feedItems: [],
        recentlyFinished: [],
        updatedAt: NOW - 200_000,
      },
    ],
    generalFeed: [
      {
        id: "fd_gen",
        title: "Morning brief",
        summary: "Daily digest",
        kind: "brief",
        urgency: "low",
        publisher: "Briefs",
        createdAt: NOW - 300_000,
        updatedAt: NOW - 300_000,
        doneActionId: "done",
        openHref: null,
        openLabel: null,
        threadId: null,
      },
    ],
  };
}

let root: Root, container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/plugins/studio/studio/home");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  state.dashboard = sampleDashboard();
  state.dashboardError = null;
  state.sendShouldFail = false;
  state.call.mockClear();
  state.refresh.mockClear();
  state.open.mockClear();
  state.openAppPath.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.history.replaceState(null, "", "/");
});

const render = (node: ReactNode) => act(() => root.render(node));
const $ = <T extends Element = HTMLElement>(selector: string) => container.querySelector<T>(selector);
const click = async (element: Element | null) => {
  await act(async () => { (element as HTMLElement).click(); });
};
const type = (element: HTMLTextAreaElement | HTMLInputElement, value: string) => act(() => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!;
  setter.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
});

describe("Home Areas Dashboard", () => {
  it("defaults to Areas tab and switches cleanly to Feed and Activity Log", async () => {
    render(<FeedPage />);
    expect($("[data-testid=home-tab-areas]")?.getAttribute("aria-selected")).toBe("true");
    expect($("[data-testid=areas-dashboard]")).not.toBeNull();
    expect($("[data-testid=systems-interior]")).not.toBeNull();
    expect($("[data-testid=areas-general-feed]")).not.toBeNull();

    await click($("[data-testid=home-tab-log]"));
    expect($("[data-testid=home-tab-log]")?.getAttribute("aria-selected")).toBe("true");
    expect($("[data-testid=activity-log]")).not.toBeNull();
    expect(window.location.search).toContain("tab=log");

    await click($("[data-testid=home-tab-feed]"));
    expect($("[data-testid=home-tab-feed]")?.getAttribute("aria-selected")).toBe("true");
    expect($("[data-testid=home-list]")).not.toBeNull();
    expect(window.location.search).toContain("tab=feed");
  });

  it("toggles pin via Pin icon button and calls areas.pin", async () => {
    render(<FeedPage />);
    const pinBtn = $("[data-testid=area-pin-area_studio]")!;
    expect(pinBtn.querySelector("[data-icon=Pin]")).not.toBeNull();
    expect(pinBtn.textContent).toBe("");
    await click(pinBtn);
    expect(state.call).toHaveBeenCalledWith("areas.pin", { areaId: "area_studio", pinned: true });
    expect(state.refresh).toHaveBeenCalled();
  });

  it("starts Recently finished collapsed, expands on click, and jumps to #msg= via openAppPath", async () => {
    render(<FeedPage />);
    expect($("[data-testid=area-finished-list-area_studio]")).toBeNull();
    await click($("[data-testid=area-finished-toggle-area_studio]"));
    expect($("[data-testid=area-finished-list-area_studio]")).not.toBeNull();
    await click($("[data-testid=area-finished-item-fin_1]"));
    expect(state.openAppPath).toHaveBeenCalledWith("/threads/thr_fin1#msg=19");
  });

  it("expands composer on click, sends message via areas.send, and navigates to #msg=", async () => {
    render(<FeedPage />);
    expect($("[data-testid=area-composer-thr_studio]")?.getAttribute("data-expanded")).toBe("false");
    await click($("[data-testid=area-composer-trigger-thr_studio]"));
    expect($("[data-testid=area-composer-thr_studio]")?.getAttribute("data-expanded")).toBe("true");

    const textarea = $<HTMLTextAreaElement>("[data-testid=area-composer-input-thr_studio]")!;
    type(textarea, "Ship it now");
    await click($("[data-testid=area-composer-send-thr_studio]"));

    expect(state.call).toHaveBeenCalledWith("areas.send", { threadId: "thr_studio", text: "Ship it now" });
    expect(state.openAppPath).toHaveBeenCalledWith("/threads/thr_studio#msg=77");
  });

  it("preserves draft and keeps composer open when areas.send fails", async () => {
    state.sendShouldFail = true;
    render(<FeedPage />);
    await click($("[data-testid=area-composer-trigger-thr_studio]"));
    const textarea = $<HTMLTextAreaElement>("[data-testid=area-composer-input-thr_studio]")!;
    type(textarea, "Keep my draft");
    await click($("[data-testid=area-composer-send-thr_studio]"));

    expect($("[data-testid=areas-error]")?.textContent).toContain("Send failed");
    expect($("[data-testid=area-composer-thr_studio]")?.getAttribute("data-expanded")).toBe("true");
    expect($<HTMLTextAreaElement>("[data-testid=area-composer-input-thr_studio]")?.value).toBe("Keep my draft");
  });

  it("sends ::next quick-reply pill and navigates to #msg=", async () => {
    render(<FeedPage />);
    await click($("[data-testid=area-next-pill-thr_studio]"));
    expect(state.call).toHaveBeenCalledWith("areas.send", { threadId: "thr_studio", text: "👍 Looks good" });
    expect(state.openAppPath).toHaveBeenCalledWith("/threads/thr_studio#msg=77");
  });

  it("resolves inline Feed item via feed.done", async () => {
    render(<FeedPage />);
    await click($("[data-testid=area-feed-done-fd_bufo]"));
    expect(state.call).toHaveBeenCalledWith("feed.done", { id: "fd_bufo" });
    expect(state.refresh).toHaveBeenCalled();
  });

  it("surfaces live.error as an alert", () => {
    state.dashboardError = "Database unavailable";
    render(<FeedPage />);
    expect($("[data-testid=areas-error]")?.textContent).toBe("Database unavailable");
  });

  it("hides Briefs & General when generalFeed is empty", () => {
    state.dashboard = { ...sampleDashboard(), generalFeed: [] };
    render(<FeedPage />);
    expect($("[data-testid=areas-general-feed]")).toBeNull();
  });
});
