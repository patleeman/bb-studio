import { describe, expect, it } from "vitest";
import { countAttentionBadge } from "./badge.js";
import { clearPayload } from "./clear.js";

describe("unified APNs badge count", () => {
  it("counts unique non-archived unread top-level threads and pending interactions", () => {
    const threads = [
      { id: "thr_unread_top", archivedAt: null, parentThreadId: null, lastReadAt: 100, latestAttentionAt: 200 },
      { id: "thr_read_top", archivedAt: null, parentThreadId: null, lastReadAt: 200, latestAttentionAt: 200 },
      { id: "thr_pending_child", archivedAt: null, parentThreadId: "thr_read_top", hasPendingInteraction: true, lastReadAt: 200, latestAttentionAt: 200 },
      { id: "thr_unread_child", archivedAt: null, parentThreadId: "thr_read_top", lastReadAt: 100, latestAttentionAt: 200 },
      { id: "thr_archived_unread", archivedAt: 150, parentThreadId: null, lastReadAt: 100, latestAttentionAt: 200 },
    ];
    expect(countAttentionBadge(threads, 1)).toBe(2);
    expect(countAttentionBadge(threads, 4)).toBe(4);
  });

  it("includes aps.badge in silent clearPayload when provided", () => {
    const withBadge = JSON.parse(clearPayload(["thr_1"], "srv_1", 2));
    expect(withBadge).toEqual({
      aps: { "content-available": 1, badge: 2 },
      clearThreadIds: ["thr_1"],
      serverId: "srv_1",
    });

    const withoutBadge = JSON.parse(clearPayload(["thr_1"], "srv_1"));
    expect(withoutBadge).toEqual({
      aps: { "content-available": 1 },
      clearThreadIds: ["thr_1"],
      serverId: "srv_1",
    });
  });
});
