// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AskDetail } from "../contract";

const state = vi.hoisted(() => ({
  detail: null as unknown,
  asks: new Set<string>(),
  call: vi.fn(),
  navigate: { toThread: vi.fn() },
}));
vi.mock("@get-bb/plugin-sdk/app", () => ({
  Markdown: ({ children }: { children: string }) => children,
  useRealtime: () => {},
  useBbNavigate: () => state.navigate,
}));
vi.mock("../../ui/live", () => ({
  useCall: () => state.call,
  useLive: () => ({ data: null, error: null, loading: false, refresh: () => {} }),
}));
vi.mock("../../kit/ui/icon", () => ({ Icon: () => null }));
vi.mock("../../kit/app/index", () => ({ Icon: () => null }));
vi.mock("../../kit/ui/index", async () => (await import("../../loops/ui/test-kit")).kitUi);
vi.mock("./AskFollowUp", () => ({ AskFollowUp: () => null, choiceInput: () => ({}) }));

import { AskBlockView, AskFence } from "./AskAnswer";
import { AskView } from "./AskView";
import { resetAskThreads } from "./use-ask";

const APPROVAL = { id: "int_1", state: "pending" as const, title: "Run a command", short: "gcal list", lines: ["Command: gcal list --day friday"], decisions: ["deny" as const, "allow_once" as const] };

const detail = (over: Partial<AskDetail> = {}): AskDetail => ({
  ask: {
    id: "thr_ask", title: "What's on Friday?", question: "What's on Friday?", summary: "", used: null, tier: "fast", providerId: "antigravity", model: "claude-sonnet-5-5",
    modelLabel: "Sonnet 5.5", tools: [], contextThreadId: null, contextTitle: null, origin: "field", turns: 1, kept: false, addedTo: [], createdAt: 1, updatedAt: 1,
  },
  exchanges: [{ question: "What's on Friday?", answer: "", tools: [], running: null, done: false, failed: null }],
  working: true,
  waiting: { approvals: [APPROVAL], question: false },
  seq: 3,
  ...over,
});

let root: Root;
let host: HTMLDivElement;
const $ = (selector: string) => host.querySelector<HTMLElement>(selector);
const render = async (node: Parameters<Root["render"]>[0]) => { await act(async () => { root.render(node); }); await act(async () => {}); };

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  resetAskThreads();
  state.detail = detail();
  state.asks = new Set(["thr_ask"]);
  state.call.mockReset();
  state.call.mockImplementation(async (method: string, input: Record<string, unknown>) => {
    // A waiting long-poll never answers here.
    if (method === "ask.get") return input.afterSeq != null ? new Promise(() => {}) : state.detail;
    if (method === "ask.isAsk") return { ask: state.asks.has(String(input.threadId)) };
    if (method === "bot_worker_approval_resolve") return { approval: { ...APPROVAL, state: "approved" } };
    throw new Error(`unexpected ${method}`);
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("an ask's view", () => {
  it("shows the approval its agent waits on and approves it through BB's resolution", async () => {
    await render(createElement(AskView, { id: "thr_ask", layout: "pane", onOpenThread: () => {} }));
    const card = $('[data-testid="ask-approval"]');
    expect(card?.textContent).toContain("Run a command");
    expect(card?.textContent).toContain("gcal list --day friday");
    await act(async () => { $('[data-testid="approval-allow_once"]')!.click(); });
    expect(state.call).toHaveBeenCalledWith("bot_worker_approval_resolve", { threadId: "thr_ask", interactionId: "int_1", decision: "allow_once" });
    expect($('[data-testid="approval-settled"]')?.textContent).toBe("Approved");
  });

  it("says a question waits and opens the ask's thread for it", async () => {
    state.detail = detail({ waiting: { approvals: [], question: true } });
    const open = vi.fn();
    await render(createElement(AskView, { id: "thr_ask", layout: "tab", onOpenThread: open }));
    expect($('[data-testid="ask-approval"]')).toBeNull();
    const line = $('[data-testid="ask-question-waiting"]')!;
    await act(async () => { line.querySelector("button")!.click(); });
    expect(open).toHaveBeenCalledWith("thr_ask", "What's on Friday?");
  });
});

describe("an ask's cards", () => {
  it("loads a card's picture only when asked", async () => {
    await render(createElement(AskBlockView, { block: { cards: [{ title: "Montbell Versalite", url: "https://example.com/v", image: "https://img.example.com/v.jpg" }], sources: [] } }));
    expect(host.querySelector("img")).toBeNull();
    const placeholder = $('[data-testid="ask-card-image-placeholder"]')!;
    expect(placeholder.textContent).toBe("Image from img.example.com");
    await act(async () => { placeholder.click(); });
    expect(host.querySelector("img")?.getAttribute("src")).toBe("https://img.example.com/v.jpg");
  });

  it("draws a ```ask block as cards only in an ask's thread", async () => {
    const code = JSON.stringify({ cards: [{ title: "Montbell Versalite" }] });
    const Original = () => createElement("pre", { "data-testid": "original" }, code);
    const fence = (threadId: string) => createElement(AskFence, { code, status: "closed", Original, message: { id: "m", threadId, turnId: null, projectId: null } });
    await render(fence("thr_work"));
    expect($('[data-testid="original"]')).not.toBeNull();
    expect($('[data-testid="ask-block"]')).toBeNull();
    await render(fence("thr_ask"));
    expect($('[data-testid="ask-block"]')?.textContent).toContain("Montbell Versalite");
  });
});
