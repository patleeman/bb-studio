import { describe, expect, it } from "vitest";
import { getOwnerUserId, listQueuedThreadMessages, markThreadDeleted } from "@bb/db";
import { listEvents } from "@bb/db/testing";
import {
  encodeClientTurnRequestIdNumber,
  threadScope,
  turnRequestEventDataSchema,
  turnScope,
} from "@bb/domain";
import {
  CALLER_THREAD_HEADER_NAME,
  CLI_REQUEST_HEADER_NAME,
} from "@bb/config/app-surface";
import { createThreadFromRequest } from "../../src/services/threads/thread-create.js";
import { editThreadMessage } from "../../src/services/threads/thread-edit-message.js";
import { waitForQueuedCommand } from "../helpers/commands.js";
import {
  registerHostRpcResponder,
  type HostRpcHandlerResult,
  EMPTY_WORKSPACE_AGENT_CONTEXT,
} from "../helpers/host-rpc.js";
import { readJson } from "../helpers/json.js";
import { textInput } from "../helpers/prompt-input.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedStoredEvent,
  seedThread,
  seedThreadIdentity,
  seedThreadRuntimeState,
  seedTurnStarted,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

const ENVELOPE = "[bb message from thread:";

function seedThreadOnHost(
  harness: TestAppHarness,
  status: "idle" | "active" = "idle",
) {
  const { host, session } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: project.id,
  });
  const thread = seedThread(harness.deps, {
    environmentId: environment.id,
    projectId: project.id,
    providerId: "claude-code",
    status,
  });
  seedThreadRuntimeState(harness.deps, {
    environmentId: environment.id,
    providerThreadId: "provider-thread-self",
    threadId: thread.id,
  });
  const responder = registerHostRpcResponder(harness, {
    hostId: host.id,
    sessionId: session.id,
    handle: ({ command }): HostRpcHandlerResult => {
      if (command.type === "host.read_workspace_agent_context") {
        return { ok: true, result: EMPTY_WORKSPACE_AGENT_CONTEXT };
      }
      if (command.type === "turn.submit") {
        return { ok: true, result: { trace: { spans: [] } } };
      }
      return { ok: true, result: {} };
    },
  });
  return { thread, responder };
}

async function cliSend(
  harness: TestAppHarness,
  threadId: string,
  body: object,
  callerThreadId: string | null,
) {
  const response = await harness.app.request(
    `/api/v1/threads/${threadId}/send`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [CLI_REQUEST_HEADER_NAME]: "1",
        ...(callerThreadId === null
          ? {}
          : { [CALLER_THREAD_HEADER_NAME]: callerThreadId }),
      },
      body: JSON.stringify({ permissionMode: "accept-edits", ...body }),
    },
  );
  expect(
    response.status,
    JSON.stringify(await readJson(response.clone())),
  ).toBe(200);
}

function turnRequests(harness: TestAppHarness, threadId: string) {
  return listEvents(harness.db, { threadId })
    .filter((event) => event.type === "client/turn/requested")
    .map((event) => turnRequestEventDataSchema.parse(JSON.parse(event.data)));
}

describe("bb thread tell from an agent to its own thread (BB Studio)", () => {
  it("is the agent's turn with its own thread as sender, without the agent message prefix, still able to ask", async () => {
    await withTestHarness(async (harness) => {
      const { thread, responder } = seedThreadOnHost(harness);
      await cliSend(
        harness,
        thread.id,
        { mode: "auto", input: textInput("check the build again") },
        thread.id,
      );
      expect(turnRequests(harness, thread.id).at(-1)).toMatchObject({
        initiator: "agent",
        senderThreadId: thread.id,
        input: textInput("check the build again"),
      });
      const submits = responder.requests.filter(
        ({ command }) => command.type === "turn.submit",
      );
      expect(submits).toHaveLength(1);
      const submitted = JSON.stringify(submits[0]?.command);
      expect(submitted).not.toContain(ENVELOPE);
      expect(submitted).toContain('"permissionEscalation":"ask"');
    });
  });

  it("keeps its own thread as sender while queued behind a running turn", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedThreadOnHost(harness, "active");
      seedTurnStarted(harness.deps, { threadId: thread.id, turnId: "turn-1" });
      await cliSend(
        harness,
        thread.id,
        { mode: "queue-if-active", input: textInput("after this turn") },
        thread.id,
      );
      const queued = listQueuedThreadMessages(harness.db, thread.id);
      expect(queued).toHaveLength(1);
      expect(queued[0]?.senderThreadId).toBe(thread.id);
    });
  });

  it("stays the user's message when the CLI runs outside a thread", async () => {
    await withTestHarness(async (harness) => {
      const { thread, responder } = seedThreadOnHost(harness);
      await cliSend(
        harness,
        thread.id,
        { mode: "auto", input: textInput("from a terminal") },
        null,
      );
      expect(turnRequests(harness, thread.id).at(-1)).toMatchObject({
        initiator: "user",
        senderThreadId: null,
        input: textInput("from a terminal"),
      });
      const submitted = JSON.stringify(
        responder.requests.find(({ command }) => command.type === "turn.submit")
          ?.command,
      );
      expect(submitted).toContain('"permissionEscalation":"ask"');
    });
  });

  it("still gives another thread's message the agent prefix and denies its approvals", async () => {
    await withTestHarness(async (harness) => {
      const { thread, responder } = seedThreadOnHost(harness);
      const other = seedThread(harness.deps, {
        environmentId: thread.environmentId,
        projectId: thread.projectId,
      });
      await cliSend(
        harness,
        thread.id,
        {
          mode: "auto",
          senderThreadId: other.id,
          input: textInput("from elsewhere"),
        },
        other.id,
      );
      expect(turnRequests(harness, thread.id).at(-1)).toMatchObject({
        initiator: "agent",
        senderThreadId: other.id,
      });
      const submitted = JSON.stringify(
        responder.requests.find(({ command }) => command.type === "turn.submit")
          ?.command,
      );
      expect(submitted).toContain(`${ENVELOPE}${other.id}]`);
      expect(submitted).toContain('"permissionEscalation":"deny"');
    });
  });
});

describe("bb thread spawn with a prompt from an agent (BB Studio)", () => {
  async function spawn(
    harness: TestAppHarness,
    caller: "live" | "none" | "deleted",
  ) {
    const path = "/tmp/agent-sender-spawn";
    const { host } = seedHostSession(harness.deps, { id: "host-agent-spawn" });
    const { project } = seedProjectWithSource(harness.deps, {
      hostId: host.id,
      path,
    });
    const environment = seedEnvironment(harness.deps, {
      hostId: host.id,
      projectId: project.id,
      path,
    });
    const callerThread = seedThread(harness.deps, {
      projectId: project.id,
      environmentId: environment.id,
    });
    if (caller === "deleted") {
      markThreadDeleted(harness.db, harness.hub, { threadId: callerThread.id });
    }
    const thread = await createThreadFromRequest(harness.deps, {
      createdByUserId: getOwnerUserId(harness.db),
      environment: {
        type: "host",
        hostId: host.id,
        workspace: { type: "unmanaged", path },
      },
      input: textInput("review the diff"),
      origin: "cli",
      projectId: project.id,
      providerId: "codex",
      ...(caller === "none" ? {} : { senderThreadId: callerThread.id }),
      startedOnBehalfOf: null,
    });
    const start = await waitForQueuedCommand(
      harness,
      ({ command }) =>
        command.type === "thread.start" && command.threadId === thread.id,
    );
    return {
      caller: callerThread,
      request: turnRequests(harness, thread.id)[0],
      start: JSON.stringify(start.command),
    };
  }

  it("starts the thread with the calling thread's turn, run as usual, without the agent message prefix, still able to ask", async () => {
    await withTestHarness(async (harness) => {
      const { caller, request, start } = await spawn(harness, "live");
      expect(request).toMatchObject({
        initiator: "agent",
        senderThreadId: caller.id,
        input: textInput("review the diff"),
        target: { kind: "thread-start" },
      });
      expect(start).not.toContain(ENVELOPE);
      expect(start).toContain('"permissionEscalation":"ask"');
      expect(start).not.toContain('"seedWithoutRun":true');
    });
  });

  it("stays the user's when the CLI runs outside a thread", async () => {
    await withTestHarness(async (harness) => {
      const { request } = await spawn(harness, "none");
      expect(request).toMatchObject({
        initiator: "user",
        senderThreadId: null,
      });
    });
  });

  it("stays the user's, and still starts, when the calling thread is deleted", async () => {
    await withTestHarness(async (harness) => {
      const { request } = await spawn(harness, "deleted");
      expect(request).toMatchObject({
        initiator: "user",
        senderThreadId: null,
      });
    });
  });
});

describe("a pending thread's first turn from another thread (BB Studio)", () => {
  async function seedHost(harness: TestAppHarness, id: string) {
    const path = `/tmp/${id}`;
    const { host } = seedHostSession(harness.deps, { id });
    const { project } = seedProjectWithSource(harness.deps, {
      hostId: host.id,
      path,
    });
    const environment = seedEnvironment(harness.deps, {
      hostId: host.id,
      projectId: project.id,
      path,
    });
    return { host, project, environment, path };
  }

  async function startCommand(harness: TestAppHarness, threadId: string) {
    const start = await waitForQueuedCommand(
      harness,
      ({ command }) =>
        command.type === "thread.start" && command.threadId === threadId,
    );
    return JSON.stringify(start.command);
  }

  it("keeps the other thread's prefix and denies its approvals when it starts an idle thread", async () => {
    await withTestHarness(async (harness) => {
      const { host, project, environment, path } = await seedHost(
        harness,
        "host-idle-first-turn",
      );
      const idle = await createThreadFromRequest(harness.deps, {
        createdByUserId: getOwnerUserId(harness.db),
        environment: {
          type: "host",
          hostId: host.id,
          workspace: { type: "unmanaged", path },
        },
        input: [],
        origin: "plugin",
        originPluginId: "studio",
        projectId: project.id,
        providerId: "codex",
        startedOnBehalfOf: null,
      });
      const other = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      await cliSend(
        harness,
        idle.id,
        {
          mode: "auto",
          model: "gpt-5",
          senderThreadId: other.id,
          input: textInput("start on this"),
        },
        other.id,
      );
      expect(turnRequests(harness, idle.id)[0]).toMatchObject({
        initiator: "agent",
        senderThreadId: other.id,
      });
      const start = await startCommand(harness, idle.id);
      expect(start).toContain(`${ENVELOPE}${other.id}]`);
      expect(start).toContain('"permissionEscalation":"deny"');
    });
  });

  it("denies approvals in an agent fork that clones its source's session", async () => {
    await withTestHarness(async (harness) => {
      const { host, project, environment, path } = await seedHost(
        harness,
        "host-agent-fork",
      );
      const source = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      seedThreadIdentity(harness.deps, {
        threadId: source.id,
        providerThreadId: "provider-agent-fork-source",
      });
      seedTurnStarted(harness.deps, {
        threadId: source.id,
        turnId: "turn-agent-fork-source",
        providerThreadId: "provider-agent-fork-source",
      });
      const fork = await createThreadFromRequest(harness.deps, {
        createdByUserId: getOwnerUserId(harness.db),
        environment: {
          type: "host",
          hostId: host.id,
          workspace: { type: "unmanaged", path },
        },
        input: textInput("continue from here"),
        origin: "app",
        originKind: "fork",
        projectId: project.id,
        providerId: "codex",
        sourceThreadId: source.id,
        startedOnBehalfOf: { initiator: "agent", senderThreadId: source.id },
      });
      const start = await startCommand(harness, fork.id);
      expect(start).toContain('"permissionEscalation":"deny"');
    });
  });
});

describe("editing a message as its own thread (BB Studio)", () => {
  it("is the user's edit, as before", async () => {
    await withTestHarness(async (harness) => {
      harness.db.$client
        .prepare(
          "INSERT INTO system_experiments (key, value, updated_at) VALUES ('editMessages', false, 1)",
        )
        .run();
      const { host } = seedHostSession(harness.deps, { id: "host-self-edit" });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/self-edit",
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: "/tmp/self-edit",
        status: "ready",
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      const providerThreadId = "provider-self-edit";
      const turn = turnScope("turn-self-edit");
      const seed = (
        sequence: number,
        type: Parameters<typeof seedStoredEvent>[1]["type"],
        scope: Parameters<typeof seedStoredEvent>[1]["scope"],
        data: Record<string, unknown>,
        extra: Partial<Parameters<typeof seedStoredEvent>[1]> = {},
      ) =>
        seedStoredEvent(harness.deps, {
          threadId: thread.id,
          providerThreadId,
          sequence,
          type,
          scope,
          data,
          ...extra,
        });
      const requestId = encodeClientTurnRequestIdNumber({ value: 2 });
      seed(
        1,
        "thread/identity",
        threadScope(),
        {},
        {
          environmentId: environment.id,
        },
      );
      seed(2, "client/turn/requested", threadScope(), {
        direction: "outbound",
        requestId,
        input: textInput("first message"),
        target: { kind: "thread-start" },
        execution: {
          model: "gpt-5",
          serviceTier: "default",
          reasoningLevel: "medium",
          permissionMode: "full",
          source: "client/turn/requested",
        },
        initiator: "user",
        senderThreadId: null,
        request: { method: "turn/start", params: {} },
        source: "tell",
      });
      seed(3, "turn/started", turn, { providerThreadId });
      seed(4, "turn/input/accepted", turn, {
        providerThreadId,
        clientRequestId: requestId,
      });
      seed(5, "turn/completed", turn, {
        providerThreadId,
        status: "completed",
        providerCheckpointId: "checkpoint-self-edit",
      });

      await expect(
        editThreadMessage(harness.deps, {
          environment,
          senderUserId: null,
          thread,
          payload: {
            operationId: "edit-op-self",
            expectedRequestSequence: 2,
            input: textInput("replacement"),
            permissionMode: "accept-edits",
            senderThreadId: thread.id,
          },
        }),
      ).resolves.toMatchObject({ ok: true });

      expect(turnRequests(harness, thread.id).at(-1)).toMatchObject({
        initiator: "user",
        senderThreadId: null,
        input: textInput("replacement"),
      });
      const start = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.start" && command.threadId === thread.id,
      );
      expect(JSON.stringify(start.command)).toContain(
        '"permissionEscalation":"ask"',
      );
    });
  });
});
