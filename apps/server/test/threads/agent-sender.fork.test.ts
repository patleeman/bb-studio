import { describe, expect, it } from "vitest";
import { listQueuedThreadMessages, markThreadDeleted } from "@bb/db";
import { listEvents } from "@bb/db/testing";
import { turnRequestEventDataSchema } from "@bb/domain";
import {
  CALLER_THREAD_HEADER_NAME,
  CLI_REQUEST_HEADER_NAME,
} from "@bb/config/app-surface";
import { createThreadFromRequest } from "../../src/services/threads/thread-create.js";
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
  seedThread,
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
