import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const CHATGPT_DOT_MODEL_ID = "chatgpt-dot";
export const CHATGPT_DOT_MODEL_NAME = "ChatGPT Dot";

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface ActiveTurn {
  abortController: AbortController;
  requestId: string | null;
  cancelled: boolean;
}

export interface AcpBridgeOptions {
  bridgeUrl?: string;
  apiKey?: string;
  channel?: string;
  threadId?: string;
  write?: (line: string) => void;
  fetchImpl?: typeof fetch;
}

function extractPromptText(prompt: unknown): string {
  if (!Array.isArray(prompt)) return "";
  const parts: string[] = [];
  for (const block of prompt) {
    if (
      block &&
      typeof block === "object" &&
      (block as Record<string, unknown>).type === "text" &&
      typeof (block as Record<string, unknown>).text === "string"
    ) {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.join("\n").trim();
}

function defaultModelsState() {
  return {
    currentModelId: CHATGPT_DOT_MODEL_ID,
    availableModels: [
      {
        modelId: CHATGPT_DOT_MODEL_ID,
        name: CHATGPT_DOT_MODEL_NAME,
        description: "Personal OpenAI ChatGPT Dot via MCP Events",
      },
    ],
  };
}

function noSubscriptionHelpText(bridgeUrl: string): string {
  return [
    "No ChatGPT Dot is subscribed to this BB Studio bridge yet.",
    "",
    "To connect your ChatGPT Dot:",
    `1. Expose the local bridge (${bridgeUrl}) over HTTPS with OpenAI Secure MCP Tunnel (\`tunnel-client\`) or Tailscale Funnel.`,
    "2. Add the `/mcp` URL in `chatgpt.com/plugins` with OAuth 2.0 PKCE (`client_id: bb-chatgpt-dot`, token auth `none`) and approve with your `ownerKey` from `<dataDir>/chatgpt-dot/config.json`.",
    '3. Ask your ChatGPT Dot to subscribe to `app.message.created` (`channel: "default"`), then retry your message.',
  ].join("\n");
}

interface ParsedSseEvent {
  event: string;
  data: string;
}

async function* iterateSseEvents(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<ParsedSseEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let currentEvent = "message";
  let dataLines: string[] = [];

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const rawLine = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

        if (line === "") {
          if (dataLines.length > 0) {
            yield { event: currentEvent, data: dataLines.join("\n") };
            currentEvent = "message";
            dataLines = [];
          }
        } else if (line.startsWith(":")) {
          // SSE comment / keepalive
        } else if (line.startsWith("event:")) {
          currentEvent = line.slice("event:".length).trim() || "message";
        } else if (line.startsWith("data:")) {
          const val = line.slice("data:".length);
          dataLines.push(val.startsWith(" ") ? val.slice(1) : val);
        }

        newlineIdx = buffer.indexOf("\n");
      }
    }
    if (dataLines.length > 0) {
      yield { event: currentEvent, data: dataLines.join("\n") };
    }
  } finally {
    reader.releaseLock();
  }
}

export function createAcpBridgeHandler(options: AcpBridgeOptions = {}) {
  const bridgeUrl = (
    options.bridgeUrl ??
    process.env.BB_DOT_BRIDGE_URL ??
    "http://127.0.0.1:8765"
  ).replace(/\/+$/u, "");
  const apiKey = options.apiKey ?? process.env.BB_DOT_BRIDGE_API_KEY ?? "";
  const defaultChannel = options.channel ?? "default";
  const threadId = (options.threadId ?? process.env.BB_THREAD_ID)?.trim() || undefined;
  const write =
    options.write ?? ((line: string) => process.stdout.write(line));
  const fetchImpl = options.fetchImpl ?? fetch;

  const sessions = new Map<string, { cwd?: string }>();
  const activeTurns = new Map<string, ActiveTurn>();

  const send = (payload: Record<string, unknown>): void => {
    write(`${JSON.stringify(payload)}\n`);
  };

  const sendResult = (id: string | number | null, result: unknown): void => {
    send({ jsonrpc: "2.0", id, result });
  };

  const sendError = (
    id: string | number | null,
    code: number,
    message: string,
  ): void => {
    send({ jsonrpc: "2.0", id, error: { code, message } });
  };

  const sendSessionUpdate = (
    sessionId: string,
    update: Record<string, unknown>,
  ): void => {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update },
    });
  };

  const sendThoughtChunk = (sessionId: string, text: string): void => {
    sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text },
    });
  };

  const sendMessageChunk = (sessionId: string, text: string): void => {
    sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text },
    });
  };

  const cancelRemoteRequest = async (requestId: string): Promise<void> => {
    try {
      await fetchImpl(
        `${bridgeUrl}/local/requests/${encodeURIComponent(requestId)}/cancel`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: "{}",
          signal: AbortSignal.timeout(5_000),
        },
      );
    } catch {
      // Best-effort cancellation
    }
  };

  const handlePrompt = async (
    id: string | number | null,
    params: Record<string, unknown>,
  ): Promise<void> => {
    const sessionId =
      typeof params.sessionId === "string" && params.sessionId.length > 0
        ? params.sessionId
        : `dot_${randomUUID()}`;
    const text = extractPromptText(params.prompt);
    if (!text) {
      sendMessageChunk(sessionId, "Empty prompt received.");
      sendResult(id, { stopReason: "end_turn" });
      return;
    }

    const abortController = new AbortController();
    const turn: ActiveTurn = {
      abortController,
      requestId: null,
      cancelled: false,
    };
    activeTurns.set(sessionId, turn);

    const sessionMeta = sessions.get(sessionId);

    try {
      const response = await fetchImpl(`${bridgeUrl}/local/requests`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          text,
          channel: defaultChannel,
          metadata: {
            sessionId,
            ...(sessionMeta?.cwd ? { cwd: sessionMeta.cwd } : {}),
            ...(threadId ? { threadId } : {}),
          },
          stream: true,
        }),
        signal: abortController.signal,
      });

      if (response.status === 409) {
        sendMessageChunk(sessionId, noSubscriptionHelpText(bridgeUrl));
        sendResult(id, { stopReason: "end_turn" });
        return;
      }

      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        sendError(
          id,
          -32603,
          `ChatGPT Dot bridge error (HTTP ${response.status})${errorText ? `: ${errorText}` : ""}`,
        );
        return;
      }

      if (!response.body) {
        sendError(id, -32603, "ChatGPT Dot bridge returned an empty stream.");
        return;
      }

      let replied = false;
      let cancelled = false;
      let failedError: string | null = null;

      for await (const sse of iterateSseEvents(response.body)) {
        let data: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(sse.data) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            data = parsed as Record<string, unknown>;
          }
        } catch {
          // Ignore malformed event data
        }

        if (sse.event === "request") {
          if (typeof data.request_id === "string") {
            turn.requestId = data.request_id;
          }
        } else if (sse.event === "progress") {
          if (typeof data.text === "string" && data.text.length > 0) {
            sendThoughtChunk(sessionId, `${data.text}\n`);
          }
        } else if (sse.event === "reply") {
          if (typeof data.text === "string" && data.text.length > 0) {
            sendMessageChunk(sessionId, data.text);
          }
          replied = true;
          break;
        } else if (sse.event === "cancelled") {
          cancelled = true;
          break;
        } else if (sse.event === "failed" || sse.event === "error") {
          failedError =
            typeof data.message === "string"
              ? data.message
              : typeof data.error === "string"
                ? data.error
                : "ChatGPT Dot request failed.";
          break;
        }
      }

      if (turn.cancelled || cancelled) {
        sendResult(id, { stopReason: "cancelled" });
        return;
      }

      if (failedError) {
        sendMessageChunk(
          sessionId,
          `ChatGPT Dot delivery failed: ${failedError}`,
        );
        sendResult(id, { stopReason: "end_turn" });
        return;
      }

      if (!replied) {
        sendMessageChunk(
          sessionId,
          "ChatGPT Dot stream closed before a final reply was received.",
        );
      }
      sendResult(id, { stopReason: "end_turn" });
    } catch (error) {
      if (turn.cancelled || abortController.signal.aborted) {
        sendResult(id, { stopReason: "cancelled" });
        return;
      }
      const message =
        error instanceof Error ? error.message : String(error);
      sendError(
        id,
        -32603,
        `Failed to reach local ChatGPT Dot bridge at ${bridgeUrl}: ${message}`,
      );
    } finally {
      if (activeTurns.get(sessionId) === turn) {
        activeTurns.delete(sessionId);
      }
    }
  };

  const handleLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(trimmed) as JsonRpcMessage;
    } catch {
      return;
    }

    if (!msg || typeof msg.method !== "string") {
      return;
    }

    const id = msg.id ?? null;
    const params = msg.params ?? {};

    switch (msg.method) {
      case "initialize": {
        sendResult(id, {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: {
              image: false,
              audio: false,
              embeddedContext: false,
            },
          },
          agentInfo: {
            name: "bb-chatgpt-dot",
            title: CHATGPT_DOT_MODEL_NAME,
            version: "0.1.0",
          },
          authMethods: [],
        });
        return;
      }

      case "session/new": {
        const sessionId = `dot_${randomUUID()}`;
        const cwd = typeof params.cwd === "string" ? params.cwd : undefined;
        sessions.set(sessionId, { ...(cwd ? { cwd } : {}) });
        sendResult(id, {
          sessionId,
          models: defaultModelsState(),
        });
        return;
      }

      case "session/load": {
        const sessionId =
          typeof params.sessionId === "string" && params.sessionId.length > 0
            ? params.sessionId
            : `dot_${randomUUID()}`;
        const cwd = typeof params.cwd === "string" ? params.cwd : undefined;
        sessions.set(sessionId, { ...(cwd ? { cwd } : {}) });
        sendResult(id, {
          models: defaultModelsState(),
        });
        return;
      }

      case "session/set_model":
      case "session/set_config_option": {
        sendResult(id, {
          models: defaultModelsState(),
        });
        return;
      }

      case "session/prompt": {
        void handlePrompt(id, params);
        return;
      }

      case "session/cancel": {
        const sessionId =
          typeof params.sessionId === "string" ? params.sessionId : "";
        const active = activeTurns.get(sessionId);
        if (active) {
          active.cancelled = true;
          active.abortController.abort();
          if (active.requestId) {
            void cancelRemoteRequest(active.requestId);
          }
        }
        return;
      }

      default: {
        if (msg.id !== undefined) {
          sendError(id, -32601, `Method "${msg.method}" is not supported.`);
        }
      }
    }
  };

  const close = (): void => {
    for (const turn of activeTurns.values()) {
      turn.cancelled = true;
      turn.abortController.abort();
    }
    activeTurns.clear();
  };

  return { handleLine, close };
}

export function runAcpStdioBridge(options: AcpBridgeOptions = {}): void {
  const handler = createAcpBridgeHandler(options);
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    handler.handleLine(line);
  });

  rl.on("close", () => {
    handler.close();
    process.exit(0);
  });

  const shutdown = (): void => {
    handler.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

const isDirectAcpBridgeEntry =
  typeof process.argv[1] === "string" &&
  fileURLToPath(import.meta.url) === process.argv[1] &&
  /(?:^|[\\/])acp-bridge\.(?:ts|mjs|js)$/u.test(process.argv[1]);

if (isDirectAcpBridgeEntry) {
  runAcpStdioBridge();
}
