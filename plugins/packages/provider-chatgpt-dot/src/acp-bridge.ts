import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const CHATGPT_DOT_MODEL_ID = "chatgpt-dot";
export const CHATGPT_DOT_MODEL_NAME = "ChatGPT Dot";
export const MAX_INLINE_ATTACHMENT_BYTES = 64 * 1024;

export interface PromptAttachment {
  type: string;
  mimeType?: string;
  uri?: string;
  name?: string;
  bytes?: number;
  data?: string;
  text?: string;
  truncated?: boolean;
}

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

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function formatAttachmentSummary(attachment: PromptAttachment): string {
  const primary = attachment.name ?? attachment.uri ?? attachment.mimeType;
  const details: string[] = [];
  if (attachment.mimeType && attachment.mimeType !== primary) {
    details.push(attachment.mimeType);
  }
  if (attachment.truncated && attachment.bytes !== undefined) {
    details.push(`${attachment.bytes} bytes`);
  }
  if (!primary && details.length === 0) {
    return `[Attached ${attachment.type}]`;
  }
  if (!primary) {
    return `[Attached ${attachment.type}: ${details.join(", ")}]`;
  }
  if (details.length === 0) {
    return `[Attached ${attachment.type}: ${primary}]`;
  }
  return `[Attached ${attachment.type}: ${primary} (${details.join(", ")})]`;
}

export function extractPromptPayload(prompt: unknown): {
  text: string;
  attachments: PromptAttachment[];
} {
  if (!Array.isArray(prompt)) {
    return { text: "", attachments: [] };
  }
  const textParts: string[] = [];
  const summaryLines: string[] = [];
  const attachments: PromptAttachment[] = [];

  for (const rawBlock of prompt) {
    if (!rawBlock || typeof rawBlock !== "object" || Array.isArray(rawBlock)) {
      continue;
    }
    const block = rawBlock as Record<string, unknown>;
    const type = nonEmptyString(block.type);
    if (!type) continue;

    if (type === "text") {
      if (typeof block.text === "string") {
        textParts.push(block.text);
      }
      continue;
    }

    const nestedResource =
      type === "resource" &&
      block.resource &&
      typeof block.resource === "object" &&
      !Array.isArray(block.resource)
        ? (block.resource as Record<string, unknown>)
        : undefined;

    const mimeType =
      nonEmptyString(nestedResource?.mimeType) ?? nonEmptyString(block.mimeType);
    const uri = nonEmptyString(nestedResource?.uri) ?? nonEmptyString(block.uri);
    const name =
      nonEmptyString(nestedResource?.name) ??
      nonEmptyString(block.name) ??
      nonEmptyString(block.title);

    const attachment: PromptAttachment = {
      type,
      ...(mimeType !== undefined ? { mimeType } : {}),
      ...(uri !== undefined ? { uri } : {}),
      ...(name !== undefined ? { name } : {}),
    };

    const rawBase64 =
      typeof nestedResource?.blob === "string" && nestedResource.blob.length > 0
        ? nestedResource.blob
        : typeof block.data === "string" && block.data.length > 0
          ? block.data
          : undefined;

    if (rawBase64 !== undefined) {
      const bytes = Buffer.byteLength(rawBase64, "base64");
      attachment.bytes = bytes;
      if (bytes <= MAX_INLINE_ATTACHMENT_BYTES) {
        attachment.data = rawBase64;
      } else {
        attachment.truncated = true;
      }
    } else if (
      typeof nestedResource?.text === "string" &&
      nestedResource.text.length > 0
    ) {
      const bytes = Buffer.byteLength(nestedResource.text, "utf8");
      attachment.bytes = bytes;
      if (bytes <= MAX_INLINE_ATTACHMENT_BYTES) {
        attachment.text = nestedResource.text;
      } else {
        attachment.text = nestedResource.text.slice(0, 4096);
        attachment.truncated = true;
      }
    } else if (
      typeof block.size === "number" &&
      Number.isFinite(block.size) &&
      block.size >= 0
    ) {
      attachment.bytes = Math.floor(block.size);
    }

    attachments.push(attachment);
    summaryLines.push(formatAttachmentSummary(attachment));
  }

  return {
    text: [...textParts, ...summaryLines].join("\n").trim(),
    attachments,
  };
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
    const { text, attachments } = extractPromptPayload(params.prompt);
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
            ...(attachments.length > 0 ? { attachments } : {}),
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
              image: true,
              audio: false,
              embeddedContext: true,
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
