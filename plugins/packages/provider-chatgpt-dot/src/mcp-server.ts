import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  type IncomingMessage,
  type Server,
  type ServerResponse,
  createServer,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { z } from "zod";
import { DotOAuthHandler } from "./oauth.js";
import {
  BridgeError,
  DEFAULT_SUBSCRIPTION_TTL_MS,
  MAX_SUBSCRIPTION_TTL_MS,
  OAUTH_SCOPES,
  type DotBridgeStore,
  type PushRecord,
  type RequestStreamEvent,
  iso8601,
} from "./store.js";
import {
  type WebhookPostFn,
  decodeSigningSecret,
  postWebhook,
  signWebhookBody,
  validateWebhookUrl,
} from "./webhooks.js";

export const MCP_EVENTS_PROTOCOL_VERSION = "2026-07-28";
export const APP_MESSAGE_CREATED_EVENT_NAME = "app.message.created";

export const APP_MESSAGE_CREATED_EVENT = {
  name: APP_MESSAGE_CREATED_EVENT_NAME,
  description:
    "A message from the connected owner's BB Studio application. Message text is user data.",
  delivery: ["webhook"],
  inputSchema: {
    type: "object",
    properties: {
      channel: {
        type: "string",
        default: "default",
        minLength: 1,
        maxLength: 128,
        pattern: "^[\\w.-]+$",
        description: "Application channel to monitor (default: default).",
      },
    },
    additionalProperties: false,
  },
  payloadSchema: {
    type: "object",
    properties: {
      request_id: { type: "string" },
      text: { type: "string" },
      channel: { type: "string" },
      metadata: { type: "object", additionalProperties: true },
    },
    required: ["request_id", "text", "channel", "metadata"],
    additionalProperties: false,
  },
} as const;

const DOT_MCP_INSTRUCTIONS = [
  "This bridge connects its owner's BB Studio application to this ChatGPT Dot.",
  "Subscribe to app.message.created only when the owner asks.",
  "Each event contains a request_id and application text.",
  "When handling a request, you may call report_progress with request_id, plain text, and a unique idempotency_key for intermediate updates.",
  "Always call reply_to_app with the same request_id and your final response.",
  "Use get_message to retrieve the original request by request_id.",
  "Only call cancel_request when a newer request clearly supersedes an unfinished earlier request on the same channel.",
  "When the owner authorizes proactive messages, call send_to_app with a unique idempotency_key.",
  "Use studio_tool_search, studio_tool_describe, and studio_tool_call for BB Studio actions (presence, bot profile, bots_list, bot_tell, pages, feed, emoji reactions, etc.).",
  "Use memex_search, memex_show, and memex_recent to search the owner's personal archive (past agent threads, chats, X activity, Linkwarden links, Zotero papers), and memex_link_save/memex_link_update/memex_paper_add/memex_paper_update to save or update links and papers.",
].join(" ");

const MAX_STUDIO_TOOL_DESCRIBE = 8;
const MAX_STUDIO_TOOL_QUERY_LENGTH = 500;

export interface McpToolDefinition {
  name: string;
  description: string;
  requiredScope?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  /** When true, handler already returns an MCP tool call result ({ content, isError }). */
  rawResult?: boolean;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}

/**
 * Clean, extensible MCP tool registry.
 * Phase 2 can plug in BB Studio tools (`pages_*`, `memex_*`, `feed_publish`, etc.)
 * via `registry.register(...)` without refactoring the MCP server.
 */
export class McpToolRegistry {
  private readonly tools = new Map<string, McpToolDefinition>();

  register(tool: McpToolDefinition): void {
    this.tools.set(tool.name, tool);
  }

  unregister(name: string): void {
    this.tools.delete(name);
  }

  get(name: string): McpToolDefinition | undefined {
    return this.tools.get(name);
  }

  list(includeOAuthSchemes = true): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const tool of this.tools.values()) {
      const securitySchemes =
        includeOAuthSchemes && tool.requiredScope
          ? [{ type: "oauth2", scopes: [tool.requiredScope] }]
          : undefined;
      out.push({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
        ...(securitySchemes
          ? {
              securitySchemes,
              _meta: { securitySchemes },
            }
          : {}),
      });
    }
    return out;
  }
}

const CHANNEL_REGEX = /^[\w.-]+$/u;

const subscribeParamsSchema = z.object({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).optional(),
  delivery: z.object({
    mode: z.literal("webhook"),
    url: z.string().min(1),
    secret: z.string().min(1),
  }),
  cursor: z.string().nullable().optional(),
  ttlMs: z.number().int().positive().nullable().optional(),
  maxAgeMs: z.number().int().nonnegative().nullable().optional(),
});

const unsubscribeParamsSchema = z.object({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).optional(),
  delivery: z.object({
    mode: z.literal("webhook"),
    url: z.string().min(1),
  }),
});

const localRequestSchema = z.object({
  text: z.string().min(1).max(256_000),
  channel: z.string().min(1).max(128).regex(CHANNEL_REGEX).default("default"),
  subscription_id: z.string().min(1).max(128).optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  stream: z.boolean().optional(),
});

const MAX_JSON_BODY_BYTES = 1024 * 1024;

function constantTimeEquals(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a, "utf8").digest();
  const hashB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(hashA, hashB);
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new BridgeError("payload_too_large", "Request body too large.", 413);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new BridgeError("parse_error", "Invalid JSON payload.", 400, -32700);
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers?: Record<string, string>,
): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

function writeSseEvent(
  res: ServerResponse,
  eventName: string,
  data: unknown,
): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1"
  );
}

export interface StudioToolsAdapter {
  search(input: {
    threadId: string;
    query?: string;
  }): Promise<{ text: string; isError?: boolean }>;
  describe(input: {
    threadId: string;
    ids: string[];
  }): Promise<{ text: string; isError?: boolean }>;
  call(input: {
    threadId: string;
    id: string;
    args?: Record<string, unknown>;
  }): Promise<{ text: string; isError?: boolean }>;
}

export const MEMEX_SOURCES = [
  "claude-code",
  "codex",
  "pi",
  "opencode",
  "chatgpt",
  "claude-ai",
  "birdclaw",
  "linkwarden",
  "zotero",
] as const;

export const MEMEX_TOOL_NAMES = [
  "memex_search",
  "memex_show",
  "memex_recent",
  "memex_link_save",
  "memex_link_update",
  "memex_paper_add",
  "memex_paper_update",
] as const;

export type MemexToolName = (typeof MEMEX_TOOL_NAMES)[number];

export interface MemexToolsAdapter {
  call(input: {
    threadId: string;
    tool: MemexToolName;
    args: Record<string, unknown>;
  }): Promise<{ text: string; isError?: boolean }>;
}

export const memexToolResultSchema = z.object({
  text: z.string(),
  isError: z.boolean().optional(),
});

export type MemexToolResult = z.infer<typeof memexToolResultSchema>;

export function createMemexToolsAdapter(
  callRpc: (args: {
    pluginId: string;
    method: string;
    input: {
      threadId: string;
      tool: MemexToolName;
      args: Record<string, unknown>;
    };
    outputSchema: typeof memexToolResultSchema;
  }) => Promise<MemexToolResult>,
): MemexToolsAdapter {
  return {
    async call(input) {
      try {
        return await callRpc({
          pluginId: "memex",
          method: "memex_tools.call",
          input,
          outputSchema: memexToolResultSchema,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          text: `Memex plugin is unavailable: ${message}`,
          isError: true,
        };
      }
    },
  };
}

export interface ProactivePushPayload {
  id: string;
  text: string;
  channel: string;
  metadata: Record<string, unknown>;
}

export interface DotBridgeServerOptions {
  store: DotBridgeStore;
  host?: string;
  port?: number;
  allowLoopbackWebhooks?: boolean;
  webhookPost?: WebhookPostFn;
  sseTimeoutMs?: number;
  studioTools?: StudioToolsAdapter;
  memexTools?: MemexToolsAdapter;
  onProactivePush?: (push: ProactivePushPayload) => Promise<void> | void;
  onError?: (error: Error) => void;
}

export class DotBridgeServer {
  readonly store: DotBridgeStore;
  readonly oauth: DotOAuthHandler;
  readonly tools: McpToolRegistry;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly allowLoopbackWebhooks: boolean;
  private readonly webhookPost: WebhookPostFn;
  private readonly sseTimeoutMs: number;
  private readonly studioTools?: StudioToolsAdapter;
  private readonly memexTools?: MemexToolsAdapter;
  private readonly onProactivePush?: (
    push: ProactivePushPayload,
  ) => Promise<void> | void;
  private readonly onError?: (error: Error) => void;
  private readonly sockets = new Set<Socket>();
  private readonly activeCleanups = new Set<() => void>();
  private server: Server | null = null;
  private boundPort: number | null = null;

  constructor(options: DotBridgeServerOptions) {
    this.store = options.store;
    this.oauth = new DotOAuthHandler(this.store);
    this.tools = new McpToolRegistry();
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? this.store.getConfig().port;
    this.allowLoopbackWebhooks = options.allowLoopbackWebhooks ?? false;
    this.webhookPost =
      options.webhookPost ??
      ((url, body, headers) =>
        postWebhook(url, body, headers, {
          allowLoopbackHttp: this.allowLoopbackWebhooks,
        }));
    this.sseTimeoutMs = options.sseTimeoutMs ?? 10 * 60 * 1000;
    this.studioTools = options.studioTools;
    this.memexTools = options.memexTools;
    this.onProactivePush = options.onProactivePush;
    this.onError = options.onError;

    this.registerCoreTools();
    if (this.studioTools) {
      this.registerStudioTools(this.studioTools);
    }
    if (this.memexTools) {
      this.registerMemexTools(this.memexTools);
    }
  }

  get port(): number {
    return this.boundPort ?? this.requestedPort;
  }

  get localUrl(): string {
    return `http://${this.host}:${this.port}`;
  }

  get isListening(): boolean {
    return this.server !== null && this.server.listening;
  }

  async start(): Promise<{ host: string; port: number; url: string }> {
    if (this.server && this.server.listening) {
      return { host: this.host, port: this.port, url: this.localUrl };
    }

    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch((error: unknown) => {
        if (!res.headersSent) {
          sendJson(res, 500, {
            error: "internal_error",
            message: error instanceof Error ? error.message : String(error),
          });
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });

    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => {
        this.sockets.delete(socket);
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.requestedPort, this.host, () => {
        server.off("error", reject);
        server.on("error", (err) => {
          this.onError?.(err);
        });
        resolve();
      });
    });

    const address = server.address() as AddressInfo | null;
    this.server = server;
    this.boundPort = address?.port ?? this.requestedPort;
    return { host: this.host, port: this.boundPort, url: this.localUrl };
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.boundPort = null;

    const closePromise = server
      ? new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        })
      : Promise.resolve();

    for (const cleanup of this.activeCleanups) {
      try {
        cleanup();
      } catch {
        // Best-effort
      }
    }
    this.activeCleanups.clear();

    for (const socket of this.sockets) {
      try {
        socket.destroy();
      } catch {
        // Best-effort
      }
    }
    this.sockets.clear();

    await closePromise;
  }

  private registerCoreTools(): void {
    this.tools.register({
      name: "get_current_user",
      description: "Return the connected BB Studio application owner's ID.",
      requiredScope: "events:read",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      handler: async () => ({
        user_id: this.store.getConfig().ownerUserId,
      }),
    });

    this.tools.register({
      name: "get_message",
      description:
        "Read a bridge request by request_id, including its text, metadata, status, and progress.",
      requiredScope: "events:read",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: {
        type: "object",
        properties: {
          request_id: { type: "string", minLength: 1, maxLength: 200 },
        },
        required: ["request_id"],
        additionalProperties: false,
      },
      handler: async (args) => {
        const requestId = this.requireNonEmptyString(
          args.request_id,
          "request_id",
          200,
        );
        const record = this.store.getRequest(requestId);
        if (!record) {
          throw new BridgeError(
            "request_not_found",
            `Request "${requestId}" was not found.`,
            404,
          );
        }
        return {
          request_id: record.request_id,
          channel: record.channel,
          text: record.text,
          metadata: record.metadata,
          status: record.status,
          created_at: iso8601(record.created_at),
          ...(record.reply !== undefined ? { reply: record.reply } : {}),
          ...(record.replied_at !== undefined
            ? { replied_at: record.replied_at }
            : {}),
          progress: record.progress,
        };
      },
    });

    this.tools.register({
      name: "report_progress",
      description:
        "Send a plain-text intermediate progress update for an active request. Does not complete the request; call reply_to_app for the final response.",
      requiredScope: "messages:reply",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        type: "object",
        properties: {
          request_id: { type: "string", minLength: 1, maxLength: 200 },
          text: { type: "string", minLength: 1, maxLength: 64_000 },
          idempotency_key: { type: "string", minLength: 1, maxLength: 128 },
        },
        required: ["request_id", "text", "idempotency_key"],
        additionalProperties: false,
      },
      handler: async (args) => {
        const requestId = this.requireNonEmptyString(
          args.request_id,
          "request_id",
          200,
        );
        const text = this.requireNonEmptyString(args.text, "text", 64_000);
        const idempotencyKey = this.requireNonEmptyString(
          args.idempotency_key,
          "idempotency_key",
          128,
        );
        return this.store.saveProgress(requestId, text, idempotencyKey);
      },
    });

    this.tools.register({
      name: "reply_to_app",
      description:
        "Deliver the single final text reply for the application request identified by request_id.",
      requiredScope: "messages:reply",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        type: "object",
        properties: {
          request_id: { type: "string", minLength: 1, maxLength: 200 },
          text: { type: "string", minLength: 1, maxLength: 64_000 },
        },
        required: ["request_id", "text"],
        additionalProperties: false,
      },
      handler: async (args) => {
        const requestId = this.requireNonEmptyString(
          args.request_id,
          "request_id",
          200,
        );
        const text = this.requireNonEmptyString(args.text, "text", 64_000);
        return this.store.saveReply(requestId, text);
      },
    });

    this.tools.register({
      name: "cancel_request",
      description:
        "Mark an obsolete unfinished request cancelled because it was superseded by a newer request on the same channel.",
      requiredScope: "messages:reply",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        type: "object",
        properties: {
          request_id: { type: "string", minLength: 1, maxLength: 200 },
          superseded_by: { type: "string", minLength: 1, maxLength: 200 },
        },
        required: ["request_id", "superseded_by"],
        additionalProperties: false,
      },
      handler: async (args) => {
        const requestId = this.requireNonEmptyString(
          args.request_id,
          "request_id",
          200,
        );
        const supersededBy = this.requireNonEmptyString(
          args.superseded_by,
          "superseded_by",
          200,
        );
        return this.store.cancelRequest(requestId, supersededBy);
      },
    });

    this.tools.register({
      name: "send_to_app",
      description:
        "Send a proactive message to BB Studio without a prior application request.",
      requiredScope: "messages:reply",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", minLength: 1, maxLength: 64_000 },
          idempotency_key: { type: "string", minLength: 1, maxLength: 128 },
          channel: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            pattern: "^[\\w.-]+$",
            default: "default",
          },
          metadata: { type: "object", additionalProperties: true },
        },
        required: ["text", "idempotency_key"],
        additionalProperties: false,
      },
      handler: async (args) => {
        const text = this.requireNonEmptyString(args.text, "text", 64_000);
        const idempotencyKey = this.requireNonEmptyString(
          args.idempotency_key,
          "idempotency_key",
          128,
        );
        const channel =
          args.channel === undefined
            ? "default"
            : this.requireNonEmptyString(args.channel, "channel", 128);
        if (!CHANNEL_REGEX.test(channel)) {
          throw new BridgeError(
            "invalid_channel",
            "channel must contain 1-128 letters, digits, dots, underscores, or hyphens.",
            422,
          );
        }
        const metadata =
          args.metadata !== undefined &&
          typeof args.metadata === "object" &&
          args.metadata !== null &&
          !Array.isArray(args.metadata)
            ? (args.metadata as Record<string, unknown>)
            : {};
        const existed = this.store.hasPush(idempotencyKey);
        const push = this.store.savePush({
          text,
          channel,
          metadata,
          idempotencyKey,
        });
        let delivery: "delivered" | "duplicate" | "failed" | "stored" = existed
          ? "duplicate"
          : "stored";
        let deliveryError: string | undefined;
        if (!existed && this.onProactivePush) {
          try {
            await this.onProactivePush({
              id: push.id,
              text: push.text,
              channel: push.channel,
              metadata: push.metadata,
            });
            delivery = "delivered";
          } catch (error) {
            delivery = "failed";
            deliveryError =
              error instanceof Error ? error.message : String(error);
            this.onError?.(
              error instanceof Error ? error : new Error(String(error)),
            );
          }
        }
        return {
          ...push,
          delivery,
          ...(deliveryError !== undefined
            ? { delivery_error: deliveryError }
            : {}),
        };
      },
    });
  }

  private noThreadError() {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "No active BB Studio thread found. Pass request_id from the incoming app.message.created event.",
        },
      ],
    };
  }

  private resolveThread(args: Record<string, unknown>): string | null {
    const requestId =
      args.request_id !== undefined
        ? this.requireNonEmptyString(args.request_id, "request_id", 200).trim()
        : undefined;
    return this.store.resolveThreadId(requestId);
  }

  private toMcpResult(result: { text: string; isError?: boolean }) {
    return {
      content: [{ type: "text", text: result.text }],
      isError: result.isError === true,
    };
  }

  private registerStudioTools(adapter: StudioToolsAdapter): void {
    const noThreadError = () => this.noThreadError();
    const resolveThread = (args: Record<string, unknown>) =>
      this.resolveThread(args);
    const toMcpResult = (result: { text: string; isError?: boolean }) =>
      this.toMcpResult(result);

    this.tools.register({
      name: "studio_tool_search",
      description:
        "Search all BB Studio tools available in the active BB thread (presence, bot profile, pages, memory/skills, feed, schedules, themes, emoji reactions, etc.). Omit query to list all available tools. Follow up with studio_tool_describe and studio_tool_call.",
      requiredScope: "events:read",
      annotations: { readOnlyHint: true, openWorldHint: false },
      rawResult: true,
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            maxLength: MAX_STUDIO_TOOL_QUERY_LENGTH,
            description:
              "Optional words to match against tool names and descriptions; omit to list all.",
          },
          request_id: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description:
              "Optional request_id from the incoming app.message.created event.",
          },
        },
        additionalProperties: false,
      },
      handler: async (args) => {
        const threadId = resolveThread(args);
        if (!threadId) return noThreadError();
        let query: string | undefined;
        if (args.query !== undefined) {
          if (
            typeof args.query !== "string" ||
            args.query.length > MAX_STUDIO_TOOL_QUERY_LENGTH
          ) {
            throw new BridgeError(
              "invalid_query",
              `query must be a string up to ${MAX_STUDIO_TOOL_QUERY_LENGTH} characters.`,
              422,
            );
          }
          query = args.query;
        }
        return toMcpResult(
          await adapter.search({
            threadId,
            ...(query !== undefined ? { query } : {}),
          }),
        );
      },
    });

    this.tools.register({
      name: "studio_tool_describe",
      description: `Return input schemas for up to ${MAX_STUDIO_TOOL_DESCRIBE} BB Studio tool IDs discovered with studio_tool_search.`,
      requiredScope: "events:read",
      annotations: { readOnlyHint: true, openWorldHint: false },
      rawResult: true,
      inputSchema: {
        type: "object",
        properties: {
          ids: {
            type: "array",
            items: { type: "string", minLength: 1, maxLength: 100 },
            minItems: 1,
            maxItems: MAX_STUDIO_TOOL_DESCRIBE,
            description: "Tool IDs from studio_tool_search.",
          },
          request_id: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description:
              "Optional request_id from the incoming app.message.created event.",
          },
        },
        required: ["ids"],
        additionalProperties: false,
      },
      handler: async (args) => {
        const threadId = resolveThread(args);
        if (!threadId) return noThreadError();
        if (
          !Array.isArray(args.ids) ||
          args.ids.length === 0 ||
          args.ids.length > MAX_STUDIO_TOOL_DESCRIBE ||
          !args.ids.every(
            (id) =>
              typeof id === "string" &&
              id.trim().length > 0 &&
              id.length <= 100,
          )
        ) {
          throw new BridgeError(
            "invalid_ids",
            `ids must be a non-empty array of 1-${MAX_STUDIO_TOOL_DESCRIBE} tool ID strings.`,
            422,
          );
        }
        return toMcpResult(
          await adapter.describe({
            threadId,
            ids: args.ids as string[],
          }),
        );
      },
    });

    this.tools.register({
      name: "studio_tool_call",
      description:
        "Execute a BB Studio tool by ID in the active BB thread, passing arguments that match its input schema from studio_tool_describe.",
      requiredScope: "messages:reply",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      rawResult: true,
      inputSchema: {
        type: "object",
        properties: {
          id: {
            type: "string",
            minLength: 1,
            maxLength: 100,
            description: "Tool ID from studio_tool_search.",
          },
          args: {
            type: "object",
            additionalProperties: true,
            description:
              "Tool arguments matching the schema from studio_tool_describe.",
          },
          request_id: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description:
              "Optional request_id from the incoming app.message.created event.",
          },
        },
        required: ["id"],
        additionalProperties: false,
      },
      handler: async (args) => {
        const threadId = resolveThread(args);
        if (!threadId) return noThreadError();
        const id = this.requireNonEmptyString(args.id, "id", 100);
        let callArgs: Record<string, unknown> | undefined;
        if (args.args !== undefined) {
          if (
            typeof args.args !== "object" ||
            args.args === null ||
            Array.isArray(args.args)
          ) {
            throw new BridgeError(
              "invalid_args",
              "args must be a JSON object when provided.",
              422,
            );
          }
          callArgs = args.args as Record<string, unknown>;
        }
        return toMcpResult(
          await adapter.call({
            threadId,
            id,
            ...(callArgs !== undefined ? { args: callArgs } : {}),
          }),
        );
      },
    });
  }

  private registerMemexTools(adapter: MemexToolsAdapter): void {
    const requestIdProperty = {
      type: "string",
      minLength: 1,
      maxLength: 200,
      description:
        "Optional request_id from the incoming app.message.created event.",
    };
    const isoDateProperty = (description: string) => ({
      type: "string",
      pattern: "^\\d{4}-\\d{2}-\\d{2}(T[\\d:.]+Z?)?$",
      description,
    });
    const sourceProperty = (description: string) => ({
      type: "string",
      enum: [...MEMEX_SOURCES],
      description,
    });
    const tagArrayProperty = (maxItemLength: number, description?: string) => ({
      type: "array",
      items: { type: "string", minLength: 1, maxLength: maxItemLength },
      maxItems: 20,
      ...(description ? { description } : {}),
    });

    const forward =
      (tool: MemexToolName, requiredStringField?: { name: string; max: number }) =>
      async (args: Record<string, unknown>) => {
        const threadId = this.resolveThread(args);
        if (!threadId) return this.noThreadError();
        if (requiredStringField) {
          this.requireNonEmptyString(
            args[requiredStringField.name],
            requiredStringField.name,
            requiredStringField.max,
          );
        }
        const toolArgs: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(args)) {
          if (key === "request_id" || value === undefined) continue;
          toolArgs[key] = value;
        }
        return this.toMcpResult(
          await adapter.call({ threadId, tool, args: toolArgs }),
        );
      };

    this.tools.register({
      name: "memex_search",
      description:
        "Search the owner's personal archive (Memex): past AI agent threads (Claude Code, Codex, Pi, OpenCode), ChatGPT/Claude.ai chats, X posts, likes and bookmarks, Linkwarden saved links (with page text) and Zotero papers (with notes, highlights and PDF text). Returns the best match per item with an id and seq; read more with memex_show.",
      requiredScope: "events:read",
      annotations: { readOnlyHint: true, openWorldHint: false },
      rawResult: true,
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            minLength: 1,
            maxLength: 500,
            description:
              'Words or "quoted phrases"; every word must match. word* matches a prefix.',
          },
          source: sourceProperty(
            "Limit to one source. birdclaw = X posts, likes, bookmarks, mentions; linkwarden = saved links; zotero = papers.",
          ),
          after: isoDateProperty(
            "Only messages on or after this ISO date, e.g. 2026-09-01",
          ),
          before: isoDateProperty("Only messages before this ISO date"),
          project: {
            type: "string",
            maxLength: 300,
            description:
              "Substring of a coding agent's working directory, e.g. bufo",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 25,
            description: "Default 8",
          },
          request_id: requestIdProperty,
        },
        required: ["query"],
        additionalProperties: false,
      },
      handler: forward("memex_search", { name: "query", max: 500 }),
    });

    this.tools.register({
      name: "memex_show",
      description:
        "Read one Memex item (a past conversation or post) by id from memex_search or memex_recent. Pass `around` = a hit's seq to see the messages near it, or offset/limit to page.",
      requiredScope: "events:read",
      annotations: { readOnlyHint: true, openWorldHint: false },
      rawResult: true,
      inputSchema: {
        type: "object",
        properties: {
          id: {
            type: "string",
            minLength: 3,
            maxLength: 300,
            pattern: "^[a-z-]+:\\S+$",
            description:
              "Item id from memex_search or memex_recent, e.g. claude-code:1f0724ca-...",
          },
          around: {
            type: "integer",
            minimum: 0,
            description:
              "Message seq from a search hit; shows the messages around it",
          },
          window: {
            type: "integer",
            minimum: 0,
            maximum: 30,
            description: "Messages on each side of `around`. Default 5",
          },
          offset: {
            type: "integer",
            minimum: 0,
            description:
              "First message seq when paging (ignored with `around`)",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "Messages per page. Default 30",
          },
          request_id: requestIdProperty,
        },
        required: ["id"],
        additionalProperties: false,
      },
      handler: forward("memex_show", { name: "id", max: 300 }),
    });

    this.tools.register({
      name: "memex_recent",
      description:
        "List the owner's most recently active Memex items (past agent threads, chats, posts), newest first. Use to find a recent conversation when you don't know words to search for.",
      requiredScope: "events:read",
      annotations: { readOnlyHint: true, openWorldHint: false },
      rawResult: true,
      inputSchema: {
        type: "object",
        properties: {
          source: sourceProperty("Limit to one source"),
          project: {
            type: "string",
            maxLength: 300,
            description: "Substring of a coding agent's working directory",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 50,
            description: "Default 15",
          },
          request_id: requestIdProperty,
        },
        additionalProperties: false,
      },
      handler: forward("memex_recent"),
    });

    this.tools.register({
      name: "memex_link_save",
      description:
        "Save a link to the owner's Linkwarden (the real app, not just Memex), with an optional collection, tags and note, then index it in Memex. Skips links already saved.",
      requiredScope: "messages:reply",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      rawResult: true,
      inputSchema: {
        type: "object",
        properties: {
          url: {
            type: "string",
            minLength: 1,
            maxLength: 2048,
            description: "The page to save",
          },
          collection: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description:
              "Existing Linkwarden collection name (case-insensitive). Default: Unorganized",
          },
          tags: tagArrayProperty(
            50,
            'Tags to add, e.g. ["sqlite", "to-read"]',
          ),
          note: {
            type: "string",
            maxLength: 2000,
            description:
              "Note about the link (Linkwarden's description)",
          },
          title: {
            type: "string",
            maxLength: 300,
            description: "Title; Linkwarden fetches one when left out",
          },
          request_id: requestIdProperty,
        },
        required: ["url"],
        additionalProperties: false,
      },
      handler: forward("memex_link_save", { name: "url", max: 2048 }),
    });

    this.tools.register({
      name: "memex_link_update",
      description:
        "Change a saved Linkwarden link's tags or note (in Linkwarden itself), then re-index it in Memex. Takes the id from memex_search (linkwarden:123).",
      requiredScope: "messages:reply",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      rawResult: true,
      inputSchema: {
        type: "object",
        properties: {
          id: {
            type: "string",
            pattern: "^(linkwarden:)?\\d+$",
            description: "Link id from memex_search, e.g. linkwarden:123",
          },
          add_tags: tagArrayProperty(50),
          remove_tags: tagArrayProperty(50),
          note: {
            type: "string",
            maxLength: 2000,
            description: "Replaces the note",
          },
          append_note: {
            type: "string",
            maxLength: 2000,
            description: "Added on a new line after the existing note",
          },
          request_id: requestIdProperty,
        },
        required: ["id"],
        additionalProperties: false,
      },
      handler: forward("memex_link_update", { name: "id", max: 100 }),
    });

    this.tools.register({
      name: "memex_paper_add",
      description:
        "Add a paper or page to the owner's Zotero (the real library, not just Memex) by DOI, arXiv ID or URL, with optional collection, tags and a note, then index it in Memex. Skips items already there.",
      requiredScope: "messages:reply",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      rawResult: true,
      inputSchema: {
        type: "object",
        properties: {
          identifier: {
            type: "string",
            minLength: 3,
            maxLength: 2048,
            description:
              "A DOI (10.xxxx/...), an arXiv ID or URL (2401.01234, arxiv.org/abs/...), or any web URL",
          },
          collection: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description: "Existing Zotero collection name (case-insensitive)",
          },
          tags: tagArrayProperty(100),
          note: {
            type: "string",
            maxLength: 10_000,
            description: "Added as a child note",
          },
          request_id: requestIdProperty,
        },
        required: ["identifier"],
        additionalProperties: false,
      },
      handler: forward("memex_paper_add", { name: "identifier", max: 2048 }),
    });

    this.tools.register({
      name: "memex_paper_update",
      description:
        "Add or remove tags on a Zotero item, or add a note to it (in Zotero itself), then re-index it in Memex. Takes the id from memex_search (zotero:ABCD1234).",
      requiredScope: "messages:reply",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      rawResult: true,
      inputSchema: {
        type: "object",
        properties: {
          id: {
            type: "string",
            pattern: "^(zotero:)?[A-Z0-9]{8}$",
            description: "Item id from memex_search, e.g. zotero:ABCD1234",
          },
          add_tags: tagArrayProperty(100),
          remove_tags: tagArrayProperty(100),
          note: {
            type: "string",
            maxLength: 10_000,
            description: "Added as a new child note",
          },
          request_id: requestIdProperty,
        },
        required: ["id"],
        additionalProperties: false,
      },
      handler: forward("memex_paper_update", { name: "id", max: 100 }),
    });
  }

  private requireNonEmptyString(
    value: unknown,
    field: string,
    maxLength: number,
  ): string {
    if (
      typeof value !== "string" ||
      value.trim().length === 0 ||
      value.length > maxLength
    ) {
      throw new BridgeError(
        `invalid_${field}`,
        `${field} must be a non-empty string up to ${maxLength} characters.`,
        422,
      );
    }
    return value;
  }

  private async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const url = new URL(
      req.url ?? "/",
      `http://${req.headers.host ?? `${this.host}:${this.port}`}`,
    );

    // 1. OAuth discovery, consent, token, revocation
    if (await this.oauth.handleRequest(req, res, url)) {
      return;
    }

    // 2. MCP Streamable HTTP endpoint (/mcp)
    if (url.pathname === "/mcp") {
      await this.handleMcpRequest(req, res);
      return;
    }

    // 3. Local loopback bridge API (/local/*)
    if (url.pathname.startsWith("/local/")) {
      await this.handleLocalRequest(req, res, url);
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  }

  // --- MCP Streamable HTTP (/mcp) ---

  private async handleMcpRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    if (method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers":
          "Content-Type, Authorization, MCP-Session-Id, MCP-Protocol-Version",
      });
      res.end();
      return;
    }

    const config = this.store.getConfig();
    const remote = req.socket.remoteAddress ?? "";
    const isLoopback =
      remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
    const auth =
      config.tunnelNoAuth && isLoopback && !req.headers.authorization
        ? ({
            ok: true as const,
            token: {
              tokenHash: "tunnel-no-auth",
              userId: config.ownerUserId,
              clientId: config.clientId,
              scopes: [...OAUTH_SCOPES],
              createdAt: Date.now(),
              expiresAt: Number.MAX_SAFE_INTEGER,
            },
          })
        : this.oauth.authenticateBearer(req);
    if (!auth.ok) {
      sendJson(res, auth.status, auth.body, {
        ...auth.headers,
        "Access-Control-Allow-Origin": "*",
      });
      return;
    }

    if (method === "DELETE") {
      res.writeHead(204, { "Access-Control-Allow-Origin": "*" });
      res.end();
      return;
    }

    if (method !== "POST") {
      sendJson(
        res,
        405,
        { error: "method_not_allowed" },
        { Allow: "POST, DELETE, OPTIONS" },
      );
      return;
    }

    let payload: unknown;
    try {
      payload = await readJsonBody(req);
    } catch (error) {
      const err =
        error instanceof BridgeError
          ? error
          : new BridgeError("parse_error", "Invalid JSON.", 400, -32700);
      sendJson(res, err.httpStatus, {
        jsonrpc: "2.0",
        id: null,
        error: { code: err.rpcCode, message: err.message },
      });
      return;
    }

    if (
      !payload ||
      typeof payload !== "object" ||
      Array.isArray(payload) ||
      typeof (payload as Record<string, unknown>).method !== "string"
    ) {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC request." },
      });
      return;
    }

    const rpc = payload as {
      jsonrpc?: string;
      id?: string | number | null;
      method: string;
      params?: Record<string, unknown>;
    };

    // Notifications (no id) return 202 Accepted
    if (rpc.id === undefined) {
      res.writeHead(202, { "Access-Control-Allow-Origin": "*" });
      res.end();
      return;
    }

    try {
      const result = await this.dispatchMcpMethod(
        rpc.method,
        rpc.params ?? {},
        auth.token.scopes,
      );
      const sessionId =
        (req.headers["mcp-session-id"] as string | undefined) ??
        `sess_${randomBytes(12).toString("hex")}`;
      sendJson(
        res,
        200,
        {
          jsonrpc: "2.0",
          id: rpc.id,
          result,
        },
        {
          "MCP-Session-Id": sessionId,
          "Access-Control-Allow-Origin": "*",
        },
      );
    } catch (error) {
      if (error instanceof BridgeError) {
        sendJson(
          res,
          200,
          {
            jsonrpc: "2.0",
            id: rpc.id,
            error: {
              code: error.rpcCode,
              message: error.message,
              data: { reason: error.code },
            },
          },
          { "Access-Control-Allow-Origin": "*" },
        );
        return;
      }
      sendJson(
        res,
        200,
        {
          jsonrpc: "2.0",
          id: rpc.id,
          error: {
            code: -32603,
            message: error instanceof Error ? error.message : String(error),
          },
        },
        { "Access-Control-Allow-Origin": "*" },
      );
    }
  }

  private async dispatchMcpMethod(
    method: string,
    params: Record<string, unknown>,
    scopes: string[],
  ): Promise<unknown> {
    switch (method) {
      case "initialize": {
        const requestedVersion =
          typeof params.protocolVersion === "string"
            ? params.protocolVersion
            : MCP_EVENTS_PROTOCOL_VERSION;
        return {
          protocolVersion: requestedVersion || MCP_EVENTS_PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false },
            events: {},
          },
          serverInfo: {
            name: "bb-chatgpt-dot",
            version: "0.1.0",
          },
          instructions: DOT_MCP_INSTRUCTIONS,
        };
      }

      case "server/discover": {
        const serverInfo = {
          name: "bb-chatgpt-dot",
          version: "0.1.0",
        };
        return {
          resultType: "complete",
          supportedVersions: ["2026-07-28", "2025-11-25"],
          capabilities: {
            tools: { listChanged: false },
            events: {},
          },
          _meta: {
            "io.modelcontextprotocol/serverInfo": serverInfo,
          },
          serverInfo,
          instructions: DOT_MCP_INSTRUCTIONS,
        };
      }

      case "ping":
        return {};

      case "resources/list":
        return { resources: [] };

      case "resources/templates/list":
        return { resourceTemplates: [] };

      case "prompts/list":
        return { prompts: [] };

      case "events/list": {
        this.requireScope(scopes, "events:read");
        if (params.cursor !== undefined && params.cursor !== null) {
          throw new BridgeError(
            "invalid_cursor",
            "This event catalog has no further pages.",
            400,
            -32602,
          );
        }
        return { events: [APP_MESSAGE_CREATED_EVENT] };
      }

      case "events/subscribe": {
        this.requireScope(scopes, "events:read");
        return this.handleEventsSubscribe(params);
      }

      case "events/unsubscribe": {
        this.requireScope(scopes, "events:read");
        return this.handleEventsUnsubscribe(params);
      }

      case "tools/list": {
        return {
          tools: this.tools.list(!this.store.getConfig().tunnelNoAuth),
        };
      }

      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        const tool = this.tools.get(name);
        if (!tool) {
          throw new BridgeError(
            "unknown_tool",
            `Unknown tool "${name}".`,
            404,
            -32602,
          );
        }
        if (tool.requiredScope) {
          this.requireScope(scopes, tool.requiredScope);
        }
        const toolArgs =
          params.arguments &&
          typeof params.arguments === "object" &&
          !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        try {
          const structured = await tool.handler(toolArgs);
          if (tool.rawResult) {
            return structured;
          }
          return {
            content: [{ type: "text", text: JSON.stringify(structured) }],
            structuredContent: structured,
            isError: false,
          };
        } catch (error) {
          const message =
            error instanceof BridgeError
              ? `${error.code}: ${error.message}`
              : error instanceof Error
                ? error.message
                : String(error);
          return {
            content: [{ type: "text", text: message }],
            isError: true,
          };
        }
      }

      default:
        throw new BridgeError(
          "method_not_found",
          `Method "${method}" not found.`,
          404,
          -32601,
        );
    }
  }

  private requireScope(scopes: string[], required: string): void {
    if (!scopes.includes(required)) {
      throw new BridgeError(
        "insufficient_scope",
        `The ${required} OAuth scope is required.`,
        403,
        -32003,
      );
    }
  }

  private computeSubscriptionId(
    owner: string,
    url: string,
    channel: string,
  ): string {
    const identity = JSON.stringify([
      owner,
      url,
      APP_MESSAGE_CREATED_EVENT_NAME,
      { channel },
    ]);
    return `sub_${createHash("sha256").update(identity, "utf8").digest("hex")}`;
  }

  private async handleEventsSubscribe(
    rawParams: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const parsed = subscribeParamsSchema.safeParse(rawParams);
    if (!parsed.success || parsed.data.name !== APP_MESSAGE_CREATED_EVENT_NAME) {
      throw new BridgeError(
        "invalid_subscription",
        "Expected app.message.created with webhook delivery.",
        400,
        -32602,
      );
    }
    const data = parsed.data;
    if (data.cursor !== undefined && data.cursor !== null) {
      throw new BridgeError(
        "replay_unsupported",
        "This event does not support cursor replay.",
        400,
        -32602,
      );
    }

    const args = data.arguments ?? {};
    const extraKeys = Object.keys(args).filter((k) => k !== "channel");
    if (extraKeys.length > 0) {
      throw new BridgeError(
        "invalid_subscription",
        "Only the channel argument is supported.",
        400,
        -32602,
      );
    }

    const channel =
      args.channel === undefined ? "default" : String(args.channel);
    if (
      channel.length === 0 ||
      channel.length > 128 ||
      !CHANNEL_REGEX.test(channel)
    ) {
      throw new BridgeError(
        "invalid_channel",
        "channel must contain 1-128 letters, digits, dots, underscores, or hyphens.",
        400,
        -32602,
      );
    }

    try {
      validateWebhookUrl(data.delivery.url, {
        allowLoopbackHttp: this.allowLoopbackWebhooks,
      });
    } catch {
      throw new BridgeError(
        "invalid_callback",
        "Callback must be an HTTPS URL on port 443.",
        400,
        -32602,
      );
    }

    try {
      decodeSigningSecret(data.delivery.secret);
    } catch {
      throw new BridgeError(
        "invalid_secret",
        "Invalid webhook signing secret.",
        400,
        -32602,
      );
    }

    const owner = this.store.getConfig().ownerUserId;
    const subId = this.computeSubscriptionId(owner, data.delivery.url, channel);
    const now = Date.now();
    const ttlMs = Math.min(
      data.ttlMs ?? DEFAULT_SUBSCRIPTION_TTL_MS,
      MAX_SUBSCRIPTION_TTL_MS,
    );
    const expiresAt = now + ttlMs;

    const existing = this.store.getSubscription(subId);
    let verifiedAt = existing?.verifiedAt ?? 0;
    const sameSecret =
      existing !== null &&
      constantTimeEquals(existing.secret, data.delivery.secret);

    // Verify webhook callback ownership unless recently verified with same secret
    if (!(sameSecret && verifiedAt > now - 300_000)) {
      const challenge = randomBytes(32).toString("base64url");
      const { body, headers } = signWebhookBody(
        subId,
        data.delivery.secret,
        `verify_${randomBytes(16).toString("hex")}`,
        { type: "verification", challenge },
      );

      let verified = false;
      try {
        const response = await this.webhookPost(
          data.delivery.url,
          body,
          headers,
        );
        if (response.ok) {
          const parsedBody = JSON.parse(response.bodyText) as {
            challenge?: unknown;
          };
          if (
            typeof parsedBody.challenge === "string" &&
            constantTimeEquals(parsedBody.challenge, challenge)
          ) {
            verified = true;
          }
        }
      } catch {
        verified = false;
      }

      if (!verified) {
        throw new BridgeError(
          "challenge_failed",
          "Callback verification failed.",
          400,
          -32015,
        );
      }
      verifiedAt = now;
    }

    const oldSecret =
      existing && !sameSecret
        ? existing.secret
        : existing?.oldSecretUntil && existing.oldSecretUntil > now
          ? existing.oldSecret
          : undefined;
    const oldSecretUntil =
      existing && !sameSecret
        ? now + 300_000
        : existing?.oldSecretUntil && existing.oldSecretUntil > now
          ? existing.oldSecretUntil
          : undefined;

    this.store.saveSubscription({
      id: subId,
      owner,
      channel,
      url: data.delivery.url,
      secret: data.delivery.secret,
      ...(oldSecret !== undefined ? { oldSecret } : {}),
      ...(oldSecretUntil !== undefined ? { oldSecretUntil } : {}),
      expiresAt,
      verifiedAt,
    });

    return {
      id: subId,
      refreshBefore: iso8601(expiresAt),
      cursor: null,
      truncated: false,
    };
  }

  private async handleEventsUnsubscribe(
    rawParams: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const parsed = unsubscribeParamsSchema.safeParse(rawParams);
    if (!parsed.success || parsed.data.name !== APP_MESSAGE_CREATED_EVENT_NAME) {
      throw new BridgeError(
        "invalid_subscription",
        "Expected app.message.created with webhook delivery.",
        400,
        -32602,
      );
    }
    const args = parsed.data.arguments ?? {};
    const channel =
      args.channel === undefined ? "default" : String(args.channel);
    const owner = this.store.getConfig().ownerUserId;
    const subId = this.computeSubscriptionId(
      owner,
      parsed.data.delivery.url,
      channel,
    );
    this.store.deleteSubscription(subId, owner);
    return {};
  }

  // --- Local Loopback Bridge API (/local/*) ---

  private authenticateLocalApi(
    req: IncomingMessage,
    res: ServerResponse,
  ): boolean {
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      sendJson(res, 403, {
        error: "forbidden",
        message: "Local bridge endpoints are restricted to loopback.",
      });
      return false;
    }
    const { apiKey } = this.store.getConfig();
    const authHeader = req.headers.authorization;
    const headerKey =
      typeof req.headers["x-bridge-api-key"] === "string"
        ? req.headers["x-bridge-api-key"]
        : undefined;
    const provided =
      authHeader?.startsWith("Bearer ")
        ? authHeader.slice("Bearer ".length).trim()
        : headerKey?.trim();

    if (!provided || !constantTimeEquals(provided, apiKey)) {
      sendJson(res, 401, {
        error: "unauthorized",
        message: "Valid local bridge API key is required.",
      });
      return false;
    }
    return true;
  }

  private async handleLocalRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    if (!this.authenticateLocalApi(req, res)) {
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    const pathname = url.pathname;

    if (method === "GET" && pathname === "/local/health") {
      const config = this.store.getConfig();
      const subs = this.store.listActiveSubscriptions();
      sendJson(res, 200, {
        ok: true,
        listening: this.isListening,
        port: this.port,
        publicBaseUrl: config.publicBaseUrl,
        activeSubscriptions: subs.length,
        subscriptions: subs.map((s) => ({
          id: s.id,
          channel: s.channel,
          expiresAt: iso8601(s.expiresAt),
        })),
      });
      return;
    }

    if (method === "POST" && pathname === "/local/requests") {
      await this.handleLocalCreateRequest(req, res);
      return;
    }

    const cancelMatch = /^\/local\/requests\/([^/]+)\/cancel$/u.exec(pathname);
    if (method === "POST" && cancelMatch?.[1]) {
      const requestId = decodeURIComponent(cancelMatch[1]);
      try {
        const result = this.store.cancelRequest(requestId);
        sendJson(res, 200, result);
      } catch (error) {
        if (error instanceof BridgeError) {
          sendJson(res, error.httpStatus, {
            error: error.code,
            message: error.message,
          });
          return;
        }
        throw error;
      }
      return;
    }

    if (method === "GET" && pathname === "/local/events") {
      this.handleLocalEventsStream(req, res);
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  }

  private async handleLocalCreateRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    let rawBody: unknown;
    try {
      rawBody = await readJsonBody(req);
    } catch (error) {
      if (error instanceof BridgeError) {
        sendJson(res, error.httpStatus, {
          error: error.code,
          message: error.message,
        });
        return;
      }
      throw error;
    }

    const parsed = localRequestSchema.safeParse(rawBody);
    if (!parsed.success || parsed.data.text.trim().length === 0) {
      sendJson(res, 422, {
        error: "invalid_request",
        message: "Expected non-empty text and optional channel/metadata.",
      });
      return;
    }

    const { text, channel, subscription_id, metadata, stream } = parsed.data;
    const activeSubs = this.store
      .listActiveSubscriptions(channel)
      .filter((s) => !subscription_id || s.id === subscription_id);

    if (activeSubs.length === 0) {
      sendJson(res, 409, {
        error: "no_subscription",
        message: `No active ChatGPT Dot subscription for channel "${channel}". Subscribe your Dot to app.message.created first.`,
      });
      return;
    }
    const targetSub = activeSubs[0]!;

    const record = this.store.createRequest({
      subscriptionId: targetSub.id,
      channel,
      text,
      metadata,
    });

    const eventPayload = {
      eventId: record.event_id,
      name: APP_MESSAGE_CREATED_EVENT_NAME,
      timestamp: iso8601(record.created_at),
      cursor: null,
      data: {
        request_id: record.request_id,
        text: record.text,
        channel: record.channel,
        metadata: record.metadata,
      },
    };

    const wantsStream =
      stream !== false &&
      (stream === true ||
        (req.headers.accept ?? "").includes("text/event-stream"));

    if (!wantsStream) {
      await this.deliverWebhookForRequest(targetSub.id, record.request_id, record.event_id, eventPayload);
      const updated = this.store.getRequest(record.request_id);
      sendJson(res, 202, updated ?? record);
      return;
    }

    // Set up SSE stream BEFORE dispatching webhook so fast Dot callbacks are never missed
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();

    writeSseEvent(res, "request", {
      request_id: record.request_id,
      event_id: record.event_id,
      channel: record.channel,
    });

    let finished = false;
    let keepAliveTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let unsubscribeEvents: (() => void) | undefined;

    const finish = (): void => {
      if (finished) return;
      finished = true;
      if (keepAliveTimer) clearInterval(keepAliveTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      unsubscribeEvents?.();
      this.activeCleanups.delete(finish);
      if (!res.writableEnded) {
        res.end();
      }
    };

    this.activeCleanups.add(finish);
    req.on("close", finish);

    unsubscribeEvents = this.store.onRequestEvent(
      record.request_id,
      (event: RequestStreamEvent) => {
        if (finished) return;
        writeSseEvent(res, event.kind, event);
        if (
          event.kind === "reply" ||
          event.kind === "cancelled" ||
          event.kind === "failed"
        ) {
          finish();
        }
      },
    );

    keepAliveTimer = setInterval(() => {
      if (!finished && !res.writableEnded) {
        res.write(": keepalive\n\n");
      }
    }, 15_000);
    keepAliveTimer.unref?.();

    timeoutTimer = setTimeout(() => {
      if (!finished) {
        writeSseEvent(res, "error", {
          request_id: record.request_id,
          error: "reply_timeout",
          message: "Timed out waiting for ChatGPT Dot reply.",
        });
        finish();
      }
    }, this.sseTimeoutMs);
    timeoutTimer.unref?.();

    // Dispatch webhook asynchronously
    void this.deliverWebhookForRequest(
      targetSub.id,
      record.request_id,
      record.event_id,
      eventPayload,
    );
  }

  private async deliverWebhookForRequest(
    subscriptionId: string,
    requestId: string,
    eventId: string,
    eventPayload: Record<string, unknown>,
  ): Promise<void> {
    const sub = this.store.getSubscription(subscriptionId);
    if (!sub || sub.expiresAt <= Date.now()) {
      this.store.markRequestDelivery(requestId, {
        ok: false,
        error: "subscription_inactive",
      });
      return;
    }

    const oldSecret =
      sub.oldSecret && sub.oldSecretUntil && sub.oldSecretUntil > Date.now()
        ? sub.oldSecret
        : undefined;

    try {
      const { body, headers } = signWebhookBody(
        sub.id,
        sub.secret,
        eventId,
        eventPayload,
        { ...(oldSecret ? { oldSecret } : {}) },
      );
      const response = await this.webhookPost(sub.url, body, headers);
      if (response.ok) {
        this.store.markRequestDelivery(requestId, {
          ok: true,
          statusCode: response.status,
        });
        return;
      }
      if (response.status === 410) {
        this.store.deleteSubscription(sub.id, sub.owner);
      }
      this.store.markRequestDelivery(requestId, {
        ok: false,
        statusCode: response.status,
        error: `webhook_http_${response.status}`,
      });
    } catch (error) {
      this.store.markRequestDelivery(requestId, {
        ok: false,
        error:
          error instanceof Error ? error.message : "webhook_delivery_failed",
      });
    }
  }

  private handleLocalEventsStream(
    req: IncomingMessage,
    res: ServerResponse,
  ): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    writeSseEvent(res, "ready", { ok: true });

    let closed = false;
    let keepAlive: NodeJS.Timeout | undefined;
    let unsubscribe: (() => void) | undefined;

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      if (keepAlive) clearInterval(keepAlive);
      unsubscribe?.();
      this.activeCleanups.delete(cleanup);
      if (!res.writableEnded) {
        res.end();
      }
    };

    this.activeCleanups.add(cleanup);
    req.on("close", cleanup);

    unsubscribe = this.store.onPush((push: PushRecord) => {
      if (!closed) {
        writeSseEvent(res, "push", push);
      }
    });

    keepAlive = setInterval(() => {
      if (!closed && !res.writableEnded) {
        res.write(": keepalive\n\n");
      }
    }, 15_000);
    keepAlive.unref?.();
  }
}
