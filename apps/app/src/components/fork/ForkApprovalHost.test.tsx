// @vitest-environment jsdom

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACTIVE_POLL_MS,
  ForkApprovalHost,
  IDLE_POLL_MS,
} from "./ForkApprovalHost";

const listPendingApprovalsMock = vi.fn();

vi.mock("@/lib/bb-desktop", () => ({
  getBbDesktopInfo: () => undefined,
}));

vi.mock("./fork-approvals", () => ({
  HEADLESS_SIGN_IN_PATH: "/api/v1/fork/headless/sign-in",
  claimPairing: vi.fn().mockResolvedValue(false),
  listPendingApprovals: () => listPendingApprovalsMock(),
  nextApprovalForBrowser: (pending: readonly unknown[]) => pending[0] ?? null,
  readApproverSession: vi.fn().mockResolvedValue(false),
  readHeadlessApprover: vi.fn().mockResolvedValue(false),
  resolveApproval: vi.fn().mockResolvedValue(true),
  startPairing: vi.fn().mockResolvedValue(null),
}));

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: hidden,
  });
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: hidden ? "hidden" : "visible",
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  setDocumentHidden(false);
  listPendingApprovalsMock.mockReset();
  listPendingApprovalsMock.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("ForkApprovalHost polling", () => {
  it("polls every IDLE_POLL_MS (15s) when idle instead of every 3s", async () => {
    render(<ForkApprovalHost />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(listPendingApprovalsMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(ACTIVE_POLL_MS);
      await Promise.resolve();
    });
    expect(listPendingApprovalsMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(IDLE_POLL_MS - ACTIVE_POLL_MS - 1);
      await Promise.resolve();
    });
    expect(listPendingApprovalsMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });
    expect(listPendingApprovalsMock).toHaveBeenCalledTimes(2);
  });

  it("polls every ACTIVE_POLL_MS (3s) while an approval is pending", async () => {
    listPendingApprovalsMock.mockResolvedValue([
      {
        id: "appr_1",
        pluginId: "studio",
        title: "Approve",
        message: "Proceed?",
        confirmLabel: "Allow",
        items: [],
      },
    ]);

    render(<ForkApprovalHost />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(listPendingApprovalsMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(ACTIVE_POLL_MS);
      await Promise.resolve();
    });
    expect(listPendingApprovalsMock).toHaveBeenCalledTimes(2);
  });

  it("pauses when hidden, refreshes on visibilitychange, and cools down window focus for 15s", async () => {
    render(<ForkApprovalHost />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(listPendingApprovalsMock).toHaveBeenCalledTimes(1);

    setDocumentHidden(true);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    await act(async () => {
      vi.advanceTimersByTime(IDLE_POLL_MS * 3);
      await Promise.resolve();
    });
    expect(listPendingApprovalsMock).toHaveBeenCalledTimes(1);

    setDocumentHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(listPendingApprovalsMock).toHaveBeenCalledTimes(2);

    // Immediate window focus within 15s cooldown should not trigger another fetch.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(listPendingApprovalsMock).toHaveBeenCalledTimes(2);

    // Focus right before cooldown expires still skips.
    await act(async () => {
      vi.advanceTimersByTime(IDLE_POLL_MS - 1);
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(listPendingApprovalsMock).toHaveBeenCalledTimes(2);

    // Once the 15s cooldown has elapsed (even if timer hasn't fired yet), focus refreshes.
    setDocumentHidden(true);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      vi.advanceTimersByTime(IDLE_POLL_MS);
    });
    setDocumentHidden(false);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(listPendingApprovalsMock).toHaveBeenCalledTimes(3);
  });
});
