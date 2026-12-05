// @vitest-environment happy-dom
// New (design 7a): BB's composer with Studio's profile picker. Work starts
// the Bot's conversation seeded with its default model; Instant starts a
// read-only chat (ask.start) and lists the recent ones under the composer.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  bot: null as unknown,
  call: vi.fn(async (_method: string, _input: unknown): Promise<unknown> => ({ threadId: "thr_new", projectId: "proj_personal" })),
  toThread: vi.fn(),
  composer: null as null | { props: Record<string, unknown>; submit(request: unknown): Promise<void> },
  profiles: null as unknown,
  asks: null as unknown,
}));
vi.mock("../../ask/ui/use-profiles", () => ({ useProfiles: () => ({ value: state.profiles, error: null, save: async () => {} }) }));
vi.mock("../../ask/ui/use-ask", () => ({ useAskList: () => state.asks }));
vi.mock("../live", () => ({
  useCall: () => state.call,
  useLive: () => ({ data: state.bot, error: null, loading: false, refresh: () => {} }),
}));
vi.mock("../../kit/app/index", () => ({ StudioBar: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock("../page-bar", () => ({ PageBar: ({ title, detail }: { title: string; detail?: string }) => <div data-testid="page-bar"><h1 data-testid="page-bar-title">{title}</h1>{detail ? <span data-testid="page-bar-detail">{detail}</span> : null}</div> }));
vi.mock("@get-bb/plugin-sdk/app", () => ({
  useBbNavigate: () => ({ toThread: state.toThread }),
  experimental_NewThreadComposer: (props: Record<string, unknown> & { onSubmit(request: unknown): Promise<void> }) => {
    state.composer = { props, submit: props.onSubmit };
    return <div data-testid="composer" />;
  },
}));

import { defaultProfiles } from "../../ask/profiles";
import { requestNew, resetNewPage, setNewPageDraft, useNewPagePicker, type NewPagePicker } from "../../ask/ui/new-page";
import { NewConversationPage, profilePreset, READ_ONLY_CSS, requestText, START_PAGE_CSS } from "./NewConversation";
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
  // Most of these are about Work: the Bot's conversation.
  state.profiles = { ...defaultProfiles(), newDefault: "work" };
  state.asks = [];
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

it("seeds BB's composer with the Bot's default model and starts the conversation on what was sent", async () => {
  state.bot = { bot: { id: "home", name: "Home", defaultModel: { providerId: "claude", model: "opus", reasoningLevel: "high", modelName: "Opus 5.5" } }, run: null };
  await act(async () => { root.render(<NewConversationPage botId="home" projectId="proj_personal" />); });
  expect(state.composer!.props).toMatchObject({ defaultProviderId: "claude", defaultModel: "opus", defaultReasoningLevel: "high", defaultProjectId: "proj_personal" });
  expect(document.querySelector('[data-testid="page-bar-title"]')?.textContent).toBe("New");
  expect(document.querySelector('[data-testid="page-bar-detail"]')?.textContent).toBe("Work");
  expect(host.querySelector('[data-testid="new-profile-line"]')?.textContent).toContain("Work");
  // Work lists no Instant chats.
  expect(host.querySelector('[data-testid="new-recent"]')).toBeNull();
  // The user picked Sonnet in the composer before sending: that wins.
  await act(async () => { await state.composer!.submit(request("sonnet")); });
  expect(state.call).toHaveBeenCalledWith("bot_conversation_start", { botId: "home", request: expect.objectContaining({ providerId: "claude", model: "sonnet" }) });
  expect(state.toThread).toHaveBeenCalledWith("thr_new");
});

it("without a default, leaves the composer on BB's own choice", async () => {
  state.bot = { bot: { id: "home", name: "Home", defaultModel: null }, run: null };
  await act(async () => { root.render(<NewConversationPage botId="home" projectId={null} />); });
  expect(state.composer!.props.defaultModel).toBeUndefined();
  expect(state.composer!.props.defaultProviderId).toBeUndefined();
  expect(state.composer!.props.defaultProjectId).toBeUndefined();
});

it("shows the composer at once, before the Bot has loaded, and seeds the default model when it arrives", async () => {
  state.bot = null;
  await act(async () => { root.render(<NewConversationPage botId="home" projectId="proj_personal" />); });
  expect(host.querySelector('[data-testid="composer"]')).not.toBeNull();
  expect(state.composer!.props).toMatchObject({ draftKey: "studio-bot-new:home", defaultProjectId: "proj_personal" });
  expect(state.composer!.props.defaultModel).toBeUndefined();
  await act(async () => { await state.composer!.submit(request("sonnet")); });
  expect(state.call).toHaveBeenCalledWith("bot_conversation_start", { botId: "home", request: expect.objectContaining({ model: "sonnet" }) });
  state.bot = { bot: { id: "home", name: "Home", defaultModel: { providerId: "claude", model: "opus", reasoningLevel: null, modelName: "Opus 5.5" } }, run: null };
  await act(async () => { root.render(<NewConversationPage botId="home" projectId="proj_personal" />); });
  expect(state.composer!.props).toMatchObject({ defaultProviderId: "claude", defaultModel: "opus" });
});

it("shows no composer for a Bot that does not exist", async () => {
  state.bot = { bot: null, run: null };
  await act(async () => { root.render(<NewConversationPage botId="gone" projectId={null} />); });
  expect(host.querySelector('[data-testid="composer"]')).toBeNull();
  expect(host.textContent).toContain("No Bot");
});

it("is a start page: no background of its own, the composer centered, and no page card under a scene theme", async () => {
  state.bot = null;
  await act(async () => { root.render(<NewConversationPage botId="home" projectId={null} />); });
  const page = host.querySelector('[data-testid="new-conversation-page"]')!;
  expect(page.hasAttribute("data-studio-start-page")).toBe(true);
  expect(page.className).not.toMatch(/(^|\s)bg-/);
  expect(host.querySelector('[data-testid="composer"]')!.parentElement!.className).toContain("justify-center");
  expect(START_PAGE_CSS).toContain('[data-sidebar="inset"]');
  expect(START_PAGE_CSS).toContain(":has([data-studio-start-page]) { background: none;");
  expect(START_PAGE_CSS).toContain("backdrop-filter: none; box-shadow: none;");
});

const instantPage = async () => {
  state.profiles = defaultProfiles();
  state.bot = { bot: { id: "home", name: "Home", defaultModel: { providerId: "claude", model: "opus", reasoningLevel: "high", modelName: "Opus 5.5" } }, run: null };
  await act(async () => { root.render(<NewConversationPage botId="home" projectId="proj_personal" />); });
};

it("opens on the default profile, Instant: a read-only chat on Codex, in no project, that opens in the main area", async () => {
  await instantPage();
  expect(host.querySelector('[data-testid="new-conversation-page"]')?.getAttribute("data-profile")).toBe("instant");
  expect(state.composer!.props).toMatchObject({ placeholder: "Ask anything…", defaultProviderId: "codex", defaultModel: "gpt-6-luna" });
  expect(state.composer!.props.defaultProjectId).toBeUndefined();
  expect(state.composer!.props.defaultPermissionMode).toBeUndefined();
  // No workspace or permission to pick: BB's composer footer hides.
  expect(host.querySelector('[data-testid="new-conversation-page"]')?.hasAttribute("data-read-only")).toBe(true);
  expect(READ_ONLY_CSS).toBe("[data-studio-start-page][data-read-only] [data-new-thread-footer] { display: none; }");
  expect(host.querySelector('[data-testid="new-profile-line"]')?.textContent).toContain("Instant: Quick answers with web search.");
  state.call.mockResolvedValueOnce({ ask: { id: "thr_ask" }, threadId: "thr_ask" });
  await act(async () => { await state.composer!.submit({ ...request("gpt-6-luna"), input: [{ type: "text", text: "18 oz in grams?", mentions: [] }] }); });
  expect(state.call).toHaveBeenCalledWith("ask.start", { text: "18 oz in grams?", profileId: "instant", origin: "new" });
  expect(state.call).not.toHaveBeenCalledWith("bot_conversation_start", expect.anything());
  expect(state.toThread).toHaveBeenCalledWith("thr_ask");
});

it("switches profile from the composer's picker and back to the default on ⌘J", async () => {
  await instantPage();
  // The picker reads what the page offers (it is a composer action, inside BB's composer).
  let offered: NewPagePicker | null = null;
  function Probe() { offered = useNewPagePicker(); return null; }
  await act(async () => { root.render(<><NewConversationPage botId="home" projectId="proj_personal" /><Probe /></>); });
  expect(offered!.current.id).toBe("instant");
  await act(async () => { offered!.pick("work"); });
  expect(offered!.current.id).toBe("work");
  // Work: the Bot's model, its project, and the Bot's conversation.
  expect(state.composer!.props).toMatchObject({ defaultProviderId: "claude", defaultModel: "opus", defaultProjectId: "proj_personal" });
  expect(state.composer!.props.placeholder).toBeUndefined();
  expect(host.querySelector('[data-testid="new-conversation-page"]')?.hasAttribute("data-read-only")).toBe(false);
  await act(async () => { await state.composer!.submit(request("opus")); });
  expect(state.call).toHaveBeenCalledWith("bot_conversation_start", { botId: "home", request: expect.objectContaining({ model: "opus" }) });
  // ⌘J (or the New row): the default profile again.
  await act(async () => { requestNew(); });
  expect(offered!.current.id).toBe("instant");
  // A request for a profile by id lands on it.
  await act(async () => { requestNew("work"); });
  expect(offered!.current.id).toBe("work");
});

it("lists recent Instant chats under the composer, searched by what's typed, and opens one (handed off: its thread)", async () => {
  state.asks = [
    { id: "thr_a", title: "18 oz in grams", summary: "510 g", origin: "new", kept: false, keptThreadId: null, waiting: null, updatedAt: Date.now() },
    { id: "thr_b", title: "Remind me at 5", summary: "", origin: "new", kept: true, keptThreadId: "thr_b", waiting: null, updatedAt: Date.now() },
  ];
  await instantPage();
  const rows = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="new-recent-row"]')];
  expect(rows.map((row) => row.querySelector("b")?.textContent)).toEqual(["18 oz in grams", "Remind me at 5"]);
  expect(rows[1]!.textContent).toContain("Handed off →");
  expect(host.querySelector('[data-testid="new-recent"]')?.textContent).toContain("RECENT");
  await act(async () => { rows[1]!.click(); });
  expect(state.toThread).toHaveBeenCalledWith("thr_b");
  await act(async () => { setNewPageDraft("grams"); });
  expect(host.querySelector('[data-testid="new-recent"]')?.textContent).toContain("INSTANT CHATS");
  expect(host.querySelector('[data-testid="new-recent"]')?.textContent).toContain("2 found");
});

it("reads the question from a request and seeds each kind of profile's model", () => {
  expect(requestText({ input: [{ type: "text", text: " a " }, { type: "mention" }, { type: "text", text: "b" }] as never })).toBe("a\n\nb");
  const [instant, work] = defaultProfiles({ fast: "codex/gpt-6.2-sol" }).profiles;
  expect(profilePreset(instant!, null)).toEqual({ providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: null });
  expect(profilePreset(defaultProfiles().profiles[0]!, null)).toEqual({ providerId: "codex", model: "gpt-6-luna", reasoningLevel: "low" });
  expect(profilePreset(work!, { providerId: "claude", model: "opus" })).toEqual({ providerId: "claude", model: "opus" });
  expect(profilePreset({ ...work!, model: { kind: "fixed", providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "max" } }, null)).toEqual({ providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "max" });
});
