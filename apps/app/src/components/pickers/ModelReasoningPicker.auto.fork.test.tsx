// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import type { ReasoningLevel } from "@bb/domain";
import type { NewThreadRequest } from "@get-bb/plugin-sdk";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { ModelReasoningPicker } from "./ModelReasoningPicker";
import {
  AUTO_PROVIDER_ID,
  setStudioRouterAvailableForTest,
  type AutoModelPickerConfig,
} from "./autoModelOption.fork";
import {
  applyAutoRouterToRequest,
  autoRouterReadyCheck,
  useNewThreadAutoRouter,
} from "@/components/promptbox/autoRouter.fork";
import type { PickerOption } from "@bb/shared-ui/option-picker";
import type { ProviderPickerOption } from "./model-brand-prefix";

const indexedHandlers = new Map<
  string,
  (index: number, ctx: { target: EventTarget | null }) => boolean
>();

vi.mock("@/lib/sdk", () => ({
  sdk: {
    system: {
      executionOptions: vi.fn(() => new Promise<never>(() => undefined)),
      providerStates: vi.fn(async () => ({
        providers: [
          { providerId: "codex", displayName: "Codex", status: "ready" },
          {
            providerId: "claude-code",
            displayName: "Claude Code",
            status: "ready",
          },
        ],
      })),
    },
  },
}));

vi.mock("@/components/commands/AppCommandProvider", () => ({
  useAppCommandContext: () => undefined,
  useAppCommandHandler: () => undefined,
  useIndexedAppCommandHandlers: (
    commands: readonly string[],
    handler: (index: number, ctx: { target: EventTarget | null }) => boolean,
  ) => {
    for (const command of commands) {
      indexedHandlers.set(command, handler);
    }
  },
  useAppCommandShortcut: () => null,
  useIsAppCommandModifierHeld: () => false,
}));

const providerOptions: readonly ProviderPickerOption[] = [
  { value: "codex", label: "Codex", brandPrefix: "GPT-" },
  { value: "claude-code", label: "Claude Code", brandPrefix: "Claude " },
];

const reasoningOptions: readonly PickerOption<ReasoningLevel>[] = [
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
];

beforeAll(() => {
  if (!window.matchMedia) {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  }
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
});

afterEach(() => {
  cleanup();
  indexedHandlers.clear();
  setStudioRouterAvailableForTest(null);
});

function renderPicker(args: {
  autoModel?: AutoModelPickerConfig;
  modelIsLoading?: boolean;
}) {
  const onSelectedProviderChange = vi.fn();
  const onModelChange = vi.fn();
  const onReasoningChange = vi.fn();
  const { wrapper } = createQueryClientTestHarness();

  const view = render(
    <ModelReasoningPicker
      autoModel={args.autoModel}
      providerOptions={providerOptions}
      selectedProviderId="codex"
      onSelectedProviderChange={onSelectedProviderChange}
      hasMultipleProviders
      modelValue="gpt-5.4"
      modelOptions={[
        { value: "gpt-5.4", label: "GPT-5.4" },
        { value: "gpt-5.3", label: "GPT-5.3" },
      ]}
      modelIsLoading={args.modelIsLoading}
      onModelChange={onModelChange}
      reasoningValue="medium"
      reasoningOptions={reasoningOptions}
      reasoningIsLoading={false}
      onReasoningChange={onReasoningChange}
      serviceTierValue={undefined}
      serviceTierOptions={[]}
      onServiceTierChange={vi.fn()}
    />,
    { wrapper },
  );

  return {
    ...view,
    onSelectedProviderChange,
    onModelChange,
    onReasoningChange,
  };
}

describe("ModelReasoningPicker Auto option", () => {
  it("shows Auto in the trigger pill when Auto is selected, without reasoning or loading skeleton", () => {
    renderPicker({
      autoModel: {
        available: true,
        selected: true,
        onSelect: vi.fn(),
        onClear: vi.fn(),
      },
      modelIsLoading: true,
    });

    const trigger = screen.getByRole("button", {
      name: /Provider, model and reasoning/i,
    });
    expect(trigger.textContent).toContain("Auto");
    expect(trigger.textContent).not.toContain("Medium");
    expect(trigger.textContent).not.toContain("5.4");
  });

  it("renders Auto at the top of the popover and lets the user select Auto or switch to a concrete model", async () => {
    const onSelect = vi.fn();
    const onClear = vi.fn();
    const { onModelChange } = renderPicker({
      autoModel: {
        available: true,
        selected: false,
        onSelect,
        onClear,
      },
    });

    const trigger = screen.getByRole("button", {
      name: /Provider, model and reasoning/i,
    });
    expect(trigger.textContent).toContain("5.4");

    fireEvent.click(trigger);
    const autoButton = screen.getByTestId("model-picker-auto-option");
    expect(autoButton.textContent).toContain("Auto");
    expect(autoButton.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(autoButton);
    expect(onSelect).toHaveBeenCalledTimes(1);

    fireEvent.click(trigger);
    fireEvent.click(await screen.findByText("5.3"));
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(onModelChange).toHaveBeenCalledWith("gpt-5.3");
  });

  it("clears Auto when cycling model or reasoning via keyboard shortcuts", () => {
    const onClear = vi.fn();
    const { onModelChange, onReasoningChange } = renderPicker({
      autoModel: {
        available: true,
        selected: true,
        onSelect: vi.fn(),
        onClear,
      },
    });

    const trigger = screen.getByRole("button", {
      name: /Provider, model and reasoning/i,
    });
    fireEvent.click(trigger);
    const cycleModel = indexedHandlers.get("modelPicker.cycleModel");
    const cycleReasoning = indexedHandlers.get("modelPicker.cycleReasoning");
    expect(cycleModel).toBeDefined();
    expect(cycleReasoning).toBeDefined();

    act(() => {
      cycleModel?.(0, { target: trigger });
    });
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(onModelChange).toHaveBeenCalledWith("gpt-5.3");

    act(() => {
      cycleReasoning?.(0, { target: trigger });
    });
    expect(onClear).toHaveBeenCalledTimes(2);
    expect(onReasoningChange).toHaveBeenCalledWith("high");
  });

  it("hides the Auto option when Studio router is unavailable", () => {
    renderPicker({
      autoModel: {
        available: false,
        selected: false,
        onSelect: vi.fn(),
        onClear: vi.fn(),
      },
    });

    const trigger = screen.getByRole("button", {
      name: /Provider, model and reasoning/i,
    });
    fireEvent.click(trigger);
    expect(screen.queryByTestId("model-picker-auto-option")).toBeNull();
  });
});

describe("useNewThreadAutoRouter and request shaping", () => {
  it("defaults to Auto when enabled, Studio router is available, and no explicit seed is present", () => {
    setStudioRouterAvailableForTest(true);
    const { wrapper } = createQueryClientTestHarness();

    const { result } = renderHook(
      () =>
        useNewThreadAutoRouter({
          enabled: true,
          resetKey: "proj_1\0",
          seedProviderId: undefined,
          seedModel: undefined,
        }),
      { wrapper },
    );

    expect(result.current.auto.available).toBe(true);
    expect(result.current.isAutoSelected).toBe(true);
    expect(result.current.isAutoActive()).toBe(true);

    act(() => {
      result.current.auto.onClear();
    });
    expect(result.current.isAutoSelected).toBe(false);

    act(() => {
      result.current.auto.onSelect();
    });
    expect(result.current.isAutoSelected).toBe(true);
  });

  it("disables Auto for plugin-hosted composers, locked providers, explicit seeds, or when Studio is unavailable", () => {
    setStudioRouterAvailableForTest(true);
    const { wrapper } = createQueryClientTestHarness();

    const pluginHosted = renderHook(
      () =>
        useNewThreadAutoRouter({
          enabled: false,
          resetKey: "proj_1\0",
          seedProviderId: undefined,
          seedModel: undefined,
        }),
      { wrapper },
    );
    expect(pluginHosted.result.current.auto.available).toBe(false);
    expect(pluginHosted.result.current.isAutoSelected).toBe(false);
    expect(pluginHosted.result.current.isAutoActive()).toBe(false);

    const locked = renderHook(
      () =>
        useNewThreadAutoRouter({
          enabled: true,
          resetKey: "proj_1\0",
          seedProviderId: undefined,
          seedModel: undefined,
        }),
      { wrapper },
    );
    expect(locked.result.current.isAutoActive(true)).toBe(false);
    expect(locked.result.current.isAutoActive(false)).toBe(true);

    const seeded = renderHook(
      () =>
        useNewThreadAutoRouter({
          enabled: true,
          resetKey: "proj_1\0codex",
          seedProviderId: "codex",
          seedModel: "gpt-5.4",
        }),
      { wrapper },
    );
    expect(seeded.result.current.auto.available).toBe(true);
    expect(seeded.result.current.isAutoSelected).toBe(false);

    setStudioRouterAvailableForTest(false);
    const unavailable = renderHook(
      () =>
        useNewThreadAutoRouter({
          enabled: true,
          resetKey: "proj_1\0",
          seedProviderId: undefined,
          seedModel: undefined,
        }),
      { wrapper },
    );
    expect(unavailable.result.current.auto.available).toBe(false);
    expect(unavailable.result.current.isAutoSelected).toBe(false);
  });

  it("shapes NewThreadRequest with providerId: auto and marks untouched permissionMode explicit", () => {
    const baseRequest: NewThreadRequest = {
      projectId: "proj_1",
      providerId: "codex",
      model: "gpt-5.4",
      reasoningLevel: "medium",
      permissionMode: "accept-edits",
      executionInputSources: {},
      environment: { type: "project-default" },
      input: [{ type: "text", text: "Hello", mentions: [] }],
    };

    const autoReq = applyAutoRouterToRequest(baseRequest, true);
    expect(autoReq.providerId).toBe(AUTO_PROVIDER_ID);
    expect("model" in autoReq).toBe(false);
    expect("reasoningLevel" in autoReq).toBe(false);
    expect(autoReq.permissionMode).toBe("accept-edits");
    expect(autoReq.executionInputSources).toEqual({
      providerId: "explicit",
      permissionMode: "explicit",
    });

    const explicitReq = applyAutoRouterToRequest(baseRequest, false);
    expect(explicitReq).toBe(baseRequest);

    expect(autoRouterReadyCheck(true, "", "")).toBe(true);
    expect(autoRouterReadyCheck(false, "", "")).toBe(false);
    expect(autoRouterReadyCheck(false, "codex", "gpt-5.4")).toBe(true);
  });
});
