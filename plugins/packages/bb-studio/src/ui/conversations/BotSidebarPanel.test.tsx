// @vitest-environment jsdom
import { THEME_CSS } from "../../theme/tokens";
import { act, cloneElement, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  live: {} as Record<string, unknown>,
  liveOptions: [] as [string, unknown, { enabled?: boolean }][],
  sidebarThreads: [] as unknown[],
  call: vi.fn(async (_method: string, _input: unknown): Promise<unknown> => ({ ok: true })),
  navigate: { toThread: vi.fn(), toCompose: vi.fn(), toPluginPanel: vi.fn() },
  openLink: vi.fn(async (_link: string, _options: unknown) => ({ via: "workbench" })),
  windows: false,
  loopsOn: false,
  gone: new Set<string>(),
}));
vi.mock("../../links/open", () => ({ openLinkFromAnywhere: state.openLink }));
vi.mock("../../kit/app/windows", () => ({ get hasHostWindows() { return state.windows; } }));
vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRealtime: () => {},
  useBbNavigate: () => state.navigate,
  useSdk: () => ({ threads: { get: async ({ threadId }: { threadId: string }) => { if (state.gone.has(threadId)) throw Object.assign(new Error("Not found"), { status: 404 }); return { id: threadId, projectId: "proj_personal" }; } } }),
  experimental_useSidebarThreads: () => ({ threads: state.sidebarThreads, projects: [] }),
  experimental_ThreadActionsContextMenu: ({ children }: { children: ReactNode }) => children,
  experimental_useProviders: () => ({ status: "ready", providers: [{ id: "claude-code", displayName: "Claude Code", logoUrl: "/logo/claude-code" }] }),
  experimental_ProviderIcon: ({ provider }: { provider: { id: string } }) => <i data-logo={provider.id} />,
}));
vi.mock("../live", () => ({
  useLive: (method: string, input: { botId?: string }, options: { enabled?: boolean } = {}) => {
    state.liveOptions.push([method, input, options]);
    return { data: options.enabled === false ? null : (state.live[`${method}:${input?.botId ?? ""}`] ?? state.live[method] ?? null), error: null, loading: false, refresh: () => {} };
  },
  useCall: () => state.call,
}));
vi.mock("../../kit/app/index", () => ({
  Icon: () => null,
  Tooltip: ({ label, children }: { label: string; children: ReactElement }) => cloneElement(children, { "data-tooltip": label } as never),
  DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div data-testid="menu">{children}</div>,
  DropdownMenuItem: ({ children, onSelect }: { children: ReactNode; onSelect?: () => void }) => <div role="menuitem" onClick={() => onSelect?.()}>{children}</div>,
  DropdownMenuSeparator: () => null,
}));
vi.mock("./EditSpace", () => ({ EditSpace: ({ bot, onClose, stage }: { bot: { id: string; name: string }; onClose(): void; stage?: { left: number } | null }) => (
  <section data-testid="edit-space" data-bot-id={bot.id} data-stage={stage ? String(stage.left) : ""}>
    <button type="button" data-testid="edit-space-cancel" onClick={onClose}>Cancel</button>
  </section>
) }));
vi.mock("../bot/DefaultModel", () => ({ DefaultModelDialog: ({ botId, onClose }: { botId: string; onClose(): void }) => (
  <section data-testid="default-model-dialog" data-bot-id={botId}><button type="button" data-testid="default-model-close" onClick={onClose}>Cancel</button></section>
) }));
vi.mock("../../kit/ui/context-menu", () => ({
  ContextMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
  ContextMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  ContextMenuContent: ({ children }: { children: ReactNode }) => <div data-testid="context-menu">{children}</div>,
  ContextMenuItem: ({ children, onSelect }: { children: ReactNode; onSelect?: () => void }) => <div role="menuitem" data-testid="context-item" onClick={() => onSelect?.()}>{children}</div>,
  ContextMenuSeparator: () => null,
  ContextMenuSub: ({ children }: { children: ReactNode }) => <div data-testid="context-sub">{children}</div>,
  ContextMenuSubTrigger: ({ children }: { children: ReactNode }) => <div data-testid="context-sub-trigger">{children}</div>,
  ContextMenuSubContent: ({ children }: { children: ReactNode }) => <div data-testid="context-sub-content">{children}</div>,
  ContextMenuCheckboxItem: ({ children, checked, onSelect }: { children: ReactNode; checked?: boolean; onSelect?: () => void }) => <div role="menuitemcheckbox" aria-checked={!!checked} data-testid="context-check" onClick={() => onSelect?.()}>{children}</div>,
}));
vi.mock("../bot/BotAvatar", () => ({ ProviderLogo: ({ provider }: { provider: { id: string } }) => <i data-logo={provider.id} />, BotAvatar: ({ emoji }: { emoji: string }) => <span data-testid="avatar">{emoji}</span> }));

import { BOT_REORDER_DRAG_TYPE, BotSidebarPanel, shortMachineName } from "./BotSidebarPanel";
import { toast } from "sonner";
import { newRequest } from "../../ask/ui/new-page";
import { defaultAppearance } from "../../theme/appearance";
import { NORD } from "../../theme/builtin/classic";
import { GRID } from "../../theme/builtin/grid";
import { resetSceneSignals, sceneSignals } from "../../theme/signals";
import { forgetSavedAppearance } from "../../theme/ui/state";
import { canShowBot, hasLanded, rememberConversation, resetSidebarState, showBotNumber, startConversationVia } from "./state";
import { resetNeedsYouHidden } from "../../needs-you/ui/dismiss";

const space = (id: string, name: string, needsYou: boolean, mainThreadId: string, theme: unknown = null) => ({ id, name, avatar: "🤖", shape: null, color: null, avatarImageUrl: null, primary: id === "cos", mainThreadId, needsYou, theme });
const NOW = Date.now();

let root: Root;
let host: HTMLDivElement;
const $ = (selector: string) => host.querySelector<HTMLElement>(selector);
const $$ = (selector: string) => [...host.querySelectorAll<HTMLElement>(selector)];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetSidebarState();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  state.call.mockClear();
  state.openLink.mockClear();
  state.liveOptions = [];
  state.gone.clear();
  for (const fn of Object.values(state.navigate)) fn.mockClear();
  state.sidebarThreads = [{ id: "fork", status: "active", runtimeStatus: "active", updatedAt: NOW, projectId: "p", parentThreadId: null, parentNotifications: "auto", archivedAt: null, pinnedAt: null, sectionId: null, isUnread: false, environment: null }];
  state.live = {
    bot_spaces: { bots: [space("cos", "Chief of Staff", false, "main"), space("home", "Home", true, "home_main")], currentBotId: "cos" },
    "bot_threads_view:cos": {
      botId: "cos", hiddenWorkers: 2, hiddenToday: 0, olderConversations: 0,
      conversations: [
        { threadId: "main", title: "Main", isMain: true, forkedFrom: null, projectId: "proj_personal", updatedAt: NOW - 4 * 60_000, latest: "Finished “Launch prep”", running: false, needsYou: null },
        { threadId: "fork", title: "Fork redesign", isMain: false, forkedFrom: null, projectId: "p", updatedAt: NOW - 6 * 60_000, latest: "UX review is back", running: false, needsYou: null },
        { threadId: "trunc", title: "Tree truncation", isMain: false, forkedFrom: { threadId: "fork", messageId: "m1", title: "Fork redesign" }, projectId: "p", updatedAt: NOW - 60 * 60_000, latest: null, running: false, needsYou: { reason: "cut titles at the end or the middle?", at: NOW } },
      ],
      workers: [
        { threadId: "lead", title: "Fable lead: sidebar rewrite", status: "running", ownerConversationId: "fork", ownerTitle: "Fork redesign", projectId: "p", updatedAt: NOW, tag: "bb-studio-native", branch: "exp/studio-native", mirrored: false, sameTitle: 1 },
        { threadId: "ios", title: "Codex: iOS build", status: "failed", ownerConversationId: "main", ownerTitle: "Main", projectId: "p", updatedAt: NOW - 3 * 60 * 60_000, tag: null, branch: null, mirrored: false, sameTitle: 1 },
      ],
    },
  };
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); resetNeedsYouHidden(); });

async function mount(activeThreadId: string | null = "fork") {
  await act(async () => { root.render(<BotSidebarPanel onNavigate={() => {}} activeThreadId={activeThreadId} />); });
}

it("draws the current Bot: its name, conversations in two lines with the needs-you one outlined, its workers, and a dot per Bot", async () => {
  await mount();
  expect($('[data-testid="bot-sidebar-name"]')?.textContent).toBe("Chief of Staff");
  // No Ask field: the header starts with the Bot.
  expect($('[data-testid="bot-sidebar-header"] input')).toBeNull();
  const rows = $$('[data-testid="conversation-row"]');
  expect(rows.map((row) => row.dataset.threadId)).toEqual(["main", "fork", "trunc"]);
  // BB's live state: the fork is working right now, and it's the one on screen.
  expect(rows[1]!.getAttribute("aria-current")).toBe("page");
  expect(rows[1]!.querySelector('[data-testid="conversation-line"]')?.getAttribute("data-tone")).toBe("running");
  expect(rows[2]!.hasAttribute("data-needs-you")).toBe(true);
  expect(rows[2]!.querySelector('[data-testid="conversation-line"]')?.textContent).toBe("Needs you: cut titles at the end or the middle?");
  expect(rows[2]!.querySelector('[data-testid="forked-from"]')).toBeNull();
  expect(rows[0]!.textContent).toContain("4m");
  // Workers sit under their conversations, closed: a toggle on each row that has some, none on the others, and no Workers section.
  expect($$('[data-testid="worker-row"]')).toHaveLength(0);
  expect($('[data-testid="workers"]')).toBeNull();
  expect($('[data-testid="other-workers"]')).toBeNull();
  const toggles = rows.map((row) => row.closest('[data-testid="conversation-item"]')!.querySelector<HTMLElement>('[data-testid="workers-toggle"]'));
  expect(toggles.map((toggle) => toggle && [toggle.dataset.tone, toggle.textContent])).toEqual([["quiet", "1"], ["running", "1"], null]);
  expect($('[data-testid="older-workers"]')).toBeNull();
  expect($('[data-testid="older-conversations"]')).toBeNull();
  const groups = $$('[data-testid="bot-group"]');
  expect(groups.map((group) => [group.dataset.botId, group.hasAttribute("data-active"), group.hasAttribute("data-amber")])).toEqual([["cos", true, false], ["home", false, true]]);
  // No redundant bottom-left multi-bot switcher icons.
  expect($('[data-testid="space-dots"]')).toBeNull();
  expect($('[data-testid="space-new"]')?.textContent).toContain("New bot");
  // The server hears which Bot is shown.
  expect(state.call).toHaveBeenCalledWith("bot_focus", { botId: "cos" });
});

it("switches Bots with Studio: Show Bot <n>, landing on that Bot's last conversation, else its Main", async () => {
  expect(canShowBot(1)).toBe(false);
  await mount();
  await act(async () => { expect(showBotNumber(2)).toBe(true); });
  expect(state.navigate.toThread).toHaveBeenLastCalledWith("home_main");
  expect(state.call).toHaveBeenCalledWith("bot_focus", { botId: "home" });
  expect($('[data-testid="bot-sidebar-name"]')?.textContent).toBe("Home");
  rememberConversation("cos", "fork");
  // The command (Ctrl+Option+1 by default, BB's keybinding) runs while the sidebar is mounted, for the Bots it has.
  expect([canShowBot(1), canShowBot(2), canShowBot(3)]).toEqual([true, true, false]);
  await act(async () => { expect(showBotNumber(1)).toBe(true); });
  expect(state.navigate.toThread).toHaveBeenLastCalledWith("fork");
  expect($('[data-testid="bot-sidebar-name"]')?.textContent).toBe("Chief of Staff");
  // Ctrl+2 (⌘2 on Mac) opens thread #2 in the sidebar, not a Bot switch.
  state.navigate.toThread.mockClear();
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "2", ctrlKey: true, bubbles: true })); });
  expect(state.navigate.toThread).toHaveBeenCalledWith("fork");
  expect($('[data-testid="bot-sidebar-name"]')?.textContent).toBe("Chief of Staff");
  act(() => root.unmount());
  expect(canShowBot(1)).toBe(false);
  root = createRoot(host);
});

it("skips a deleted last conversation or Main when it switches Bots, and opens the Bot's page when both are gone", async () => {
  await mount();
  rememberConversation("home", "home_old");
  state.gone.add("home_old");
  await act(async () => { showBotNumber(2); });
  expect(state.navigate.toThread).toHaveBeenLastCalledWith("home_main");
  await act(async () => { showBotNumber(1); });
  state.navigate.toThread.mockClear();
  state.gone.add("home_main");
  await act(async () => { showBotNumber(2); });
  expect(state.navigate.toThread).not.toHaveBeenCalled();
  expect(state.navigate.toPluginPanel).toHaveBeenLastCalledWith("studio", { subPath: "bot/home" });
});

it("stays on the Bot it switched to while another Bot's thread is still on screen, and follows a thread opened after", async () => {
  // Home has no Main yet: the switch leaves Chief of Staff's thread on screen.
  state.live.bot_spaces = { bots: [space("cos", "Chief of Staff", false, "main"), { ...space("home", "Home", false, "home_main"), mainThreadId: null }], currentBotId: "cos" };
  state.live["bot_threads_view:home"] = { botId: "home", hiddenWorkers: 0, hiddenToday: 0, olderConversations: 0, conversations: [], workers: [] };
  state.live.bot_thread_info = { info: { threadId: "fork", botId: "cos", archivedAt: null } };
  await mount("fork");
  await act(async () => { showBotNumber(2); });
  await mount("fork");
  expect($('[data-testid="bot-sidebar-name"]')?.textContent).toBe("Home");
  // A link to another of Chief of Staff's threads shows Chief of Staff again.
  state.live.bot_thread_info = { info: { threadId: "lead", botId: "cos", archivedAt: null } };
  await mount("lead");
  expect($('[data-testid="bot-sidebar-name"]')?.textContent).toBe("Chief of Staff");
});

it("opens a row in the main view, and the New row opens New for this Bot in its Main's project, with the default profile", async () => {
  await mount(null);
  await act(async () => { $$('[data-testid="workers-toggle"]')[1]!.click(); });
  await act(async () => { $$('[data-testid="worker-row"]')[0]!.click(); });
  expect(state.navigate.toThread).toHaveBeenCalledWith("lead");
  const before = newRequest();
  await act(async () => { $('[data-testid="space-page-new"]')!.click(); });
  // A fresh request for the default profile: New resets to it even when it's already open.
  expect(newRequest()).toEqual({ profileId: null, botId: null, n: before.n + 1 });
  expect(state.call).toHaveBeenCalledWith("bot_focus", { botId: "cos" });
  expect(state.navigate.toPluginPanel).toHaveBeenCalledWith("studio", { subPath: "new-conversation/cos/proj_personal" });
  expect(state.navigate.toCompose).not.toHaveBeenCalled();
  await act(async () => { $('[data-testid="space-page-memory"]')!.click(); });
  expect(state.navigate.toPluginPanel).toHaveBeenCalledWith("studio", { subPath: "memory/cos" });
});

it("starts BB's Mod+N conversation the way the New row does while the sidebar is mounted", async () => {
  await mount(null);
  const fallback = vi.fn(() => true);
  await act(async () => { expect(startConversationVia(fallback)).toBe(true); });
  expect(fallback).not.toHaveBeenCalled();
  expect(state.call).toHaveBeenCalledWith("bot_focus", { botId: "cos" });
  expect(state.navigate.toPluginPanel).toHaveBeenCalledWith("studio", { subPath: "new-conversation/cos/proj_personal" });
});

it("keeps the header clickable in the desktop app, and with one Bot renders cleanly with + New bot", async () => {
  state.live.bot_spaces = { bots: [space("cos", "Chief of Staff", false, "main")], currentBotId: "cos" };
  await mount();
  expect($("header")?.getAttribute("data-studio-no-drag")).toBe("all");
  expect($$('[data-testid="bot-group"]')).toHaveLength(1);
  expect($('[data-testid="space-dots"]')).toBeNull();
  await act(async () => { $('[data-testid="space-new"]')!.click(); });
  expect(state.navigate.toPluginPanel).toHaveBeenLastCalledWith("studio", { subPath: "bot/new" });
});

it("reaches past conversations through Memory; the list ends without an older row, and the menu has no Archive", async () => {
  (state.live["bot_threads_view:cos"] as { olderConversations: number }).olderConversations = 41;
  await mount();
  expect($('[data-testid="older-conversations"]')).toBeNull();
  expect($('[data-testid="conversations"]')!.textContent).not.toContain("older");
  expect($('[data-testid="space-page-conversations"]')).toBeNull();
  await act(async () => { $('[data-testid="space-page-memory"]')!.click(); });
  expect(state.navigate.toPluginPanel).toHaveBeenLastCalledWith("studio", { subPath: "memory/cos" });
  expect($$('[data-testid="context-menu"] [role="menuitem"]').map((item) => item.textContent)).not.toContain("Archive");
});

it("keeps the footer pinned to the bottom of a long list: the panel grows with its rows and the footer sticks", async () => {
  const view = state.live["bot_threads_view:cos"] as { conversations: unknown[] };
  view.conversations = [...view.conversations, ...Array.from({ length: 60 }, (_, n) => ({ threadId: `c${n}`, title: `Conversation ${n}`, isMain: false, forkedFrom: null, projectId: "p", updatedAt: NOW - n * 60_000, latest: null, running: false, needsYou: null }))];
  await mount();
  const nav = $('[data-testid="bot-sidebar"]')!;
  // BB's sidebar content is a scrolling flex column: a panel that shrinks to its height lets the footer scroll away with the rows.
  expect(nav.className.split(" ")).toEqual(expect.arrayContaining(["shrink-0", "min-h-full", "flex-col"]));
  const footer = $('[data-testid="space-new"]')!.closest("footer")!;
  expect(footer.tagName).toBe("FOOTER");
  expect(footer.className.split(" ")).toEqual(expect.arrayContaining(["sticky", "bottom-0"]));
  expect(nav.lastElementChild).toBe(footer);
  expect($$('[data-testid="conversation-row"]')).toHaveLength(63);
});

it("at launch, opens the Bot's last conversation (Main by default) instead of BB's empty new-thread page, once", async () => {
  window.history.replaceState(null, "", "/");
  await mount(null);
  expect(state.navigate.toThread).toHaveBeenCalledTimes(1);
  expect(state.navigate.toThread).toHaveBeenCalledWith("main");
  expect(hasLanded()).toBe(true);
  window.history.replaceState({ usr: { focusPrompt: true }, key: "n", idx: 1 }, "", "/somewhere");
  window.history.replaceState({ usr: { focusPrompt: true }, key: "n", idx: 1 }, "", "/");
  window.dispatchEvent(new PopStateEvent("popstate"));
  await mount(null);
  expect(state.navigate.toThread).toHaveBeenCalledTimes(1);
  // The last-open conversation wins while it is still listed; a thread on screen is left alone.
  resetSidebarState();
  rememberConversation("cos", "trunc");
  await act(async () => root.unmount());
  root = createRoot(host);
  await mount(null);
  expect(state.navigate.toThread).toHaveBeenLastCalledWith("trunc");
  resetSidebarState();
  state.navigate.toThread.mockClear();
  await act(async () => root.unmount());
  root = createRoot(host);
  await mount("fork");
  expect(state.navigate.toThread).not.toHaveBeenCalled();
});

it("after an archive or Home leaves BB's new-thread page on screen, opens the Bot's Main, not its last conversation", async () => {
  window.history.replaceState(null, "", "/threads/fork");
  await mount("fork");
  expect(state.navigate.toThread).not.toHaveBeenCalled();
  rememberConversation("cos", "trunc");
  window.history.pushState(null, "", "/");
  window.dispatchEvent(new PopStateEvent("popstate"));
  await mount(null);
  expect(state.navigate.toThread).toHaveBeenCalledTimes(1);
  expect(state.navigate.toThread).toHaveBeenCalledWith("main");
});

it("keeps BB's own New thread page: an arrival that asked for a new thread stays, even once BB clears that state", async () => {
  window.history.replaceState(null, "", "/threads/fork");
  await mount("fork");
  window.history.pushState({ usr: { focusPrompt: true }, key: "a", idx: 2 }, "", "/");
  window.dispatchEvent(new PopStateEvent("popstate"));
  window.history.replaceState(null, "", "/");
  await mount(null);
  expect(state.navigate.toThread).not.toHaveBeenCalled();
});

it("leaves any other page alone at launch (a link, a reload on a page)", async () => {
  window.history.replaceState(null, "", "/somewhere");
  await mount(null);
  expect(state.navigate.toThread).not.toHaveBeenCalled();
  expect(hasLanded()).toBe(true);
});

it("draws titles at 13px/500 with the second line and time at 55% ink; a row with nothing to say has one line", async () => {
  await mount();
  const main = $$('[data-testid="conversation-row"]')[0]!;
  expect(main.querySelector('[data-testid="conversation-title"]')?.className.split(" ")).toEqual(expect.arrayContaining(["text-[13px]", "font-medium"]));
  expect(main.querySelector('[data-testid="conversation-time"]')?.className).toContain("var(--foreground)_55%");
  expect(main.querySelector('[data-testid="conversation-line"]')?.className).toContain("var(--foreground)_55%");
  const view = state.live["bot_threads_view:cos"] as { conversations: { latest: string | null }[] };
  state.live["bot_threads_view:cos"] = { ...view, conversations: [{ ...view.conversations[0]!, latest: null }, ...view.conversations.slice(1)] };
  await mount();
  // Main still has a worker: its second line stays, holding the toggle.
  expect($$('[data-testid="conversation-row"]')[0]!.querySelector('[data-testid="conversation-line"]')?.textContent).toBe("");
  state.live["bot_threads_view:cos"] = { ...(state.live["bot_threads_view:cos"] as object), workers: [] };
  await mount();
  expect($$('[data-testid="conversation-row"]')[0]!.querySelector('[data-testid="conversation-line"]')).toBeNull();
});

it("keeps the shared nav header at the top while the list scrolls, and each bot's context menu lists its actions", async () => {
  await mount();
  expect($('[data-testid="bot-sidebar-header"]')?.className.split(" ")).toEqual(expect.arrayContaining(["sticky", "top-0"]));
  const cosMenu = $('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="context-menu"]')!;
  expect([...cosMenu.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)).toEqual(["Edit Chief of Staff…", "Bot settings…", "Default model"]);
});

it("has no + New beside Conversations; the New row shows BB's New conversation shortcut", async () => {
  await mount();
  expect($('[data-testid="new-conversation"]')).toBeNull();
  expect($('[data-testid="space-page-new"]')?.textContent).toContain("New");
  // A BB that doesn't list its commands: its default, Mod+N.
  expect($('[data-testid="space-page-new-key"]')?.textContent).toMatch(/^(⌘N|Ctrl\+N)$/);
});

it("names the New conversation shortcut as BB holds it, and none once unbound", async () => {
  const { newConversationKey } = await import("../new-conversation-key");
  const command = (shortcut?: string) => ({ id: "app:thread.new", title: "New conversation", group: "Threads", ...(shortcut ? { shortcut } : {}), run: () => {} });
  expect(newConversationKey([command("⌘N")])).toBe("⌘N");
  expect(newConversationKey([command("⌥⌘N")])).toBe("⌥⌘N");
  expect(newConversationKey([command()])).toBeNull();
  expect(newConversationKey(null)).toMatch(/^(⌘N|Ctrl\+N)$/);
});

it("rows carry no native tooltip of their own", async () => {
  await mount();
  for (const selector of ['[data-testid="conversation-row"]', '[data-testid="worker-row"]', '[data-testid="worker-tag"]', '[data-status="running"]', '[data-status="needs-you"]']) {
    for (const element of $$(selector)) expect(element.hasAttribute("title")).toBe(false);
  }
});

it("has the same Bot menu where BB has plugin windows", async () => {
  state.windows = true;
  try {
    await mount();
    const cosMenu = $('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="context-menu"]')!;
    const items = [...cosMenu.querySelectorAll('[role="menuitem"]')];
    expect(items.map((item) => item.textContent)).toEqual(["Edit Chief of Staff…", "Bot settings…", "Default model"]);
  } finally { state.windows = false; }
});

it("draws a worker row with a narrow tag, a short time, and ×N for a folded title", async () => {
  const view = state.live["bot_threads_view:cos"] as { workers: { sameTitle: number }[] };
  view.workers[1]!.sameTitle = 5;
  await mount();
  for (const toggle of $$('[data-testid="workers-toggle"]')) await act(async () => { toggle.click(); });
  // One finished worker shows as it is: no "1 done" fold.
  expect($('[data-testid="nest-done"]')).toBeNull();
  const [ios, lead] = $$('[data-testid="worker-row"]');
  expect(lead!.querySelector('[data-testid="worker-tag"]')?.className).toContain("max-w-[72px]");
  expect(lead!.querySelector('[data-testid="worker-tag"]')?.className).toContain("shrink-0");
  expect(lead!.querySelector('[data-testid="worker-time"]')?.textContent).toBe("now");
  expect(ios!.querySelector('[data-testid="worker-time"]')?.textContent).toBe("3h");
  expect(ios!.querySelector('[data-testid="worker-repeats"]')?.textContent).toBe("×5");
  expect(lead!.querySelector('[data-testid="worker-repeats"]')).toBeNull();
});

it("lists no older-workers row however many there are; the Conversations row is selected while its page is open", async () => {
  const view = state.live["bot_threads_view:cos"] as { hiddenWorkers: number; hiddenToday: number; olderConversations: number };
  view.hiddenWorkers = 343;
  view.hiddenToday = 3;
  view.olderConversations = 4;
  await mount();
  expect($('[data-testid="older-workers"]')).toBeNull();
  expect($('[data-testid="bot-sidebar"]')!.textContent).not.toContain("older");
  expect($('[data-testid="space-page-memory"]')?.getAttribute("aria-current")).toBeNull();
  // The Conversations page, still reachable by link, counts as Memory's.
  window.history.replaceState(null, "", "/plugins/studio/studio/conversations/cos");
  await mount();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 450)); });
  expect($('[data-testid="space-page-memory"]')?.getAttribute("aria-current")).toBe("page");
  expect($('[data-testid="space-page-library"]')?.getAttribute("aria-current")).toBeNull();
  window.history.replaceState(null, "", "/");
});

describe("the Bot's space (round 7)", () => {
  afterEach(() => { window.history.replaceState(null, "", "/"); state.loopsOn = false; });

  it("heads each bot group with its status only, never a model: running, Paused, Paused · in bb, or nothing", async () => {
    state.live.bot_list = { bots: [{ id: "cos", state: "active", model: "claude-opus-5-5", modelName: "Opus 5.5", defaultModel: { providerId: "claude", model: "claude-opus-5-5", reasoningLevel: "high", modelName: "Opus 5.5" } }] };
    await mount();
    const cosStatus = () => $('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="bot-group-status"]');
    expect(cosStatus()!.textContent).toBe("2 running");
    expect($('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="bot-group-header"]')!.textContent).not.toContain("Opus");
    state.live.bot_list = { bots: [{ id: "cos", state: "paused", modelName: "Opus 5.5" }] };
    await mount();
    expect(cosStatus()!.textContent).toBe("Paused");
    // A Bot a BB Studio copy imported and doesn't run.
    state.live.bot_list = { bots: [{ id: "cos", state: "stopped", inBb: true }] };
    await mount();
    expect(cosStatus()!.textContent).toBe("Paused · in bb");
    // Active with nothing running: no line.
    state.sidebarThreads = [];
    state.live["bot_threads_view:cos"] = { ...(state.live["bot_threads_view:cos"] as object), conversations: [], workers: [] };
    state.live.bot_list = { bots: [{ id: "cos", state: "active" }] };
    await mount();
    expect(cosStatus()).toBeNull();
  });

  it("shows onboarding's problem on the bot's status while the first chat can't start, and the status again once it has", async () => {
    state.live.bot_list = { bots: [{ id: "cos", state: "active" }] };
    state.live.bot_welcome = { threadId: "fork", opened: false, pending: true, problem: "Your Bot's first chat didn't start yet (Host is not connected). Trying again in 20 s.", bot: null };
    await mount();
    expect($('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="bot-group-status"]')!.textContent).toBe("Your Bot's first chat didn't start yet (Host is not connected). Trying again in 20 s.");
    state.live.bot_welcome = { threadId: "fork", opened: true, pending: false, problem: null, bot: null };
    await mount();
    expect($('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="bot-group-status"]')!.textContent).toBe("2 running");
    delete state.live.bot_welcome;
  });

  it("says plainly when a new Main has no model, with Choose a model opening the Bot's Default model; never a raw error", async () => {
    state.live.bot_list = { bots: [{ id: "cos", state: "active", mainProblem: "No model for a new Main", mainNeedsModel: true }] };
    await mount();
    expect($('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="bot-group-status"]')!.textContent).toBe("No model for a new Main");
    expect($('[data-testid="bot-sidebar-choose-model"]')!.textContent).toBe("Choose a model");
    await act(async () => { $('[data-testid="bot-sidebar-choose-model"]')!.click(); });
    expect($('[data-testid="default-model-dialog"]')?.dataset.botId).toBe("cos");
    await act(async () => { $('[data-testid="default-model-close"]')!.click(); });
    // Another failure: the plain words, and no model action.
    state.live.bot_list = { bots: [{ id: "cos", state: "active", mainProblem: "Couldn't start a new Main yet; trying again", mainNeedsModel: false }] };
    await mount();
    expect($('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="bot-group-status"]')!.textContent).toBe("Couldn't start a new Main yet; trying again");
    expect($('[data-testid="bot-sidebar-choose-model"]')).toBeNull();
  });

  it("puts Resume beside a stopped or paused Bot's status and first in its menu; an active Bot has none", async () => {
    const cosMenuItems = () => [...$('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="context-menu"]')!.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    state.live.bot_list = { bots: [{ id: "cos", state: "stopped" }] };
    await mount();
    expect($('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="bot-group-status"]')!.textContent).toBe("Stopped");
    expect($('[data-testid="bot-sidebar-resume"]')!.textContent).toBe("Resume");
    expect(cosMenuItems().map((item) => item.textContent)).toEqual(["Resume Chief of Staff", "Edit Chief of Staff…", "Bot settings…", "Default model"]);
    state.call.mockClear();
    await act(async () => { $('[data-testid="bot-sidebar-resume"]')!.click(); });
    expect(state.call).toHaveBeenCalledWith("bot_resume", { botId: "cos" });
    state.call.mockClear();
    await act(async () => { cosMenuItems()[0]!.click(); });
    expect(state.call).toHaveBeenCalledWith("bot_resume", { botId: "cos" });

    state.live.bot_list = { bots: [{ id: "cos", state: "paused" }] };
    await mount();
    expect($('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="bot-group-status"]')!.textContent).toBe("Paused");
    expect($('[data-testid="bot-sidebar-resume"]')!.textContent).toBe("Resume");
    // One a BB Studio copy imported and bb runs: Run here.
    state.live.bot_list = { bots: [{ id: "cos", state: "stopped", inBb: true }] };
    await mount();
    expect($('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="bot-group-status"]')!.textContent).toBe("Paused · in bb");
    expect($('[data-testid="bot-sidebar-resume"]')!.textContent).toBe("Run here");
    expect(cosMenuItems()[0]!.textContent).toBe("Run Chief of Staff here");

    state.live.bot_list = { bots: [{ id: "cos", state: "active" }] };
    await mount();
    expect($('[data-testid="bot-sidebar-resume"]')).toBeNull();
    expect(cosMenuItems().map((item) => item.textContent)).not.toContain("Resume Chief of Staff");
  });

  it("opens the shown Bot's Controls from Bot settings… in its context menu", async () => {
    await mount();
    const cosMenu = $('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="context-menu"]')!;
    await act(async () => { [...cosMenu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === "Bot settings…")!.click(); });
    expect(state.navigate.toPluginPanel).toHaveBeenLastCalledWith("studio", { subPath: "bot/cos/controls" });
  });

  it("opens the Default model picker for the shown Bot from its context menu", async () => {
    await mount();
    expect($('[data-testid="default-model-dialog"]')).toBeNull();
    const cosMenu = $('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="context-menu"]')!;
    await act(async () => { [...cosMenu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === "Default model")!.click(); });
    expect($('[data-testid="default-model-dialog"]')?.dataset.botId).toBe("cos");
    await act(async () => { $('[data-testid="default-model-close"]')!.click(); });
    expect($('[data-testid="default-model-dialog"]')).toBeNull();
  });

  it("lists shared Home (with aggregated count), Memory, Library, and New, opens each, and selects the one on screen", async () => {
    state.live["feed.count:*"] = { botId: "*", count: 5 };
    await mount();
    expect($$('nav[aria-label="Bot pages"] button').map((row) => row.children[1]?.textContent)).toEqual(["Home", "Memory", "Library", "New"]);
    expect($('[data-testid="space-page-home-count"]')?.textContent).toBe("5");
    await act(async () => { $('[data-testid="space-page-home"]')!.click(); });
    expect(state.navigate.toPluginPanel).toHaveBeenLastCalledWith("studio", { subPath: "home" });
    await act(async () => { $('[data-testid="space-page-memory"]')!.click(); });
    expect(state.navigate.toPluginPanel).toHaveBeenLastCalledWith("studio", { subPath: "memory/cos" });
    await act(async () => { $('[data-testid="space-page-library"]')!.click(); });
    expect(state.navigate.toPluginPanel).toHaveBeenLastCalledWith("studio", {});
    window.history.replaceState(null, "", "/plugins/studio/studio/memory/cos");
    await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 450)); });
    expect($('[data-testid="space-page-memory"]')?.getAttribute("aria-current")).toBe("page");
    expect($('[data-testid="space-page-library"]')?.getAttribute("aria-current")).toBeNull();
  });

  it("lists Home, Memory, Library and New for any Bot", async () => {
    state.live.bot_spaces = { bots: [space("cos", "Chief of Staff", false, "main"), space("home", "Home", false, "home_main")], currentBotId: "home" };
    await mount();
    expect($$('nav[aria-label="Bot pages"] button').map((row) => row.children[1]?.textContent)).toEqual(["Home", "Memory", "Library", "New"]);
    expect($('[data-testid="space-page-automations"]')).toBeNull();
  });

  it("opens Edit space in the sidebar from a Bot's context menu, in place of the lists", async () => {
    await mount();
    const cosMenu = $('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="context-menu"]')!;
    await act(async () => { [...cosMenu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === "Edit Chief of Staff…")!.click(); });
    expect($('[data-testid="edit-space"]')?.dataset.botId).toBe("cos");
    expect($('[data-testid="bot-groups"]')).toBeNull();
    await act(async () => { $('[data-testid="edit-space-cancel"]')!.click(); });
    expect($('[data-testid="edit-space"]')).toBeNull();
    const homeMenu = $('[data-testid="bot-group"][data-bot-id="home"] [data-testid="context-menu"]')!;
    await act(async () => { [...homeMenu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === "Edit Home…")!.click(); });
    expect($('[data-testid="edit-space"]')?.dataset.botId).toBe("home");
  });

  it("leaves out the sidebar footer while Edit space is in the sidebar, so nothing covers its Cancel and Save", async () => {
    await mount();
    expect($('[data-testid="space-new"]')).not.toBeNull();
    const cosMenu = $('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="context-menu"]')!;
    await act(async () => { [...cosMenu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === "Edit Chief of Staff…")!.click(); });
    expect($('[data-testid="edit-space"]')!.dataset.stage).toBe("");
    expect($('[data-testid="bot-sidebar"]')!.querySelector("footer")).toBeNull();
    await act(async () => { $('[data-testid="edit-space-cancel"]')!.click(); });
    expect($('[data-testid="space-new"]')).not.toBeNull();
  });

  it("opens Edit space over BB's main view where there is one, keeping the lists and footer in the sidebar", async () => {
    const main = document.createElement("main");
    main.dataset.sidebar = "inset";
    main.getBoundingClientRect = () => ({ top: 40, left: 300, width: 900, height: 700 }) as DOMRect;
    document.body.append(main);
    try {
      await mount();
      const cosMenu = $('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="context-menu"]')!;
      await act(async () => { [...cosMenu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === "Edit Chief of Staff…")!.click(); });
      expect($('[data-testid="edit-space"]')!.dataset.stage).toBe("300");
      expect($('[data-testid="bot-groups"]')).not.toBeNull();
      expect($('[data-testid="space-new"]')).not.toBeNull();
    } finally {
      main.remove();
    }
  });

  it("gives a Bot with no theme bb's plain sidebar, even when its row still carries the old tint: no background, grain or accent of its own", async () => {
    state.live.bot_spaces = { bots: [space("cos", "Chief of Staff", false, "main", { colors: ["#4f7df2"], mode: "dark", grain: 0.5 }), space("home", "Home", true, "home_main")], currentBotId: "cos" };
    await mount();
    const nav = $('[data-testid="bot-sidebar"]')!;
    expect(nav.style.background).toBe("");
    expect(nav.hasAttribute("data-space-tint")).toBe(false);
    expect($('[data-testid="space-grain"]')).toBeNull();
    expect(nav.querySelectorAll("style").length ? [...nav.querySelectorAll("style")].map((each) => each.textContent).join("") : "").not.toContain("accent");
    expect($('[data-testid="bot-sidebar-header"]')!.style.background).toBe("var(--sidebar, var(--background))");
    expect($('[data-testid="bot-sidebar"] footer')!.style.background).toBe("var(--sidebar, var(--background))");
  });

  it("marks a Bot group that needs the user amber", async () => {
    await mount();
    expect($$('[data-testid="bot-group"]').map((group) => group.hasAttribute("data-amber"))).toEqual([false, true]);
  });
});

describe("themes (round 8)", () => {
  const grid = defaultAppearance(GRID);
  const nord = defaultAppearance(NORD);
  beforeEach(() => {
    state.live.bot_spaces = { bots: [{ ...space("cos", "Chief of Staff", false, "main"), appearance: grid }, { ...space("home", "Home", true, "home_main"), appearance: nord }, { ...space("plain", "Plain", false, "plain_main"), appearance: null }], currentBotId: "cos" };
  });
  afterEach(() => resetSceneSignals());

  it("gives a running worker the dot of its character in the scene, and hands the scene the Bot's workers and conversations", async () => {
    await mount("lead");
    const running = $('[data-testid="worker-row"][data-status="running"]')!;
    expect(running.querySelector('[data-testid="worker-dot"]')?.getAttribute("data-worker-slot")).toBe("0");
    expect(sceneSignals()).toMatchObject({ botId: "cos", workers: [{ threadId: "lead", status: "running" }, { threadId: "ios", status: "failed" }] });
    expect(sceneSignals().conversations.find((row) => row.threadId === "trunc")).toEqual({ threadId: "trunc", running: false, needsYou: true });
  });

  it("is one piece under a scene theme, for the host's single sidebar card: no cards of its own, and the footer pinned last on the sidebar's glass, with no border", async () => {
    await mount();
    expect($$("[data-fork-card]")).toHaveLength(0);
    const sidebar = $('[data-testid="bot-sidebar"]')!;
    expect(sidebar.textContent).toContain("Memory");
    for (const id of ["conversations", "space-new"]) expect(sidebar.querySelector(`[data-testid="${id}"]`)?.closest('[data-testid="bot-sidebar"]')).toBe(sidebar);
    const footer = $("footer")!;
    expect(sidebar.lastElementChild).toBe(footer);
    expect(footer.querySelector('[data-testid="space-new"]')).not.toBeNull();
    expect(footer.style.background).toBe("");
    expect(footer.style.backdropFilter).toBe("");
    expect(footer.className).not.toMatch(/border|sticky|bg-/);
    const rows = $('[data-testid="bot-sidebar-rows"]')!;
    expect(rows.nextElementSibling === footer || rows.parentElement === sidebar).toBe(true);
    expect(rows.contains(footer)).toBe(false);
    expect(rows.className.split(" ")).toEqual(expect.arrayContaining(["min-h-0", "flex-1", "overflow-y-auto"]));
    expect(rows.hasAttribute("data-fork-overlay-scroll")).toBe(true);
    expect(THEME_CSS).toContain('html[data-studio-glass] [data-sidebar="content"][data-studio-own-scroll] { overflow: hidden; scrollbar-gutter: auto; }');
    expect(sidebar.className.split(" ")).toEqual(expect.arrayContaining(["h-full", "min-h-0", "flex-col"]));
    for (const id of ["conversations", "bot-sidebar-header"]) expect(rows.querySelector(`[data-testid="${id}"]`)).not.toBeNull();
    const header = $('[data-testid="bot-sidebar-header"]')!;
    expect(header.style.background).toBe("");
    expect(header.className).not.toMatch(/border|sticky/);
  });

  it("keeps the switcher's bar under a classic theme", async () => {
    state.live.bot_spaces = { bots: [{ ...space("home", "Home", true, "home_main"), appearance: nord }], currentBotId: "home" };
    await mount();
    expect($$("[data-fork-card]")).toHaveLength(0);
    expect($("footer")!.className).toContain("border-t");
  });

  it("keeps the spinner when the Bot's workers aren't in the scene", async () => {
    state.live.bot_spaces = { bots: [{ ...space("cos", "Chief of Staff", false, "main"), appearance: { ...grid, effects: { ...grid.effects, workers: false } } }], currentBotId: "cos" };
    await mount("lead");
    expect($('[data-testid="worker-dot"]')).toBeNull();
    expect($('[data-testid="worker-row"] [data-status="running"]')).not.toBeNull();
  });

  it("has a Theme submenu on each Bot's icon: every theme in the picker's order with that Bot's checked, and a pick applies to that Bot at once", async () => {
    const tuned = { ...grid, glass: 0.9, effects: { ...grid.effects, workers: false } };
    state.live.bot_spaces = { bots: [{ ...space("cos", "Chief of Staff", false, "main"), appearance: tuned }, { ...space("home", "Home", true, "home_main"), appearance: null }], currentBotId: "cos" };
    await mount();
    const subs = $$('[data-testid="context-sub"]');
    expect(subs).toHaveLength(2);
    expect(subs.map((sub) => sub.querySelector('[data-testid="context-sub-trigger"]')!.textContent)).toEqual(["Theme›", "Theme›"]);
    const items = (sub: HTMLElement) => [...sub.querySelectorAll<HTMLElement>('[data-testid="context-check"]')];
    const names = items(subs[0]!).map((item) => item.textContent);
    expect(names.at(-1)).toBe("None");
    expect(names.indexOf("Grid")).toBeLessThan(names.indexOf("Nord"));
    expect(names).toEqual(items(subs[1]!).map((item) => item.textContent));
    const checked = (sub: HTMLElement) => items(sub).filter((item) => item.getAttribute("aria-checked") === "true").map((item) => item.textContent);
    expect(checked(subs[0]!)).toEqual(["Grid"]);
    expect(checked(subs[1]!)).toEqual(["None"]);
    await act(async () => { items(subs[1]!).find((item) => item.textContent === "Nord")!.click(); });
    expect(state.call).toHaveBeenLastCalledWith("bot_set_appearance", { botId: "home", appearance: nord });
    expect(checked($$('[data-testid="context-sub"]')[1]!)).toEqual(["Nord"]);
    expect($('[data-testid="edit-space"]')).toBeNull();
    state.call.mockClear();
    await act(async () => { items($$('[data-testid="context-sub"]')[0]!).find((item) => item.textContent === "Grid")!.click(); });
    expect(state.call).not.toHaveBeenCalled();
    await act(async () => { items($$('[data-testid="context-sub"]')[0]!).find((item) => item.textContent === "Nord")!.click(); });
    expect(state.call).toHaveBeenLastCalledWith("bot_set_appearance", { botId: "cos", appearance: { ...nord, effects: tuned.effects } });
    await act(async () => { items($$('[data-testid="context-sub"]')[0]!).find((item) => item.textContent === "None")!.click(); });
    expect(state.call).toHaveBeenLastCalledWith("bot_set_appearance", { botId: "cos", appearance: null });
    forgetSavedAppearance(["cos", "home"]);
  });
});

it("shows No Bot yet only once first-run setup is over, not while it makes the starter Bot", async () => {
  state.live.bot_spaces = { bots: [], currentBotId: null };
  state.live.bot_welcome = { threadId: null, opened: true, pending: true, bot: null };
  await mount(null);
  expect(host.textContent).not.toContain("No Bot yet");
  state.live.bot_welcome = { threadId: null, opened: true, pending: false, bot: null };
  await mount(null);
  expect(host.textContent).toContain("No Bot yet");
});

describe("workers under their conversations", () => {
  type Row = Record<string, unknown>;
  const worker = (threadId: string, status: string, ownerConversationId: string | null, more: Row = {}): Row => ({
    threadId, title: `Worker ${threadId}`, status, ownerConversationId, ownerTitle: null, projectId: "p", updatedAt: NOW - 60_000, tag: null, branch: null, mirrored: false, sameTitle: 1, ...more,
  });
  const setWorkers = (workers: Row[]) => { state.live["bot_threads_view:cos"] = { ...(state.live["bot_threads_view:cos"] as object), workers }; };
  const item = (threadId: string) => $(`[data-testid="conversation-row"][data-thread-id="${threadId}"]`)!.closest<HTMLElement>('[data-testid="conversation-item"]')!;
  const toggleOf = (threadId: string) => item(threadId).querySelector<HTMLElement>('[data-testid="workers-toggle"]');
  const nestOf = (threadId: string) => item(threadId).querySelector<HTMLElement>('[data-testid="worker-nest"]');
  const ids = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>('[data-testid="worker-row"]')].map((row) => row.dataset.threadId);
  afterEach(() => { localStorage.clear(); });

  it("opens a conversation's workers under it from its toggle, without opening the conversation, and remembers it open", async () => {
    await mount(null);
    state.navigate.toThread.mockClear();
    const toggle = toggleOf("fork")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-label")).toBe("Show Fork redesign's workers: 1 worker, 1 running");
    expect(nestOf("fork")).toBeNull();
    await act(async () => { toggle.click(); });
    expect(state.navigate.toThread).not.toHaveBeenCalled();
    expect(toggleOf("fork")!.getAttribute("aria-expanded")).toBe("true");
    expect(ids(nestOf("fork")!)).toEqual(["lead"]);
    expect(nestOf("fork")!.getAttribute("aria-label")).toBe("Fork redesign's workers");
    await act(async () => { nestOf("fork")!.querySelector<HTMLElement>('[data-testid="worker-row"]')!.click(); });
    expect(state.navigate.toThread).toHaveBeenLastCalledWith("lead");
    // Remembered: a new sidebar opens it again; closing it is remembered too.
    act(() => root.unmount());
    root = createRoot(host);
    await mount(null);
    expect(ids(nestOf("fork")!)).toEqual(["lead"]);
    await act(async () => { toggleOf("fork")!.click(); });
    act(() => root.unmount());
    root = createRoot(host);
    await mount(null);
    expect(nestOf("fork")).toBeNull();
  });

  it("nests a worker's own workers under it, folding each level's finished ones into N done", async () => {
    setWorkers([
      worker("ask", "needs-you", "main"),
      worker("lead", "running", "main"),
      worker("sub_run", "running", "main", { spawnedBy: "lead" }),
      worker("sub_done", "done", "main", { spawnedBy: "lead" }),
      worker("subsub", "done", "main", { spawnedBy: "sub_run" }),
      worker("subsub2", "done", "main", { spawnedBy: "sub_run" }),
      worker("old", "done", "main"),
      worker("old_child", "failed", "main", { spawnedBy: "old" }),
    ]);
    await mount(null);
    const toggle = toggleOf("main")!;
    // Closed, it still says what goes on: amber while one needs the user, with every worker counted.
    expect([toggle.dataset.tone, toggle.textContent]).toEqual(["needs-you", "8"]);
    expect(toggle.querySelector('[data-testid="workers-toggle-amber"]')).not.toBeNull();
    await act(async () => { toggle.click(); });
    const nest = nestOf("main")!;
    // lead's one finished worker shows as it is; sub_run's two fold, and so do the conversation's finished worker and its failed one.
    expect(ids(nest)).toEqual(["ask", "lead", "sub_run", "sub_done"]);
    const children = (threadId: string) => nest.querySelector(`[data-testid="worker-node"][data-thread-id="${threadId}"]`)!.querySelector<HTMLElement>(':scope > [data-testid="worker-children"]');
    expect(ids(children("lead")!)).toEqual(["sub_run", "sub_done"]);
    expect(children("lead")!.getAttribute("aria-label")).toBe("Started by Worker lead");
    const folds = [...nest.querySelectorAll<HTMLElement>('[data-testid="nest-done"]')];
    expect(folds.map((fold) => fold.textContent)).toEqual(["2 done", "2 done"]);
    await act(async () => { folds[0]!.click(); });
    expect(ids(children("sub_run")!)).toEqual(["subsub", "subsub2"]);
    await act(async () => { folds[1]!.click(); });
    expect(ids(nest)).toEqual(["ask", "lead", "sub_run", "subsub", "subsub2", "sub_done", "old", "old_child"]);
    expect(ids(children("old")!)).toEqual(["old_child"]);
    await act(async () => { nest.querySelectorAll<HTMLElement>('[data-testid="nest-done"]')[1]!.click(); });
    expect(ids(nest)).toEqual(["ask", "lead", "sub_run", "subsub", "subsub2", "sub_done"]);
  });

  it("shows a spinner on a closed toggle while a worker runs, and plain once they're all done", async () => {
    setWorkers([worker("w1", "running", "main"), worker("w2", "done", "main")]);
    await mount(null);
    expect([toggleOf("main")!.dataset.tone, toggleOf("main")!.textContent]).toEqual(["running", "2"]);
    expect(toggleOf("main")!.querySelector('[data-testid="workers-toggle-spinner"]')).not.toBeNull();
    setWorkers([worker("w1", "done", "main"), worker("w2", "failed", "main")]);
    await mount(null);
    expect(toggleOf("main")!.dataset.tone).toBe("quiet");
    expect(toggleOf("main")!.querySelector('[data-testid="workers-toggle-spinner"]')).toBeNull();
  });

  it("puts a worker under the row the server names, and one with no listed conversation under Other workers at the bottom", async () => {
    setWorkers([
      worker("on_fork", "running", "fork_at_message", { nestUnder: "fork" }),
      worker("orphan", "running", "archived_conv", { nestUnder: null }),
      worker("orphan_child", "done", "archived_conv", { nestUnder: null, spawnedBy: "orphan" }),
      // An older server says no nestUnder: its owner, when listed.
      worker("legacy", "running", "trunc"),
      worker("legacy_gone", "running", "gone"),
    ]);
    await mount(null);
    expect(toggleOf("main")).toBeNull();
    await act(async () => { toggleOf("fork")!.click(); });
    await act(async () => { toggleOf("trunc")!.click(); });
    expect(ids(nestOf("fork")!)).toEqual(["on_fork"]);
    expect(ids(nestOf("trunc")!)).toEqual(["legacy"]);
    const other = $('[data-testid="other-workers"]')!;
    expect(other.querySelector("h3")?.textContent).toBe("Other workers");
    expect(ids(other)).toEqual(["orphan", "orphan_child", "legacy_gone"]);
    // It comes after the conversations.
    expect($('[data-testid="conversations"]')!.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("opens the nest and the fold that hold the worker on screen, and lets the user close them", async () => {
    setWorkers([worker("lead", "running", "main"), worker("deep", "done", "main", { spawnedBy: "lead" }), worker("deep2", "done", "main", { spawnedBy: "lead" })]);
    await mount("deep");
    expect(ids(nestOf("main")!)).toEqual(["lead", "deep", "deep2"]);
    expect($('[data-testid="worker-row"][data-thread-id="deep"]')!.getAttribute("aria-current")).toBe("page");
    await act(async () => { $('[data-testid="nest-done"]')!.click(); });
    expect(ids(nestOf("main")!)).toEqual(["lead"]);
    await act(async () => { toggleOf("main")!.click(); });
    expect(nestOf("main")).toBeNull();
  });

  it("has no toggles and no Other workers without workers", async () => {
    setWorkers([]);
    await mount(null);
    expect($$('[data-testid="workers-toggle"]')).toHaveLength(0);
    expect($('[data-testid="other-workers"]')).toBeNull();
  });

  it("lists the Bot's runners with its other workers as one list under Main, a schedule as a quiet badge with the next run on hover; no Runners group", async () => {
    const nextRun = new Date(NOW + 26 * 60 * 60_000).setHours(13, 0, 0, 0);
    setWorkers([
      worker("task", "done", "main", { updatedAt: NOW - 30_000 }),
      worker("security", "running", "old_main", { nestUnder: "main", title: "Security · Runner", schedule: { label: "every 2h", nextRunAt: NOW + 60 * 60_000 } }),
      worker("comms", "needs-you", "old_main", { nestUnder: "main", title: "Comms · Runner" }),
      worker("weekly", "done", "old_main", { nestUnder: "main", title: "Weekly review", updatedAt: NOW - 3 * 24 * 60 * 60_000, schedule: { label: "weekly", nextRunAt: nextRun } }),
    ]);
    await mount(null);
    expect($('[data-testid="other-workers"]')).toBeNull();
    expect([toggleOf("main")!.dataset.tone, toggleOf("main")!.textContent]).toEqual(["needs-you", "4"]);
    await act(async () => { toggleOf("main")!.click(); });
    const nest = nestOf("main")!;
    expect(nest.querySelector('[data-testid="runners-fold"], [data-testid="runners"]')).toBeNull();
    expect(nest.textContent).not.toContain("Runners");
    // One list: needs you, running, then latest activity. The finished weekly worker stays: it has a next run.
    expect(ids(nest)).toEqual(["comms", "security", "task", "weekly"]);
    expect(nest.querySelector('[data-testid="nest-done"]')).toBeNull();
    const badge = (threadId: string) => nest.querySelector<HTMLElement>(`[data-testid="worker-row"][data-thread-id="${threadId}"] [data-testid="worker-schedule"]`);
    expect([badge("security")!.textContent, badge("weekly")!.textContent, badge("task"), badge("comms")]).toEqual(["every 2h", "weekly", null, null]);
    expect(badge("weekly")!.title).toMatch(/^Next run (tomorrow|[A-Z][a-z]{2}) 1:00 PM$/);
    expect(badge("security")!.getAttribute("aria-label")).toMatch(/^every 2h · Next run (today|tomorrow) \d{1,2}:\d{2} [AP]M$/);
  });

  it("folds only done workers into N done: a scheduled worker between runs stays in the list, one with no next run folds", async () => {
    setWorkers([
      worker("lead", "running", "main"),
      worker("runner", "done", "main", { schedule: { label: "daily 1 PM", nextRunAt: NOW + 60 * 60_000 } }),
      worker("old_a", "done", "main"),
      worker("old_b", "failed", "main"),
      worker("paused", "done", "main", { schedule: null }),
    ]);
    await mount(null);
    await act(async () => { toggleOf("main")!.click(); });
    const nest = nestOf("main")!;
    expect(ids(nest)).toEqual(["lead", "runner"]);
    expect(nest.querySelector('[data-testid="nest-done"]')!.textContent).toBe("3 done");
  });
});

describe("Needs you: Mark handled on the row", () => {
  afterEach(() => { state.call.mockImplementation(async () => ({ ok: true })); });
  const item = (threadId: string) => $(`[data-testid="conversation-row"][data-thread-id="${threadId}"]`)!.closest<HTMLElement>('[data-testid="conversation-item"]')!;

  it("puts a Mark handled check on the needs-you row only, which clears the row and the shown Bot's dot at once without opening it", async () => {
    (state.live.bot_spaces as { bots: { needsYou: boolean }[] }).bots[0]!.needsYou = true;
    let answer: (value: { ok: boolean }) => void = () => {};
    state.call.mockImplementation(async (method: string) => (method === "needsYou.handled" ? new Promise((resolve) => { answer = resolve; }) : { ok: true }));
    await mount();
    expect($$('[data-testid="needs-you-dismiss"]').map((button) => button.closest<HTMLElement>('[data-testid="conversation-item"]')!.querySelector<HTMLElement>('[data-testid="conversation-row"]')!.dataset.threadId)).toEqual(["trunc"]);
    const check = item("trunc").querySelector<HTMLElement>('[data-testid="needs-you-dismiss"]')!;
    expect([check.dataset.tooltip, check.getAttribute("aria-label")]).toEqual(["Mark handled", "Mark handled: Tree truncation"]);
    // Hidden until the row is hovered or focused; the line makes room for it then.
    expect(check.className).toContain("opacity-0");
    expect(check.className).toContain("group-hover/row:opacity-100");
    expect(item("trunc").querySelector('[data-testid="conversation-line"]')!.className).toContain("group-hover/row:pr-5");
    await act(async () => { check.click(); });
    expect(state.call).toHaveBeenCalledWith("needsYou.handled", { threadId: "trunc" });
    expect(state.navigate.toThread).not.toHaveBeenCalledWith("trunc");
    // Cleared while the server works: no amber row, no check.
    expect(item("trunc").querySelector('[data-testid="conversation-row"]')!.hasAttribute("data-needs-you")).toBe(false);
    expect(item("trunc").querySelector('[data-testid="needs-you-dismiss"]')).toBeNull();
    await act(async () => { answer({ ok: true }); });
    expect(item("trunc").querySelector('[data-testid="conversation-row"]')!.hasAttribute("data-needs-you")).toBe(false);
  });

  it("shows the row again when the server says nothing was cleared", async () => {
    state.call.mockImplementation(async (method: string) => (method === "needsYou.handled" ? { ok: false } : { ok: true }));
    await mount();
    await act(async () => { item("trunc").querySelector<HTMLElement>('[data-testid="needs-you-dismiss"]')!.click(); });
    expect(item("trunc").querySelector('[data-testid="conversation-row"]')!.hasAttribute("data-needs-you")).toBe(true);
  });

  it("keeps BB's waiting question off a row the user set aside or snoozed", async () => {
    const view = state.live["bot_threads_view:cos"] as { conversations: Record<string, unknown>[] };
    view.conversations = view.conversations.map((row) => (row.threadId === "main" ? { ...row, needsYouHeld: "aside" } : row.threadId === "trunc" ? { ...row, needsYou: null } : row));
    state.sidebarThreads = [...state.sidebarThreads, ...["main", "trunc"].map((id) => ({ id, status: "idle", hasPendingInteraction: true, updatedAt: NOW, projectId: "p", parentThreadId: null, parentNotifications: "auto", archivedAt: null, pinnedAt: null, sectionId: null, isUnread: false, environment: null }))];
    await mount();
    expect(item("main").querySelector('[data-testid="conversation-row"]')!.hasAttribute("data-needs-you")).toBe(false);
    // Not held: BB's question marks it at once.
    expect(item("trunc").querySelector('[data-testid="conversation-line"]')!.textContent).toBe("Needs you: Asked you a question");
  });
});

describe("Unified All-Bots Sidebar", () => {
  beforeEach(() => {
    state.live["bot_threads_view:home"] = {
      botId: "home", hiddenWorkers: 0, hiddenToday: 0, olderConversations: 0,
      conversations: [
        { threadId: "home_main", title: "Main", isMain: true, forkedFrom: null, projectId: "proj_home", updatedAt: NOW - 2 * 60_000, latest: "Checking calendar", running: true, needsYou: null },
        { threadId: "home_notes", title: "Errands", isMain: false, forkedFrom: null, projectId: "proj_home", updatedAt: NOW - 10 * 60_000, latest: "Done", running: false, needsYou: null },
      ],
      workers: [
        { threadId: "home_worker", title: "Draft summary", status: "running", ownerConversationId: "home_main", ownerTitle: "Main", projectId: "proj_home", updatedAt: NOW, tag: null, branch: null, mirrored: false, sameTitle: 1 },
      ],
    };
  });

  it("renders all active bots as collapsible sections with their conversations visible together", async () => {
    await mount();
    const groups = $$('[data-testid="bot-group"]');
    expect(groups.map((g) => g.dataset.botId)).toEqual(["cos", "home"]);
    const rows = $$('[data-testid="conversation-row"]');
    expect(rows.map((r) => r.dataset.threadId)).toEqual(["main", "fork", "trunc", "home_main", "home_notes"]);
    // Live running counts show per bot.
    expect($('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="bot-group-status"]')?.textContent).toBe("2 running");
    expect($('[data-testid="bot-group"][data-bot-id="home"] [data-testid="bot-group-status"]')?.textContent).toBe("2 running");
  });

  it("collapses and expands a bot section and persists the collapsed state", async () => {
    await mount();
    const toggle = $('[data-testid="bot-group"][data-bot-id="home"] [data-testid="bot-group-toggle"]')!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await act(async () => { toggle.click(); });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect($('[data-testid="bot-group"][data-bot-id="home"] [data-testid="conversations"]')).toBeNull();
    // Remounting preserves collapsed state from localStorage.
    act(() => root.unmount());
    root = createRoot(host);
    await mount();
    expect($('[data-testid="bot-group"][data-bot-id="home"] [data-testid="bot-group-toggle"]')?.getAttribute("aria-expanded")).toBe("false");
    expect($('[data-testid="bot-group"][data-bot-id="home"] [data-testid="conversations"]')).toBeNull();
    // Clicking again expands it.
    await act(async () => { $('[data-testid="bot-group"][data-bot-id="home"] [data-testid="bot-group-toggle"]')!.click(); });
    expect($('[data-testid="bot-group"][data-bot-id="home"] [data-testid="conversations"]')).not.toBeNull();
  });

  it("opens a bot's overview when clicking its name/avatar and starts a conversation directly with that bot via its + button", async () => {
    await mount();
    await act(async () => { $('[data-testid="bot-group"][data-bot-id="home"] [data-testid="bot-group-open"]')!.click(); });
    expect(state.navigate.toPluginPanel).toHaveBeenLastCalledWith("studio", { subPath: "bot/home" });
    expect(state.call).toHaveBeenCalledWith("bot_focus", { botId: "home" });

    const before = newRequest();
    await act(async () => { $('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="bot-group-new"]')!.click(); });
    expect(newRequest()).toEqual({ profileId: null, botId: "cos", n: before.n + 1 });
    expect(state.navigate.toPluginPanel).toHaveBeenLastCalledWith("studio", { subPath: "new-conversation/cos/proj_personal" });
  });

  it("opens a conversation across bots directly and updates active bot context automatically", async () => {
    await mount();
    expect($('[data-testid="bot-sidebar-name"]')?.textContent).toBe("Chief of Staff");
    await act(async () => { $('[data-testid="conversation-row"][data-thread-id="home_notes"]')!.click(); });
    expect(state.navigate.toThread).toHaveBeenLastCalledWith("home_notes");
    expect(state.call).toHaveBeenCalledWith("bot_focus", { botId: "home" });
    expect($('[data-testid="bot-sidebar-name"]')?.textContent).toBe("Home");
  });

  it("opens a conversation or worker in BB's second pane on Option/Alt-click", async () => {
    await mount();
    const row = $('[data-testid="conversation-row"][data-thread-id="home_main"]')!;
    await act(async () => { row.dispatchEvent(new MouseEvent("click", { bubbles: true, altKey: true })); });
    expect(state.openLink).toHaveBeenLastCalledWith("bb://conversation/home_main", { source: "botPage", how: "secondPane", title: "Main" });
    expect(state.navigate.toThread).not.toHaveBeenCalledWith("home_main");

    // Also works on a worker row.
    await act(async () => { $('[data-testid="bot-group"][data-bot-id="home"] [data-testid="workers-toggle"]')!.click(); });
    const worker = $('[data-testid="worker-row"][data-thread-id="home_worker"]')!;
    await act(async () => { worker.dispatchEvent(new MouseEvent("click", { bubbles: true, altKey: true })); });
    expect(state.openLink).toHaveBeenLastCalledWith("bb://worker/home_worker", { source: "botPage", how: "secondPane", title: "Draft summary" });
  });

  it("skips full bot_threads_view polling for collapsed bot groups while keeping lightweight activity count", async () => {
    (state.live.bot_spaces as { bots: Record<string, unknown>[] }).bots[1]!.activity = { turn: true, workers: 1 };
    await mount();
    state.liveOptions = [];
    await act(async () => { $('[data-testid="bot-group"][data-bot-id="home"] [data-testid="bot-group-toggle"]')!.click(); });
    const homeCalls = state.liveOptions.filter(([method, input]) => method === "bot_threads_view" && (input as { botId?: string })?.botId === "home");
    expect(homeCalls.at(-1)?.[2]?.enabled).toBe(false);
    expect($('[data-testid="bot-group"][data-bot-id="home"] [data-testid="bot-group-status"]')?.textContent).toBe("2 running");
  });

  it("hides the + new conversation button on a chatgpt-dot Bot while keeping Main clickable and showing + on normal Bots", async () => {
    (state.live.bot_spaces as { bots: Record<string, unknown>[] }).bots[1]!.singleThread = true;
    await mount();
    // Normal Bot still has its + button.
    expect($('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="bot-group-new"]')).not.toBeNull();
    // Single-thread Bot hides the + button, while Main stays visible and clickable.
    expect($('[data-testid="bot-group"][data-bot-id="home"] [data-testid="bot-group-new"]')).toBeNull();
    const homeMain = $('[data-testid="bot-group"][data-bot-id="home"] [data-testid="conversation-row"][data-thread-id="home_main"]')!;
    expect(homeMain).not.toBeNull();
    await act(async () => { homeMain.click(); });
    expect(state.navigate.toThread).toHaveBeenLastCalledWith("home_main");
  });

  describe("drag-and-drop bot reordering", () => {
    function makeDataTransfer(initial: Record<string, string> = {}) {
      const store = new Map<string, string>(Object.entries(initial));
      return {
        effectAllowed: "none",
        dropEffect: "none",
        get types() { return [...store.keys()]; },
        setData(type: string, value: string) { store.set(type, value); },
        getData(type: string) { return store.get(type) ?? ""; },
      };
    }

    function dispatchDrag(target: HTMLElement, type: string, dataTransfer: ReturnType<typeof makeDataTransfer>, clientY = 0) {
      const event = new Event(type, { bubbles: true, cancelable: true }) as Event & { dataTransfer: ReturnType<typeof makeDataTransfer>; clientY: number };
      Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
      Object.defineProperty(event, "clientY", { value: clientY });
      target.dispatchEvent(event);
      return event;
    }

    it("reorders bots optimistically on drag-and-drop, calls bot_reorder, and clears optimistic state once server order matches", async () => {
      state.live.bot_spaces = {
        bots: [space("cos", "Chief of Staff", false, "main"), space("home", "Home", true, "home_main"), space("ops", "Ops", false, "ops_main")],
        currentBotId: "cos",
      };
      let resolveRpc!: () => void;
      state.call.mockImplementation(async (method: string) => {
        if (method === "bot_reorder") {
          await new Promise<void>((resolve) => { resolveRpc = resolve; });
          return { ok: true };
        }
        return { ok: true };
      });
      await mount();

      const headerOf = (id: string) => $(`[data-testid="bot-group"][data-bot-id="${id}"] [data-testid="bot-group-header"]`)!;
      const groupIds = () => $$('[data-testid="bot-group"]').map((el) => el.dataset.botId);
      expect(groupIds()).toEqual(["cos", "home", "ops"]);
      expect(headerOf("cos").getAttribute("draggable")).toBe("true");

      // Drag primary bot ("cos") onto the bottom half of "ops".
      const opsHeader = headerOf("ops");
      vi.spyOn(opsHeader, "getBoundingClientRect").mockReturnValue({ top: 100, bottom: 130, height: 30, left: 0, right: 200, width: 200, x: 0, y: 100, toJSON: () => ({}) });

      const dt = makeDataTransfer();
      await act(async () => { dispatchDrag(headerOf("cos"), "dragstart", dt); });
      expect(dt.getData(BOT_REORDER_DRAG_TYPE)).toBe("cos");
      expect(headerOf("cos").hasAttribute("data-dragging")).toBe(true);

      await act(async () => { dispatchDrag(opsHeader, "dragover", dt, 125); });
      expect(opsHeader.getAttribute("data-drop-position")).toBe("after");
      expect(opsHeader.querySelector('[data-testid="bot-drop-indicator"]')?.getAttribute("data-position")).toBe("after");

      await act(async () => { dispatchDrag(opsHeader, "drop", dt, 125); });
      // Optimistically reordered immediately while RPC is in flight.
      expect(groupIds()).toEqual(["home", "ops", "cos"]);
      expect(state.call).toHaveBeenCalledWith("bot_reorder", { botIds: ["home", "ops", "cos"] });

      // Resolve RPC and update server data to match.
      await act(async () => { resolveRpc(); });
      state.live.bot_spaces = {
        bots: [space("home", "Home", true, "home_main"), space("ops", "Ops", false, "ops_main"), space("cos", "Chief of Staff", false, "main")],
        currentBotId: "cos",
      };
      await mount();
      expect(groupIds()).toEqual(["home", "ops", "cos"]);
    });

    it("ignores non-bot drags over bot headers", async () => {
      await mount();
      const homeHeader = $('[data-testid="bot-group"][data-bot-id="home"] [data-testid="bot-group-header"]')!;
      const dt = makeDataTransfer({ "application/x-bb-item": JSON.stringify({ kind: "thread", id: "fork", title: "Fork" }) });
      let dragOverEvent!: Event;
      await act(async () => { dragOverEvent = dispatchDrag(homeHeader, "dragover", dt, 10); });
      expect(dragOverEvent.defaultPrevented).toBe(false);
      expect(homeHeader.getAttribute("data-drop-position")).toBeNull();
      await act(async () => { dispatchDrag(homeHeader, "drop", dt, 10); });
      expect(state.call).not.toHaveBeenCalledWith("bot_reorder", expect.anything());
      expect($$('[data-testid="bot-group"]').map((el) => el.dataset.botId)).toEqual(["cos", "home"]);
    });

    it("rolls back optimistic order and shows an error toast when bot_reorder fails", async () => {
      const toastError = vi.spyOn(toast, "error").mockImplementation(() => "");
      state.call.mockImplementation(async (method: string) => {
        if (method === "bot_reorder") throw new Error("Database locked");
        return { ok: true };
      });
      await mount();

      const cosHeader = $('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="bot-group-header"]')!;
      const homeHeader = $('[data-testid="bot-group"][data-bot-id="home"] [data-testid="bot-group-header"]')!;
      vi.spyOn(homeHeader, "getBoundingClientRect").mockReturnValue({ top: 50, bottom: 80, height: 30, left: 0, right: 200, width: 200, x: 0, y: 50, toJSON: () => ({}) });

      const dt = makeDataTransfer();
      await act(async () => { dispatchDrag(cosHeader, "dragstart", dt); });
      await act(async () => { dispatchDrag(homeHeader, "dragover", dt, 75); });
      await act(async () => { dispatchDrag(homeHeader, "drop", dt, 75); });

      // Rolled back to original server order and toasted error.
      expect($$('[data-testid="bot-group"]').map((el) => el.dataset.botId)).toEqual(["cos", "home"]);
      expect(toastError).toHaveBeenCalledWith("Database locked");
      toastError.mockRestore();
    });

    it("does not make the bot header draggable when only one bot exists", async () => {
      state.live.bot_spaces = { bots: [space("cos", "Chief of Staff", false, "main")], currentBotId: "cos" };
      await mount();
      const header = $('[data-testid="bot-group"][data-bot-id="cos"] [data-testid="bot-group-header"]')!;
      expect(header.getAttribute("draggable")).toBeNull();
    });
  });

  describe("machine pills", () => {
    it("shortens possessive machine names while preserving short names", () => {
      expect(shortMachineName("buildbox")).toBe("buildbox");
      expect(shortMachineName("Alex's Studio Mac")).toBe("Studio Mac");
      expect(shortMachineName("Alex’s Studio Mac")).toBe("Studio Mac");
      expect(shortMachineName("  worker-01  ")).toBe("worker-01");
      expect(shortMachineName("Alex's")).toBe("Alex's");
    });

    it("renders quiet machine pills on conversations and workers when multiHost is true", async () => {
      const view = state.live["bot_threads_view:cos"] as {
        conversations: Record<string, unknown>[];
        workers: Record<string, unknown>[];
      };
      state.live["bot_threads_view:cos"] = {
        ...view,
        multiHost: true,
        conversations: [
          { ...view.conversations[0], hostName: "buildbox" },
          { ...view.conversations[1], hostName: "Alex's Studio Mac" },
          { ...view.conversations[2], hostName: null },
        ],
        workers: [
          { ...view.workers[0], hostName: "Alex’s Studio Mac" },
          { ...view.workers[1], hostName: "buildbox" },
        ],
      };
      await mount();

      const convPills = $$('[data-testid="conversation-machine"]');
      expect(convPills.map((el) => [el.textContent, el.getAttribute("title")])).toEqual([
        ["buildbox", "buildbox"],
        ["Studio Mac", "Alex's Studio Mac"],
      ]);

      // Expand Fork redesign's worker nest to verify worker machine pills.
      const toggle = $('[data-testid="conversation-item"] [data-testid="workers-toggle"]')!;
      await act(async () => { toggle.click(); });
      const workerPills = $$('[data-testid="worker-machine"]');
      expect(workerPills.length).toBeGreaterThan(0);
      expect(workerPills.map((el) => [el.textContent, el.getAttribute("title")])).toContainEqual(["buildbox", "buildbox"]);
    });

    it("hides machine pills when only a single machine exists", async () => {
      const view = state.live["bot_threads_view:cos"] as {
        conversations: Record<string, unknown>[];
        workers: Record<string, unknown>[];
      };
      state.live["bot_threads_view:cos"] = {
        ...view,
        multiHost: false,
        conversations: view.conversations.map((row) => ({ ...row, hostName: "buildbox" })),
        workers: view.workers.map((row) => ({ ...row, hostName: "buildbox" })),
      };
      await mount();

      expect($$('[data-testid="conversation-machine"]')).toHaveLength(0);
      const toggle = $('[data-testid="conversation-item"] [data-testid="workers-toggle"]')!;
      await act(async () => { toggle.click(); });
      expect($$('[data-testid="worker-machine"]')).toHaveLength(0);
    });
  });

  it("prefetches on pointerDown and uses experimental_openThread when projectId is known", async () => {
    const prefetch = vi.fn();
    const fastOpen = vi.fn();
    Object.assign(state.navigate, {
      experimental_prefetchThread: prefetch,
      experimental_openThread: fastOpen,
    });
    try {
      await mount();
      const rows = $$('[data-testid="conversation-row"]');
      expect(rows.length).toBeGreaterThanOrEqual(2);
      const firstId = rows[0]!.getAttribute("data-thread-id")!;
      const secondId = rows[1]!.getAttribute("data-thread-id")!;

      // Remount with firstId selected so we can verify selected skips prefetch and unselected prefetches.
      await mount(firstId);
      const mountedRows = $$('[data-testid="conversation-row"]');
      const selectedRow = mountedRows.find((el) => el.getAttribute("data-thread-id") === firstId)!;
      const otherRow = mountedRows.find((el) => el.getAttribute("data-thread-id") === secondId)!;

      await act(async () => { selectedRow.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 })); });
      expect(prefetch).not.toHaveBeenCalled();

      await act(async () => { otherRow.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 2 })); });
      expect(prefetch).not.toHaveBeenCalled();

      await act(async () => { otherRow.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 })); });
      expect(prefetch).toHaveBeenCalledWith(secondId);

      await act(async () => { otherRow.click(); });
      expect(fastOpen).toHaveBeenCalledWith(secondId, { projectId: expect.any(String) });
      expect(state.navigate.toThread).not.toHaveBeenCalledWith(secondId);
    } finally {
      delete (state.navigate as Record<string, unknown>).experimental_prefetchThread;
      delete (state.navigate as Record<string, unknown>).experimental_openThread;
    }
  });
});
