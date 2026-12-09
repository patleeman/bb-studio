// @vitest-environment happy-dom
// New (design 7a): BB's composer with Studio's profile picker. Work starts
// the Bot's conversation seeded with its default model; Instant starts a
// read-only chat (ask.start) and lists the recent ones under the composer.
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
  profiles: null as unknown,
  profilesError: null as string | null,
  asks: null as unknown,
}));
vi.mock("../../ask/ui/use-profiles", () => ({ useProfiles: () => ({ value: state.profiles, error: state.profilesError, save: async () => {} }) }));
vi.mock("../../ask/ui/use-ask", () => ({ useAskList: () => state.asks }));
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
    // As BB's: its field takes focus on mount and on each new focusRequest.
    experimental_NewThreadComposer: (props: Record<string, unknown> & { onSubmit(request: unknown): Promise<void> }) => {
      state.composer = { props, submit: props.onSubmit };
      const field = useRef<HTMLTextAreaElement>(null);
      useEffect(() => { if (props.focusRequest !== undefined) field.current?.focus(); }, [props.focusRequest]);
      return <div data-testid="composer"><textarea ref={field} data-testid="composer-field" /></div>;
    },
  };
});

import { defaultProfiles } from "../../ask/profiles";
import { nextProfileId, requestNew, resetNewPage, setNewPageDraft, useNewPageBotPicker, useNewPagePicker, type NewPageBotPicker, type NewPagePicker } from "../../ask/ui/new-page";
import { isNextProfileKey, NewConversationPage, profilePreset, READ_ONLY_CSS, REFOCUS_AFTER_MS, requestText, START_PAGE_CSS } from "./NewConversation";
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
  state.spaces = null;
  state.threadsByBot = {};
  // Most of these are about Work: the Bot's conversation.
  state.profiles = { ...defaultProfiles(), newDefault: "work" };
  state.profilesError = null;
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

it("switches profile from the composer's picker and back to the default on Mod+N", async () => {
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
  // BB's Mod+N (or the New row): the default profile again.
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

const field = () => host.querySelector<HTMLTextAreaElement>('[data-testid="composer-field"]')!;
/** Something else (the sidebar's row, BB's navigation, a menu closing) takes focus. */
const stealFocus = () => {
  const thief = document.createElement("button");
  document.body.append(thief);
  thief.focus();
  return thief;
};
const settle = () => act(async () => { await new Promise((done) => setTimeout(done, REFOCUS_AFTER_MS + 50)); });
const shiftTab = (target: Element, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
};

it("lands with the composer focused, and takes focus back from whatever took it while landing", async () => {
  await instantPage();
  expect(document.activeElement).toBe(field());
  const thief = stealFocus();
  expect(document.activeElement).toBe(thief);
  await settle();
  expect(document.activeElement).toBe(field());
  thief.remove();
});

it("focuses the composer again when Mod+N or the New row lands on the open page", async () => {
  await instantPage();
  await settle();
  const elsewhere = stealFocus();
  await act(async () => { requestNew(); });
  expect(document.activeElement).toBe(field());
  // And again after landing, should the sidebar take it back.
  elsewhere.focus();
  await settle();
  expect(document.activeElement).toBe(field());
  elsewhere.remove();
});

it("leaves focus alone once landed: no refocus while the user is elsewhere and nothing landed", async () => {
  await instantPage();
  await settle();
  const elsewhere = stealFocus();
  await settle();
  expect(document.activeElement).toBe(elsewhere);
  elsewhere.remove();
});

it("Shift+Tab in the composer cycles through the profiles and keeps the composer focused", async () => {
  state.profiles = { ...defaultProfiles(), profiles: [...defaultProfiles().profiles, { ...defaultProfiles().profiles[1]!, id: "research", name: "Research" }] };
  state.bot = { bot: { id: "home", name: "Home", defaultModel: null }, run: null };
  await act(async () => { root.render(<NewConversationPage botId="home" projectId={null} />); });
  const page = () => host.querySelector('[data-testid="new-conversation-page"]')!.getAttribute("data-profile");
  expect(page()).toBe("instant");
  expect(shiftTab(field()).defaultPrevented).toBe(true);
  expect(page()).toBe("work");
  await settle();
  expect(document.activeElement).toBe(field());
  shiftTab(field());
  expect(page()).toBe("research");
  // Wraps.
  shiftTab(field());
  expect(page()).toBe("instant");
  await settle();
  expect(document.activeElement).toBe(field());
  // Plain Tab, a modified Shift+Tab, or one a menu of the composer took: left alone.
  expect(shiftTab(field(), { shiftKey: false }).defaultPrevented).toBe(false);
  expect(shiftTab(field(), { metaKey: true }).defaultPrevented).toBe(false);
  expect(page()).toBe("instant");
  const taken = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
  taken.preventDefault();
  act(() => { field().dispatchEvent(taken); });
  expect(page()).toBe("instant");
});

it("Shift+Tab outside the composer's field, or with one profile, stays focus traversal", async () => {
  state.profiles = { ...defaultProfiles(), profiles: [defaultProfiles().profiles[0]!] };
  state.asks = [{ id: "thr_a", title: "18 oz in grams", summary: "510 g", origin: "new", kept: false, keptThreadId: null, waiting: null, updatedAt: Date.now() }];
  await act(async () => { root.render(<NewConversationPage botId="home" projectId={null} />); });
  expect(shiftTab(field()).defaultPrevented).toBe(false);
  const row = host.querySelector('[data-testid="new-recent-row"]')!;
  expect(isNextProfileKey({ key: "Tab", shiftKey: true, altKey: false, ctrlKey: false, metaKey: false, defaultPrevented: false, target: row })).toBe(false);
  expect(isNextProfileKey({ key: "Tab", shiftKey: true, altKey: false, ctrlKey: false, metaKey: false, defaultPrevented: false, target: field() })).toBe(true);
  expect(isNextProfileKey({ key: "Tab", shiftKey: true, altKey: false, ctrlKey: false, metaKey: false, defaultPrevented: false, target: field(), nativeEvent: { isComposing: true } })).toBe(false);
});

it("picks the next profile, wrapping, and the first for an unknown one", () => {
  const profiles = [{ id: "a" }, { id: "b" }, { id: "c" }];
  expect(nextProfileId(profiles, "a")).toBe("b");
  expect(nextProfileId(profiles, "c")).toBe("a");
  expect(nextProfileId(profiles, "a", -1)).toBe("c");
  expect(nextProfileId(profiles, "gone")).toBe("a");
  expect(nextProfileId([{ id: "a" }], "a")).toBeNull();
});

it("publishes an inline bot picker defaulting to active bot, updating defaultProjectId on switch, preserving attachments for plain thread, and switching out of Instant on per-bot +", async () => {
  state.spaces = {
    bots: [
      { id: "bot_a", name: "Alpha", avatar: "⚡", shape: null, color: null, primary: true, mainThreadId: "thr_a", needsYou: false, appearance: null },
      { id: "bot_b", name: "Beta", avatar: "★", shape: null, color: null, primary: false, mainThreadId: "thr_b", needsYou: false, appearance: null },
    ],
    currentBotId: "bot_a",
  };
  state.threadsByBot = {
    bot_b: { botId: "bot_b", conversations: [{ threadId: "thr_b", isMain: true, projectId: "proj_beta" }], workers: [] },
  };
  state.bot = { bot: { id: "bot_a", name: "Alpha", defaultModel: null }, run: null };
  let botPicker: NewPageBotPicker | null = null;
  function Spy() { botPicker = useNewPageBotPicker(); return null; }
  await act(async () => { root.render(<><NewConversationPage botId="bot_a" projectId="proj_alpha" /><Spy /></>); });
  // Defaults to the active bot and its project, with no extra heading above the composer.
  expect(botPicker!.botId).toBe("bot_a");
  expect(botPicker!.bots.map((b) => b.id)).toEqual(["bot_a", "bot_b"]);
  expect(state.composer!.props.defaultProjectId).toBe("proj_alpha");

  // Switch target bot in one click -> updates defaultProjectId to Beta's Main project.
  await act(async () => { botPicker!.pick("bot_b"); });
  expect(botPicker!.botId).toBe("bot_b");
  expect(state.composer!.props.defaultProjectId).toBe("proj_beta");
  await act(async () => { await state.composer!.submit(request("opus")); });
  expect(state.call).toHaveBeenLastCalledWith("bot_conversation_start", expect.objectContaining({ botId: "bot_b" }));

  // Switch to plain thread (no bot) -> clears defaultProjectId and calls bot_conversation_start with botId: null preserving composer request/attachments.
  await act(async () => { botPicker!.pick(null); });
  expect(botPicker!.botId).toBeNull();
  expect(state.composer!.props.defaultProjectId).toBeUndefined();
  const reqWithAttachment = { ...request("opus"), input: [{ type: "text", text: "Hi", mentions: [] }, { type: "image", url: "data:image/png;base64,AA==" }] };
  await act(async () => { await state.composer!.submit(reqWithAttachment); });
  expect(state.call).toHaveBeenLastCalledWith("bot_conversation_start", {
    botId: null,
    request: expect.objectContaining({ model: "opus", input: reqWithAttachment.input }),
  });

  // Per-bot + button when default profile is read-only Instant switches to writable Work profile and submits for bot_b.
  state.profiles = { ...defaultProfiles(), newDefault: "instant" };
  await act(async () => { requestNew(null, "bot_b"); });
  expect(botPicker!.botId).toBe("bot_b");
  expect(botPicker!.readOnly).toBe(false);
  expect(host.querySelector('[data-testid="new-conversation-page"]')?.getAttribute("data-profile")).toBe("work");
  await act(async () => { await state.composer!.submit(request("opus")); });
  expect(state.call).toHaveBeenLastCalledWith("bot_conversation_start", expect.objectContaining({ botId: "bot_b" }));
});

it("resolves Main project for collapsed-bot + (null route projectId), quick bot switch while lookup is pending, and read-only-only profile sets", async () => {
  state.spaces = {
    bots: [
      { id: "bot_a", name: "Alpha", avatar: "⚡", shape: null, color: null, primary: true, mainThreadId: "thr_a", needsYou: false, appearance: null },
      { id: "bot_b", name: "Beta", avatar: "★", shape: null, color: null, primary: false, mainThreadId: "thr_b", needsYou: false, appearance: null },
    ],
    currentBotId: "bot_a",
  };
  state.bot = { bot: { id: "bot_a", name: "Alpha", defaultModel: null }, run: null };
  // Collapsed bot + passes projectId=null: NewConversationPage fetches bot_threads_view for bot_a even when bot === routeBotId.
  state.threadsByBot = {
    bot_a: { botId: "bot_a", conversations: [{ threadId: "thr_a", isMain: true, projectId: "proj_alpha_collapsed" }], workers: [] },
  };
  let botPicker: NewPageBotPicker | null = null;
  function Spy() { botPicker = useNewPageBotPicker(); return null; }
  await act(async () => { root.render(<><NewConversationPage botId="bot_a" projectId={null} /><Spy /></>); });
  expect(state.composer!.props.defaultProjectId).toBe("proj_alpha_collapsed");

  // Quick switch to bot_b while bot_b's live bot_threads_view is still pending (not in threadsByBot yet):
  // even when the composer sends a non-empty remembered projectId ("proj_A"), submit resolves bot_b's Main project and overwrites it.
  state.call.mockImplementation(async (method: string) => {
    if (method === "bot_threads_view") return { botId: "bot_b", conversations: [{ threadId: "thr_b", isMain: true, projectId: "proj_beta_fresh" }], workers: [] };
    return { threadId: "thr_new", projectId: "proj_beta_fresh" };
  });
  await act(async () => { botPicker!.pick("bot_b"); });
  await act(async () => { await state.composer!.submit({ ...request("opus"), projectId: "proj_A" }); });
  expect(state.call).toHaveBeenCalledWith("bot_threads_view", { botId: "bot_b" });
  expect(state.call).toHaveBeenLastCalledWith("bot_conversation_start", {
    botId: "bot_b",
    request: expect.objectContaining({ projectId: "proj_beta_fresh" }),
  });

  // Switching back to read-only Instant after picking bot_b clears the bot override so Instant stays strictly read-only & bot-neutral.
  let profilePicker: NewPagePicker | null = null;
  function ProfileSpy() { profilePicker = useNewPagePicker(); return null; }
  await act(async () => { root.render(<><NewConversationPage botId="bot_a" projectId={null} /><Spy /><ProfileSpy /></>); });
  await act(async () => { botPicker!.pick("bot_b"); });
  expect(botPicker!.botId).toBe("bot_b");
  await act(async () => { profilePicker!.pick("instant"); });
  expect(botPicker!.readOnly).toBe(true);
  expect(botPicker!.botId).toBeNull();
  state.call.mockClear();
  await act(async () => { await state.composer!.submit(request("opus")); });
  expect(state.call).toHaveBeenLastCalledWith("ask.start", expect.objectContaining({ profileId: "instant", origin: "new" }));

  // Read-only-only profile set: clicking bot_b's + keeps Instant strictly read-only & bot-neutral (never displays Instant while submitting bot_conversation_start).
  const onlyInstant = defaultProfiles().profiles.filter((p) => p.changes === "off");
  state.profiles = { profiles: onlyInstant, newDefault: onlyInstant[0]!.id };
  state.call.mockClear();
  await act(async () => { requestNew(null, "bot_b"); });
  expect(botPicker!.readOnly).toBe(true);
  expect(botPicker!.botId).toBeNull();
  await act(async () => { await state.composer!.submit(request("opus")); });
  expect(state.call).toHaveBeenLastCalledWith("ask.start", expect.objectContaining({ profileId: "instant", origin: "new" }));
});

it("fails closed on submit when bot_threads_view rejects during a pending bot switch or when profiles are pending/failed", async () => {
  state.spaces = {
    bots: [
      { id: "bot_a", name: "Alpha", avatar: "⚡", shape: null, color: null, primary: true, mainThreadId: "thr_a", needsYou: false, appearance: null },
      { id: "bot_b", name: "Beta", avatar: "★", shape: null, color: null, primary: false, mainThreadId: "thr_b", needsYou: false, appearance: null },
    ],
    currentBotId: "bot_a",
  };
  state.bot = { bot: { id: "bot_a", name: "Alpha", defaultModel: null }, run: null };
  let botPicker: NewPageBotPicker | null = null;
  function Spy() { botPicker = useNewPageBotPicker(); return null; }
  await act(async () => { root.render(<><NewConversationPage botId="bot_a" projectId="proj_alpha" /><Spy /></>); });

  // 1. bot_threads_view rejects while !targetThreadsReady -> aborts submit and never spawns in proj_alpha.
  state.call.mockImplementation(async (method: string) => {
    if (method === "bot_threads_view") throw new Error("Couldn't load Beta's project");
    return { threadId: "thr_should_not_happen", projectId: "proj_alpha" };
  });
  await act(async () => { botPicker!.pick("bot_b"); });
  let firstError: unknown = null;
  await act(async () => {
    try { await state.composer!.submit({ ...request("opus"), projectId: "proj_alpha" }); } catch (e) { firstError = e; }
  });
  expect(firstError).toBeInstanceOf(Error);
  expect((firstError as Error).message).toBe("Couldn't load Beta's project");
  expect(state.call).not.toHaveBeenCalledWith("bot_conversation_start", expect.anything());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Couldn't load Beta's project");

  // 2. Profiles still loading (profile === null) -> blocks submit instead of falling through to bot_conversation_start.
  state.profiles = null;
  state.profilesError = null;
  state.call.mockClear();
  await act(async () => { root.render(<><NewConversationPage botId="bot_a" projectId="proj_alpha" /><Spy /></>); });
  let pendingError: unknown = null;
  await act(async () => {
    try { await state.composer!.submit(request("opus")); } catch (e) { pendingError = e; }
  });
  expect((pendingError as Error)?.message).toBe("Profiles are still loading.");
  expect(state.call).not.toHaveBeenCalled();

  // 3. Profiles failed to load -> surfaces the error and aborts submit.
  state.profilesError = "Couldn't read profiles.";
  await act(async () => { root.render(<><NewConversationPage botId="bot_a" projectId="proj_alpha" /><Spy /></>); });
  let failedError: unknown = null;
  await act(async () => {
    try { await state.composer!.submit(request("opus")); } catch (e) { failedError = e; }
  });
  expect((failedError as Error)?.message).toBe("Couldn't read profiles.");
  expect(state.call).not.toHaveBeenCalled();
});

it("excludes single-thread chatgpt-dot Bots from the New Conversation bot picker and redirects away from them", async () => {
  state.spaces = {
    bots: [
      { id: "bot_dot", name: "Dot", avatar: "🤖", shape: null, color: null, primary: true, mainThreadId: "thr_dot", needsYou: false, appearance: null, singleThread: true },
      { id: "bot_a", name: "Alpha", avatar: "⚡", shape: null, color: null, primary: false, mainThreadId: "thr_a", needsYou: false, appearance: null },
    ],
    currentBotId: "bot_dot",
  };
  state.bot = { bot: { id: "bot_a", name: "Alpha", defaultModel: null }, run: null };
  let botPicker: NewPageBotPicker | null = null;
  function Spy() { botPicker = useNewPageBotPicker(); return null; }
  await act(async () => { root.render(<><NewConversationPage botId="bot_dot" projectId="proj_personal" /><Spy /></>); });

  // Dot is excluded from the picker; Alpha is selected instead.
  expect(botPicker!.bots.map((b) => b.id)).toEqual(["bot_a"]);
  expect(botPicker!.botId).toBe("bot_a");

  // When the only Bot is single-thread, botPicker becomes null with no crash and does not leak Dot's defaultModel.
  state.spaces = {
    bots: [
      { id: "bot_dot", name: "Dot", avatar: "🤖", shape: null, color: null, primary: true, mainThreadId: "thr_dot", needsYou: false, appearance: null, singleThread: true },
    ],
    currentBotId: "bot_dot",
  };
  state.bot = { bot: { id: "bot_dot", name: "Dot", defaultModel: { providerId: "chatgpt-dot", model: "chatgpt-dot", reasoningLevel: null } }, run: null };
  await act(async () => { root.render(<><NewConversationPage botId="bot_dot" projectId="proj_personal" /><Spy /></>); });
  expect(botPicker).toBeNull();
  expect(state.composer?.props.defaultProviderId).not.toBe("chatgpt-dot");
});
