// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

vi.mock("../../pages/ui/talk", () => ({
  TALK_FIELD_ATTR: "data-talk-field", TALK_FIELD_LABEL_ATTR: "data-talk-label", TALK_INSERT_EVENT: "talk-insert",
  toggleTalk: () => {}, useTalk: () => ({ mode: "unavailable", phase: null }),
}));
vi.mock("../../kit/ui/index", () => ({ Icon: () => null }));
vi.mock("@get-bb/plugin-sdk/app", () => ({
  experimental_Icon: () => null,
  useRpc: () => vi.fn(),
  experimental_useProviders: () => ({ status: "ready", providers: [{ id: "claude", displayName: "Claude" }, { id: "dot", displayName: "ChatGPT Dot" }] }),
  experimental_ProviderModelPicker: ({ value, disabled, onChange }: { value: { providerId: string; model: string; reasoningLevel: string; serviceTier?: string }; disabled?: boolean; onChange(next: unknown): void }) =>
    React.createElement("span", { "data-picker": `${value.providerId}/${value.model}`, "data-tier": value.serviceTier ?? "", "data-disabled": String(!!disabled) },
      React.createElement("button", { type: "button", disabled, onClick: () => onChange({ providerId: value.providerId, model: value.model, reasoningLevel: value.reasoningLevel, serviceTier: "default" }) }, "sync tier"),
      React.createElement("button", { type: "button", disabled, onClick: () => onChange({ providerId: "dot", model: "chatgpt-dot", reasoningLevel: "medium" }) }, "pick dot")),
}));

const { IDEAS, Welcome } = await import("./Onboarding");
const look = { shape: "blob", color: "#5b8def", emoji: "🤖" };

let root: Root, container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });
const button = (label: string) => [...container.querySelectorAll("button")].find((each) => each.textContent === label)!;
const field = () => container.querySelector("textarea")!;
const type = (text: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), text);
  field().dispatchEvent(new Event("input", { bubbles: true }));
});

test("one question; an idea fills it, and Create sends what's written, trimmed", async () => {
  const onCreate = vi.fn(async () => true);
  act(() => root.render(<Welcome first look={look} busy={false} error={null} onCreate={onCreate} />));
  expect(container.querySelector('[data-testid="page-bar-title"]')?.textContent).toBe("New Bot");
  expect(container.querySelector('[data-testid="bot-welcome"] h1:not([data-testid])')?.textContent).toBe("Meet your Bot");
  expect(container.querySelector('label[for="bot-welcome-goal"]')?.textContent).toBe("What should your Bot help with?");
  expect(container.querySelector<HTMLElement>('[data-testid="bot-welcome-presence"]')?.dataset).toMatchObject({ form: "tesseract", state: "idle" });
  act(() => button(IDEAS[1]!.label).click());
  expect(field().value).toBe(IDEAS[1]!.text);
  expect(button(IDEAS[1]!.label).getAttribute("aria-pressed")).toBe("true");
  type("  Watch my PRs  ");
  await act(async () => button("Create Bot").click());
  expect(onCreate).toHaveBeenCalledWith("Watch my PRs");
});

test("Enter creates (empty is fine: the Bot asks); Shift+Enter doesn't; busy shows Creating… and blocks it", async () => {
  const onCreate = vi.fn(async () => true);
  act(() => root.render(<Welcome first={false} look={look} busy={false} error="Nope" onCreate={onCreate} />));
  expect(container.querySelector('[data-testid="bot-welcome"] h1:not([data-testid])')?.textContent).toBe("Make another Bot");
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Nope");
  await act(async () => field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true })));
  expect(onCreate).not.toHaveBeenCalled();
  await act(async () => field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(onCreate).toHaveBeenCalledWith("");
  act(() => root.render(<Welcome first look={look} busy error={null} onCreate={onCreate} />));
  expect(button("Creating…").disabled).toBe(true);
  expect(field().disabled).toBe(true);
});

test("has the title row of the other Studio pages, New Bot, above its heading", async () => {
  await act(async () => { root.render(<Welcome first={false} look={look} busy={false} error={null} onCreate={async () => true} />); });
  expect(container.querySelector('[data-testid="page-bar"]')?.textContent).toBe("New Bot");
  expect([...container.querySelectorAll("h1")].map((h1) => h1.textContent)).toEqual(["New Bot", "Make another Bot"]);
});

test("suggests what Studio does, not thread triage", () => {
  act(() => root.render(<Welcome first look={look} busy={false} error={null} onCreate={async () => true} />));
  const labels = [...container.querySelectorAll("button[aria-pressed]")].map((each) => each.textContent);
  expect(labels).toEqual(["Watch my projects", "Morning brief", "Plan my week", "Track my tasks"]);
  expect(IDEAS.map((idea) => `${idea.label} ${idea.text}`).join(" ")).not.toMatch(/\b(triage|threads?)\b/i);
});

test("model picker defaults to defaultModel and passes picked provider/model to onCreate", async () => {
  const onCreate = vi.fn(async () => true);
  act(() => root.render(<Welcome first={false} look={look} defaultModel={{ providerId: "claude", model: "claude-sonnet", reasoningLevel: "medium" }} busy={false} error={null} onCreate={onCreate} />));
  expect(container.querySelector('[data-picker="claude/claude-sonnet"]')).not.toBeNull();
  act(() => button("pick dot").click());
  expect(container.querySelector('[data-picker="dot/chatgpt-dot"]')).not.toBeNull();
  type("Help with my inbox");
  await act(async () => button("Create Bot").click());
  expect(onCreate).toHaveBeenCalledWith("Help with my inbox", { providerId: "dot", model: "chatgpt-dot", reasoningLevel: "medium" });
});

test("model picker preserves serviceTier sync without blocking provider switch", async () => {
  const onCreate = vi.fn(async () => true);
  act(() => root.render(<Welcome first={false} look={look} defaultModel={{ providerId: "claude", model: "claude-sonnet", reasoningLevel: "high" }} busy={false} error={null} onCreate={onCreate} />));
  act(() => button("sync tier").click());
  expect(container.querySelector('[data-picker="claude/claude-sonnet"]')?.getAttribute("data-tier")).toBe("default");
  act(() => button("pick dot").click());
  expect(container.querySelector('[data-picker="dot/chatgpt-dot"]')?.getAttribute("data-tier")).toBe("");
  await act(async () => button("Create Bot").click());
  expect(onCreate).toHaveBeenCalledWith("", { providerId: "dot", model: "chatgpt-dot", reasoningLevel: "medium" });
});
