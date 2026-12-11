// @vitest-environment happy-dom
// Settings › Profiles (design 7d): a card per profile, edits saved whole.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultProfiles, type ProfileSettings } from "../profiles";

const state = vi.hoisted(() => ({
  value: null as ProfileSettings | null,
  notice: null as string | null,
  save: vi.fn(async (next: ProfileSettings) => next),
}));
vi.mock("./use-profiles", () => ({ useProfiles: () => ({ value: state.value, error: null, notice: state.notice, save: state.save }) }));
vi.mock("../../ui/live", () => ({
  useLive: () => ({ data: { models: [{ providerId: "codex", model: "gpt-6.2-sol", label: "GPT-6.2-Sol" }, { providerId: "antigravity", model: "claude-opus-5-5", label: "Opus 5.5" }], bots: [{ id: "bot_1", name: "Chief" }] }, error: null, loading: false, refresh: () => {} }),
}));
// A native select stands in for the kit's: the trigger's label rides on a hidden option.
vi.mock("../../kit/ui/index", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  Button: ({ children, ...props }: { children: ReactNode }) => <button type="button" {...props}>{children}</button>,
  Select: ({ value, onValueChange, disabled, children }: { value: string; onValueChange(next: string): void; disabled?: boolean; children: ReactNode }) => (
    <select value={value} disabled={disabled} onChange={(event) => onValueChange(event.target.value)}>{children}</select>
  ),
  SelectTrigger: (props: { "aria-label": string }) => <option value="__trigger" data-label={props["aria-label"]} hidden />,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: ReactNode }) => <option value={value}>{children}</option>,
}));

import { modelChoices, modelFromKey, modelKey, ProfilesSection } from "./ProfilesSection";

let root: Root;
let host: HTMLDivElement;
const select = (label: string) => host.querySelector<HTMLOptionElement>(label.startsWith("…") ? `option[data-label$="${label.slice(1)}"]` : `option[data-label="${label}"]`)!.parentElement as HTMLSelectElement;
const pick = async (label: string, value: string) => {
  const element = select(label);
  await act(async () => { element.value = value; element.dispatchEvent(new Event("change", { bubbles: true })); });
};
const saved = () => state.save.mock.calls.at(-1)![0];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  state.value = defaultProfiles();
  state.notice = null;
  state.save.mockClear();
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("draws Instant and Work, marks the default for New, and shows a tier's default and no hand-off as choices, not blanks", async () => {
  await act(async () => { root.render(<ProfilesSection />); });
  expect([...host.querySelectorAll('[data-testid="profile-card"]')].map((card) => card.getAttribute("data-profile-id"))).toEqual(["instant", "work"]);
  expect(host.querySelector('[data-profile-id="instant"] [data-testid="profile-default"]')?.textContent).toBe("Default for New");
  // An empty value is a real item (Radix can't hold ""): the tier's default and Work's "no hand-off".
  expect(select("Instant: quick facts model").value).toBe("__none");
  expect(select("Instant: quick facts model").selectedOptions[0]?.textContent).toBe("Default (Router)");
  expect(select("Work: hand off to").value).toBe("__none");
  // Instant reads: no persona or workspace to pick; Work hands off nowhere.
  expect(select("Instant: Bot persona").disabled).toBe(true);
  expect(select("Instant: workspace").disabled).toBe(true);
  expect(select("Work: hand off to").disabled).toBe(true);
});

it("says when the saved profiles couldn't be read and these are the defaults", async () => {
  await act(async () => { root.render(<ProfilesSection />); });
  expect(host.querySelector('[data-testid="profiles-notice"]')).toBeNull();
  state.notice = "The saved profiles couldn't be read (Every profile needs a name.). These are the defaults until you save; the saved ones are kept as a copy.";
  await act(async () => { root.render(<ProfilesSection />); });
  expect(host.querySelector('[data-testid="profiles-notice"]')?.textContent).toBe(state.notice);
});

it("saves an edit as the whole set, and a tier's default as an empty value", async () => {
  await act(async () => { root.render(<ProfilesSection />); });
  await pick("Instant: quick facts model", "codex/gpt-6.2-sol");
  expect(saved().profiles[0]!.model).toEqual({ kind: "auto", fast: "codex/gpt-6.2-sol", strong: "" });
  state.value = saved();
  await act(async () => { root.render(<ProfilesSection />); });
  await pick("Instant: quick facts model", "__none");
  expect(saved().profiles[0]!.model).toEqual({ kind: "auto", fast: "", strong: "" });
  // "⌘N opens New with" (Ctrl+N off a Mac): BB's New conversation shortcut.
  await pick("…N opens New with", "work");
  expect(saved().newDefault).toBe("work");
});

it("turning changes off makes a profile read-only: Codex, no Bot, no workspace, not in the sidebar", async () => {
  await act(async () => { root.render(<ProfilesSection />); });
  await pick("Work: can change things", "off");
  expect(saved().profiles[1]).toMatchObject({ changes: "off", model: { kind: "auto" }, bot: "none", workspace: "none", inSidebar: false });
  // And back: the Bot's model, the user's Bot, in the sidebar.
  state.value = saved();
  await act(async () => { root.render(<ProfilesSection />); });
  await pick("Work: can change things", "auto");
  expect(saved().profiles[1]).toMatchObject({ changes: "auto", model: { kind: "bot" }, bot: "primary", inSidebar: true });
});

it("adds a profile that can change things, and deletes one, moving the default", async () => {
  await act(async () => { root.render(<ProfilesSection />); });
  await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="profile-new"]')!.click(); });
  expect(saved().profiles.at(-1)).toMatchObject({ id: "profile-1", name: "New profile", changes: "default", bot: "primary" });
  await act(async () => { host.querySelector<HTMLButtonElement>('[data-profile-id="instant"] [data-testid="profile-delete"]')!.click(); });
  expect(saved()).toMatchObject({ newDefault: "work", profiles: [{ id: "work" }] });
});

it("names models for the select: Auto and all providers when Instant, the Bot's model otherwise", () => {
  const catalog = { models: [{ providerId: "codex", model: "gpt-6.2-sol", label: "Sol" }, { providerId: "antigravity", model: "opus", label: "Opus" }], bots: [] };
  expect(modelChoices({ changes: "off" }, catalog).map((each) => each.value)).toEqual(["auto", "fixed:codex/gpt-6.2-sol", "fixed:antigravity/opus"]);
  expect(modelChoices({ changes: "auto" }, catalog).map((each) => each.value)).toEqual(["bot", "fixed:codex/gpt-6.2-sol", "fixed:antigravity/opus"]);
  expect(modelKey({ kind: "fixed", providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: null })).toBe("fixed:codex/gpt-6.2-sol");
  expect(modelFromKey("fixed:antigravity/vendor/opus", { kind: "bot" })).toEqual({ kind: "fixed", providerId: "antigravity", model: "vendor/opus", reasoningLevel: null });
  expect(modelFromKey("auto", { kind: "auto", fast: "a", strong: "b" })).toEqual({ kind: "auto", fast: "a", strong: "b" });
});
