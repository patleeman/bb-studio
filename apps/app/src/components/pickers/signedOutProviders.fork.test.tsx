// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSignedOutProviderIds } from "./signedOutProviders.fork";

const useSystemProviderStatesMock = vi.fn();

vi.mock("@/hooks/queries/system-queries", () => ({
  useSystemProviderStates: (...args: unknown[]) =>
    useSystemProviderStatesMock(...args),
}));

beforeEach(() => {
  useSystemProviderStatesMock.mockReset();
});

describe("useSignedOutProviderIds", () => {
  it("passes poll: false to useSystemProviderStates and returns signed-out provider ids", () => {
    useSystemProviderStatesMock.mockReturnValue({
      data: {
        providers: [
          { providerId: "claude-code", status: "authenticated" },
          { providerId: "codex", status: "unauthenticated" },
          { providerId: "pi", status: "expired" },
        ],
      },
    });

    const { result } = renderHook(() =>
      useSignedOutProviderIds(
        { environmentId: "env_1", hostId: "host_1" },
        true,
      ),
    );

    expect(useSystemProviderStatesMock).toHaveBeenCalledWith({
      environmentId: "env_1",
      hostId: "host_1",
      enabled: true,
      poll: false,
    });
    expect(Array.from(result.current)).toEqual(["codex", "pi"]);
  });
});
