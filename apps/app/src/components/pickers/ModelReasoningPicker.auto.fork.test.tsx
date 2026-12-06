// @vitest-environment jsdom

import { useLayoutEffect, useRef, type ReactNode } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { registerActiveComposerCandidate } from "@/lib/active-composer";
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
  useThreadAutoRouter,
} from "@/components/promptbox/autoRouter.fork";
import type { PickerOption } from "@bb/shared-ui/option-picker";
import type { ProviderPickerOption } from "./model-brand-prefix";

const indexedHandlers = new Map<
  string,
  (index: number, ctx: { target: EventTarget | null }) => boolean
>();

const callPluginRpcMock = vi.fn<
  (
    fetchImpl: unknown,
    pluginId: string,
    method: string,
    input?: unknown,
  ) => Promise<unknown>
>();

vi.mock("@/lib/plugin-sdk-hooks", () => ({
  callPluginRpc: (
    fetchImpl: unknown,
    pluginId: string,
    method: string,
    input?: unknown,
  ) => callPluginRpcMock(fetchImpl, pluginId, method, input),
}));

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
  callPluginRpcMock.mockReset();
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

function ComposerShell({ children }: { children: ReactNode }) {
  const shellRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(
    () =>
      registerActiveComposerCandidate({
        shell: () => shellRef.current,
        surface: null,
        host: null,
        handle: () => null,
      }),
    [],
  );
  return (
    <div ref={shellRef} data-app-composer="">
      {children}
    </div>
  );
}

function RunningThreadPickerHarness({
  threadId,
  lockedProvider = false,
  onModelChange = vi.fn(),
  onSelectedProviderChange = vi.fn(),
  withHandoff = false,
}: {
  threadId: string | undefined;
  lockedProvider?: boolean;
  onModelChange?: (model: string) => void;
  onSelectedProviderChange?: (providerId: string) => void;
  withHandoff?: boolean;
}) {
  const { auto } = useThreadAutoRouter({ threadId, lockedProvider });
  return (
    <ModelReasoningPicker
      autoModel={auto}
      providerOptions={providerOptions}
      selectedProviderId="codex"
      onSelectedProviderChange={onSelectedProviderChange}
      hasMultipleProviders
      modelValue="gpt-5.4"
      modelOptions={[
        { value: "gpt-5.4", label: "GPT-5.4" },
        { value: "gpt-5.3", label: "GPT-5.3" },
      ]}
      modelIsLoading={false}
      onModelChange={onModelChange}
      reasoningValue="medium"
      reasoningOptions={reasoningOptions}
      reasoningIsLoading={false}
      onReasoningChange={vi.fn()}
      serviceTierValue={undefined}
      serviceTierOptions={[]}
      onServiceTierChange={vi.fn()}
      handoff={
        withHandoff
          ? {
              sourceProviderId: "codex",
              active: false,
              onStart: vi.fn(),
              onExit: vi.fn(),
              onSelect: vi.fn(),
            }
          : undefined
      }
    />
  );
}

describe("running thread Auto badge and picker toggle", () => {
  it("shows Auto · <Model> when the running thread has pinned: false", async () => {
    setStudioRouterAvailableForTest(true);
    callPluginRpcMock.mockResolvedValueOnce({
      threadId: "thr_auto_1",
      role: "primary",
      pinned: false,
      lastQuotaMigrationAt: null,
      refusalTurnKey: null,
      refusalRotations: 0,
      updatedAt: 1_700_000_000_000,
    });
    const { wrapper } = createQueryClientTestHarness();

    render(<RunningThreadPickerHarness threadId="thr_auto_1" />, { wrapper });

    const trigger = screen.getByRole("button", {
      name: /Provider, model and reasoning/i,
    });
    await waitFor(() => {
      expect(screen.getByTestId("model-picker-auto-prefix")).toBeDefined();
    });
    expect(trigger.textContent).toContain("Auto · ");
    expect(trigger.textContent).toContain("5.4");
    expect(trigger.textContent).toContain("Medium");
    expect(callPluginRpcMock).toHaveBeenCalledWith(
      fetch,
      "studio",
      "router.getThreadState",
      { threadId: "thr_auto_1" },
    );
  });

  it("shows plain <Model> when pinned: true, untracked, RPC errors, or Studio is absent", async () => {
    setStudioRouterAvailableForTest(true);
    callPluginRpcMock.mockResolvedValueOnce({
      threadId: "thr_pinned_1",
      role: "primary",
      pinned: true,
      lastQuotaMigrationAt: null,
      refusalTurnKey: null,
      refusalRotations: 0,
      updatedAt: 0,
    });
    const pinnedHarness = createQueryClientTestHarness();
    render(<RunningThreadPickerHarness threadId="thr_pinned_1" />, {
      wrapper: pinnedHarness.wrapper,
    });
    await waitFor(() => {
      expect(callPluginRpcMock).toHaveBeenCalledWith(
        fetch,
        "studio",
        "router.getThreadState",
        { threadId: "thr_pinned_1" },
      );
    });
    const pinnedTrigger = screen.getByRole("button", {
      name: /Provider, model and reasoning/i,
    });
    expect(screen.queryByTestId("model-picker-auto-prefix")).toBeNull();
    expect(pinnedTrigger.textContent).not.toContain("Auto");
    expect(pinnedTrigger.textContent).toContain("5.4");
    cleanup();

    callPluginRpcMock.mockResolvedValueOnce({
      threadId: "thr_untracked_1",
      role: "primary",
      pinned: true,
      updatedAt: 0,
    });
    const untrackedHarness = createQueryClientTestHarness();
    render(<RunningThreadPickerHarness threadId="thr_untracked_1" />, {
      wrapper: untrackedHarness.wrapper,
    });
    await waitFor(() => {
      expect(callPluginRpcMock).toHaveBeenCalledWith(
        fetch,
        "studio",
        "router.getThreadState",
        { threadId: "thr_untracked_1" },
      );
    });
    expect(screen.queryByTestId("model-picker-auto-prefix")).toBeNull();
    cleanup();

    callPluginRpcMock.mockResolvedValueOnce({
      threadId: "thr_invalid_1",
      role: "primary",
    });
    const invalidHarness = createQueryClientTestHarness();
    render(<RunningThreadPickerHarness threadId="thr_invalid_1" />, {
      wrapper: invalidHarness.wrapper,
    });
    await waitFor(() => {
      expect(callPluginRpcMock).toHaveBeenCalledWith(
        fetch,
        "studio",
        "router.getThreadState",
        { threadId: "thr_invalid_1" },
      );
    });
    expect(screen.queryByTestId("model-picker-auto-prefix")).toBeNull();
    cleanup();

    callPluginRpcMock.mockRejectedValueOnce(new Error("Studio not running"));
    const errorHarness = createQueryClientTestHarness();
    render(<RunningThreadPickerHarness threadId="thr_err_1" />, {
      wrapper: errorHarness.wrapper,
    });
    await waitFor(() => {
      expect(callPluginRpcMock).toHaveBeenCalledWith(
        fetch,
        "studio",
        "router.getThreadState",
        { threadId: "thr_err_1" },
      );
    });
    expect(screen.queryByTestId("model-picker-auto-prefix")).toBeNull();
    cleanup();

    callPluginRpcMock.mockClear();
    setStudioRouterAvailableForTest(false);
    const absentHarness = createQueryClientTestHarness();
    render(<RunningThreadPickerHarness threadId="thr_absent_1" />, {
      wrapper: absentHarness.wrapper,
    });
    const absentTrigger = screen.getByRole("button", {
      name: /Provider, model and reasoning/i,
    });
    expect(screen.queryByTestId("model-picker-auto-prefix")).toBeNull();
    expect(absentTrigger.textContent).toContain("5.4");
    expect(callPluginRpcMock).not.toHaveBeenCalled();
  });

  it("clicking Auto on a pinned thread calls router.setThreadPinned({ threadId, pinned: false }) and shows Auto · <Model>", async () => {
    setStudioRouterAvailableForTest(true);
    callPluginRpcMock.mockImplementation(async (_fetch, _plugin, method) => {
      if (method === "router.getThreadState") {
        return {
          threadId: "thr_pin_to_auto",
          role: "primary",
          pinned: true,
          lastQuotaMigrationAt: null,
          refusalTurnKey: null,
          refusalRotations: 0,
          updatedAt: 0,
        };
      }
      if (method === "router.setThreadPinned") {
        return {
          threadId: "thr_pin_to_auto",
          role: "primary",
          pinned: false,
          lastQuotaMigrationAt: null,
          refusalTurnKey: null,
          refusalRotations: 0,
          updatedAt: 1_700_000_000_001,
        };
      }
      return null;
    });
    const { wrapper } = createQueryClientTestHarness();

    render(<RunningThreadPickerHarness threadId="thr_pin_to_auto" />, {
      wrapper,
    });
    await waitFor(() => {
      expect(callPluginRpcMock).toHaveBeenCalledWith(
        fetch,
        "studio",
        "router.getThreadState",
        { threadId: "thr_pin_to_auto" },
      );
    });

    const trigger = screen.getByRole("button", {
      name: /Provider, model and reasoning/i,
    });
    expect(screen.queryByTestId("model-picker-auto-prefix")).toBeNull();

    fireEvent.click(trigger);
    const autoButton = screen.getByTestId("model-picker-auto-option");
    expect(autoButton.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(autoButton);

    await waitFor(() => {
      expect(callPluginRpcMock).toHaveBeenCalledWith(
        fetch,
        "studio",
        "router.setThreadPinned",
        { threadId: "thr_pin_to_auto", pinned: false },
      );
    });
    expect(screen.getByTestId("model-picker-auto-prefix")).toBeDefined();
    expect(trigger.textContent).toContain("Auto · ");
    expect(trigger.textContent).toContain("5.4");
  });

  it("picking a concrete model on an Auto thread calls router.setThreadPinned({ threadId, pinned: true }) and removes Auto ·", async () => {
    setStudioRouterAvailableForTest(true);
    const onModelChange = vi.fn();
    callPluginRpcMock.mockImplementation(async (_fetch, _plugin, method) => {
      if (method === "router.getThreadState") {
        return {
          threadId: "thr_auto_to_pin",
          role: "primary",
          pinned: false,
          lastQuotaMigrationAt: null,
          refusalTurnKey: null,
          refusalRotations: 0,
          updatedAt: 1_700_000_000_000,
        };
      }
      if (method === "router.setThreadPinned") {
        return {
          threadId: "thr_auto_to_pin",
          role: "primary",
          pinned: true,
          lastQuotaMigrationAt: null,
          refusalTurnKey: null,
          refusalRotations: 0,
          updatedAt: 1_700_000_000_002,
        };
      }
      return null;
    });
    const { wrapper } = createQueryClientTestHarness();

    render(
      <RunningThreadPickerHarness
        threadId="thr_auto_to_pin"
        onModelChange={onModelChange}
      />,
      { wrapper },
    );

    const trigger = screen.getByRole("button", {
      name: /Provider, model and reasoning/i,
    });
    await waitFor(() => {
      expect(screen.getByTestId("model-picker-auto-prefix")).toBeDefined();
    });

    fireEvent.click(trigger);
    fireEvent.click(await screen.findByText("5.3"));

    expect(onModelChange).toHaveBeenCalledWith("gpt-5.3");
    await waitFor(() => {
      expect(callPluginRpcMock).toHaveBeenCalledWith(
        fetch,
        "studio",
        "router.setThreadPinned",
        { threadId: "thr_auto_to_pin", pinned: true },
      );
    });
    expect(screen.queryByTestId("model-picker-auto-prefix")).toBeNull();
    expect(trigger.textContent).not.toContain("Auto");
  });

  it("hides the Auto option and prefix when lockedProvider is true", () => {
    setStudioRouterAvailableForTest(true);
    const { wrapper } = createQueryClientTestHarness();

    render(
      <RunningThreadPickerHarness threadId="thr_locked_1" lockedProvider />,
      { wrapper },
    );

    const trigger = screen.getByRole("button", {
      name: /Provider, model and reasoning/i,
    });
    expect(screen.queryByTestId("model-picker-auto-prefix")).toBeNull();
    fireEvent.click(trigger);
    expect(screen.queryByTestId("model-picker-auto-option")).toBeNull();
    expect(callPluginRpcMock).not.toHaveBeenCalled();
  });

  it("rolls back optimistic state and invalidates getThreadState when setThreadPinned fails", async () => {
    setStudioRouterAvailableForTest(true);
    let getStateCalls = 0;
    callPluginRpcMock.mockImplementation(async (_fetch, _plugin, method) => {
      if (method === "router.getThreadState") {
        getStateCalls += 1;
        return {
          threadId: "thr_rollback",
          role: "primary",
          pinned: true,
          updatedAt: 0,
        };
      }
      if (method === "router.setThreadPinned") {
        throw new Error("RPC failed");
      }
      return null;
    });
    const { wrapper } = createQueryClientTestHarness();

    render(<RunningThreadPickerHarness threadId="thr_rollback" />, {
      wrapper,
    });
    await waitFor(() => {
      expect(getStateCalls).toBe(1);
    });

    const trigger = screen.getByRole("button", {
      name: /Provider, model and reasoning/i,
    });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId("model-picker-auto-option"));

    await waitFor(() => {
      expect(getStateCalls).toBeGreaterThanOrEqual(2);
    });
    expect(screen.queryByTestId("model-picker-auto-prefix")).toBeNull();
  });

  it("cancels an in-flight getThreadState so a delayed read cannot overwrite a toggle", async () => {
    setStudioRouterAvailableForTest(true);
    let resolveDelayedRead: ((value: unknown) => void) | undefined;
    callPluginRpcMock.mockImplementation((_fetch, _plugin, method) => {
      if (method === "router.getThreadState") {
        return new Promise((resolve) => {
          resolveDelayedRead = resolve;
        });
      }
      if (method === "router.setThreadPinned") {
        return Promise.resolve({
          threadId: "thr_delayed_read",
          role: "primary",
          pinned: false,
          updatedAt: 1_700_000_000_010,
        });
      }
      return Promise.resolve(null);
    });
    const { wrapper } = createQueryClientTestHarness();

    render(<RunningThreadPickerHarness threadId="thr_delayed_read" />, {
      wrapper,
    });
    await waitFor(() => {
      expect(resolveDelayedRead).toBeDefined();
    });

    const trigger = screen.getByRole("button", {
      name: /Provider, model and reasoning/i,
    });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId("model-picker-auto-option"));

    await waitFor(() => {
      expect(screen.getByTestId("model-picker-auto-prefix")).toBeDefined();
    });

    await act(async () => {
      resolveDelayedRead?.({
        threadId: "thr_delayed_read",
        role: "primary",
        pinned: true,
        updatedAt: 0,
      });
      await Promise.resolve();
    });

    expect(screen.getByTestId("model-picker-auto-prefix")).toBeDefined();
  });

  it("serializes writes per thread so rapid thread switches do not suppress reconciliation across threads", async () => {
    setStudioRouterAvailableForTest(true);
    const pendingWrites = new Map<string, (value: unknown) => void>();
    callPluginRpcMock.mockImplementation((_fetch, _plugin, method, input) => {
      const payload = input as { threadId: string; pinned?: boolean };
      if (method === "router.getThreadState") {
        return Promise.resolve({
          threadId: payload.threadId,
          role: "primary",
          pinned: true,
          updatedAt: 0,
        });
      }
      if (method === "router.setThreadPinned") {
        return new Promise((resolve) => {
          pendingWrites.set(payload.threadId, resolve);
        });
      }
      return Promise.resolve(null);
    });
    const { wrapper } = createQueryClientTestHarness();

    const { rerender } = render(
      <RunningThreadPickerHarness threadId="thr_a" />,
      { wrapper },
    );
    await waitFor(() => {
      expect(callPluginRpcMock).toHaveBeenCalledWith(
        fetch,
        "studio",
        "router.getThreadState",
        { threadId: "thr_a" },
      );
    });

    fireEvent.click(
      screen.getByRole("button", { name: /Provider, model and reasoning/i }),
    );
    fireEvent.click(screen.getByTestId("model-picker-auto-option"));
    await waitFor(() => {
      expect(pendingWrites.has("thr_a")).toBe(true);
    });

    rerender(<RunningThreadPickerHarness threadId="thr_b" />);
    await waitFor(() => {
      expect(callPluginRpcMock).toHaveBeenCalledWith(
        fetch,
        "studio",
        "router.getThreadState",
        { threadId: "thr_b" },
      );
    });

    fireEvent.click(
      screen.getByRole("button", { name: /Provider, model and reasoning/i }),
    );
    fireEvent.click(screen.getByTestId("model-picker-auto-option"));
    await waitFor(() => {
      expect(pendingWrites.has("thr_b")).toBe(true);
    });

    await act(async () => {
      pendingWrites.get("thr_a")?.({
        threadId: "thr_a",
        role: "primary",
        pinned: true,
        updatedAt: 1_700_000_000_020,
      });
      pendingWrites.get("thr_b")?.({
        threadId: "thr_b",
        role: "primary",
        pinned: false,
        updatedAt: 1_700_000_000_021,
      });
      await Promise.resolve();
    });

    expect(screen.getByTestId("model-picker-auto-prefix")).toBeDefined();

    rerender(<RunningThreadPickerHarness threadId="thr_a" />);
    await waitFor(() => {
      expect(screen.queryByTestId("model-picker-auto-prefix")).toBeNull();
    });
  });

  it("rolls back optimistic state when Auto is clicked before initial getThreadState finishes and setThreadPinned fails", async () => {
    setStudioRouterAvailableForTest(true);
    let getStateCalls = 0;
    callPluginRpcMock.mockImplementation((_fetch, _plugin, method) => {
      if (method === "router.getThreadState") {
        getStateCalls += 1;
        return new Promise<never>(() => undefined);
      }
      if (method === "router.setThreadPinned") {
        return Promise.reject(new Error("RPC failed"));
      }
      return Promise.resolve(null);
    });
    const { wrapper } = createQueryClientTestHarness();

    render(<RunningThreadPickerHarness threadId="thr_rollback_cold" />, {
      wrapper,
    });
    await waitFor(() => {
      expect(getStateCalls).toBe(1);
    });

    const trigger = screen.getByRole("button", {
      name: /Provider, model and reasoning/i,
    });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId("model-picker-auto-option"));

    await waitFor(() => {
      expect(callPluginRpcMock).toHaveBeenCalledWith(
        fetch,
        "studio",
        "router.setThreadPinned",
        { threadId: "thr_rollback_cold", pinned: false },
      );
    });
    await waitFor(() => {
      expect(screen.queryByTestId("model-picker-auto-prefix")).toBeNull();
    });
  });

  it("defers onClear during initial getThreadState load: pins if resolved Auto, skips if resolved pinned", async () => {
    setStudioRouterAvailableForTest(true);
    const onModelChangeAuto = vi.fn();
    let resolveAutoRead: ((value: unknown) => void) | undefined;
    callPluginRpcMock.mockImplementation((_fetch, _plugin, method) => {
      if (method === "router.getThreadState") {
        return new Promise((resolve) => {
          resolveAutoRead = resolve;
        });
      }
      if (method === "router.setThreadPinned") {
        return Promise.resolve({
          threadId: "thr_loading_auto",
          role: "primary",
          pinned: true,
          updatedAt: 1_700_000_000_030,
        });
      }
      return Promise.resolve(null);
    });
    const autoHarness = createQueryClientTestHarness();

    render(
      <RunningThreadPickerHarness
        threadId="thr_loading_auto"
        onModelChange={onModelChangeAuto}
      />,
      { wrapper: autoHarness.wrapper },
    );
    await waitFor(() => {
      expect(resolveAutoRead).toBeDefined();
    });

    fireEvent.click(
      screen.getByRole("button", { name: /Provider, model and reasoning/i }),
    );
    fireEvent.click(await screen.findByText("5.3"));

    expect(onModelChangeAuto).toHaveBeenCalledWith("gpt-5.3");
    expect(callPluginRpcMock).not.toHaveBeenCalledWith(
      fetch,
      "studio",
      "router.setThreadPinned",
      expect.anything(),
    );

    await act(async () => {
      resolveAutoRead?.({
        threadId: "thr_loading_auto",
        role: "primary",
        pinned: false,
        updatedAt: 1_700_000_000_000,
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(callPluginRpcMock).toHaveBeenCalledWith(
        fetch,
        "studio",
        "router.setThreadPinned",
        { threadId: "thr_loading_auto", pinned: true },
      );
    });
    expect(screen.queryByTestId("model-picker-auto-prefix")).toBeNull();
    cleanup();

    callPluginRpcMock.mockReset();
    const onModelChangePinned = vi.fn();
    let resolvePinnedRead: ((value: unknown) => void) | undefined;
    callPluginRpcMock.mockImplementation((_fetch, _plugin, method) => {
      if (method === "router.getThreadState") {
        return new Promise((resolve) => {
          resolvePinnedRead = resolve;
        });
      }
      return Promise.resolve(null);
    });
    const pinnedHarness = createQueryClientTestHarness();

    render(
      <RunningThreadPickerHarness
        threadId="thr_loading_pinned"
        onModelChange={onModelChangePinned}
      />,
      { wrapper: pinnedHarness.wrapper },
    );
    await waitFor(() => {
      expect(resolvePinnedRead).toBeDefined();
    });

    fireEvent.click(
      screen.getByRole("button", { name: /Provider, model and reasoning/i }),
    );
    fireEvent.click(await screen.findByText("5.3"));

    expect(onModelChangePinned).toHaveBeenCalledWith("gpt-5.3");

    await act(async () => {
      resolvePinnedRead?.({
        threadId: "thr_loading_pinned",
        role: "primary",
        pinned: true,
        updatedAt: 0,
      });
      await Promise.resolve();
    });

    expect(callPluginRpcMock).not.toHaveBeenCalledWith(
      fetch,
      "studio",
      "router.setThreadPinned",
      expect.anything(),
    );
  });

  it("does not pin the source thread when closed-picker provider cycling triggers handoff and keeps active model checked in menu", async () => {
    setStudioRouterAvailableForTest(true);
    const onSelectedProviderChange = vi.fn();
    callPluginRpcMock.mockResolvedValueOnce({
      threadId: "thr_handoff_cycle",
      role: "primary",
      pinned: false,
      updatedAt: 1_700_000_000_000,
    });
    const { wrapper } = createQueryClientTestHarness();

    render(
      <ComposerShell>
        <RunningThreadPickerHarness
          threadId="thr_handoff_cycle"
          onSelectedProviderChange={onSelectedProviderChange}
          withHandoff
        />
      </ComposerShell>,
      { wrapper },
    );

    const trigger = screen.getByRole("button", {
      name: /Provider, model and reasoning/i,
    });
    await waitFor(() => {
      expect(screen.getByTestId("model-picker-auto-prefix")).toBeDefined();
    });

    const cycleProvider = indexedHandlers.get("modelPicker.cycleProvider");
    expect(cycleProvider).toBeDefined();
    act(() => {
      cycleProvider?.(0, { target: trigger });
    });

    expect(onSelectedProviderChange).toHaveBeenCalledWith("claude-code");
    expect(callPluginRpcMock).not.toHaveBeenCalledWith(
      fetch,
      "studio",
      "router.setThreadPinned",
      expect.anything(),
    );
    expect(screen.getByTestId("model-picker-auto-prefix")).toBeDefined();

    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog");
    const activeModelButton = within(dialog).getByRole("button", {
      name: /5\.4/,
    });
    const checkIcon = activeModelButton.querySelector('[data-icon="Check"]');
    expect(checkIcon?.getAttribute("class")).toContain("opacity-100");
  });
});
