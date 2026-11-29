// @vitest-environment jsdom
// Recently deleted (components/thread/thread-recently-deleted.fork.ts): a
// delete Studio kept leaves the thread archived, not deleted. Undo (or
// Restore) unarchives it, and it must show again at once, not after a reload.
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ThreadListEntry } from "@bb/domain";
import type { SidebarBootstrapResponse } from "@bb/server-contract";
import { makeThreadListEntry } from "@bb/test-helpers/domain-fixtures";
import { afterEach, expect, it, vi } from "vitest";
import { request } from "@/lib/api";
import { sdk } from "@/lib/sdk";
import {
  makeProjectWithThreadsResponse,
  makeSidebarBootstrapResponse,
} from "@/test/fixtures/projects";
import { makeThreadResponse } from "@/test/fixtures/thread-responses";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { listSidebarNavigationThreads } from "../cache-owners/query-cache";
import { settleThreadListMembershipMutation } from "../cache-owners/thread-state-cache-owner";
import { useSidebarNavigation } from "../queries/sidebar-navigation-query";
import { useThreads } from "../queries/thread-queries";
import { useDeleteThread } from "./thread-state-mutations";

vi.mock("@/components/ui/app-toast", () => ({
  appToast: { error: vi.fn(), success: vi.fn() },
}));
vi.mock("@/lib/api-server", () => ({
  apiClient: { "sidebar-bootstrap": { $get: vi.fn() } },
}));
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  request: vi.fn(),
}));
vi.mock("@/lib/sdk", () => ({
  sdk: { threads: { get: vi.fn(), list: vi.fn(), delete: vi.fn() } },
}));
vi.mock("@/hooks/useRealtimeSubscription", () => ({
  useEnvironmentListRealtimeSubscription: () => {},
  useHostListRealtimeSubscription: () => {},
  useProjectListRealtimeSubscription: () => {},
  useThreadDetailRealtimeSubscription: () => {},
  useThreadListRealtimeSubscription: () => {},
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const PROJECT_ID = "project-1";
const entry = (id: string, archivedAt: number | null = null): ThreadListEntry =>
  makeThreadListEntry({
    id,
    projectId: PROJECT_ID,
    parentThreadId: null,
    archivedAt,
    status: "idle",
    updatedAt: archivedAt ?? 1,
  });

it("shows a thread again when its kept delete is undone", async () => {
  let rows = [entry("t1"), entry("t2")];
  vi.mocked(request).mockImplementation(
    async () =>
      makeSidebarBootstrapResponse({
        projects: [
          makeProjectWithThreadsResponse({
            id: PROJECT_ID,
            threads: rows.filter((row) => row.archivedAt === null),
          }),
        ],
      }) satisfies SidebarBootstrapResponse,
  );
  vi.mocked(sdk.threads.list).mockImplementation(async (args) =>
    structuredClone(
      rows.filter(
        (row) => (row.archivedAt !== null) === (args?.archived === true),
      ),
    ),
  );
  vi.mocked(sdk.threads.get).mockImplementation(async ({ threadId }) =>
    makeThreadResponse({ ...rows.find((row) => row.id === threadId)! }),
  );
  // Studio keeps it: archived on the server, not deleted.
  vi.mocked(sdk.threads.delete).mockImplementation(async () => {
    rows = rows.map((row) => (row.id === "t1" ? entry("t1", 5) : row));
    return {
      ok: true,
      progress: "complete",
      recentlyDeleted: { keepDays: 30, purgeAt: 99 },
    };
  });
  const { queryClient, wrapper } = createQueryClientTestHarness();
  const view = renderHook(
    () => ({
      sidebar: useSidebarNavigation(),
      list: useThreads({ projectId: PROJECT_ID, archived: false }),
      remove: useDeleteThread(),
    }),
    { wrapper },
  );
  const shown = () => {
    const { sidebar, list } = view.result.current;
    return {
      sidebar: sidebar.data
        ? listSidebarNavigationThreads(sidebar.data).map((row) => row.id)
        : [],
      list: list.data?.map((row) => row.id) ?? [],
    };
  };
  await waitFor(() =>
    expect(shown()).toEqual({ sidebar: ["t1", "t2"], list: ["t1", "t2"] }),
  );

  await act(async () => {
    await view.result.current.remove.mutateAsync({
      id: "t1",
      childThreadsConfirmed: true,
      permanent: false,
    });
  });
  expect(sdk.threads.delete).toHaveBeenCalledWith({
    childThreadsConfirmed: true,
    threadId: "t1",
    permanent: false,
  });
  await waitFor(() =>
    expect(shown()).toEqual({ sidebar: ["t2"], list: ["t2"] }),
  );

  // Undo: the server unarchives it, and the toast settles the lists.
  rows = rows.map((row) => (row.id === "t1" ? entry("t1", null) : row));
  act(() =>
    settleThreadListMembershipMutation({ queryClient, threadId: "t1" }),
  );
  await waitFor(() =>
    expect(shown()).toEqual({ sidebar: ["t1", "t2"], list: ["t1", "t2"] }),
  );
});
