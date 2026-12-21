import { describe, expect, it, vi } from "vitest";
import { migratedSqlDb } from "../test/migrated-db";
import { setupStudioProjects } from "./server";

function makeHarness() {
  const db = migratedSqlDb();
  const threadsGet = vi.fn();
  const threadsList = vi.fn();
  const threadsTimeline = vi.fn();
  const threadsSend = vi.fn().mockResolvedValue(undefined);
  const threadsArchive = vi.fn().mockResolvedValue(undefined);
  const threadsUnarchive = vi.fn().mockResolvedValue(undefined);
  const threadsStop = vi.fn().mockResolvedValue(undefined);
  const publish = vi.fn();
  const onEvent = vi.fn();

  const bb = {
    sdk: {
      threads: {
        get: threadsGet,
        list: threadsList,
        timeline: threadsTimeline,
        send: threadsSend,
        archive: threadsArchive,
        unarchive: threadsUnarchive,
        stop: threadsStop,
      },
      system: {
        config: vi.fn().mockResolvedValue({ primaryHostId: "host_1" }),
      },
    },
    realtime: { publish },
    events: { on: onEvent },
    onDispose: vi.fn(),
    log: { warn: vi.fn(), info: vi.fn() },
    agents: { registerTool: vi.fn() },
  };

  const bots = {
    stored: (id: string) => (id === "bot_main" ? { id: "bot_main", name: "Chief" } : null),
    forThread: (tid: string) => (tid === "thr_1" ? { id: "bot_main" } : null),
    signedInModel: vi.fn().mockResolvedValue({}),
  };

  const botThreads = {
    store: {
      get: (tid: string) => (tid === "thr_1" ? { botId: "bot_main", title: "Local Title", updatedAt: 100 } : null),
    },
  };

  const itemIndex = {
    get: () => null,
  };

  const projects = setupStudioProjects({
    bb: bb as never,
    db,
    bots: bots as never,
    botThreads: botThreads as never,
    itemIndex: itemIndex as never,
    conversationBot: () => null,
  });

  return {
    db,
    projects,
    threadsGet,
    threadsList,
    threadsTimeline,
    threadsSend,
    threadsArchive,
    threadsUnarchive,
    threadsStop,
    publish,
  };
}

describe("setupStudioProjects", () => {
  it("uses threads.get fast path when resolving <= 5 threads instead of listing all threads", async () => {
    const h = makeHarness();
    h.threadsGet.mockImplementation(async ({ threadId }: { threadId: string }) => ({
      id: threadId,
      title: `Thread ${threadId}`,
      status: "running",
      updatedAt: 5000,
      isUnread: true,
      lastMessagePreview: "Working on it",
    }));

    const { project } = await h.projects.rpc.studio_projects_create({ name: "Fast Path" });
    h.projects.rpc.studio_projects_attach_thread({ projectId: project.id, threadId: "thr_1" });
    h.projects.rpc.studio_projects_attach_thread({ projectId: project.id, threadId: "thr_2" });

    const { project: detail } = await h.projects.rpc.studio_projects_get({ projectId: project.id });
    expect(h.threadsGet).toHaveBeenCalledTimes(2);
    expect(h.threadsList).not.toHaveBeenCalled();
    expect(detail?.threads).toHaveLength(2);
    expect(detail?.runningCount).toBe(2);
    expect(detail?.unreadCount).toBe(2);
  });

  it("uses threads.list when resolving > 5 threads", async () => {
    const h = makeHarness();
    h.threadsList.mockImplementation(async ({ archived }: { archived: boolean }) =>
      archived
        ? []
        : Array.from({ length: 6 }, (_, i) => ({
            id: `thr_${i + 1}`,
            title: `T${i + 1}`,
            status: "idle",
            updatedAt: 1000 + i,
          })),
    );

    const { project } = await h.projects.rpc.studio_projects_create({ name: "Many Threads" });
    for (let i = 1; i <= 6; i++) {
      h.projects.rpc.studio_projects_attach_thread({ projectId: project.id, threadId: `thr_${i}` });
    }

    const { project: detail } = await h.projects.rpc.studio_projects_get({ projectId: project.id });
    expect(h.threadsList).toHaveBeenCalledTimes(2);
    expect(h.threadsGet).not.toHaveBeenCalled();
    expect(detail?.threads).toHaveLength(6);
  });

  it("builds bounded thread preview with digest, pending prompt, and messages", async () => {
    const h = makeHarness();
    h.threadsGet.mockResolvedValue({
      id: "thr_1",
      title: "Build",
      status: "running",
      updatedAt: 9000,
      lastMessagePreview: "Checking tests",
    });
    h.threadsTimeline.mockResolvedValue({
      rows: [
        {
          kind: "turn",
          children: [
            { kind: "conversation", id: "m1", role: "user", text: "Run the suite", createdAt: 1000 },
            { kind: "work", workKind: "tool", toolName: "run_command", status: "completed" },
            { kind: "conversation", id: "m2", role: "assistant", text: "Tests passed.", createdAt: 2000 },
            { kind: "work", workKind: "question", title: "Deploy now?", status: "pending" },
          ],
        },
      ],
    });

    const { project } = await h.projects.rpc.studio_projects_create({ name: "Preview" });
    h.projects.rpc.studio_projects_log_work({ projectId: project.id, threadId: "thr_1", summary: "Ran unit tests" });

    const { preview } = await h.projects.rpc.studio_projects_thread_preview({
      projectId: project.id,
      threadId: "thr_1",
      limit: 10,
    });

    expect(preview.status).toBe("needs-you");
    expect(preview.pendingPrompt).toBe("Deploy now?");
    expect(preview.messages).toHaveLength(2);
    expect(preview.messages[1]?.tools).toEqual(["run_command"]);
    expect(preview.digest.some((d) => d.kind === "worklog" && d.summary === "Ran unit tests")).toBe(true);
  });

  it("supports note CRUD and project archive/delete RPCs", async () => {
    const h = makeHarness();
    const { project } = await h.projects.rpc.studio_projects_create({ name: "RPCs", defaultBotId: "bot_main" });
    expect(project.defaultBotId).toBe("bot_main");

    const { note } = h.projects.rpc.studio_projects_note_create({
      projectId: project.id,
      title: "Ship v2",
      isTask: true,
    });
    expect(note.isTask).toBe(true);
    expect(note.done).toBe(false);

    const { note: doneNote } = h.projects.rpc.studio_projects_note_update({ noteId: note.id, done: true });
    expect(doneNote.done).toBe(true);

    expect(h.projects.rpc.studio_projects_note_delete({ noteId: note.id })).toEqual({ ok: true });
    expect(h.projects.rpc.studio_projects_archive({ projectId: project.id, archived: true })).toEqual({ ok: true });
    expect((await h.projects.rpc.studio_projects_list({ includeArchived: false })).projects).toHaveLength(0);
    expect((await h.projects.rpc.studio_projects_list({ includeArchived: true })).projects).toHaveLength(1);
    expect(h.projects.rpc.studio_projects_delete({ projectId: project.id })).toEqual({ ok: true });
  });
});
