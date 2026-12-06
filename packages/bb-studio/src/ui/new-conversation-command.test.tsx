import { expect, it, vi } from "vitest";

const openFrom = vi.fn();
vi.mock("./studio-open", async (original) => ({ ...(await original<object>()), openFrom }));

const { startNewConversation } = await import("./tab-kind-tabs");
const { setConversationStarter, setCurrentBot } = await import("./conversations/state");
const { registerNewConversation } = await import("../kit/app/host-sdk");
const { newRequest, requestNew, resetNewPage } = await import("../ask/ui/new-page");

it("BB's Mod+N starts a new conversation with the Bot the sidebar shows", () => {
  setCurrentBot("bot_juniper");
  expect(startNewConversation()).toBe(true);
  expect(openFrom).toHaveBeenCalledWith(null, { href: "/plugins/studio/studio/new-conversation/bot_juniper" }, { target: "main" }, expect.anything());
});

it("Mod+N asks New for the default profile (Settings › Profiles), even after a request for another", () => {
  resetNewPage();
  requestNew("work");
  const before = newRequest().n;
  setCurrentBot("bot_juniper");
  expect(startNewConversation()).toBe(true);
  // A new request (so an open New page resets and refocuses), for no profile in particular: the default.
  expect(newRequest()).toEqual({ profileId: null, botId: null, n: before + 1 });
  // Through the sidebar's New too.
  setConversationStarter(() => true);
  expect(startNewConversation()).toBe(true);
  expect(newRequest()).toEqual({ profileId: null, botId: null, n: before + 2 });
  setConversationStarter(null);
});

it("hands Mod+N to the sidebar's + New while the sidebar is mounted", () => {
  const start = vi.fn(() => true);
  setConversationStarter(start);
  openFrom.mockClear();
  expect(startNewConversation()).toBe(true);
  expect(start).toHaveBeenCalledTimes(1);
  expect(openFrom).not.toHaveBeenCalled();
  setConversationStarter(null);
});

it("opens the Bot page itself when the sidebar has no Bot yet, so BB's bare page never opens", () => {
  setConversationStarter(() => false);
  openFrom.mockClear();
  setCurrentBot("bot_juniper");
  expect(startNewConversation()).toBe(true);
  expect(openFrom).toHaveBeenCalledWith(null, { href: "/plugins/studio/studio/new-conversation/bot_juniper" }, { target: "main" }, expect.anything());
  setConversationStarter(null);
});

it("registers the handler only on a BB that has the slot", () => {
  const registered: unknown[] = [];
  const run = () => true;
  expect(registerNewConversation({ experimental_newConversation: (registration: unknown) => { registered.push(registration); } }, { id: "bot", run })).toBe(true);
  expect(registered).toEqual([{ id: "bot", run }]);
  expect(registerNewConversation({}, { id: "bot", run })).toBe(false);
});
