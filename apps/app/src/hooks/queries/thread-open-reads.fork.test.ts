import { QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadWithIncludesResponse } from "@bb/server-contract";
import { sdk } from "@/lib/sdk";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import {
  makeThreadResponse,
  makeThreadTimelineResponse,
} from "@/test/fixtures/thread-responses";
import {
  threadDetailBootstrapQueryKey,
  threadTimelineQueryKey,
} from "./query-keys";
import { startThreadOpenReads } from "./thread-queries";
import { threadTimelineQueryOptions } from "./thread-panel-queries";
import { THREAD_OPEN_CACHE_MAX_THREADS } from "../cache-owners/thread-open-cache-owner";

vi.mock("@/lib/sdk", () => ({
  sdk: {
    threads: {
      get: vi.fn(),
      timeline: vi.fn(),
    },
  },
}));

const THREAD_WITH_INCLUDES = {
  ...makeThreadResponse({
    id: "thread-1",
    projectId: "project-1",
    environmentId: null,
    title: "Thread",
    titleFallback: "Thread",
    latestAttentionAt: 1,
    createdAt: 1,
    updatedAt: 1,
  }),
  environment: null,
  host: null,
} satisfies ThreadWithIncludesResponse;

const unsubscribes: Array<() => void> = [];

afterEach(() => {
  for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.stubGlobal("window", {
    matchMedia: () => ({ matches: false }),
  });
  vi.mocked(sdk.threads.get).mockImplementation(async ({ threadId }) => ({
    ...THREAD_WITH_INCLUDES,
    id: threadId,
  }));
  vi.mocked(sdk.threads.timeline).mockResolvedValue(
    makeThreadTimelineResponse({
      timelinePage: {
        returnedSegmentCount: 0,
        olderCursor: null,
        historySnapshot: "snapshot-1",
        olderRowsSourceSeqEnd: null,
      },
    }),
  );
});

describe("startThreadOpenReads", () => {
  it("prefetches a timeline delta on warm threads even when bootstrap is cached with Infinity staleTime", async () => {
    const previousTimeline = makeThreadTimelineResponse({
      maxSeq: 5,
      timelinePage: {
        returnedSegmentCount: 0,
        olderCursor: null,
        historySnapshot: "snapshot-1",
        olderRowsSourceSeqEnd: null,
      },
    });
    vi.mocked(sdk.threads.timeline).mockResolvedValueOnce({
      maxSeq: 6,
      tag: "timeline-6",
      delta: { afterTag: previousTimeline.tag, upsertRows: [], fields: {} },
    });

    const { queryClient } = createQueryClientTestHarness();
    queryClient.setQueryData(
      threadDetailBootstrapQueryKey("thread-warm"),
      { ...THREAD_WITH_INCLUDES, id: "thread-warm" },
      { updatedAt: Date.now() },
    );
    queryClient.setQueryData(
      threadTimelineQueryKey("thread-warm"),
      previousTimeline,
      { updatedAt: Date.now() - 10_000 },
    );

    startThreadOpenReads(queryClient, "thread-warm");

    await vi.waitFor(() => {
      expect(sdk.threads.timeline).toHaveBeenCalledTimes(1);
    });
    expect(sdk.threads.get).not.toHaveBeenCalled();
    expect(sdk.threads.timeline).toHaveBeenCalledWith({
      deferContent: "true",
      afterTag: previousTimeline.tag,
      signal: expect.any(AbortSignal),
      threadId: "thread-warm",
    });
  });

  it("does not double-fetch the timeline on mount right after prefetching", async () => {
    const { queryClient } = createQueryClientTestHarness();

    startThreadOpenReads(queryClient, "thread-cold");

    await vi.waitFor(() => {
      expect(sdk.threads.get).toHaveBeenCalledTimes(1);
      expect(sdk.threads.timeline).toHaveBeenCalledTimes(1);
      expect(
        queryClient.getQueryData(threadTimelineQueryKey("thread-cold")),
      ).toBeDefined();
    });

    const observer = new QueryObserver(
      queryClient,
      threadTimelineQueryOptions(queryClient, "thread-cold"),
    );
    unsubscribes.push(observer.subscribe(() => {}));

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sdk.threads.timeline).toHaveBeenCalledTimes(1);
  });

  it("evicts hovered-but-unopened inactive threads beyond the LRU cap", async () => {
    const { queryClient } = createQueryClientTestHarness();
    const total = THREAD_OPEN_CACHE_MAX_THREADS + 2;

    for (let i = 0; i < total; i += 1) {
      const threadId = `hover-${i}`;
      startThreadOpenReads(queryClient, threadId);
      await vi.waitFor(() => {
        expect(
          queryClient.getQueryData(threadTimelineQueryKey(threadId)),
        ).toBeDefined();
      });
    }

    expect(
      queryClient.getQueryData(threadTimelineQueryKey("hover-0")),
    ).toBeUndefined();
    expect(
      queryClient.getQueryData(threadDetailBootstrapQueryKey("hover-0")),
    ).toBeUndefined();
    expect(
      queryClient.getQueryData(threadTimelineQueryKey("hover-1")),
    ).toBeUndefined();
    expect(
      queryClient.getQueryData(threadTimelineQueryKey(`hover-${total - 1}`)),
    ).toBeDefined();
  });
});
