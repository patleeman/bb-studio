// @vitest-environment happy-dom
// The app's registrations (Next profile among them), Hand off to thread (the command, the header button, the offer card) and
// the "Handed off to" divider.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  call: vi.fn(),
  navigate: { toThread: vi.fn() },
  toast: vi.fn(),
  opened: [] as string[],
}));
vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRealtime: () => {},
  useBbNavigate: () => state.navigate,
  ThreadChat: () => null,
  useComposer: () => ({ scope: { kind: "new-thread" }, text: "" }),
}));
vi.mock("../../ui/live", () => ({ useCall: () => state.call, useLive: () => ({ data: null, error: null, loading: false, refresh: () => {} }) }));
vi.mock("../../kit/app/nav", () => ({ openAppPath: (path: string) => { state.opened.push(path); } }));
vi.mock("sonner", () => ({ toast: { error: state.toast } }));
vi.mock("../../kit/ui/icon", () => ({ Icon: () => null }));
vi.mock("../../kit/app/index", () => ({ Icon: () => null }));
vi.mock("../../kit/ui/index", async () => (await import("../../loops/ui/test-kit")).kitUi);

import { dividerText, handOffAction, handOffChat, handOffCommand, HandoffDivider, HandoffOffer, messageSeqOf } from "./Handoff";
import { registerAsk } from "./register";
import { resetNewPage, setNewPagePicker } from "./new-page";
import { defaultProfiles } from "../profiles";
import { knownInstant, loadAskInfo, resetAskThreads } from "./use-ask";

let root: Root;
let host: HTMLDivElement;
const $ = (selector: string) => host.querySelector<HTMLElement>(selector);
const render = async (node: Parameters<Root["render"]>[0]) => { await act(async () => { root.render(node); }); await act(async () => {}); };

const mark = { seq: 7, profile: { name: "Work", icon: "✳" }, bot: "Chief", inPlace: true, earlier: [] };

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  resetAskThreads();
  state.opened = [];
  state.toast.mockReset();
  state.navigate.toThread.mockReset();
  state.call.mockReset();
  state.call.mockImplementation(async (method: string, input: Record<string, unknown>) => {
    if (method === "ask.isAsk") {
      if (input.threadId === "thr_chat") return { ask: true, instant: true, id: "thr_chat", handoff: null };
      if (input.threadId === "thr_done") return { ask: true, instant: false, id: "thr_done", handoff: mark };
      return { ask: false };
    }
    if (method === "ask.handOff") return { threadId: String(input.id), inPlace: true };
    throw new Error(`unexpected ${method}`);
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("the app's registrations", () => {
  it("registers Next profile (Mod+Shift+., New page only), Hand off (⌥⌘↵, header), the divider, the New page's picker, /btw and the fence; no Mod+J", () => {
    const commands: Record<string, unknown>[] = [];
    const tabs: unknown[] = [];
    const customized: { id: string; scopes: string[] }[] = [];
    const actions: { id: string; placement?: string }[] = [];
    const metadata: { id: string; placement?: string }[] = [];
    const fences: unknown[] = [];
    registerAsk({
      slots: {
        experimental_tab: (tab) => tabs.push(tab),
        experimental_codeFenceRenderer: (fence) => fences.push(fence),
        experimental_threadAction: (action) => actions.push(action as never),
        experimental_messageMetadata: (registration) => metadata.push(registration),
      },
      commands: { register: (command) => commands.push(command as never) },
      composer: { customize: (registration) => customized.push(registration as never) },
    }, { page: false, post: async () => null });
    // New is BB's Mod+N (startNewConversation): Studio binds no Mod+J.
    expect(commands.filter((each) => (each.defaultShortcut as { key?: string } | undefined)?.key === "j")).toEqual([]);
    const next = commands.find((each) => each.id === "next-profile") as { title: string; defaultShortcut: unknown; isAvailable(): boolean; run(): void };
    expect(next).toMatchObject({ title: "Studio: Next profile", defaultShortcut: { key: ".", mod: true, shift: true } });
    // Only while a New page is open; it switches that page's profile.
    resetNewPage();
    expect(next.isAvailable()).toBe(false);
    const profiles = defaultProfiles().profiles;
    const pick = vi.fn();
    setNewPagePicker({ profiles, current: profiles[0]!, pick });
    expect(next.isAvailable()).toBe(true);
    next.run();
    expect(pick).toHaveBeenCalledWith(profiles[1]!.id);
    resetNewPage();
    expect(commands.find((each) => each.id === "hand-off")).toMatchObject({ title: "Hand off to thread", defaultShortcut: { key: "Enter", mod: true, alt: true } });
    expect(actions).toEqual([expect.objectContaining({ id: "hand-off", placement: "header" })]);
    expect(metadata).toEqual([expect.objectContaining({ id: "handoff", placement: "above" })]);
    expect(customized.map((each) => [each.id, each.scopes])).toEqual([["new-profile", ["new-thread"]], ["ask-btw", ["thread"]]]);
    // /btw keeps its tab beside a thread; no field, nothing else.
    expect(tabs).toHaveLength(1);
    expect(fences).toHaveLength(1);
  });
});

describe("Hand off to thread", () => {
  it("is a command only on a thread the app knows is an Instant chat", async () => {
    const command = handOffCommand(state.call);
    expect(command.isAvailable({ threadId: "thr_chat" })).toBe(false);
    await loadAskInfo(state.call, "thr_chat");
    await loadAskInfo(state.call, "thr_work");
    expect(knownInstant("thr_chat")).toBe(true);
    expect(command.isAvailable({ threadId: "thr_chat" })).toBe(true);
    expect(command.isAvailable({ threadId: "thr_work" })).toBe(false);
    expect(command.isAvailable({ threadId: null })).toBe(false);
    await command.run({ threadId: "thr_chat" });
    expect(state.call).toHaveBeenCalledWith("ask.handOff", { id: "thr_chat" });
    // In place: the thread on screen continues; nothing else opens.
    expect(state.opened).toEqual([]);
    // Handed off, the app asks again: no longer Instant.
    expect(knownInstant("thr_chat")).toBe(false);
  });

  it("opens the new thread when it was handed off as one, and says what failed", async () => {
    const post = vi.fn(async () => ({ threadId: "thr_new", inPlace: false }));
    const open = vi.fn();
    expect(await handOffChat(post, "thr_chat", open)).toBe(true);
    expect(open).toHaveBeenCalledWith("thr_new");
    post.mockRejectedValueOnce(new Error("Wait for the answer to finish, then hand it off."));
    expect(await handOffChat(post, "thr_chat", open)).toBe(false);
    expect(state.toast).toHaveBeenCalledWith("Wait for the answer to finish, then hand it off.");
  });

  it("shows the header button on an Instant chat only, with ϟ Instant and the shortcut", () => {
    const action = handOffAction(state.call);
    const item = (info: unknown) => action.item({ thread: { id: "thr_chat" }, data: new Map([["thr_chat", info]]) } as never);
    expect(item({ ask: true, instant: true, id: "thr_chat", handoff: null })).toMatchObject({ label: "Hand off to thread", detail: expect.stringMatching(/^ϟ Instant · (⌥⌘↵|Ctrl\+Alt\+↵)$/) });
    expect(item({ ask: true, instant: false, id: "thr_chat", handoff: null })).toBeNull();
    expect(item(null)).toBeNull();
  });

  it("offers Hand off in an answer that asked for a change, and Not now hides it", async () => {
    await render(createElement(HandoffOffer, { threadId: "thr_chat", line: "That sets a reminder for 5pm." }));
    expect($('[data-testid="handoff-offer"]')?.textContent).toContain("That sets a reminder for 5pm.");
    await act(async () => { $('[data-testid="handoff-offer-go"]')!.click(); });
    expect(state.call).toHaveBeenCalledWith("ask.handOff", { id: "thr_chat" });
    await render(createElement(HandoffOffer, { threadId: "thr_chat", line: "That sets a reminder." }));
    await act(async () => { $('[data-testid="handoff-offer-dismiss"]')?.click(); });
    expect($('[data-testid="handoff-offer"]')).toBeNull();
  });
});

describe("the divider", () => {
  const message = (threadId: string, messageSeq: number | undefined) => ({ id: "m", threadId, createdAt: 1, turnId: null, role: "user", initiator: "user", ...(messageSeq === undefined ? {} : { messageSeq }) }) as never;

  it("says where it went and to whom", () => {
    expect(dividerText(mark)).toBe("Handed off to Work · now a conversation with Chief");
    expect(dividerText({ profile: { name: "Work", icon: "✳" }, bot: null })).toBe("Handed off to Work");
    expect(dividerText({ profile: null, bot: null })).toBe("Handed off");
    expect(messageSeqOf(message("t", 3))).toBe(3);
    expect(messageSeqOf(message("t", undefined))).toBeNull();
  });

  it("sits above the hand-off's message only", async () => {
    await render(createElement(HandoffDivider, { message: message("thr_done", 7) }));
    expect($('[data-testid="handoff-divider"]')?.textContent).toBe("Handed off to Work · now a conversation with Chief");
    await render(createElement(HandoffDivider, { message: message("thr_done", 8) }));
    expect($('[data-testid="handoff-divider"]')).toBeNull();
    // A BB that doesn't pass the seq draws none.
    await render(createElement(HandoffDivider, { message: message("thr_done", undefined) }));
    expect($('[data-testid="handoff-divider"]')).toBeNull();
    await render(createElement(HandoffDivider, { message: message("thr_work", 7) }));
    expect($('[data-testid="handoff-divider"]')).toBeNull();
  });

  it("shows the chat's own earlier questions open when it was handed off in place", async () => {
    state.call.mockImplementation(async () => ({ ask: true, instant: false, id: "thr_done", handoff: { ...mark, earlier: [{ question: "18 oz in grams?", answer: "510 g." }] } }));
    await render(createElement(HandoffDivider, { message: message("thr_done", 7) }));
    expect($('[data-testid="handoff-earlier"]')?.textContent).toContain("510 g.");
  });

  it("shows a new thread's earlier Instant questions, folded", async () => {
    state.call.mockImplementation(async () => ({ ask: true, instant: false, id: "thr_chat", handoff: { ...mark, inPlace: false, seq: 2, earlier: [{ question: "18 oz in grams?", answer: "510 g." }] } }));
    await render(createElement(HandoffDivider, { message: message("thr_new", 2) }));
    const earlier = $('[data-testid="handoff-earlier"]')!;
    expect(earlier.textContent).toContain("Earlier in Instant (1)");
    expect(earlier.textContent).not.toContain("510 g.");
    await act(async () => { earlier.querySelector("button")!.click(); });
    expect(earlier.textContent).toContain("510 g.");
  });
});
