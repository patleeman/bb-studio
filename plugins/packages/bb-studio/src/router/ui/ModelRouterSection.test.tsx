// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterStatusOutput } from "../contract";

const state = vi.hoisted(() => ({
  rpc: vi.fn(async (_method: string, _input: unknown): Promise<unknown> => null),
  client: null as unknown,
}));

vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => (state.client ??= { call: (method: string, input: unknown) => state.rpc(method, input) }),
  useRealtime: () => {},
  experimental_Icon: () => null,
}));

import { ModelRouterSection } from "./ModelRouterSection";

const SAMPLE_STATUS: RouterStatusOutput = {
  checkedAt: 1_700_000_000_000,
  disabledTargets: ["claude-code"],
  roles: [
    {
      role: "primary",
      label: "Primary",
      customized: true,
      candidates: [
        {
          key: "antigravity/gemini-4-neon",
          providerId: "antigravity",
          liveProviderId: "antigravity",
          model: "gemini-4-neon",
          liveModel: "gemini-4-neon",
          label: "Gemini 4 Neon",
          family: "gemini",
          enabled: true,
          providerEnabled: true,
          state: "ready",
          usagePercent: 24,
          resetAt: null,
          cooldownUntil: null,
          cooldownReason: null,
          capabilities: { permissionModes: ["auto"], fork: true, vision: true, web: true, tools: true, local: false },
        },
        {
          key: "codex/gpt-6.2-astra",
          providerId: "codex",
          liveProviderId: "codex",
          model: "gpt-6.2-astra",
          liveModel: "gpt-6.2-astra",
          label: "GPT-6.2 Astra",
          family: "gpt",
          enabled: true,
          providerEnabled: true,
          state: "cooldown",
          usagePercent: 85,
          resetAt: null,
          cooldownUntil: 1_700_000_240_000,
          cooldownReason: "429",
          capabilities: { permissionModes: ["auto"], fork: true, vision: true, web: true, tools: true, local: false },
        },
      ],
    },
  ],
  log: [
    {
      id: 1,
      createdAt: 1_700_000_000_000,
      caller: "ask",
      role: "primary",
      providerId: "antigravity",
      model: "gemini-4-neon",
      family: "gemini",
      reason: "role_priority",
      detail: null,
    },
  ],
};

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.rpc.mockReset().mockImplementation(async (method: string) => {
    if (method === "router.status") return SAMPLE_STATUS;
    return { ok: true };
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("ModelRouterSection", () => {
  it("renders live candidate status, reorder controls, toggles, and routing log", async () => {
    await act(async () => {
      root.render(<ModelRouterSection />);
    });

    expect(host.textContent).toContain("Gemini 4 Neon");
    expect(host.textContent).toContain("24% used");
    expect(host.textContent).toContain("GPT-6.2 Astra");
    expect(host.textContent).toContain("Cooldown 4m");
    expect(host.textContent).toContain("Routing log (1)");

    // Reorder first candidate down.
    const downBtn = host.querySelector('[data-testid="router-down-primary-0"]') as HTMLButtonElement;
    expect(downBtn).toBeTruthy();
    await act(async () => {
      downBtn.click();
    });
    expect(state.rpc).toHaveBeenCalledWith("router.setRoleOrder", {
      role: "primary",
      candidates: ["codex/gpt-6.2-astra", "antigravity/gemini-4-neon"],
    });

    // Reset customized role.
    const resetBtn = host.querySelector('[data-testid="router-reset-primary"]') as HTMLButtonElement;
    expect(resetBtn).toBeTruthy();
    await act(async () => {
      resetBtn.click();
    });
    expect(state.rpc).toHaveBeenCalledWith("router.setRoleOrder", {
      role: "primary",
      candidates: [],
    });
  });
});
