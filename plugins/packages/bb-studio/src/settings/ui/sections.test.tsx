// @vitest-environment happy-dom
import { act, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginAppBuilder } from "@get-bb/plugin-sdk/app";
import { effectiveSettings, type StudioSettingValues } from "../schema";

const state = vi.hoisted(() => ({
  values: null as Record<string, unknown> | null,
  set: vi.fn(async (_patch: Record<string, unknown>) => {}),
  rpc: vi.fn(async (_method: string, _input: unknown): Promise<unknown> => null),
  open: vi.fn(),
  client: null as unknown,
}));
vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => (state.client ??= { call: (method: string, input: unknown) => state.rpc(method, input) }),
  useRealtime: () => {},
  experimental_Icon: () => null,
  experimental_ProviderModelPicker: () => <button type="button">Pick model</button>,
  experimental_useProviders: () => ({ providers: [], isLoading: false, refresh: () => {} }),
}));
vi.mock("./use-settings", () => ({
  useStudioSettings: () => ({ values: state.values, changed: [], timeZone: "America/New_York", defaultTimeZone: "America/New_York", isLoading: !state.values, error: null, set: state.set }),
  readStudioSettingsNow: () => state.values,
}));
vi.mock("../../ui/live", () => ({ useLive: () => ({ data: { bot: { id: "bot_cos", name: "Chief of Staff" } }, loading: false, error: null, refresh: () => {} }) }));
vi.mock("../../kit/app/nav", () => ({ openAppPath: state.open }));
vi.mock("../../talk/ui/model-settings", () => ({ ModelSettings: () => <div data-testid="talk-models" /> }));

import { registerSettingsApp } from "./sections";
import { requestVoiceSection } from "./voice-anchor";
import { BotAttention } from "../../ui/bot/BotAttention";

let root: Root;
let host: HTMLDivElement;
const sections = new Map<string, { title?: string; experimental_page?: string; component: ComponentType }>();
const order: string[] = [];
registerSettingsApp({ slots: { settingsSection: (section: { id: string; title?: string; experimental_page?: string; component: ComponentType }) => { sections.set(section.id, section); order.push(section.id); } } } as unknown as PluginAppBuilder);

const values = (patch: Partial<StudioSettingValues> = {}) => ({ ...effectiveSettings({}), ...patch });
const $ = (testId: string) => host.querySelector(`[data-testid="${testId}"]`);
const text = () => host.textContent ?? "";
async function render(id: string) {
  const Component = sections.get(id)!.component;
  await act(async () => { root.render(<Component />); });
}
async function click(element: Element | null | undefined) {
  await act(async () => { (element as HTMLElement).click(); });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  state.values = values();
  state.set.mockReset().mockResolvedValue(undefined);
  state.rpc.mockReset().mockImplementation(async (method: string) => {
    if (method === "voiceLive.state") return { ready: true, problem: null, cosName: "Dot", monthUsd: 4.1, capUsd: 20, model: "gpt-live-1", voice: "marin", backendModel: "gpt-5.6-luna" };
    if (method === "mobile.push.status") return { installed: true, ready: true, problem: null, devices: 2, lastDelivery: { at: Date.now() - 4 * 60_000, sent: 2 } };
    if (method === "mobile.push.test") return { ok: true, sent: 2, message: "Sent to 2 phones." };
    return null;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("Studio's settings sections", () => {
  it("registers Voice, Recordings, Threads, Images and Advanced in order, then Skill registry, Phone notifications, API keys and Agent context last", () => {
    expect(order).toEqual(["settings-voice", "settings-recordings", "settings-threads", "settings-images", "settings-advanced", "skills-registry", "mobile-push", "api-keys", "agent-context"]);
    expect(sections.get("api-keys")).toMatchObject({ title: "API keys" });
    expect(sections.get("agent-context")).toMatchObject({ title: "Agent context" });
    expect([...sections.values()].slice(0, 5).map((section) => section.title)).toEqual(["Voice", "Recordings", "Threads", "Images", "Advanced"]);
    // Stable BB draws experimental_page "mobile" sections only for the machine-access plugin, so it's on Studio's page.
    expect(sections.get("mobile-push")).toMatchObject({ title: "Phone notifications" });
    expect(sections.get("mobile-push")!.experimental_page).toBeUndefined();
  });

  it("Windows: only on a BB with plugin windows, after Threads: the launcher's shortcut", async () => {
    expect(order).not.toContain("settings-windows");
    const withWindows: string[] = [];
    registerSettingsApp({ slots: { settingsSection: (section: { id: string; component: ComponentType }) => { withWindows.push(section.id); sections.set(section.id, section); } } } as unknown as PluginAppBuilder, true);
    expect(withWindows.slice(2, 4)).toEqual(["settings-threads", "settings-windows"]);
    expect(values().launcherHotkey).toBe("Alt+Space");
    expect(values()).not.toHaveProperty("hudHotkey");
    expect(values()).not.toHaveProperty("hudEnabled");
    await render("settings-windows");
    expect($("setting-launcherHotkey")).not.toBeNull();
    expect($("setting-launcher-show")).not.toBeNull();
    expect($("setting-launcherHotkey-status")).toBeNull();
    expect($("setting-hudEnabled")).toBeNull();
    expect($("setting-hudHotkey")).toBeNull();
    expect($("setting-hud-show")).toBeNull();
  });

  it("Windows: says whether the system accepted the launcher's shortcut, and offers others in one click when it didn't", async () => {
    registerSettingsApp({ slots: { settingsSection: (section: { id: string; component: ComponentType }) => { sections.set(section.id, section); } } } as unknown as PluginAppBuilder, true);
    const windows = await import("../../kit/app/windows");
    const native = vi.spyOn(windows, "useHostWindows").mockReturnValue({ ...windows.NO_HOST_WINDOWS, native: true });
    const { noteWindowHotkey } = await import("../../windows/hotkey");
    try {
      await render("settings-windows");
      await act(async () => { noteWindowHotkey("launcher", { wanted: "Alt+Space", inUse: "Alt+Space", status: "ok" }); });
      expect($("setting-launcherHotkey-status")?.textContent).toBe("The system accepted Option+Space.");
      expect($("setting-launcherHotkey-note")).toBeNull();
      // Another app holds it: the alternate is in use, and three others are a click away.
      await act(async () => { noteWindowHotkey("launcher", { wanted: "Alt+Space", inUse: "Control+Alt+Space", status: "alternate" }); });
      expect($("setting-launcherHotkey-note")?.textContent).toBe("Option+Space is taken by another app. Using Control+Option+Space.");
      expect([...$("setting-launcherHotkey-status")!.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["⌃⌥Space", "⌥⇧Space", "⌘⇧Space"]);
      await click($("setting-launcherHotkey-use-Alt+Shift+Space"));
      expect(state.set).toHaveBeenCalledWith({ launcherHotkey: "Alt+Shift+Space" });
      // The alternate taken too: it says so, and still offers the others.
      await act(async () => { noteWindowHotkey("launcher", { wanted: "Alt+Space", inUse: "", status: "taken" }); });
      expect($("setting-launcherHotkey-note")?.textContent).toBe("Option+Space is taken by another app. Pick another shortcut.");
      expect($("setting-launcher-show")?.textContent).toContain("It has no shortcut");
    } finally {
      await act(async () => { noteWindowHotkey("launcher", null); });
      native.mockRestore();
    }
  });

  it("Voice: dictation settings; switches save", async () => {
    await render("settings-voice");
    for (const key of ["holdToTalkKey", "replaceBuiltInDictation"]) expect($(`setting-${key}`)).not.toBeNull();
    await click($("setting-replaceBuiltInDictation")!.querySelector('[role="switch"]'));
    expect(state.set).toHaveBeenCalledWith({ replaceBuiltInDictation: false });
  });

  it("Voice: “Voice settings…” scrolls the section into view, once", async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    vi.useFakeTimers();
    requestVoiceSection();
    await render("settings-voice");
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(scroll).toHaveBeenCalledTimes(4);
    act(() => root.unmount());
    root = createRoot(host);
    await render("settings-voice");
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(scroll).toHaveBeenCalledTimes(4);
  });

  it("Recordings: no call settings", async () => {
    await render("settings-recordings");
    expect($("setting-autoTitle")).not.toBeNull();
    expect($("setting-callTranscription")).toBeNull();
    expect(host.textContent).not.toMatch(/call|WhisperKit|Home server/i);
  });

  it("Threads: no to-do reminders switch", async () => {
    await render("settings-threads");
    for (const key of ["autoResumeThreads", "snapshotsPerPage"]) expect($(`setting-${key}`)).not.toBeNull();
    expect($("setting-loopsEnabled")).toBeNull();
  });

  it("API keys: says which are set, saves a typed key, removes one, and never shows a key", async () => {
    let keys = [
      { key: "openaiApiKey", label: "OpenAI API key", description: "Hands-free voice.", set: true },
      { key: "geminiApiKey", label: "Gemini API key", description: "Google image generation.", set: false },
    ];
    state.rpc.mockImplementation(async (method: string, input: unknown) => {
      if (method === "settings.keys.set") {
        const values = (input as { values: Record<string, string | null> }).values;
        keys = keys.map((entry) => Object.hasOwn(values, entry.key) ? { ...entry, set: !!values[entry.key] } : entry);
      }
      return { keys };
    });
    await render("api-keys");
    const openai = $("api-key-openaiApiKey")!.querySelector("input")!;
    const gemini = $("api-key-geminiApiKey")!.querySelector("input")!;
    expect(openai.type).toBe("password");
    expect(openai.placeholder).toBe("Set");
    expect(gemini.placeholder).toBe("Not set");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(gemini, " gm-key ");
      gemini.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { gemini.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
    expect(state.rpc).toHaveBeenCalledWith("settings.keys.set", { values: { geminiApiKey: " gm-key " } });
    expect(gemini.value).toBe("");
    expect(gemini.placeholder).toBe("Set");
    await click($("api-key-openaiApiKey")!.querySelector("button"));
    expect(state.rpc).toHaveBeenCalledWith("settings.keys.set", { values: { openaiApiKey: null } });
    expect(openai.placeholder).toBe("Not set");
    expect(text()).not.toContain("gm-key");
  });

  it("Advanced: Local AI gateway fields are shown", async () => {
    await render("settings-advanced");
    for (const key of ["localAiEndpoint", "localAiTextModel", "localAiTranscribeModel"]) expect($(`setting-${key}`)).not.toBeNull();
  });

  it("Phone notifications: push status and a test push", async () => {
    await render("mobile-push");
    await act(async () => {});
    expect($("mobile-push-status")!.textContent).toContain("Sending to 2 phones");
    expect($("mobile-push-status")!.textContent).toContain("Last push 4m ago, to 2 phones.");
    await click([...host.querySelectorAll("button")].find((button) => button.textContent === "Send a test push"));
    expect(state.rpc).toHaveBeenCalledWith("mobile.push.test", null);
    expect(text()).toContain("Sent to 2 phones.");
    expect($("mobile-desk-hold")).toBeNull();
  });

  it("Phone notifications: the hold-while-at-my-Mac switch, on a Mobile plugin that has it", async () => {
    const base = { installed: true, ready: true, problem: null, devices: 1, lastDelivery: null };
    state.rpc.mockImplementation(async (method: string, input: unknown) => {
      if (method === "mobile.push.status") return { ...base, deskHold: { enabled: true, atDesk: true, held: 2 } };
      if (method === "mobile.desk.hold") return { enabled: (input as { enabled: boolean }).enabled, atDesk: true, held: 0 };
      return null;
    });
    await render("mobile-push");
    await act(async () => {});
    const row = $("mobile-desk-hold")!;
    expect(row.textContent).toContain("Hold phone notifications while I'm at my Mac");
    expect(row.textContent).toContain("At your Mac · 2 waiting");
    const toggle = row.querySelector('[role="switch"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await click(toggle);
    expect(state.rpc).toHaveBeenCalledWith("mobile.desk.hold", { enabled: false });
    expect($("mobile-desk-hold")!.textContent).toContain("Off");
    expect($("mobile-desk-hold")!.querySelector('[role="switch"]')!.getAttribute("aria-checked")).toBe("false");
  });
});

describe("Bot ▸ Controls ▸ Attention", () => {
  it("is the time zone alone, this computer's by default", async () => {
    state.values = values({});
    await act(async () => { root.render(<BotAttention botName="Chief of Staff" />); });
    expect(host.querySelector('[role="switch"]')).toBeNull();
    expect($("attention-budget")).toBeNull();
    expect($("attention-quiet")).toBeNull();
    expect($("attention-zone")!.textContent).toContain("This computer · America/New York");
    expect($("attention-zone")!.textContent).not.toContain("STUDIO_LOOP_TIME_ZONE");
  });
});
