import { describe, expect, it, vi } from "vitest";
import type { Thread } from "@bb/domain";

vi.mock("@/components/ui/app-toast", () => ({
  appToast: { success: vi.fn() },
}));
vi.mock("@/lib/mutation-errors", () => ({ showMutationErrorToast: vi.fn() }));

import { appToast } from "@/components/ui/app-toast";
import { showMutationErrorToast } from "@/lib/mutation-errors";
import {
  forkDeleteCopy,
  forkDeleteFlag,
  settleForkDeletes,
  showForkDeleteError,
} from "./thread-recently-deleted.fork";

const thread = (id: string, title: string) =>
  ({ id, title, titleFallback: null }) as unknown as Thread;

describe("delete confirm copy", () => {
  it("says a kept delete moves to Recently deleted", () => {
    expect(forkDeleteCopy({ keepDays: 30 }, true, "thread")).toEqual({
      title: "Delete thread?",
      description: "It moves to Recently deleted for 30 days.",
      confirmLabel: "Delete thread",
    });
    expect(
      forkDeleteCopy({ keepDays: 30, childThreadCount: 2 }, false, "2 threads")
        ?.description,
    ).toBe(
      "Their 2 child threads go with them. They move to Recently deleted for 30 days.",
    );
  });

  it("says why a fallen-back delete is permanent", () => {
    expect(
      forkDeleteCopy(
        { permanentBecause: "It's still working." },
        true,
        "thread",
      ),
    ).toEqual({
      title: "Delete thread permanently?",
      description: "It's still working. This action cannot be undone.",
      confirmLabel: "Delete permanently",
    });
  });

  it("leaves core's copy when nothing keeps it", () => {
    expect(forkDeleteCopy({}, true, "thread")).toBeNull();
  });
});

describe("after the deletes", () => {
  it("toasts what was kept and returns what to confirm again", () => {
    const failed = Object.assign(
      new Error("HTTP 409: It couldn't be moved to Recently deleted: busy"),
      {
        code: "recoverable_delete_failed",
      },
    );
    const roots = [thread("a", "A"), thread("b", "B"), thread("c", "C")];
    const outcome = settleForkDeletes(roots, [
      { status: "fulfilled", value: { recentlyDeleted: { keepDays: 30 } } },
      { status: "rejected", reason: failed },
      { status: "rejected", reason: new Error("HTTP 500: other") },
    ]);
    expect(outcome.retry.map((root) => root.id)).toEqual(["b"]);
    expect(outcome.because).toBe(
      "It couldn't be moved to Recently deleted: busy",
    );
    expect(appToast.success).toHaveBeenCalledWith(
      "Moved to Recently deleted",
      expect.objectContaining({
        cancel: expect.objectContaining({ label: "Undo" }),
      }),
    );
  });

  it("toasts nothing for a permanent delete", () => {
    vi.mocked(appToast.success).mockClear();
    settleForkDeletes(
      [thread("a", "A")],
      [{ status: "fulfilled", value: { ok: true } as never }],
    );
    expect(appToast.success).not.toHaveBeenCalled();
  });
});

describe("the delete request", () => {
  it("promises Recently deleted only when the confirm did", () => {
    expect(forkDeleteFlag({ keepDays: 30 })).toEqual({ permanent: false });
    expect(forkDeleteFlag({ permanentBecause: "busy" })).toEqual({
      permanent: true,
    });
    expect(forkDeleteFlag({})).toEqual({});
  });

  it("shows no error toast when keeping failed (the confirm opens again), one otherwise", () => {
    showForkDeleteError(
      Object.assign(new Error("x"), { code: "recoverable_delete_failed" }),
    );
    expect(showMutationErrorToast).not.toHaveBeenCalled();
    showForkDeleteError(new Error("HTTP 500: boom"));
    expect(showMutationErrorToast).toHaveBeenCalledTimes(1);
  });
});
