// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPromptDraftAccessor } from "./usePromptDraftStorage";

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("promptDraftCache LRU cap", () => {
  it("evicts least recently used drafts past 120 entries while preserving pending in-memory drafts", () => {
    const oldest = getPromptDraftAccessor({
      kind: "thread",
      projectId: "proj-lru",
      threadId: "thr-oldest",
    });
    oldest.setDraft({ text: "oldest", mentions: [], attachments: [] });

    // Create a pending (unpersisted) draft by making localStorage throw QuotaExceededError.
    const pending = getPromptDraftAccessor({
      kind: "thread",
      projectId: "proj-lru",
      threadId: "thr-pending",
    });
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new DOMException("quota", "QuotaExceededError");
      });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      pending.setDraft({
        text: "unsaved-in-memory",
        mentions: [],
        attachments: [],
      });
    } finally {
      setItem.mockRestore();
      warn.mockRestore();
    }

    // Populate 125 newer entries to exceed the 120-entry cache cap.
    for (let i = 0; i < 125; i += 1) {
      getPromptDraftAccessor({
        kind: "thread",
        projectId: "proj-lru",
        threadId: `thr-fill-${i}`,
      }).setDraft({ text: `fill-${i}`, mentions: [], attachments: [] });
    }

    // Pending in-memory draft must NOT have been evicted.
    expect(pending.getCurrent().text).toBe("unsaved-in-memory");

    // Oldest persisted draft was evicted from the in-memory cache; if localStorage
    // is blocked now, it cannot be hydrated from memory (falls back to empty),
    // whereas the newest entry IS still in memory.
    const newest = getPromptDraftAccessor({
      kind: "thread",
      projectId: "proj-lru",
      threadId: "thr-fill-124",
    });
    const storageSpy = vi
      .spyOn(window, "localStorage", "get")
      .mockImplementation(() => {
        throw new DOMException("Blocked", "SecurityError");
      });
    try {
      expect(oldest.getCurrent().text).toBe("");
      expect(newest.getCurrent().text).toBe("fill-124");
    } finally {
      storageSpy.mockRestore();
    }
  });
});
