// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  system: {
    config: vi.fn(),
    providerStates: vi.fn(),
  },
}));

vi.mock("@get-bb/plugin-sdk/app", () => ({
  useSdk: () => sdk,
}));

import {
  PROVIDER_POLL_MS,
  PROVIDER_READY_TTL_MS,
  resetProviderCardsCache,
  useProviderCards,
  type ProviderCard,
} from "./providers";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  resetProviderCardsCache();
  sdk.system.config.mockReset();
  sdk.system.providerStates.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetProviderCardsCache();
  vi.useRealTimers();
});

const readyProviders = [
  { providerId: "codex", displayName: "Codex", status: "ready", loginCommand: "codex login", accountEmail: "a@example.com" },
];
const signedOutProviders = [
  { providerId: "codex", displayName: "Codex", status: "unauthenticated", loginCommand: "codex login", accountEmail: null },
];

describe("useProviderCards", () => {
  it("shares cache across remounts and stops 3s polling once anyReady is true", async () => {
    sdk.system.config.mockResolvedValue({ primaryHostId: "host_1" });
    sdk.system.providerStates.mockResolvedValue({ providers: readyProviders });

    const observed: { cards: ProviderCard[] | null } = { cards: null };
    function Consumer() {
      observed.cards = useProviderCards(true, true);
      return null;
    }

    await act(async () => root.render(<><Consumer /><Consumer /></>));
    // Two simultaneous consumers share one in-flight load.
    expect(sdk.system.config).toHaveBeenCalledTimes(1);
    expect(sdk.system.providerStates).toHaveBeenCalledTimes(1);
    expect(sdk.system.providerStates).toHaveBeenCalledWith({ hostId: "host_1" });
    expect(observed.cards?.[0]?.status).toBe("ready");

    // Advance well past several 3s intervals: no rapid polling when ready.
    await act(async () => vi.advanceTimersByTimeAsync(PROVIDER_POLL_MS * 5));
    expect(sdk.system.config).toHaveBeenCalledTimes(1);
    expect(sdk.system.providerStates).toHaveBeenCalledTimes(1);

    // Unmount and remount (simulating a thread switch) within TTL: reuses cache synchronously, no RPCs.
    await act(async () => root.render(null));
    observed.cards = null;
    const readCards = () => observed.cards;
    await act(async () => root.render(<Consumer />));
    expect(readCards()?.[0]?.status).toBe("ready");
    expect(sdk.system.config).toHaveBeenCalledTimes(1);
    expect(sdk.system.providerStates).toHaveBeenCalledTimes(1);

    // After ready TTL expires, remounting refreshes providerStates while reusing cached primaryHostId.
    await act(async () => root.render(null));
    await act(async () => vi.advanceTimersByTimeAsync(PROVIDER_READY_TTL_MS + 1_000));
    await act(async () => root.render(<Consumer />));
    expect(sdk.system.config).toHaveBeenCalledTimes(1);
    expect(sdk.system.providerStates).toHaveBeenCalledTimes(2);
  });

  it("polls every 3s while signed out without repeating system.config, and stops once a provider becomes ready", async () => {
    sdk.system.config.mockResolvedValue({ primaryHostId: "host_1" });
    sdk.system.providerStates
      .mockResolvedValueOnce({ providers: signedOutProviders })
      .mockResolvedValueOnce({ providers: signedOutProviders })
      .mockResolvedValue({ providers: readyProviders });

    const observed: { cards: ProviderCard[] | null } = { cards: null };
    function Consumer() {
      observed.cards = useProviderCards(true, true);
      return null;
    }

    await act(async () => root.render(<Consumer />));
    expect(observed.cards?.[0]?.status).toBe("unauthenticated");
    expect(sdk.system.config).toHaveBeenCalledTimes(1);
    expect(sdk.system.providerStates).toHaveBeenCalledTimes(1);

    // First 3s poll: still signed out, reuses cached primaryHostId.
    await act(async () => vi.advanceTimersByTimeAsync(PROVIDER_POLL_MS));
    expect(observed.cards?.[0]?.status).toBe("unauthenticated");
    expect(sdk.system.config).toHaveBeenCalledTimes(1);
    expect(sdk.system.providerStates).toHaveBeenCalledTimes(2);

    // Second 3s poll: becomes ready.
    await act(async () => vi.advanceTimersByTimeAsync(PROVIDER_POLL_MS));
    expect(observed.cards?.[0]?.status).toBe("ready");
    expect(sdk.system.config).toHaveBeenCalledTimes(1);
    expect(sdk.system.providerStates).toHaveBeenCalledTimes(3);

    // Subsequent intervals do NOT poll now that a provider is ready.
    await act(async () => vi.advanceTimersByTimeAsync(PROVIDER_POLL_MS * 5));
    expect(sdk.system.config).toHaveBeenCalledTimes(1);
    expect(sdk.system.providerStates).toHaveBeenCalledTimes(3);
  });

  it("returns null while enabled is false even when the shared cache is populated", async () => {
    sdk.system.config.mockResolvedValue({ primaryHostId: "host_1" });
    sdk.system.providerStates.mockResolvedValue({ providers: readyProviders });

    const observed: { cards: ProviderCard[] | null } = { cards: null };
    function Consumer({ enabled }: { enabled: boolean }) {
      observed.cards = useProviderCards(enabled, true);
      return null;
    }

    await act(async () => root.render(<Consumer enabled />));
    expect(observed.cards?.[0]?.status).toBe("ready");

    await act(async () => root.render(<Consumer enabled={false} />));
    expect(observed.cards).toBeNull();

    // Fresh mount with enabled=false also returns null synchronously despite warm cache.
    await act(async () => root.render(null));
    await act(async () => root.render(<Consumer enabled={false} />));
    expect(observed.cards).toBeNull();
  });
});
