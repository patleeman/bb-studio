// @vitest-environment happy-dom
// New page (Fluid Threads): defaults to an unencumbered thread in Threads
// (botId: null), or a specific Bot when opened from that Bot's + button.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  bot: null as unknown,
  spaces: null as unknown,
  threadsByBot: {} as Record<string, unknown>,
  call: vi.fn(async (_method: string, _input: unknown): Promise<unknown> => ({ threadId: "thr_new", projectId: "proj_personal" })),
  toThread: vi.fn(),
  composer: null as null | { props: Record<string, unknown>; submit(request: unknown): Promise<void> },
}));
vi.mock("../live", () => ({
  useCall: () => state.call,
  useLive: (method: string, input?: { botId?: string }, options?: { enabled?: boolean }) => ({
    data: options?.enabled === false
      ? null
      : method === "bot_spaces"
        ? state.spaces
        : method === "bot_threads_view"
          ? (input?.botId ? state.threadsByBot[input.botId] ?? null : null)
          : state.bot,
    error: null,
    loading: false,
    refresh: () => {},
  }),
}));
vi.mock("../../kit/app/index", () => ({ StudioBar: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock("../page-bar", () => ({ PageBar: ({ title, detail }: { title: string; detail?: string }) => <div data-testid="page-bar"><h1 data-testid="page-bar-title">{title}</h1>{detail ? <span data-testid="page-bar-detail">{detail}</span> : null}</div> }));
vi.mock("@get-bb/plugin-sdk/app", async () => {
  const { useEffect, useRef } = await import("react");
  return {
    useBbNavigate: () => ({ toThread: state.toThread }),
    experimental_NewThreadComposer: (props: Record<string, unknown> & { onSubmit(request: unknown): Promise<void> }) => {
      state.composer = { props, submit: props.onSubmit };
      const field = useRef<HTMLTextAreaElement>(null);
      useEffect(() => { if (props.focusRequest !== undefined) field.current?.focus(); }, [props.focusRequest]);
      return <div data-testid="composer"><textarea ref={field} data-testid="composer-field" /></div>;
    },
  };
});

import { requestNew, resetNewPage, useNewPageBotPicker, type NewPageBotPicker } from "../../ask/ui/new-page";
import { NewConversationPage, REFOCUS_AFTER_MS, requestText, START_PAGE_CSS } from "./NewConversation";
import { newConversationPath, newConversationRoute } from "./new-conversation";

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  state.call.mockClear();
  state.toThread.mockClear();
  state.composer = null;
  state.bot = null;
  state.spaces = null;
  state.threadsByBot = {};
  resetNewPage();
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const request = (model: string) => ({
  projectId: "proj_personal", providerId: "claude", model, reasoningLevel: "high", permissionMode: "accept-edits",
  executionInputSources: { providerId: "explicit", model: "explicit" }, environment: { type: "project-default" }, input: [{ type: "text", text: "Hi", mentions: [] }],
});

it("addresses the page by Bot and Main's project", () => {
  expect(newConversationPath("bot_x", "proj_personal")).toBe("new-conversation/bot_x/proj_personal");
  expect(newConversationRoute("new-conversation/bot_x/proj_personal")).toEqual({ botId: "bot_x", projectId: "proj_personal" });
  expect(newConversationRoute("new-conversation/bot_x")).toEqual({ botId: "bot_x", projectId: null });
  expect(newConversationRoute("conversations/bot_x")).toBeNull();
});

it("defaults to an unencumbered thread in Threads with no Instant mode UI", async () => {
  state.spaces = { bots: [{ id: "home", name: "Home", avatar: "🏠", shape: null, color: null }] };
  await act(async () => { root.render(<NewConversationPage botId="home" projectId="proj_personal" />); });
  expect(document.querySelector('[data-testid="page-bar-title"]')?.textContent).toBe("New");
  expect(document.querySelector('[data-testid="page-bar-detail"]')?.textContent).toBe("Threads");
  expect(host.querySelector('[data-testid="new-profile-line"]')).toBeNull();
  expect(host.querySelector('[data-testid="new-recent"]')).toBeNull();
  expect(state.composer!.props.defaultProjectId).toBeUndefined();

  await act(async () => { await state.composer!.submit(request("sonnet")); });
  expect(state.call).toHaveBeenCalledWith("bot_conversation_start", { botId: null, request: expect.objectContaining({ providerId: "claude", model: "sonnet" }) });
  expect(state.toThread).toHaveBeenCalledWith("thr_new");
});

it("pre-selects a Bot when requested via requestNew and seeds its default model", async () => {
  state.spaces = { bots: [{ id: "home", name: "Home", avatar: "🏠", shape: null, color: null }] };
  state.bot = { bot: { id: "home", name: "Home", defaultModel: { providerId: "claude", model: "opus", reasoningLevel: "high", modelName: "Opus 5.5" } }, run: null };
  requestNew(null, "home");
  await act(async () => { root.render(<NewConversationPage botId="home" projectId="proj_personal" />); });
  expect(state.composer!.props).toMatchObject({ defaultProviderId: "claude", defaultModel: "opus", defaultReasoningLevel: "high", defaultProjectId: "proj_personal" });
  expect(document.querySelector('[data-testid="page-bar-detail"]')?.textContent).toBe("Home");

  await act(async () => { await state.composer!.submit(request("sonnet")); });
  expect(state.call).toHaveBeenCalledWith("bot_conversation_start", { botId: "home", request: expect.objectContaining({ providerId: "claude", model: "sonnet" }) });
  expect(state.toThread).toHaveBeenCalledWith("thr_new");
});

it("shows no composer for a requested Bot that does not exist", async () => {
  state.bot = { bot: null, run: null };
  requestNew(null, "gone");
  await act(async () => { root.render(<NewConversationPage botId="gone" projectId={null} />); });
  expect(host.querySelector('[data-testid="composer"]')).toBeNull();
  expect(host.textContent).toContain("No Bot");
});

it("is a start page: no background of its own, the composer centered, and no page card under a scene theme", async () => {
  await act(async () => { root.render(<NewConversationPage botId="home" projectId={null} />); });
  const page = host.querySelector('[data-testid="new-conversation-page"]')!;
  expect(page.hasAttribute("data-studio-start-page")).toBe(true);
  expect(page.className).not.toMatch(/(^|\s)bg-/);
  expect(host.querySelector('[data-testid="composer"]')!.parentElement!.className).toContain("justify-center");
  expect(START_PAGE_CSS).toContain('[data-sidebar="inset"]');
});

it("lands with the composer focused, and takes focus back from whatever took it while landing", async () => {
  const outside = document.createElement("button");
  document.body.append(outside);
  try {
    await act(async () => { root.render(<NewConversationPage botId="home" projectId={null} />); });
    const field = host.querySelector<HTMLTextAreaElement>('[data-testid="composer-field"]')!;
    expect(document.activeElement).toBe(field);
    outside.focus();
    expect(document.activeElement).toBe(outside);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, REFOCUS_AFTER_MS + 30)); });
    expect(document.activeElement).toBe(field);
  } finally {
    outside.remove();
  }
});

it("publishes an inline bot picker defaulting to Threads (null), switches bots, and excludes single-thread Bots", async () => {
  state.spaces = {
    bots: [
      { id: "bot_dot", name: "Dot", avatar: "●", shape: null, color: null, singleThread: true },
      { id: "bot_a", name: "Alpha", avatar: "⚡", shape: null, color: null },
      { id: "bot_b", name: "Beta", avatar: "★", shape: null, color: null },
    ],
  };
  state.threadsByBot = {
    bot_a: { botId: "bot_a", conversations: [{ threadId: "thr_main_a", isMain: true, projectId: "proj_alpha" }], workers: [] },
    bot_b: { botId: "bot_b", conversations: [{ threadId: "thr_main_b", isMain: true, projectId: "proj_beta" }], workers: [] },
  };
  let botPicker: NewPageBotPicker | null = null;
  function Spy() { botPicker = useNewPageBotPicker(); return null; }

  await act(async () => { root.render(<><NewConversationPage botId="bot_a" projectId="proj_alpha" /><Spy /></>); });
  expect(botPicker!.bots.map((b) => b.id)).toEqual(["bot_a", "bot_b"]);
  expect(botPicker!.botId).toBeNull();

  await act(async () => { botPicker!.pick("bot_b"); });
  expect(botPicker!.botId).toBe("bot_b");
  expect(state.composer!.props.defaultProjectId).toBe("proj_beta");

  await act(async () => { botPicker!.pick(null); });
  expect(botPicker!.botId).toBeNull();
  expect(state.composer!.props.defaultProjectId).toBeUndefined();
});

it("reads text parts from a composer request", () => {
  expect(requestText({ input: [{ type: "text", text: "Hello" }, { type: "image" }, { type: "text", text: "World" }] as never })).toBe("Hello\n\nWorld");
});
