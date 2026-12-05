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
  ThreadChat: ({ threadId, variant }: { threadId: string; variant: string }) => createElement("div", { "data-testid": "thread-chat", "data-thread": threadId, "data-variant": variant }),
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

import { AskBlockView, AskFence } from "./AskAnswer";
import { AskView, viewHasKeys } from "./AskView";
import { markAskOpened, resetAskState } from "./state";
import { resetAskThreads } from "./use-ask";

const detail = (over: Partial<AskDetail> = {}): AskDetail => ({
  ask: {
    id: "thr_ask", title: "What's on Friday?", question: "What's on Friday?", summary: "", used: null, tier: "fast", providerId: "antigravity", model: "claude-sonnet-5-5",
    modelLabel: "Sonnet 5.5", tools: ["Memex"], contextThreadId: "thr_work", contextTitle: "BB Studio", origin: "btw", turns: 1, kept: false, keptThreadId: null, waiting: null, addedTo: [], createdAt: 1, updatedAt: 1, profileId: "instant", handedOffTo: null,
  },
  exchanges: [{ question: "What's on Friday?", answer: "Used: your calendar\nTwo meetings.", tools: ["Memex"], running: null, done: true, failed: null }],
  working: false,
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
  resetAskState();
  state.detail = detail();
  state.asks = new Set(["thr_ask"]);
  state.call.mockReset();
  state.call.mockImplementation(async (method: string, input: Record<string, unknown>) => {
    // A waiting long-poll never answers here.
    if (method === "ask.get") return state.detail;
    if (method === "ask.isAsk") return { ask: state.asks.has(String(input.threadId)) };
    if (method === "ask.handOff") return { threadId: String(input.id), inPlace: true };
    if (method === "ask.addToThread") return { ok: true };
    throw new Error(`unexpected ${method}`);
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("an ask's view", () => {
  const press = (init: KeyboardEventInit) => act(() => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });
  const onScreen = (visible: boolean) => { ($('[data-testid^="ask-"][data-ask-id]') as HTMLElement & { checkVisibility(): boolean }).checkVisibility = () => visible; };

  it("puts Studio's header over BB's own chat for the ask's thread", async () => {
    const open = vi.fn();
    await render(createElement(AskView, { id: "thr_ask", layout: "tab", besideThreadId: "thr_work", onOpenThread: open }));
    expect($('[data-testid="ask-source"]')?.textContent).toBe("ϟ Instant · Sonnet 5.5 · Memex");
    expect($('[data-testid="ask-title"]')?.textContent).toBe("What's on Friday?");
    // The Used line is the answer's own first line, in BB's message: the header doesn't repeat it.
    expect($('[data-testid="ask-used"]')).toBeNull();
    expect($('[data-testid="thread-chat"]')?.dataset).toMatchObject({ thread: "thr_ask", variant: "compact" });
    await act(async () => { $('[data-testid="ask-reads"]')!.click(); });
    expect(open).toHaveBeenCalledWith("thr_work", "BB Studio");
    expect($('[data-testid="ask-add-to-thread"]')).not.toBeNull();
  });

  it("takes ⌥⌘↵, C and Esc only while focus is inside it and it's on screen", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const close = vi.fn();
    markAskOpened("thr_ask");
    await render(createElement(AskView, { id: "thr_ask", layout: "pane", onOpenThread: () => {}, onClose: close }));
    onScreen(true);
    // The user just opened it: it took the focus.
    press({ key: "c" });
    expect(writeText).toHaveBeenCalledWith("Two meetings.");
    // Focus elsewhere: its keys are someone else's.
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    press({ key: "Escape" });
    press({ key: "Enter", metaKey: true, altKey: true });
    expect(close).not.toHaveBeenCalled();
    expect(state.call).not.toHaveBeenCalledWith("ask.handOff", expect.anything());
    // Not on screen (a hidden tab): none either.
    ($('[data-testid="ask-pane"]') as HTMLElement).focus();
    onScreen(false);
    press({ key: "Escape" });
    expect(close).not.toHaveBeenCalled();
    onScreen(true);
    // ⌘↵ alone is Add to thread, which a pane has no thread for.
    press({ key: "Enter", metaKey: true });
    await act(async () => {});
    expect(state.call).not.toHaveBeenCalledWith("ask.handOff", expect.anything());
    press({ key: "Enter", metaKey: true, altKey: true });
    await act(async () => {});
    expect(state.call).toHaveBeenCalledWith("ask.handOff", { id: "thr_ask" });
    // Handed off, it continues as a thread in the main area.
    expect(close).toHaveBeenCalled();
    outside.remove();
  });

  it("takes the focus only when the user just opened it, not when it mounts again", async () => {
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    await render(createElement(AskView, { id: "thr_ask", layout: "tab", onOpenThread: () => {} }));
    expect(document.activeElement).toBe(outside);
    act(() => root.unmount());
    root = createRoot(host);
    markAskOpened("thr_ask");
    await render(createElement(AskView, { id: "thr_ask", layout: "tab", onOpenThread: () => {} }));
    expect(document.activeElement).toBe($('[data-testid="ask-tab"]'));
    // Switched back to later: the focus stays where the user put it.
    outside.focus();
    act(() => root.unmount());
    root = createRoot(host);
    await render(createElement(AskView, { id: "thr_ask", layout: "tab", onOpenThread: () => {} }));
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("waits for the answer before Hand off or Add to thread, and opens the thread it was handed off as", async () => {
    state.detail = detail({ working: true });
    await render(createElement(AskView, { id: "thr_ask", layout: "tab", besideThreadId: "thr_work", onOpenThread: () => {} }));
    expect(($('[data-testid="ask-hand-off"]') as HTMLButtonElement).disabled).toBe(true);
    expect($('[data-testid="ask-hand-off"]')?.textContent).toContain("Hand off to thread");
    expect(($('[data-testid="ask-add-to-thread"]') as HTMLButtonElement).disabled).toBe(true);
    const open = vi.fn();
    const base = detail();
    state.detail = { ...base, ask: { ...base.ask!, kept: true, keptThreadId: "thr_fork" } };
    await render(createElement(AskView, { id: "thr_other", layout: "pane", onOpenThread: open }));
    // Its chat is the thread it became, never the archived chat.
    expect($('[data-testid="thread-chat"]')?.dataset.thread).toBe("thr_fork");
    await act(async () => { $('[data-testid="ask-open-kept"]')!.click(); });
    expect(open).toHaveBeenCalledWith("thr_fork", "What's on Friday?");
  });

  it("knows when a view has the keys", () => {
    const root = document.createElement("div");
    const inner = document.createElement("button");
    root.append(inner);
    document.body.append(root);
    (root as HTMLElement & { checkVisibility(): boolean }).checkVisibility = () => true;
    expect(viewHasKeys(root)).toBe(false);
    inner.focus();
    expect(viewHasKeys(root)).toBe(true);
    expect(viewHasKeys(null)).toBe(false);
    root.remove();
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
