// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { runsOn } from "./BotControls";

const state = vi.hoisted(() => ({
  data: {} as Record<string, unknown>,
  call: vi.fn(async () => ({})),
  toThread: vi.fn((_threadId: string) => {}),
  openThreadPanel: vi.fn((_options: unknown) => true),
  pathname: "/plugins/studio/studio/bot",
  settings: {} as Record<string, unknown>,
  prefs: { value: "studio/bot", revision: 1 },
  setPref: vi.fn(async (_args: unknown) => ({})),
  /** BB's threads: id → project (missing: gone). Empty: sdk.threads.get fails, as before it was mocked. */
  threads: {} as Record<string, string>,
  activate: vi.fn(),
  inputs: [] as [string, unknown][],
  toCompose: vi.fn(),
  archived: [] as string[],
  sidebarThreads: { status: "ready", threads: [] as unknown[], projects: [] as { id: string; name: string }[], sections: [], archivedPage: null } as Record<string, unknown>,
}));
vi.mock("../live", () => ({
  useCall: () => state.call,
  useLive: (method: string, input: unknown) => {
    state.inputs.push([method, input]);
    const bot = (state.data.bot_get as { bot: unknown } | undefined)?.bot;
    const fallback = method === "bot_list" && bot ? { bots: [bot] } : null;
    // A function answers by input (bot_automation_runs by id); it must return the same object each time.
    const value = state.data[method];
    return { data: (typeof value === "function" ? value(input) : value) ?? fallback, error: null, loading: false, refresh: () => {} };
  },
}));
vi.mock("../ProjectLeads", () => ({ HeartbeatFields: () => null, useHeartbeatForm: () => ({ input: () => ({}) }) }));
vi.mock("@get-bb/plugin-sdk/app", () => ({
  experimental_Icon: ({ name, className }: { name: string; className?: string }) => React.createElement("span", { "data-icon": name, className }),
  ThreadTitle: ({ threadId }: { threadId: string }) => React.createElement("span", null, `title:${threadId}`),
  useBbNavigate: () => ({ toThread: state.toThread, toCompose: state.toCompose }),
  experimental_useAppPanel: () => ({
    openTab: ({ tab, ...rest }: { tab: { id: string } }) => (state.openThreadPanel)({ actionId: tab.id, ...rest }),
    // BB's Info tab: selecting it is how Bot info opens.
    getTabs: () => ({ open: false, selectedKey: null, tabs: [{ key: "info", detail: { kind: "info" } }] }),
    selectTab: () => (state.openThreadPanel)({ actionId: "__bb_info", title: "Info" }),
  }),
  useSdk: () => sdk,
  experimental_useSidebarThreads: () => state.sidebarThreads,
  experimental_ThreadStatusGlyph: ({ indicator }: { indicator: string }) => React.createElement("i", { "data-glyph": indicator }),
  experimental_ThreadActionsContextMenu: ({ children, requestRename, thread }: { children: React.ReactNode; requestRename(id: string): void; thread: { id: string } }) =>
    React.createElement("div", { "data-menu-for": thread.id }, children, React.createElement("button", { type: "button", "data-rename": thread.id, onClick: () => requestRename(thread.id) }, "rename")),
  experimental_ThreadActionsMenu: ({ trigger }: { trigger(props: object): React.ReactNode }) => trigger({}),
  experimental_useThreadActions: (thread: { id: string }) => [{ key: "bb--core/archive", pluginId: "bb--core", action: { label: "Archive", icon: "Archive", run: () => state.archived.push(thread.id) } }],
  useSidebarThreadShortcut: () => null,
  experimental_ProviderIcon: ({ provider }: { provider: { id: string } }) => React.createElement("i", { "data-logo": provider.id }),
  experimental_useProviders: () => ({ status: "ready", providers: [{ id: "claude", displayName: "Claude" }, { id: "codex", displayName: "Codex" }] }),
  // The picker shows its value; its buttons pick Sonnet (same provider) or Codex (another).
  experimental_ProviderModelPicker: ({ value, onChange }: { value: { providerId: string; model: string }; onChange(next: unknown): void }) => React.createElement("span", { "data-picker": `${value.providerId}/${value.model}` },
    React.createElement("button", { type: "button", onClick: () => onChange({ providerId: "claude", model: "sonnet", reasoningLevel: "high" }) }, "pick sonnet"),
    React.createElement("button", { type: "button", onClick: () => onChange({ providerId: "codex", model: "gpt-5", reasoningLevel: "high" }) }, "pick codex")),
  experimental_PermissionModePicker: ({ value }: { value: string }) => React.createElement("span", { "data-permission": value }),
  // BB's Info row: label and value.
  experimental_DetailRow: ({ label, icon, children }: { label: React.ReactNode; icon?: string; children: React.ReactNode }) => React.createElement("div", { "data-detail-row": icon ?? "" }, React.createElement("dt", null, label), React.createElement("dd", null, children)),
}));
vi.mock("../../settings/ui/use-settings", () => ({ useStudioSettings: () => ({ changed: [], timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, isLoading: false, error: null, set: async () => {}, ...(({ values: state.settings })) }), readStudioSettingsNow: () => ({}) }));
const sdk = { projects: { list: async () => [] }, threads: { interactions: { list: async () => [] }, update: vi.fn(async (_args: unknown) => ({})), markRead: vi.fn(async (_args: unknown) => ({})), get: async ({ threadId }: { threadId: string }) => {
  if (!(threadId in state.threads)) throw new Error("Thread not found");
  return { id: threadId, projectId: state.threads[threadId], deletedAt: null };
} }, system: { uiPreferences: {
  list: async () => ({ preferences: { "sidebar.threadListProvider": state.prefs } }),
  set: (args: unknown) => state.setPref(args),
} } };
vi.mock("./Onboarding", () => ({
  Welcome: ({ first, look, defaultModel, onCreate }: { first: boolean; look: { shape: string }; defaultModel?: { providerId: string; model: string } | null; onCreate(goal: string, model?: { providerId: string; model: string; reasoningLevel: string }): void }) =>
    React.createElement("div", { "data-shape": look.shape, "data-default-model": defaultModel ? `${defaultModel.providerId}/${defaultModel.model}` : "" }, first ? "Meet your Bot" : "Make another Bot",
      React.createElement("button", { onClick: () => onCreate("Watch my PRs") }, "Create Bot"),
      React.createElement("button", { onClick: () => onCreate("Watch my PRs", { providerId: "dot", model: "chatgpt-dot", reasoningLevel: "medium" }) }, "Create Bot on Dot")),
}));
vi.mock("../../kit/app/index", () => ({
  PageColumn: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children),
  StudioBar: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children),
  openAppPath: vi.fn(), usePathname: () => state.pathname, Badge: ({ label }: { label: string }) => React.createElement("span", null, label), BAR_BUTTON: "", DANGER_BUTTON: "", GHOST_BUTTON: "", ICON_BUTTON: "", OUTLINE_BUTTON: "", PRIMARY_BUTTON: "",
  Icon: ({ name }: { name: string }) => React.createElement("span", { "data-icon": name }),
  DropdownMenu: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children),
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => children,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => React.createElement("div", { role: "menu" }, children),
  DropdownMenuItem: ({ children, onSelect }: { children: React.ReactNode; onSelect(): void }) => React.createElement("button", { type: "button", role: "menuitem", onClick: onSelect }, children),
}));
vi.mock("../../kit/ui/index", () => ({
  Icon: ({ name, className }: { name: string; className?: string }) => React.createElement("span", { "data-icon": name, className }),
  Button: ({ variant: _variant, size: _size, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; size?: string }) => React.createElement("button", props),
  COARSE_POINTER_HEADER_ICON_BUTTON_CLASS: "header-icon",
  cn: (...parts: unknown[]) => parts.filter(Boolean).join(" "),
  DropdownMenu: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children),
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => children,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => React.createElement("div", { role: "menu" }, children),
  DropdownMenuItem: ({ children, onSelect }: { children: React.ReactNode; onSelect(): void }) => React.createElement("button", { type: "button", role: "menuitem", onClick: onSelect }, children),
  DropdownMenuLabel: ({ children }: { children: React.ReactNode }) => React.createElement("span", null, children),
  DropdownMenuSeparator: () => null,
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => React.createElement("input", props),
  Select: ({ children }: { children: React.ReactNode }) => React.createElement("div", { "data-select": true }, children),
  SelectTrigger: ({ children }: { children: React.ReactNode }) => React.createElement("span", null, children),
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children),
  SelectItem: ({ children, value }: { children: React.ReactNode; value: string }) => React.createElement("span", { "data-option": value }, children),
  Textarea: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => React.createElement("textarea", props),
  Dialog: ({ children }: { children: React.ReactNode }) => React.createElement("div", { role: "dialog" }, children),
  DialogContent: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children),
  DialogHeader: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children),
  DialogFooter: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children),
  DialogTitle: ({ children }: { children: React.ReactNode }) => React.createElement("h2", null, children),
  DialogDescription: ({ children }: { children: React.ReactNode }) => React.createElement("p", null, children),
  Popover: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children),
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => children,
  PopoverAnchor: ({ children }: { children: React.ReactNode }) => children,
  PopoverContent: ({ children, "data-testid": testId }: { children: React.ReactNode; "data-testid"?: string }) => testId === "calendar-group" ? React.createElement("div", { "data-popover": testId }, children) : null,
  Checkbox: () => null,
  Tooltip: ({ label, children }: { label: React.ReactNode; children: React.ReactNode }) => React.createElement(React.Fragment, null, children, React.createElement("span", { hidden: true, "data-tooltip": true }, label)),
}));

const { BOT_PATH } = await import("./paths");
const { BotInfoSection, BotPanel } = await import("./BotTabs");
const { forgetListMode } = await import("./threadListSwitch");

let root: Root, container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.call.mockClear();
  state.toThread.mockClear();
  state.openThreadPanel.mockClear();
  state.pathname = "/plugins/studio/studio/bot";
  state.settings = {};
  state.setPref.mockClear();
  state.activate.mockClear();
  state.inputs = [];
  state.threads = {};
  state.prefs = { value: "studio/bot", revision: 1 };
  state.toCompose.mockClear();
  state.sidebarThreads = { status: "ready", threads: [], projects: [], sections: [], archivedPage: null };
  localStorage.clear();
  sessionStorage.clear();
  forgetListMode();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });
/** Renders and lets the lazily loaded chat arrive. */
const show = async (node: React.ReactNode) => {
  await act(async () => root.render(node));
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
};
const button = (label: string) => [...container.querySelectorAll("button")].find((each) => each.textContent === label)!;

const click = (el: Element | null | undefined) => (el as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
const empty = { attention: null, inProgress: [], waiting: [], scheduled: [], completed: [], latest: null };
const CONTROLS = "/plugins/studio/studio/bot/bot_main/controls";
const dot = { id: "bot_main", name: "Dot", avatar: "🟣", shape: "blob", color: "#5b8def", state: "active", threadId: "thr_bot", createdAt: 1, updatedAt: 1 };
const sonnet = { model: { providerId: "claude", model: "claude-sonnet-5", modelName: "Sonnet 5" } };

/** A thread view's tab-request receiver (kit/app/thread-panel.tsx), beside the sidebar. */

test("with no Bot, the welcome's Create makes it with the setup and opens its chat", async () => {
  state.data = { bot_get: { bot: null, run: null } };
  state.call.mockImplementation((async (method: string) => method === "bot_create" ? { bot: { ...dot, name: "Assistant" }, run: null } : {}) as never);
  await show(<BotPanel />);
  expect(container.textContent).toContain("Meet your Bot");
  await act(async () => button("Create Bot").click());
  expect(state.call).toHaveBeenCalledWith("bot_create", { name: "Assistant", avatar: "🤖", shape: "blob", color: "#5b8def", setup: "Watch my PRs" });
  expect(state.toThread).toHaveBeenCalledWith("thr_bot");
  state.call.mockImplementation(async () => ({}));
});


test("the Bot page lives under the Studio panel", () => {
  expect(BOT_PATH).toBe("/plugins/studio/studio/bot");
});


test("Controls: profile and history collapsed until asked, Memory, Skills, and profile edits saved inline", async () => {
  vi.stubGlobal("confirm", () => true);
  state.data = {
    bot_get: { bot: { ...dot, role: "Chief of staff.", memoryPageId: "pg_mem" }, run: null },
    bot_activity: empty,
    bot_profile_changes: { changes: [{ id: "change_1", field: "role", reverts: null, actorName: "Dot", oldValue: "Assistant", newValue: "Chief of staff", revertedAt: null, at: Date.now() }] },
    bot_skills: { skills: [{ name: "weekly-review", description: "Fridays: sum up the week", updatedAt: 1 }] },
  };
  state.pathname = CONTROLS;
  await show(<BotPanel />);
  expect(container.querySelector('[data-testid="page-bar-title"]')?.textContent).toBe("Bot settings");
  expect(container.querySelector('[data-testid="page-bar-detail"]')?.textContent).toBe("Dot");
  expect(container.querySelector('[data-testid="bot-controls-page"] h1')?.textContent).toBe("Bot settings");
  expect([...container.querySelectorAll("[data-controls]")].map((each) => each.getAttribute("data-controls"))).toEqual(["profile", "main", "model", "memory", "skills", "checkins", "cache", "maintenance", "status"]);
  // The components Bot info had, moved: one each.
  expect(container.querySelectorAll('[data-controls="profile"] [data-testid="bot-profile-section"]')).toHaveLength(1);
  expect(container.querySelectorAll('[data-controls="maintenance"] [data-testid="bot-maintenance"]')).toHaveLength(1);
  expect(container.querySelector('[data-testid="bot-page"]')).toBeNull();
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(container.querySelector('input[aria-label="Bot name"]')).toBeNull();
  expect(container.querySelector('input[type="file"][accept*="image/png"]')).toBeNull();
  expect(container.textContent).toContain("Chief of staff.");
  expect(container.querySelector('[data-testid="bot-info-status"]')?.textContent).toContain("Idle");
  const history = button("Profile changes");
  expect(history.getAttribute("aria-expanded")).toBe("false");
  expect((container.querySelector('[data-testid="bot-profile-change"]')?.closest("#bot-profile-changes-content") as HTMLElement | null)?.hidden).toBe(true);
  await act(async () => history.click());
  expect(button("Profile changes").getAttribute("aria-expanded")).toBe("true");
  expect(container.textContent).toContain("Changed by Dot");
  await act(async () => button("Profile changes").click());
  const { openAppPath } = await import("../../kit/app/index");
  await act(async () => click(container.querySelector('[aria-label="Open memory"]')));
  expect(openAppPath).toHaveBeenCalledWith("/plugins/studio/studio/memory/bot_main");
  // Pause and Stop are in Controls too, once, in its state row; the back link goes to the main page.
  expect([...container.querySelectorAll("button")].filter((each) => each.textContent === "Pause")).toHaveLength(1);
  expect(container.querySelector('[data-testid="bot-state-controls"]')?.contains(button("Pause"))).toBe(true);
  await act(async () => click(button("Dot")));
  expect(openAppPath).toHaveBeenCalledWith("/plugins/studio/studio/bot/bot_main");
  expect(container.textContent).toContain("weekly-review");
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  await act(async () => button("Share").click());
  expect(state.call).toHaveBeenCalledWith("bot_skill_share", { name: "weekly-review", botId: "bot_main" });
  await act(async () => button("Delete").click());
  expect(state.call).toHaveBeenCalledWith("bot_skill_delete", { name: "weekly-review", botId: "bot_main" });
  await act(async () => button("Edit").click());
  expect(container.querySelector('input[type="file"][accept*="image/png"]')).toBeNull();
  expect(container.querySelector('[role="radiogroup"][aria-label="Shape"]')).toBeNull();
  expect(container.querySelector('[role="radiogroup"][aria-label="Color"]')).toBeNull();
  const role = container.querySelector('textarea[aria-label="Description"]') as HTMLTextAreaElement;
  act(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(role, "You are my chief of staff."); role.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => button("Save profile").click());
  expect(state.call).toHaveBeenCalledWith("bot_set", { role: "You are my chief of staff.", botId: "bot_main" });
  expect(container.querySelector('input[aria-label="Bot name"]')).toBeNull();
  expect(button("Edit")).not.toBeNull();
});

test("Bot profile opens from its name, and Cancel and Escape close it with focus returned", async () => {
  state.data = { bot_get: { bot: { ...dot, role: "Chief of staff." }, run: null }, bot_activity: empty };
  state.pathname = CONTROLS;
  await show(<BotPanel />);
  const name = container.querySelector('button[aria-label="Edit Dot profile"]') as HTMLButtonElement;
  expect(name).not.toBeNull();
  await act(async () => click(name));
  const input = container.querySelector('input[aria-label="Bot name"]') as HTMLInputElement;
  expect(document.activeElement).toBe(input);
  act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Temporary name"); input.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => button("Cancel").click());
  expect(container.querySelector('input[aria-label="Bot name"]')).toBeNull();
  expect(document.activeElement).toBe(button("Edit"));
  expect(state.call).not.toHaveBeenCalledWith("bot_set", expect.anything());

  await act(async () => click(container.querySelector('button[aria-label="Edit Dot profile"]')));
  expect(container.querySelector('input[aria-label="Bot name"]')).not.toBeNull();
  act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(container.querySelector('input[aria-label="Bot name"]')).toBeNull();
  expect(document.activeElement).toBe(button("Edit"));
});


test("the Bot's block at the top of BB's Info tab is BB's own rows: Bot with its controls, Status, Model, Needs you; nothing on a thread no Bot owns", async () => {
  // The Bot's Main and its default run on Opus; this conversation runs on Sonnet: Model is the conversation's.
  const opus = { providerId: "claude", model: "claude-opus-5-5", reasoningLevel: "high", modelName: "Opus 5.5" };
  state.data = {
    bot_thread_owner: { botId: "bot_main" }, bot_get: { bot: { ...dot, model: opus.model, modelName: opus.modelName, defaultModel: opus }, run: null }, bot_attention: { attention: { reason: "9", count: 9, since: 1 } },
    thread_model: (input: { threadId: string }) => input.threadId === "thr_side" ? sonnet : null,
  };
  await show(<BotInfoSection threadId="thr_side" />);
  expect(state.inputs).toContainEqual(["bot_get", { botId: "bot_main" }]);
  expect(state.inputs).toContainEqual(["thread_model", { threadId: "thr_side" }]);
  const rows = [...container.querySelectorAll("[data-detail-row]")].map((row) => [row.querySelector("dt")!.textContent, row.querySelector("dd")!.textContent]);
  expect(rows).toEqual([["Bot", "Dot"], ["Status", "Active"], ["Model", "Sonnet 5"], ["Needs you", "9"]]);
  const controls = container.querySelector('[role=group][aria-label="Dot controls"]')!;
  expect([...controls.querySelectorAll("button")].map((each) => each.getAttribute("aria-label"))).toEqual(["Pause", "Stop"]);
  expect(container.querySelector("[data-testid=bot-pane]")).toBeNull();
  expect(container.textContent).not.toMatch(/Up next|Recent|Schedule|Bot settings/);
  const { openAppPath } = await import("../../kit/app/index");
  await act(async () => click(container.querySelector("[data-testid=bot-info-needs]")));
  expect(openAppPath).toHaveBeenCalledWith("/plugins/studio/studio/bot/bot_main");
  state.data = { bot_thread_owner: { botId: null } };
  await show(<BotInfoSection threadId="t9" />);
  expect(container.innerHTML).toBe("");
});

test("on a BB Studio copy, a Bot the import stopped reads Paused · in bb and still has its Resume, as Run here", async () => {
  state.data = { bot_thread_owner: { botId: "bot_main" }, bot_get: { bot: { ...dot, state: "stopped", inBb: true }, run: null }, bot_attention: { attention: null } };
  await show(<BotInfoSection threadId="thr_bot" />);
  expect(container.querySelector("[data-testid=bot-info-status]")?.textContent).toBe("Paused · in bb");
  const group = container.querySelector("[role=group]")!;
  expect([...group.querySelectorAll("button")].map((each) => each.getAttribute("aria-label"))).toEqual(["Run here"]);
  await act(async () => click(group.querySelector("button")));
  expect(state.call).toHaveBeenCalledWith("bot_resume", { botId: "bot_main" });
});

test("Bot settings has the Bot's state first: Resume for a stopped Bot, Pause and Stop for an active one, Run here for one in bb", async () => {
  state.pathname = CONTROLS;
  state.data = { bot_get: { bot: { ...dot, state: "stopped" }, run: null }, bot_activity: empty };
  await show(<BotPanel />);
  const controls = () => container.querySelector('[data-testid="bot-state-controls"]')!;
  expect(controls().querySelector('[data-testid="bot-state-text"]')?.textContent).toBe("Stopped");
  expect([...controls().querySelectorAll("button")].map((each) => each.textContent)).toEqual(["Resume"]);
  await act(async () => click(controls().querySelector('[data-testid="bot-state-resume"]')));
  expect(state.call).toHaveBeenCalledWith("bot_resume", { botId: "bot_main" });

  state.data = { bot_get: { bot: { ...dot, state: "paused" }, run: null }, bot_activity: empty };
  await show(<BotPanel />);
  expect([...controls().querySelectorAll("button")].map((each) => each.textContent)).toEqual(["Resume", "Stop…"]);

  state.data = { bot_get: { bot: dot, run: null }, bot_activity: empty };
  await show(<BotPanel />);
  expect(controls().querySelector('[data-testid="bot-state-text"]')?.textContent).toBe("Active");
  expect([...controls().querySelectorAll("button")].map((each) => each.textContent)).toEqual(["Pause", "Stop…"]);

  state.data = { bot_get: { bot: { ...dot, state: "stopped", inBb: true }, run: null }, bot_activity: empty };
  await show(<BotPanel />);
  expect(controls().querySelector('[data-testid="bot-state-text"]')?.textContent).toBe("Paused · in bb");
  expect([...controls().querySelectorAll("button")].map((each) => each.textContent)).toEqual(["Run here"]);
});


test("the Info tab leaves out Needs you when nothing waits on the user", async () => {
  state.data = { bot_thread_owner: { botId: "bot_main" }, bot_get: { bot: dot, run: null }, bot_attention: { attention: null } };
  await show(<BotInfoSection threadId="thr_bot" />);
  const labels = [...container.querySelectorAll("[data-detail-row] dt")].map((each) => each.textContent);
  expect(labels).toContain("Status");
  expect(labels).not.toContain("Needs you");
  expect(container.querySelector("[data-testid=bot-info-needs]")).toBeNull();
});

test("the thread header's main button is the Bot (its avatar and name), before the page link; it opens BB's Info tab, on Bot threads only", async () => {
  const { botInfoHeaderAction, pageLinkHeaderAction } = await import("../thread-header");
  // BB draws a plugin's header actions as one split button, the first as the button: the Bot.
  expect(botInfoHeaderAction.group).toBe(pageLinkHeaderAction.group);
  expect(botInfoHeaderAction.order!).toBeLessThan(pageLinkHeaderAction.order!);
  state.data = { bot_list: { bots: [{ ...dot, primary: true }] } };
  state.call.mockImplementation((async (method: string, input: { threadId: string }) => method === "bot_thread_owner" ? { botId: input.threadId === "thr_bot" ? "bot_main" : null } : {}) as never);
  let data: unknown;
  function Header({ ids }: { ids: string[] }) { data = botInfoHeaderAction.useData!({ threadIds: ids }); return null; }
  await show(<Header ids={["thr_bot", "thr_regular"]} />);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const panel = { openTab: vi.fn((_options: unknown) => true), getTabs: vi.fn(() => ({ open: false, selectedKey: null, tabs: [{ key: "info", detail: { kind: "info" } }] })), selectTab: vi.fn((_key: string) => true) };
  const item = (threadId: string) => botInfoHeaderAction.item({ thread: { id: threadId }, data, sdk: null, navigate: null, panel } as never);
  const action = item("thr_bot")!;
  expect(action.label).toBe("Dot");
  expect(action.detail).toBe("Bot info");
  // Its avatar, through the icon slot the header filled with it (avatar-icons.tsx).
  expect(action.icon).toBe("studio/bot-avatar-0");
  act(() => { void action.run({ requestRename: () => {} }); });
  expect(panel.selectTab).toHaveBeenLastCalledWith("info");
  expect(panel.openTab).not.toHaveBeenCalled();
  // No side panel: the Bot page, which is its Info.
  panel.getTabs.mockReturnValue({ open: false, selectedKey: null, tabs: [] });
  const { openAppPath } = await import("../../kit/app/index");
  act(() => { void action.run({ requestRename: () => {} }); });
  expect(openAppPath).toHaveBeenLastCalledWith("/plugins/studio/studio/bot/bot_main");
  expect(item("thr_regular")).toBeNull();
  state.call.mockImplementation(async () => ({}));
});

test("the cache segment shows a Clock and time, turns amber near expiry, dims cold or disabled states, and opens its details", async () => {
  const { BotCacheSummary, BotCacheDetails, cacheIndicator, cacheLabel } = await import("./BotCache");
  const BotCacheChip = ({ threadId }: { threadId: string }) => <><BotCacheSummary threadId={threadId} isExpanded onToggle={() => {}} /><BotCacheDetails threadId={threadId} isExpanded /></>;
  const now = Date.now();
  const warm = {
    botId: "bot_main", threadId: "thr_bot", state: "warm" as const, label: "Warm · 59m", warmUntil: now + 59 * 60_000,
    model: "model", contextTokens: 100_000,
    warming: { active: true, nextPingAt: null, reason: null, lastPingAt: null, lastCompactAt: null, compactAt: null },
    costs: { warmingPerHour: 0.01, coldSend: 0.4, warmSend: 0.04 }, banner: false,
    settings: { enabled: true, thresholdTokens: 100_000, idleHours: 3, compactBeforeExpiry: true },
  };
  expect(cacheLabel(warm, now)).toBe("Warm · 59m left");
  expect(cacheIndicator(warm, now)).toMatchObject({ text: "59m", label: "Prompt cache: 59m left", tone: "normal" });
  expect(cacheIndicator({ ...warm, warmUntil: now + 10 * 60_000 }, now).tone).toBe("normal");
  expect(cacheIndicator({ ...warm, warmUntil: now + 9 * 60_000 }, now).tone).toBe("amber");
  expect(cacheIndicator({ ...warm, warmUntil: now }, now)).toMatchObject({ text: "cold", tone: "dim" });
  expect(cacheLabel({ ...warm, state: "cold", label: "Cold", warmUntil: null }, now)).toBe("Cold");
  const off = { ...warm, state: "off" as const, label: "Warming off", warmUntil: null, settings: { ...warm.settings, enabled: false } };
  expect(cacheLabel(off, now)).toBe("Warming off");
  expect(cacheIndicator(off, now)).toMatchObject({ text: null, label: "Prompt cache: Warming off", tone: "dim" });
  state.data = { bot_cache_state: warm };
  await show(<BotCacheChip threadId="thr_bot" />);
  const chip = container.querySelector('[data-testid="bot-cache-chip"]') as HTMLButtonElement;
  expect(chip.title).toBe("Prompt cache: 59m left");
  expect(chip.getAttribute("aria-label")).toBe("Prompt cache: 59m left");
  expect(chip.textContent).toBe("59m");
  expect(chip.querySelector('[data-icon="Clock"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="bot-cache-details"]')?.textContent).toContain("cold send ≈");
  expect(container.querySelector('[data-testid="bot-cache-details"]')?.textContent).toContain("warming ≈");
  expect(container.querySelector('[data-testid="bot-cache-details"]')?.textContent).toContain("Turn warming off");

  state.data = { bot_cache_state: { ...warm, warmUntil: now } };
  await show(<BotCacheChip threadId="thr_bot" />);
  expect(chip.textContent).toBe("cold");
  expect((chip.querySelector('[data-icon="Clock"]') as HTMLElement).className).toContain("text-muted-foreground/40");

  state.data = { bot_cache_state: off };
  await show(<BotCacheChip threadId="thr_bot" />);
  expect(chip.textContent).toBe("off");
  expect(chip.getAttribute("aria-label")).toBe("Prompt cache: Warming off");
});

test("Check-ins offers presets, marks the current one, and applies one in a click", async () => {
  state.data = { bot_get: { bot: dot, run: { enabled: true, cadence: "weekdays", time: "08:00" } }, bot_activity: empty };
  state.pathname = CONTROLS;
  await show(<BotPanel />);
  expect(container.querySelector('[data-controls="checkins"]')?.textContent).toContain("Morning brief, weekdays at 8:00");
  act(() => button("Change…").click());
  const presets = [...container.querySelectorAll('[role=radiogroup][aria-label="Check-in preset"] [role=radio]')];
  expect(presets.map((each) => each.getAttribute("aria-checked"))).toEqual(["true", "false", "false", "false"]);
  await act(async () => click(presets[1]));
  expect(state.call).toHaveBeenCalledWith("bot_checkin_preset", { preset: "evening", botId: "bot_main" });
});

const scout = { ...dot, id: "bot_scout", name: "Scout", avatar: "🛰️", threadId: "thr_scout", primary: false };


test("New Bot: the welcome makes a second one, then opens its chat", async () => {
  state.pathname = "/plugins/studio/studio/bot/new";
  state.data = { bot_get: { bot: dot, run: null } };
  state.call.mockImplementation((async (method: string) => method === "bot_create" ? { bot: scout, run: null } : {}) as never);
  await show(<BotPanel />);
  expect(container.textContent).toContain("Make another Bot");
  await act(async () => button("Create Bot").click());
  expect(state.call).toHaveBeenCalledWith("bot_create", expect.objectContaining({ name: "New Bot", avatar: "🤖", setup: "Watch my PRs" }));
  // Its chat opens as a BB thread.
  expect(state.toThread).toHaveBeenCalledWith("thr_scout");
  state.call.mockImplementation(async () => ({}));
});

test("New Bot: picking a provider/model passes it to bot_create and seeds picker from primary bot default", async () => {
  state.pathname = "/plugins/studio/studio/bot/new";
  state.data = { bot_get: { bot: { ...dot, defaultModel: { providerId: "claude", model: "sonnet", reasoningLevel: "medium", modelName: "Sonnet" } }, run: null } };
  state.call.mockImplementation((async (method: string) => method === "bot_create" ? { bot: scout, run: null } : {}) as never);
  await show(<BotPanel />);
  expect(container.querySelector('[data-default-model="claude/sonnet"]')).not.toBeNull();
  await act(async () => button("Create Bot on Dot").click());
  expect(state.call).toHaveBeenCalledWith("bot_create", {
    name: "New Bot",
    avatar: "🤖",
    shape: expect.any(String),
    color: expect.any(String),
    setup: "Watch my PRs",
    providerId: "dot",
    model: "chatgpt-dot",
    reasoning: "medium",
  });
  expect(state.toThread).toHaveBeenCalledWith("thr_scout");
  state.call.mockImplementation(async () => ({}));
});


test("an external bot shows its provider's logo; Controls keeps Profile, Model and Check-ins", async () => {
  const herm = { ...dot, id: "bot_h", name: "Herm", primary: false, kind: "external", providerId: "hermes", model: "hermes-agent" };
  state.pathname = "/plugins/studio/studio/bot/bot_h";
  state.data = { bot_get: { bot: herm, run: null }, bot_activity: empty };
  await show(<BotPanel />);
  expect(container.querySelector('[data-logo="hermes"]')).not.toBeNull();
  state.pathname = "/plugins/studio/studio/bot/bot_h/controls";
  await show(<BotPanel />);
  expect([...container.querySelectorAll("[data-controls]")].map((each) => each.getAttribute("data-controls"))).toEqual(["profile", "main", "model", "checkins", "status"]);
  expect(container.querySelector('[data-testid="bot-external-note"]')).toBeNull();
  expect(container.textContent).toContain("Hermes · Hermes Agent");
  expect(button("Open")).toBeUndefined();
  expect(container.textContent).not.toContain("Procedures it saved");
});

test("Switch model hands off to another provider, saying so, and switches in place within one", async () => {
  const { modelChangeKind, pendingLabel } = await import("./BotModel");
  expect(modelChangeKind({ providerId: "claude", model: "opus" }, { providerId: "claude", model: "sonnet", reasoningLevel: "high" })).toBe("in-place");
  expect(modelChangeKind({ providerId: "claude", model: "opus" }, { providerId: "codex", model: "gpt-5", reasoningLevel: "high" })).toBe("handoff");
  expect(modelChangeKind({ providerId: "claude", model: "opus" }, { providerId: "claude", model: "opus", reasoningLevel: "high" })).toBe("unchanged");
  expect(pendingLabel("handoff", "Codex", "gpt-5")).toBe("Handing off to Codex…");
  expect(pendingLabel("in-place", "Claude", "claude-opus-5-5")).toBe("Switching to Opus 5.5…");
  const { SwitchModelDialog } = await import("./BotModel");
  let finish: (value: unknown) => void = () => {};
  state.call.mockImplementation((() => new Promise((resolve) => { finish = resolve; })) as never);
  const switched = vi.fn();
  await show(<SwitchModelDialog threadId="t1" providerId="claude" model="opus" onClose={() => {}} onSwitched={switched} />);
  expect(container.querySelector('[data-picker="claude/opus"]')).not.toBeNull();
  await act(async () => button("pick codex").click());
  await act(async () => button("Hand off to Codex").click());
  expect(state.call).toHaveBeenCalledWith("thread_handoff_to_model", { threadId: "t1", providerId: "codex", model: "gpt-5", reasoning: "high" });
  expect(container.querySelector('[data-testid="switch-model-pending"]')!.textContent).toBe("Handing off to Codex…");
  await act(async () => finish({ change: "handoff", threadId: "t2" }));
  expect(switched).toHaveBeenCalledWith("t2");
  state.call.mockImplementation((async () => ({})) as never);
});

test("Skills: learn from work, the last review, history, pins and archived skills with Restore", async () => {
  state.data = {
    bot_get: { bot: dot, run: null },
    bot_activity: empty,
    bot_skills: { skills: [
      { name: "deploy-check", description: "Before a deploy", updatedAt: 1, state: "active", pinned: false, usedAt: 1 },
      { name: "inbox-sweep", description: "Sort mail", updatedAt: 1, state: "stale", pinned: true, usedAt: 1 },
      { name: "old-report", description: "Gone quiet", updatedAt: 1, state: "archived", pinned: false, usedAt: 1 },
    ] },
    bot_skill_history: { versions: [{ id: 1, name: "deploy-check", body: "new", diff: "- old\n+ new", warnings: ["Advisory lint warning"], at: 1 }] },
    bot_learning: {
      enabled: true, interval: 10, reviewModel: null, defaultModel: "claude-haiku-5-5", models: ["claude-opus-5-5", "claude-haiku-5-5"], modelNames: { "claude-haiku-5-5": "Haiku 5.5 Fast" }, consolidate: false,
      toolTurns: 3, userTurns: 1, reviewing: false, lastReview: { at: Date.now() - 2 * 3_600_000, result: "Saved 1 skill" }, lastCurator: null,
    },
  };
  state.pathname = CONTROLS;
  await show(<BotPanel />);
  expect(container.textContent).toContain("Saved 1 skill · 2h ago");
  expect(container.textContent).toContain("Cheapest (Haiku 5.5 Fast)");
  const reviewModels = [...container.querySelectorAll('select[aria-label="Review model"] option')].map((option) => option.textContent);
  expect(reviewModels).toEqual(["Cheapest (Haiku 5.5 Fast)", "Opus 5.5", "Haiku 5.5 Fast"]);
  expect(container.textContent).not.toContain("claude-");
  expect(container.textContent).toContain("stale");
  expect(container.textContent).toContain("- old\n+ new");
  expect(container.textContent).not.toContain("old-report");
  expect(container.textContent).not.toContain("Waiting for your approval");
  expect(container.textContent).toContain("Advisory lint warning");
  await act(async () => button("Revert").click());
  expect(state.call).toHaveBeenCalledWith("bot_skill_revert", { versionId: 1, botId: "bot_main" });
  await act(async () => click(container.querySelector('[aria-label="Pin deploy-check"]')));
  expect(state.call).toHaveBeenCalledWith("bot_skill_pin", { name: "deploy-check", pinned: true, botId: "bot_main" });
  act(() => button("Archived (1)").click());
  await act(async () => button("Restore").click());
  expect(state.call).toHaveBeenCalledWith("bot_skill_restore", { name: "old-report", botId: "bot_main" });
  await act(async () => click(container.querySelector('input[aria-label="Learn from work"]')));
  expect(state.call).toHaveBeenCalledWith("bot_learning_set", { enabled: false, botId: "bot_main" });
});

test("the bare Bot page (the rail's Bot item) opens this window's last Bot thread, keeping the Bots list", async () => {
  state.data = { bot_get: { bot: dot, run: null }, bot_activity: empty };
  state.threads = { thr_bot: "proj_personal", thr_runner: "proj_orbit" };
  sessionStorage.setItem("studio.sidebar.lastBotThread", "thr_runner");
  const replace = vi.spyOn(window.history, "replaceState");
  await show(<BotPanel />);
  expect(state.toThread).toHaveBeenCalledWith("thr_runner");
  expect(state.toThread).toHaveBeenCalledTimes(1);
  // The Bot page's history entry becomes the thread's, so Back doesn't land here and redirect again.
  expect(replace.mock.calls.map((call) => call[2])).toContain("/projects/proj_orbit/threads/thr_runner");
  expect(container.querySelector("[data-testid=bot-info-status]")).toBeNull();
  replace.mockRestore();
});

test("the bare Bot page falls back to the Bot's chat when the last thread is gone, and to Info with no thread", async () => {
  state.data = { bot_get: { bot: dot, run: null }, bot_activity: empty };
  state.threads = { thr_bot: "proj_personal" };
  sessionStorage.setItem("studio.sidebar.lastBotThread", "thr_deleted");
  await show(<BotPanel />);
  expect(state.toThread).toHaveBeenCalledWith("thr_bot");
  act(() => root.unmount());
  root = createRoot(container);
  state.toThread.mockClear();
  state.data = { bot_get: { bot: { ...dot, threadId: null }, run: null }, bot_activity: empty };
  sessionStorage.removeItem("studio.sidebar.lastBotThread");
  await show(<BotPanel />);
  expect(state.toThread).not.toHaveBeenCalled();
  expect(container.querySelector("[data-testid=bot-info-status]")).not.toBeNull();
});

test("a Bot's Info by id (its ⓘ, Bot info) isn't redirected", async () => {
  state.pathname = "/plugins/studio/studio/bot/bot_main";
  state.data = { bot_get: { bot: dot, run: null }, bot_activity: empty };
  state.threads = { thr_bot: "proj_personal" };
  sessionStorage.setItem("studio.sidebar.lastBotThread", "thr_bot");
  await show(<BotPanel />);
  expect(state.toThread).not.toHaveBeenCalled();
  expect(container.querySelector("[data-testid=bot-info-status]")).not.toBeNull();
});


test("Controls name the model a Bot runs on by its display name, never its id", () => {
  expect(runsOn({ kind: "studio", providerId: "claude-code", model: "claude-haiku-4-5-20251001", modelName: "Haiku 4.5" })).toBe("Haiku 4.5");
  expect(runsOn({ kind: "studio", providerId: "claude-code", model: "claude-opus-5-5", modelName: null })).toBe("Opus 5.5");
  expect(runsOn({ kind: "studio", providerId: null, model: null, modelName: null })).toBe("No model yet: choose one");
  expect(runsOn({ kind: "external", providerId: "hermes", model: "grok-4", modelName: "Grok 4" })).toBe("Hermes · Grok 4");
});

test("Controls place lifecycle buttons in the bottom status section, not in the top header", async () => {
  state.pathname = CONTROLS;
  state.data = { bot_get: { bot: { ...dot, primary: true }, run: null }, bot_activity: empty };
  await show(<BotPanel />);

  const header = container.querySelector('[data-testid="bot-controls-header"]');
  expect(header).not.toBeNull();
  expect(header?.querySelector('[data-testid="bot-header-status"]')?.textContent).toBe("Active");
  expect(header?.querySelectorAll("button")).toHaveLength(0);

  const sections = [...container.querySelectorAll("[data-controls]")];
  const lastSection = sections.at(-1);
  expect(lastSection?.getAttribute("data-controls")).toBe("status");
  expect(lastSection?.querySelector('[data-testid="bot-state-controls"]')).not.toBeNull();
  expect(lastSection?.querySelector('[data-testid="bot-state-pause"]')).not.toBeNull();
});

test("Controls hide Archive and Delete Bot on the primary Bot", async () => {
  state.pathname = CONTROLS;
  state.data = { bot_get: { bot: { ...dot, primary: true }, run: null }, bot_activity: empty };
  await show(<BotPanel />);
  expect(container.querySelector('[data-testid="bot-archive"]')).toBeNull();
  expect(container.querySelector('[data-testid="bot-delete"]')).toBeNull();
});

test("Controls show Archive on a secondary Bot, confirm before calling bot_archive, and navigate away", async () => {
  const { openAppPath } = await import("../../kit/app/index");
  (openAppPath as ReturnType<typeof vi.fn>).mockClear();
  state.pathname = "/plugins/studio/studio/bot/bot_scout/controls";
  state.data = { bot_get: { bot: scout, run: null }, bot_activity: empty };
  state.call.mockImplementation((async (method: string) =>
    method === "bot_archive" ? { bot: { ...scout, state: "stopped", archivedAt: 1700000000000 }, run: null } : {}) as never);
  await show(<BotPanel />);

  const trigger = container.querySelector('[data-testid="bot-archive"]') as HTMLButtonElement | null;
  expect(trigger).not.toBeNull();
  expect(trigger?.textContent).toContain("Archive");

  act(() => trigger!.click());
  expect(state.call).not.toHaveBeenCalledWith("bot_archive", expect.anything());
  const dialog = container.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain("Archive Scout?");
  expect(dialog?.textContent).toContain("hides it from the sidebar");

  await act(async () => click(container.querySelector('[data-testid="bot-archive-confirm"]')));
  expect(state.call).toHaveBeenCalledWith("bot_archive", { botId: "bot_scout" });
  expect(openAppPath).toHaveBeenCalledWith("/plugins/studio/studio/bot", { replace: true });
  state.call.mockImplementation(async () => ({}));
});

test("Archive Bot dialog renders errors inline and stays open when bot_archive fails", async () => {
  const { openAppPath } = await import("../../kit/app/index");
  (openAppPath as ReturnType<typeof vi.fn>).mockClear();
  state.pathname = "/plugins/studio/studio/bot/bot_scout/controls";
  state.data = { bot_get: { bot: scout, run: null }, bot_activity: empty };
  state.call.mockImplementation((async (method: string) => {
    if (method === "bot_archive") throw new Error("Archive failed");
    return {};
  }) as never);
  await show(<BotPanel />);

  act(() => (container.querySelector('[data-testid="bot-archive"]') as HTMLButtonElement).click());
  await act(async () => click(container.querySelector('[data-testid="bot-archive-confirm"]')));

  const dialog = container.querySelector('[role="dialog"]');
  expect(dialog).not.toBeNull();
  expect(dialog?.querySelector('[role="alert"]')?.textContent).toBe("Archive failed");
  expect(openAppPath).not.toHaveBeenCalledWith("/plugins/studio/studio/bot", { replace: true });
  state.call.mockImplementation(async () => ({}));
});

test("Controls for an archived Bot show Archived status, Restore and Delete Bot, and Restore calls bot_unarchive", async () => {
  state.pathname = "/plugins/studio/studio/bot/bot_scout/controls";
  state.data = { bot_get: { bot: { ...scout, state: "stopped", archivedAt: 1700000000000 }, run: null }, bot_activity: empty };
  await show(<BotPanel />);

  expect(container.querySelector('[data-testid="bot-header-status"]')?.textContent).toBe("Archived");
  const controls = container.querySelector('[data-testid="bot-state-controls"]')!;
  expect(controls.querySelector('[data-testid="bot-state-text"]')?.textContent).toBe("Archived");
  expect(controls.querySelector('[data-testid="bot-state-pause"]')).toBeNull();
  expect(controls.querySelector('[data-testid="bot-state-resume"]')).toBeNull();
  expect(controls.querySelector('[data-testid="bot-state-stop"]')).toBeNull();
  expect(controls.querySelector('[data-testid="bot-archive"]')).toBeNull();
  expect(controls.querySelector('[data-testid="bot-delete"]')).not.toBeNull();

  await act(async () => click(controls.querySelector('[data-testid="bot-restore"]')));
  expect(state.call).toHaveBeenCalledWith("bot_unarchive", { botId: "bot_scout" });
});

test("BotPage and BotInfoRows show Restore (bot_unarchive) instead of Resume on an archived Bot, and #controls-status shows inline errors", async () => {
  const archivedScout = { ...scout, state: "stopped", archivedAt: 1700000000000 };

  // /bot/<id> routes to BotControls and shows Restore
  state.pathname = "/plugins/studio/studio/bot/bot_scout";
  state.data = { bot_get: { bot: archivedScout, run: null }, bot_activity: empty };
  await show(<BotPanel />);
  expect(container.querySelector('[data-testid="bot-controls-page"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="bot-state-text"]')?.textContent).toBe("Archived");
  await act(async () => click(container.querySelector('[data-testid="bot-restore"]')));
  expect(state.call).toHaveBeenCalledWith("bot_unarchive", { botId: "bot_scout" });

  // BotInfoRows
  state.call.mockClear();
  state.data = { bot_thread_owner: { botId: "bot_scout" }, bot_get: { bot: archivedScout, run: null }, bot_attention: { attention: null } };
  await show(<BotInfoSection threadId="thr_scout" />);
  expect(container.querySelector('[data-testid="bot-info-status"]')?.textContent).toBe("Archived");
  const group = container.querySelector('[role="group"][aria-label="Scout controls"]')!;
  expect([...group.querySelectorAll("button")].map((each) => each.getAttribute("aria-label"))).toEqual(["Restore"]);
  await act(async () => click(group.querySelector("button")));
  expect(state.call).toHaveBeenCalledWith("bot_unarchive", { botId: "bot_scout" });

  // Inline error in #controls-status when Restore fails
  state.pathname = "/plugins/studio/studio/bot/bot_scout/controls";
  state.data = { bot_get: { bot: archivedScout, run: null }, bot_activity: empty };
  state.call.mockImplementation((async (method: string) => {
    if (method === "bot_unarchive") throw new Error("Restore failed");
    return {};
  }) as never);
  await show(<BotPanel />);
  await act(async () => click(container.querySelector('[data-testid="bot-restore"]')));
  expect(container.querySelector('#controls-status [role="alert"]')?.textContent).toBe("Restore failed");
  state.call.mockImplementation(async () => ({}));
});


test("Controls show Delete Bot on a secondary Bot, confirm before calling bot_remove, and navigate away", async () => {
  const { openAppPath } = await import("../../kit/app/index");
  (openAppPath as ReturnType<typeof vi.fn>).mockClear();
  state.pathname = "/plugins/studio/studio/bot/bot_scout/controls";
  state.data = { bot_get: { bot: scout, run: null }, bot_activity: empty };
  state.call.mockImplementation((async (method: string) =>
    method === "bot_remove" ? { deleted: true, botId: "bot_scout", archivedThreads: 2 } : {}) as never);
  await show(<BotPanel />);

  const trigger = container.querySelector('[data-testid="bot-delete"]') as HTMLButtonElement | null;
  expect(trigger).not.toBeNull();
  expect(trigger?.textContent).toContain("Delete Bot");

  // Clicking opens confirmation dialog; bot_remove is not called yet.
  act(() => trigger!.click());
  expect(state.call).not.toHaveBeenCalledWith("bot_remove", expect.anything());
  const dialog = container.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain("Delete Scout?");
  expect(dialog?.textContent).toContain("archives its conversations");

  // Confirming calls bot_remove and navigates away to BOT_PATH.
  await act(async () => click(container.querySelector('[data-testid="bot-delete-confirm"]')));
  expect(state.call).toHaveBeenCalledWith("bot_remove", { botId: "bot_scout" });
  expect(openAppPath).toHaveBeenCalledWith("/plugins/studio/studio/bot", { replace: true });
  state.call.mockImplementation(async () => ({}));
});

test("Delete Bot dialog renders errors inline and stays open when bot_remove fails", async () => {
  const { openAppPath } = await import("../../kit/app/index");
  (openAppPath as ReturnType<typeof vi.fn>).mockClear();
  state.pathname = "/plugins/studio/studio/bot/bot_scout/controls";
  state.data = { bot_get: { bot: scout, run: null }, bot_activity: empty };
  state.call.mockImplementation((async (method: string) => {
    if (method === "bot_remove") throw new Error("Server busy");
    return {};
  }) as never);
  await show(<BotPanel />);

  act(() => (container.querySelector('[data-testid="bot-delete"]') as HTMLButtonElement).click());
  await act(async () => click(container.querySelector('[data-testid="bot-delete-confirm"]')));

  const dialog = container.querySelector('[role="dialog"]');
  expect(dialog).not.toBeNull();
  expect(dialog?.querySelector('[role="alert"]')?.textContent).toBe("Server busy");
  expect(openAppPath).not.toHaveBeenCalledWith("/plugins/studio/studio/bot", { replace: true });
  state.call.mockImplementation(async () => ({}));
});