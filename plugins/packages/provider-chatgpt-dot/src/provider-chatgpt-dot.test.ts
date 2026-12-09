import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import {
  type IncomingMessage,
  type Server,
  type ServerResponse,
  createServer,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_INLINE_ATTACHMENT_BYTES,
  createAcpBridgeHandler,
  extractPromptPayload,
} from "./acp-bridge.js";
import { chatgptDotProviderDeclaration } from "./declaration.js";
import { createChatgptDotBridgeLineHandler } from "./host.js";
import { getChatgptDotHealth } from "./maintenance.js";
import {
  DotBridgeServer,
  MEMEX_TOOL_NAMES,
  type MemexToolsAdapter,
  type ProactivePushPayload,
  createMemexToolsAdapter,
} from "./mcp-server.js";
import {
  createSubscriptionExpiryMonitor,
  deliverProactivePush,
} from "./notifications.js";
import { computePkceS256Challenge } from "./oauth.js";
import {
  BridgeError,
  DEFAULT_SUBSCRIPTION_TTL_MS,
  DotBridgeStore,
  MAX_SUBSCRIPTION_TTL_MS,
  OAUTH_SCOPES,
} from "./store.js";
import { validateWebhookUrl, verifyWebhookSignature } from "./webhooks.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const ACP_BRIDGE_TS = resolve(THIS_DIR, "acp-bridge.ts");
const TSX_BIN = resolve(THIS_DIR, "../../../node_modules/.bin/tsx");

interface MockWebhookEvent {
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  body: Record<string, unknown>;
}

interface MockDotWebhookServer {
  url: string;
  secret: string;
  events: MockWebhookEvent[];
  onEvent?: (event: MockWebhookEvent) => void;
  close: () => Promise<void>;
}

async function startMockDotWebhookServer(
  secret = `whsec_${randomBytes(32).toString("base64")}`,
): Promise<MockDotWebhookServer> {
  const events: MockWebhookEvent[] = [];
  let onEvent: ((event: MockWebhookEvent) => void) | undefined;

  const server: Server = createServer(
    (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const signatureHeader = String(req.headers["webhook-signature"] ?? "");
        const messageId = String(req.headers["webhook-id"] ?? "");
        const timestamp = String(req.headers["webhook-timestamp"] ?? "");

        const valid = verifyWebhookSignature({
          secret,
          messageId,
          timestamp,
          body: rawBody,
          signatureHeader,
        });
        if (!valid) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_signature" }));
          return;
        }

        const body = JSON.parse(rawBody) as Record<string, unknown>;
        if (body.type === "verification" && typeof body.challenge === "string") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ challenge: body.challenge }));
          return;
        }

        const evt: MockWebhookEvent = {
          headers: req.headers,
          rawBody,
          body,
        };
        events.push(evt);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        onEvent?.(evt);
      });
    },
  );

  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}/webhook`,
    secret,
    events,
    get onEvent() {
      return onEvent;
    },
    set onEvent(fn) {
      onEvent = fn;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

async function runOAuthPkceFlow(args: {
  baseUrl: string;
  ownerKey: string;
  clientId?: string;
  redirectUri?: string;
  scope?: string;
}): Promise<{
  accessToken: string;
  refreshToken: string;
  scope: string;
}> {
  const clientId = args.clientId ?? "bb-chatgpt-dot";
  const redirectUri = args.redirectUri ?? "http://127.0.0.1:19999/callback";
  const scope = args.scope ?? "events:read messages:reply";
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = computePkceS256Challenge(codeVerifier);

  const authUrl = new URL(`${args.baseUrl}/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("scope", scope);
  authUrl.searchParams.set("state", "test-state-123");

  const getRes = await fetch(authUrl);
  expect(getRes.status).toBe(200);
  const html = await getRes.text();
  const consentId = /name="consent_id"\s+value="([^"]+)"/u.exec(html)?.[1];
  const csrfToken = /name="csrf_token"\s+value="([^"]+)"/u.exec(html)?.[1];
  const setCookie = getRes.headers.get("set-cookie") ?? "";
  const cookieHeader = setCookie.split(";")[0] ?? "";
  expect(consentId).toBeTruthy();
  expect(csrfToken).toBeTruthy();

  const postRes = await fetch(`${args.baseUrl}/authorize`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: cookieHeader,
    },
    body: new URLSearchParams({
      consent_id: consentId!,
      csrf_token: csrfToken!,
      owner_key: args.ownerKey,
      decision: "approve",
    }).toString(),
    redirect: "manual",
  });
  expect(postRes.status).toBe(302);
  const location = postRes.headers.get("location");
  expect(location).toBeTruthy();
  const redirectParsed = new URL(location!);
  expect(redirectParsed.searchParams.get("state")).toBe("test-state-123");
  const code = redirectParsed.searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenRes = await fetch(`${args.baseUrl}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code: code!,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as {
    access_token: string;
    refresh_token: string;
    token_type: string;
    scope: string;
  };
  expect(tokenJson.token_type).toBe("Bearer");

  return {
    accessToken: tokenJson.access_token,
    refreshToken: tokenJson.refresh_token,
    scope: tokenJson.scope,
  };
}

async function mcpCall(
  baseUrl: string,
  accessToken: string,
  method: string,
  params: Record<string, unknown> = {},
  id: number | string = 1,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function createTestBridge() {
  const tempDir = mkdtempSync(join(tmpdir(), "bb-dot-test-"));
  cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));

  const store = new DotBridgeStore({
    dataDir: tempDir,
    overrides: { port: 0 },
  });
  const server = new DotBridgeServer({
    store,
    port: 0,
    allowLoopbackWebhooks: true,
    sseTimeoutMs: 15_000,
  });
  const { url } = await server.start();
  store.updateConfig({ publicBaseUrl: url });
  cleanups.push(() => server.close());

  return { tempDir, store, server, url, config: store.getConfig() };
}

describe("OAuth 2.0 PKCE S256 flow", () => {
  it("serves discovery metadata, enforces owner_key and PKCE S256, and supports refresh", async () => {
    const { url, config, store } = await createTestBridge();

    // Config file permissions should be 0600 on POSIX
    const mode = statSync(store.configPath).mode & 0o777;
    expect(mode).toBe(0o600);

    // Discovery metadata
    const prmRes = await fetch(`${url}/.well-known/oauth-protected-resource`);
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as Record<string, unknown>;
    expect(prm.resource).toBe(`${url}/mcp`);
    expect(prm.authorization_servers).toEqual([url]);

    const asmRes = await fetch(`${url}/.well-known/oauth-authorization-server`);
    expect(asmRes.status).toBe(200);
    const asm = (await asmRes.json()) as Record<string, unknown>;
    expect(asm.token_endpoint_auth_methods_supported).toEqual(["none"]);
    expect(asm.code_challenge_methods_supported).toEqual(["S256"]);

    // Unauthenticated /mcp rejected with 401 + WWW-Authenticate
    const unauthRes = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("www-authenticate")).toContain(
      "resource_metadata=",
    );

    // Bad owner_key rejected with 403
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = computePkceS256Challenge(codeVerifier);
    const redirectUri = "http://127.0.0.1:19999/cb";
    const authUrl = new URL(`${url}/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", "bb-chatgpt-dot");
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    const getRes = await fetch(authUrl);
    const html = await getRes.text();
    const consentId = /name="consent_id"\s+value="([^"]+)"/u.exec(html)![1]!;
    const csrfToken = /name="csrf_token"\s+value="([^"]+)"/u.exec(html)![1]!;
    const cookieHeader = (getRes.headers.get("set-cookie") ?? "").split(";")[0]!;

    const badOwnerRes = await fetch(`${url}/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: cookieHeader,
      },
      body: new URLSearchParams({
        consent_id: consentId,
        csrf_token: csrfToken,
        owner_key: "wrong-owner-key",
        decision: "approve",
      }).toString(),
      redirect: "manual",
    });
    expect(badOwnerRes.status).toBe(403);

    // Bad PKCE verifier rejected (and code is single-use)
    const getRes2 = await fetch(authUrl);
    const html2 = await getRes2.text();
    const consentId2 = /name="consent_id"\s+value="([^"]+)"/u.exec(html2)![1]!;
    const csrfToken2 = /name="csrf_token"\s+value="([^"]+)"/u.exec(html2)![1]!;
    const cookie2 = (getRes2.headers.get("set-cookie") ?? "").split(";")[0]!;
    const approveRes = await fetch(`${url}/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: cookie2,
      },
      body: new URLSearchParams({
        consent_id: consentId2,
        csrf_token: csrfToken2,
        owner_key: config.ownerKey,
        decision: "approve",
      }).toString(),
      redirect: "manual",
    });
    expect(approveRes.status).toBe(302);
    const code = new URL(approveRes.headers.get("location")!).searchParams.get(
      "code",
    )!;

    const badVerifierRes = await fetch(`${url}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: "bb-chatgpt-dot",
        code,
        redirect_uri: redirectUri,
        code_verifier: "wrong-verifier-value-that-does-not-match",
      }).toString(),
    });
    expect(badVerifierRes.status).toBe(400);

    // Reusing the same code even with the right verifier fails (single-use)
    const reuseRes = await fetch(`${url}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: "bb-chatgpt-dot",
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      }).toString(),
    });
    expect(reuseRes.status).toBe(400);

    // Full valid flow + refresh token rotation
    const tokens = await runOAuthPkceFlow({
      baseUrl: url,
      ownerKey: config.ownerKey,
    });
    const refreshRes = await fetch(`${url}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: "bb-chatgpt-dot",
        refresh_token: tokens.refreshToken,
      }).toString(),
    });
    expect(refreshRes.status).toBe(200);
    const refreshed = (await refreshRes.json()) as { access_token: string };
    expect(refreshed.access_token).toBeTruthy();
    expect(refreshed.access_token).not.toBe(tokens.accessToken);
  });
});

describe("MCP Events, Tools, Webhooks, and Proactive Push", () => {
  it("supports MCP lifecycle, subscription verification, signed webhook delivery, idempotency, cancel, and send_to_app", async () => {
    const { url, config, server } = await createTestBridge();
    const mockDot = await startMockDotWebhookServer();
    cleanups.push(() => mockDot.close());

    const { accessToken } = await runOAuthPkceFlow({
      baseUrl: url,
      ownerKey: config.ownerKey,
    });

    // initialize + notifications/initialized
    const initResp = await mcpCall(url, accessToken, "initialize", {
      protocolVersion: "2026-07-28",
    });
    const initResult = initResp.result as {
      capabilities: { events: Record<string, unknown> };
    };
    expect(initResult.capabilities.events).toEqual({});

    const notifRes = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    });
    expect(notifRes.status).toBe(202);

    // Extensible tool registry check (Phase 2 readiness)
    server.tools.register({
      name: "studio_ping_test",
      description: "Test Phase 2 plugin tool.",
      requiredScope: "events:read",
      inputSchema: { type: "object", properties: {} },
      handler: async () => ({ pong: true }),
    });

    // tools/list
    const toolsResp = await mcpCall(url, accessToken, "tools/list");
    const toolNames = (
      (toolsResp.result as { tools: Array<{ name: string }> }).tools ?? []
    ).map((t) => t.name);
    expect(toolNames).toEqual(
      expect.arrayContaining([
        "get_current_user",
        "get_message",
        "report_progress",
        "reply_to_app",
        "cancel_request",
        "send_to_app",
        "studio_ping_test",
      ]),
    );

    // get_current_user
    const userResp = await mcpCall(url, accessToken, "tools/call", {
      name: "get_current_user",
      arguments: {},
    });
    expect(
      (userResp.result as { structuredContent: { user_id: string } })
        .structuredContent.user_id,
    ).toBe("owner");

    // events/list
    const eventsResp = await mcpCall(url, accessToken, "events/list");
    expect(
      (eventsResp.result as { events: Array<{ name: string }> }).events[0]
        ?.name,
    ).toBe("app.message.created");

    // events/subscribe -> triggers HMAC-signed verification challenge
    const subResp = await mcpCall(url, accessToken, "events/subscribe", {
      name: "app.message.created",
      arguments: { channel: "default" },
      delivery: {
        mode: "webhook",
        url: mockDot.url,
        secret: mockDot.secret,
      },
    });
    const subResult = subResp.result as { id: string; refreshBefore: string };
    expect(subResult.id).toMatch(/^sub_/u);

    // Health check shows active subscription
    const health = await getChatgptDotHealth({
      bridgeUrl: url,
      apiKey: config.apiKey,
    });
    expect(health.health.status).toBe("ready");

    // Send two non-streaming requests to test webhook delivery, get_message, progress idempotency, reply, and cancel
    const req1Res = await fetch(`${url}/local/requests`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        text: "First request",
        channel: "default",
        stream: false,
      }),
    });
    expect(req1Res.status).toBe(202);
    const req1 = (await req1Res.json()) as { request_id: string };

    const req2Res = await fetch(`${url}/local/requests`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        text: "Second request",
        channel: "default",
        stream: false,
      }),
    });
    expect(req2Res.status).toBe(202);
    const req2 = (await req2Res.json()) as { request_id: string };

    expect(mockDot.events.length).toBe(2);
    expect(
      (mockDot.events[0]!.body.data as { request_id: string }).request_id,
    ).toBe(req1.request_id);

    // get_message
    const msgResp = await mcpCall(url, accessToken, "tools/call", {
      name: "get_message",
      arguments: { request_id: req2.request_id },
    });
    expect(
      (msgResp.result as { structuredContent: { text: string } })
        .structuredContent.text,
    ).toBe("Second request");

    // cancel_request: cancel req1 superseded by req2
    const cancelResp = await mcpCall(url, accessToken, "tools/call", {
      name: "cancel_request",
      arguments: {
        request_id: req1.request_id,
        superseded_by: req2.request_id,
      },
    });
    expect(
      (cancelResp.result as { structuredContent: { status: string } })
        .structuredContent.status,
    ).toBe("cancelled");

    // report_progress idempotency: same key + same text succeeds; same key + different text errors
    const prog1 = await mcpCall(url, accessToken, "tools/call", {
      name: "report_progress",
      arguments: {
        request_id: req2.request_id,
        text: "Checking status...",
        idempotency_key: "p-1",
      },
    });
    expect((prog1.result as { isError: boolean }).isError).toBe(false);

    const prog1Retry = await mcpCall(url, accessToken, "tools/call", {
      name: "report_progress",
      arguments: {
        request_id: req2.request_id,
        text: "Checking status...",
        idempotency_key: "p-1",
      },
    });
    expect((prog1Retry.result as { isError: boolean }).isError).toBe(false);

    const prog1Conflict = await mcpCall(url, accessToken, "tools/call", {
      name: "report_progress",
      arguments: {
        request_id: req2.request_id,
        text: "Different progress text",
        idempotency_key: "p-1",
      },
    });
    expect((prog1Conflict.result as { isError: boolean }).isError).toBe(true);

    // reply_to_app idempotency + conflict
    const reply1 = await mcpCall(url, accessToken, "tools/call", {
      name: "reply_to_app",
      arguments: { request_id: req2.request_id, text: "All done!" },
    });
    expect((reply1.result as { isError: boolean }).isError).toBe(false);

    const replyConflict = await mcpCall(url, accessToken, "tools/call", {
      name: "reply_to_app",
      arguments: { request_id: req2.request_id, text: "Changed my mind" },
    });
    expect((replyConflict.result as { isError: boolean }).isError).toBe(true);

    // send_to_app proactive push -> delivered over GET /local/events SSE
    const eventsAbort = new AbortController();
    cleanups.push(() => eventsAbort.abort());
    const sseRes = await fetch(`${url}/local/events`, {
      headers: { Authorization: `Bearer ${config.apiKey}` },
      signal: eventsAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    // Wait for initial ready event
    await reader.read();

    const pushResp = await mcpCall(url, accessToken, "tools/call", {
      name: "send_to_app",
      arguments: {
        text: "Proactive alert from Dot",
        idempotency_key: "push-1",
        channel: "default",
      },
    });
    expect((pushResp.result as { isError: boolean }).isError).toBe(false);

    const pushChunk = await reader.read();
    const sseText = decoder.decode(pushChunk.value);
    expect(sseText).toContain("event: push");
    expect(sseText).toContain("Proactive alert from Dot");
    eventsAbort.abort();
  });
});

describe("Host bridge handler", () => {
  it("handles model/list and provider/health without spawning a CLI", async () => {
    const { url, config } = await createTestBridge();
    const lines: string[] = [];
    const handler = createChatgptDotBridgeLineHandler({
      fallback: () => {
        throw new Error("unexpected fallback");
      },
      write: (line) => lines.push(line),
    });

    handler(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "model/list",
        params: {},
      }),
    );
    expect(lines.length).toBe(1);
    const modelResp = JSON.parse(lines[0]!) as {
      result: { models: Array<{ id: string; displayName: string }> };
    };
    expect(modelResp.result.models[0]?.id).toBe("chatgpt-dot");
    expect(modelResp.result.models[0]?.displayName).toBe("ChatGPT Dot");

    handler(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "provider/health",
        params: {
          envVars: {
            BB_DOT_BRIDGE_URL: url,
            BB_DOT_BRIDGE_API_KEY: config.apiKey,
          },
        },
      }),
    );

    await new Promise((r) => setTimeout(r, 50));
    expect(lines.length).toBe(2);
    const healthResp = JSON.parse(lines[1]!) as {
      result: { health: { status: string } };
    };
    expect(healthResp.result.health.status).toBe("unauthenticated");
  });
});

describe("End-to-end ACP stdio bridge", () => {
  it("streams progress as agent_thought_chunk and reply as agent_message_chunk, and supports cancel", async () => {
    const { url, config } = await createTestBridge();
    const mockDot = await startMockDotWebhookServer();
    cleanups.push(() => mockDot.close());

    const { accessToken } = await runOAuthPkceFlow({
      baseUrl: url,
      ownerKey: config.ownerKey,
    });

    // Spawn the ACP stdio bridge subprocess
    const child = spawn(TSX_BIN, [ACP_BRIDGE_TS], {
      env: {
        ...process.env,
        BB_DOT_BRIDGE_URL: url,
        BB_DOT_BRIDGE_API_KEY: config.apiKey,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    cleanups.push(() => {
      if (!child.killed) child.kill("SIGTERM");
    });

    const received: Array<Record<string, unknown>> = [];
    const waiters: Array<() => void> = [];
    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      received.push(JSON.parse(line) as Record<string, unknown>);
      while (waiters.length > 0) {
        waiters.shift()?.();
      }
    });

    const waitFor = async (
      predicate: (msg: Record<string, unknown>) => boolean,
      timeoutMs = 5_000,
    ): Promise<Record<string, unknown>> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = received.find(predicate);
        if (found) return found;
        await new Promise<void>((r) => {
          const timer = setTimeout(r, 50);
          waiters.push(() => {
            clearTimeout(timer);
            r();
          });
        });
      }
      throw new Error("Timed out waiting for ACP message");
    };

    const sendRpc = (payload: Record<string, unknown>) => {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    };

    // 1. initialize
    sendRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: 1 },
    });
    const initMsg = await waitFor((m) => m.id === 1);
    expect((initMsg.result as { protocolVersion: number }).protocolVersion).toBe(
      1,
    );

    // 2. session/new
    sendRpc({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: { cwd: "/tmp" },
    });
    const sessionMsg = await waitFor((m) => m.id === 2);
    const sessionId = (sessionMsg.result as { sessionId: string }).sessionId;
    expect(sessionId).toMatch(/^dot_/u);

    // 3. Prompt before subscription -> helpful setup message + end_turn
    sendRpc({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: {
        sessionId,
        prompt: [{ type: "text", text: "Hello?" }],
      },
    });
    const noSubPromptResult = await waitFor((m) => m.id === 3);
    expect(
      (noSubPromptResult.result as { stopReason: string }).stopReason,
    ).toBe("end_turn");
    const setupChunk = received.find(
      (m) =>
        m.method === "session/update" &&
        (
          (m.params as { update?: { sessionUpdate?: string } })?.update
            ?.sessionUpdate === "agent_message_chunk"
        ),
    );
    expect(
      (
        (setupChunk?.params as { update: { content: { text: string } } })
          ?.update.content.text
      ),
    ).toContain("No ChatGPT Dot is subscribed");

    // 4. Subscribe the mock Dot
    await mcpCall(url, accessToken, "events/subscribe", {
      name: "app.message.created",
      arguments: { channel: "default" },
      delivery: { mode: "webhook", url: mockDot.url, secret: mockDot.secret },
    });

    // When mock Dot receives the webhook, call report_progress then reply_to_app
    mockDot.onEvent = (evt) => {
      const data = evt.body.data as { request_id: string; text: string };
      if (data.text === "What is 2+2?") {
        void (async () => {
          await mcpCall(url, accessToken, "tools/call", {
            name: "report_progress",
            arguments: {
              request_id: data.request_id,
              text: "Computing 2+2...",
              idempotency_key: "step-1",
            },
          });
          await mcpCall(url, accessToken, "tools/call", {
            name: "reply_to_app",
            arguments: {
              request_id: data.request_id,
              text: "The answer is 4.",
            },
          });
        })();
      }
    };

    // 5. Prompt with subscribed Dot
    received.length = 0;
    sendRpc({
      jsonrpc: "2.0",
      id: 4,
      method: "session/prompt",
      params: {
        sessionId,
        prompt: [{ type: "text", text: "What is 2+2?" }],
      },
    });

    const promptResult = await waitFor((m) => m.id === 4);
    expect((promptResult.result as { stopReason: string }).stopReason).toBe(
      "end_turn",
    );

    const thoughtChunk = received.find(
      (m) =>
        m.method === "session/update" &&
        (m.params as { update?: { sessionUpdate?: string } })?.update
          ?.sessionUpdate === "agent_thought_chunk",
    );
    expect(
      (thoughtChunk?.params as { update: { content: { text: string } } })
        ?.update.content.text,
    ).toContain("Computing 2+2...");

    const answerChunk = received.find(
      (m) =>
        m.method === "session/update" &&
        (m.params as { update?: { sessionUpdate?: string } })?.update
          ?.sessionUpdate === "agent_message_chunk",
    );
    expect(
      (answerChunk?.params as { update: { content: { text: string } } })
        ?.update.content.text,
    ).toBe("The answer is 4.");

    // 6. Test session/cancel on an in-flight prompt
    received.length = 0;
    mockDot.onEvent = () => {
      // Hold without replying; client will cancel
    };
    sendRpc({
      jsonrpc: "2.0",
      id: 5,
      method: "session/prompt",
      params: {
        sessionId,
        prompt: [{ type: "text", text: "Long running task" }],
      },
    });
    await new Promise((r) => setTimeout(r, 80));
    sendRpc({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId },
    });

    const cancelResult = await waitFor((m) => m.id === 5);
    expect((cancelResult.result as { stopReason: string }).stopReason).toBe(
      "cancelled",
    );
  });
});

describe("Security & lifecycle regressions", () => {
  it("validateWebhookUrl rejects loopback, private, link-local, IPv4-mapped IPv6, credentials, non-HTTPS, and non-443", () => {
    const blocked = [
      "https://localhost/hook",
      "https://sub.localhost/hook",
      "https://127.0.0.1/hook",
      "https://127.255.0.1/hook",
      "https://10.0.0.1/hook",
      "https://172.16.0.1/hook",
      "https://172.31.255.254/hook",
      "https://192.168.1.1/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://0.0.0.0/hook",
      "https://[::1]/hook",
      "https://[::]/hook",
      "https://[fc00::1]/hook",
      "https://[fd12:3456::1]/hook",
      "https://[fe80::1]/hook",
      "https://[::ffff:127.0.0.1]/hook",
      "https://[::ffff:192.168.1.1]/hook",
      "https://user:pass@hooks.example.com/hook",
      "http://hooks.example.com/hook",
      "https://hooks.example.com:8443/hook",
    ];
    for (const candidate of blocked) {
      expect(() => validateWebhookUrl(candidate), candidate).toThrow();
    }

    expect(
      validateWebhookUrl("https://hooks.example.com/events").hostname,
    ).toBe("hooks.example.com");
    expect(
      validateWebhookUrl("https://hooks.example.com:443/events").hostname,
    ).toBe("hooks.example.com");
  });

  it("enforces OAuth CSRF mismatch, redirectUri pinning, malformed cookie resilience, and HTML escaping", async () => {
    const { url, config, store } = await createTestBridge();
    const pinnedRedirect = "https://chatgpt.example.com/callback?tag=<script>";
    store.updateConfig({ redirectUri: pinnedRedirect });

    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = computePkceS256Challenge(codeVerifier);

    // Mismatched redirect_uri rejected with 400
    const badRedirectUrl = new URL(`${url}/authorize`);
    badRedirectUrl.searchParams.set("response_type", "code");
    badRedirectUrl.searchParams.set("client_id", "bb-chatgpt-dot");
    badRedirectUrl.searchParams.set(
      "redirect_uri",
      "https://evil.example.com/cb",
    );
    badRedirectUrl.searchParams.set("code_challenge", codeChallenge);
    badRedirectUrl.searchParams.set("code_challenge_method", "S256");
    expect((await fetch(badRedirectUrl)).status).toBe(400);

    // Embedded credentials in redirect_uri rejected with 400 even when unpinned
    store.updateConfig({ redirectUri: undefined });
    const credRedirectUrl = new URL(`${url}/authorize`);
    credRedirectUrl.searchParams.set("response_type", "code");
    credRedirectUrl.searchParams.set("client_id", "bb-chatgpt-dot");
    credRedirectUrl.searchParams.set(
      "redirect_uri",
      "https://user:pass@chatgpt.example.com/cb",
    );
    credRedirectUrl.searchParams.set("code_challenge", codeChallenge);
    credRedirectUrl.searchParams.set("code_challenge_method", "S256");
    expect((await fetch(credRedirectUrl)).status).toBe(400);

    // Re-pin and check HTML escaping of <script> in consent page
    store.updateConfig({ redirectUri: pinnedRedirect });
    const validAuthUrl = new URL(`${url}/authorize`);
    validAuthUrl.searchParams.set("response_type", "code");
    validAuthUrl.searchParams.set("client_id", "bb-chatgpt-dot");
    validAuthUrl.searchParams.set("redirect_uri", pinnedRedirect);
    validAuthUrl.searchParams.set("code_challenge", codeChallenge);
    validAuthUrl.searchParams.set("code_challenge_method", "S256");

    const getRes = await fetch(validAuthUrl);
    expect(getRes.status).toBe(200);
    const html = await getRes.text();
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");

    const consentId = /name="consent_id"\s+value="([^"]+)"/u.exec(html)![1]!;
    const cookieHeader = (getRes.headers.get("set-cookie") ?? "").split(";")[0]!;

    // CSRF mismatch rejected with 403
    const badCsrfRes = await fetch(`${url}/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: cookieHeader,
      },
      body: new URLSearchParams({
        consent_id: consentId,
        csrf_token: "wrong-csrf-token",
        owner_key: config.ownerKey,
        decision: "approve",
      }).toString(),
      redirect: "manual",
    });
    expect(badCsrfRes.status).toBe(403);

    // Malformed unrelated cookie does not cause 500 on POST /authorize
    const getRes2 = await fetch(validAuthUrl);
    const html2 = await getRes2.text();
    const consentId2 = /name="consent_id"\s+value="([^"]+)"/u.exec(html2)![1]!;
    const csrfToken2 = /name="csrf_token"\s+value="([^"]+)"/u.exec(html2)![1]!;
    const cookieHeader2 = (getRes2.headers.get("set-cookie") ?? "").split(";")[0]!;

    const malformedCookieRes = await fetch(`${url}/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: `broken=%E0%A4%A; ${cookieHeader2}`,
      },
      body: new URLSearchParams({
        consent_id: consentId2,
        csrf_token: csrfToken2,
        owner_key: config.ownerKey,
        decision: "approve",
      }).toString(),
      redirect: "manual",
    });
    expect(malformedCookieRes.status).toBe(302);
  });

  it("closes cleanly with open SSE sockets and restarts immediately on the same port", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "bb-dot-restart-"));
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));

    const store = new DotBridgeStore({
      dataDir: tempDir,
      overrides: { port: 0 },
    });
    const server1 = new DotBridgeServer({ store, port: 0 });
    const started1 = await server1.start();
    const boundPort = started1.port;

    // Open an active SSE stream to ensure sockets are actively tracked & torn down
    const abort = new AbortController();
    const sseRes = await fetch(`${started1.url}/local/events`, {
      headers: { Authorization: `Bearer ${store.getConfig().apiKey}` },
      signal: abort.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    await reader.read();

    await server1.close();
    abort.abort();

    // Immediately re-bind the exact same port
    const server2 = new DotBridgeServer({ store, port: boundPort });
    cleanups.push(() => server2.close());
    const started2 = await server2.start();
    expect(started2.port).toBe(boundPort);
  });

  it("enforces request expiration and failed status in store lifecycle methods", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "bb-dot-store-"));
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
    const store = new DotBridgeStore({ dataDir: tempDir });

    // Expired request rejected by saveProgress, saveReply, cancelRequest
    const expired = store.createRequest({
      subscriptionId: "sub_test",
      channel: "default",
      text: "old",
      metadata: {},
      replyTimeoutMs: -1,
    });
    expect(() =>
      store.saveProgress(expired.request_id, "step", "k1"),
    ).toThrow(BridgeError);
    expect(() => store.saveReply(expired.request_id, "done")).toThrow(
      BridgeError,
    );
    expect(() => store.cancelRequest(expired.request_id)).toThrow(BridgeError);

    // Failed request rejected by saveProgress
    const failed = store.createRequest({
      subscriptionId: "sub_test",
      channel: "default",
      text: "fail me",
      metadata: {},
    });
    store.markRequestDelivery(failed.request_id, {
      ok: false,
      error: "webhook_http_500",
    });
    expect(() =>
      store.saveProgress(failed.request_id, "late progress", "k2"),
    ).toThrow(/already failed/u);
  });

  it("forwards ELECTRON_RUN_AS_NODE in acpLaunchSpec.env when using default process.execPath", () => {
    const prev = process.env.ELECTRON_RUN_AS_NODE;
    try {
      process.env.ELECTRON_RUN_AS_NODE = "1";
      const decl = chatgptDotProviderDeclaration({
        bridgeArgs: ["dist/host.js", "--acp-bridge"],
        bridgeUrl: "http://127.0.0.1:8765",
        bridgeApiKey: "secret",
      });
      const env = (
        decl.experimental_bridgeOptions as {
          acpLaunchSpec: { env: Record<string, string> };
        }
      ).acpLaunchSpec.env;
      expect(env.ELECTRON_RUN_AS_NODE).toBe("1");
    } finally {
      if (prev === undefined) {
        delete process.env.ELECTRON_RUN_AS_NODE;
      } else {
        process.env.ELECTRON_RUN_AS_NODE = prev;
      }
    }
  });
});

describe("Phase 2: BB Studio tool trio", () => {
  async function createBridgeWithStudioTools(opts: {
    tunnelNoAuth?: boolean;
    studioTools: {
      search: (input: { threadId: string; query?: string }) => Promise<{ text: string; isError?: boolean }>;
      describe: (input: { threadId: string; ids: string[] }) => Promise<{ text: string; isError?: boolean }>;
      call: (input: { threadId: string; id: string; args?: Record<string, unknown> }) => Promise<{ text: string; isError?: boolean }>;
    };
  }) {
    const tempDir = mkdtempSync(join(tmpdir(), "bb-dot-studio-"));
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));

    const store = new DotBridgeStore({
      dataDir: tempDir,
      overrides: {
        port: 0,
        ...(opts.tunnelNoAuth ? { tunnelNoAuth: true } : {}),
      },
    });
    const server = new DotBridgeServer({
      store,
      port: 0,
      allowLoopbackWebhooks: true,
      sseTimeoutMs: 15_000,
      studioTools: opts.studioTools,
    });
    const { url } = await server.start();
    store.updateConfig({ publicBaseUrl: url });
    cleanups.push(() => server.close());

    return { tempDir, store, server, url, config: store.getConfig() };
  }

  it("lists studio_tool_search, studio_tool_describe, studio_tool_call and omits securitySchemes when tunnelNoAuth is true", async () => {
    const stub = {
      search: async () => ({ text: "{}" }),
      describe: async () => ({ text: "{}" }),
      call: async () => ({ text: "ok" }),
    };

    // With OAuth (tunnelNoAuth unset)
    const oauthBridge = await createBridgeWithStudioTools({ studioTools: stub });
    const { accessToken } = await runOAuthPkceFlow({
      baseUrl: oauthBridge.url,
      ownerKey: oauthBridge.config.ownerKey,
    });
    const oauthList = await mcpCall(oauthBridge.url, accessToken, "tools/list");
    const oauthTools = (oauthList.result as { tools: Array<{ name: string; securitySchemes?: unknown }> }).tools;
    for (const name of ["studio_tool_search", "studio_tool_describe", "studio_tool_call"]) {
      const tool = oauthTools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.securitySchemes).toBeDefined();
    }

    // With tunnelNoAuth: true
    const noAuthBridge = await createBridgeWithStudioTools({
      tunnelNoAuth: true,
      studioTools: stub,
    });
    const res = await fetch(`${noAuthBridge.url}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { tools: Array<{ name: string; securitySchemes?: unknown; _meta?: unknown }> };
    };
    for (const name of ["studio_tool_search", "studio_tool_describe", "studio_tool_call"]) {
      const tool = body.result.tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.securitySchemes).toBeUndefined();
      expect(tool?._meta).toBeUndefined();
    }
  });

  it("resolves threadId from request_id, active request fallback, latest fallback, and handles errors gracefully", async () => {
    const calls: Array<{ op: string; input: unknown }> = [];
    const { url, store } = await createBridgeWithStudioTools({
      tunnelNoAuth: true,
      studioTools: {
        search: async (input) => {
          calls.push({ op: "search", input });
          return { text: JSON.stringify({ tools: [{ id: "presence" }], total: 1 }) };
        },
        describe: async (input) => {
          calls.push({ op: "describe", input });
          return { text: JSON.stringify({ tools: [{ id: input.ids[0] }], notFound: [] }) };
        },
        call: async (input) => {
          calls.push({ op: "call", input });
          if (input.id === "fail_result") {
            return { text: "tool failed", isError: true };
          }
          if (input.id === "throw_error") {
            throw new Error("rpc exploded");
          }
          return { text: `ran ${input.id}` };
        },
      },
    });

    const callNoAuth = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      return (await res.json()) as {
        result: { isError: boolean; content: Array<{ type: string; text: string }> };
      };
    };

    // 1. No requests at all -> helpful error
    const noThread = await callNoAuth("studio_tool_search", { query: "presence" });
    expect(noThread.result.isError).toBe(true);
    expect(noThread.result.content[0]?.text).toContain("No active BB Studio thread found");

    // 2. Seed two requests: req1 (replied) and req2 (active)
    const req1 = store.createRequest({
      subscriptionId: "sub_1",
      channel: "default",
      text: "First",
      metadata: { threadId: "thr_first" },
    });
    store.saveReply(req1.request_id, "Done 1");

    const req2 = store.createRequest({
      subscriptionId: "sub_1",
      channel: "default",
      text: "Second",
      metadata: { threadId: "thr_second" },
    });

    // Without request_id -> picks active req2 (thr_second)
    const searchActive = await callNoAuth("studio_tool_search", { query: "presence" });
    expect(searchActive.result.isError).toBe(false);
    expect(calls.at(-1)).toEqual({
      op: "search",
      input: { threadId: "thr_second", query: "presence" },
    });

    // With explicit request_id -> picks req1 (thr_first)
    const descExplicit = await callNoAuth("studio_tool_describe", {
      ids: ["presence"],
      request_id: req1.request_id,
    });
    expect(descExplicit.result.isError).toBe(false);
    expect(calls.at(-1)).toEqual({
      op: "describe",
      input: { threadId: "thr_first", ids: ["presence"] },
    });

    // Complete req2 -> no active requests left, falls back to latest request overall (req2 / thr_second)
    store.saveReply(req2.request_id, "Done 2");
    const callFallback = await callNoAuth("studio_tool_call", {
      id: "presence",
      args: { op: "list" },
    });
    expect(callFallback.result.isError).toBe(false);
    expect(callFallback.result.content[0]?.text).toBe("ran presence");
    expect(calls.at(-1)).toEqual({
      op: "call",
      input: { threadId: "thr_second", id: "presence", args: { op: "list" } },
    });

    // Adapter isError: true propagates
    const errResult = await callNoAuth("studio_tool_call", { id: "fail_result" });
    expect(errResult.result.isError).toBe(true);
    expect(errResult.result.content[0]?.text).toBe("tool failed");

    // Adapter thrown error is caught cleanly
    const thrownResult = await callNoAuth("studio_tool_call", { id: "throw_error" });
    expect(thrownResult.result.isError).toBe(true);
    expect(thrownResult.result.content[0]?.text).toContain("rpc exploded");

    // Validation: empty/non-string request_id rejected instead of falling back
    const badReqId = await callNoAuth("studio_tool_search", { request_id: "   " });
    expect(badReqId.result.isError).toBe(true);
    expect(badReqId.result.content[0]?.text).toContain("invalid_request_id");

    // Validation: non-object args rejected in studio_tool_call
    for (const bad of [null, ["a"], "oops", 42]) {
      const res = await callNoAuth("studio_tool_call", { id: "presence", args: bad as never });
      expect(res.result.isError).toBe(true);
      expect(res.result.content[0]?.text).toContain("invalid_args");
    }

    // Validation: query > 500 chars rejected
    const longQuery = await callNoAuth("studio_tool_search", { query: "a".repeat(501) });
    expect(longQuery.result.isError).toBe(true);
    expect(longQuery.result.content[0]?.text).toContain("invalid_query");

    // Validation: describe > 8 ids rejected
    const tooManyIds = await callNoAuth("studio_tool_describe", {
      ids: ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9"],
    });
    expect(tooManyIds.result.isError).toBe(true);
    expect(tooManyIds.result.content[0]?.text).toContain("invalid_ids");
  });

  it("acp-bridge forwards BB_THREAD_ID in metadata.threadId when posting to /local/requests", async () => {
    const { url, config } = await createTestBridge();
    const mockDot = await startMockDotWebhookServer();
    cleanups.push(() => mockDot.close());

    const { accessToken } = await runOAuthPkceFlow({
      baseUrl: url,
      ownerKey: config.ownerKey,
    });
    await mcpCall(url, accessToken, "events/subscribe", {
      name: "app.message.created",
      arguments: { channel: "default" },
      delivery: { mode: "webhook", url: mockDot.url, secret: mockDot.secret },
    });

    let capturedMetadata: Record<string, unknown> | undefined;
    mockDot.onEvent = (evt) => {
      const data = evt.body.data as {
        request_id: string;
        metadata: Record<string, unknown>;
      };
      capturedMetadata = data.metadata;
      void mcpCall(url, accessToken, "tools/call", {
        name: "reply_to_app",
        arguments: { request_id: data.request_id, text: "Got threadId!" },
      });
    };

    const child = spawn(TSX_BIN, [ACP_BRIDGE_TS], {
      env: {
        ...process.env,
        BB_DOT_BRIDGE_URL: url,
        BB_DOT_BRIDGE_API_KEY: config.apiKey,
        BB_THREAD_ID: "thr_dot_forwarded_123",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    cleanups.push(() => {
      if (!child.killed) child.kill("SIGTERM");
    });

    const received: Array<Record<string, unknown>> = [];
    const waiters: Array<() => void> = [];
    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      received.push(JSON.parse(line) as Record<string, unknown>);
      while (waiters.length > 0) waiters.shift()?.();
    });
    const waitFor = async (predicate: (m: Record<string, unknown>) => boolean) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const found = received.find(predicate);
        if (found) return found;
        await new Promise<void>((r) => {
          const t = setTimeout(r, 50);
          waiters.push(() => {
            clearTimeout(t);
            r();
          });
        });
      }
      throw new Error("Timed out waiting for ACP response");
    };

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/tmp" } })}\n`);
    const sess = await waitFor((m) => m.id === 1);
    const sessionId = (sess.result as { sessionId: string }).sessionId;

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "session/prompt",
        params: { sessionId, prompt: [{ type: "text", text: "Check threadId" }] },
      })}\n`,
    );
    await waitFor((m) => m.id === 2);

    expect(capturedMetadata?.threadId).toBe("thr_dot_forwarded_123");
    expect(capturedMetadata?.sessionId).toBe(sessionId);
  });
});

describe("Phase 3: Proactive pushes, TTL & expiry heads-up, and inbound attachments", () => {
  it("invokes onProactivePush once per idempotency_key and catches errors cleanly", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "bb-dot-push-"));
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
    const store = new DotBridgeStore({ dataDir: tempDir, overrides: { port: 0 } });

    const received: ProactivePushPayload[] = [];
    const errors: string[] = [];
    let shouldFail = false;

    const server = new DotBridgeServer({
      store,
      port: 0,
      allowLoopbackWebhooks: true,
      onProactivePush: async (push) => {
        received.push(push);
        if (shouldFail) throw new Error("Feed offline");
      },
      onError: (err) => errors.push(err.message),
    });
    const { url } = await server.start();
    store.updateConfig({ publicBaseUrl: url });
    cleanups.push(() => server.close());

    const { accessToken } = await runOAuthPkceFlow({
      baseUrl: url,
      ownerKey: store.getConfig().ownerKey,
    });

    // First send_to_app succeeds and triggers onProactivePush
    const first = await mcpCall(url, accessToken, "tools/call", {
      name: "send_to_app",
      arguments: {
        text: "Morning summary ready",
        idempotency_key: "proactive-1",
        metadata: { title: "Morning Brief" },
      },
    });
    const firstResult = first.result as {
      isError: boolean;
      structuredContent: { id: string; delivery: string };
    };
    expect(firstResult.isError).toBe(false);
    expect(firstResult.structuredContent.delivery).toBe("delivered");
    expect(received).toHaveLength(1);
    expect(received[0]?.text).toBe("Morning summary ready");
    expect(received[0]?.metadata).toEqual({ title: "Morning Brief" });

    // Idempotent retry does not re-invoke onProactivePush
    const retry = await mcpCall(url, accessToken, "tools/call", {
      name: "send_to_app",
      arguments: {
        text: "Morning summary ready",
        idempotency_key: "proactive-1",
        metadata: { title: "Morning Brief" },
      },
    });
    const retryResult = retry.result as {
      isError: boolean;
      structuredContent: { delivery: string };
    };
    expect(retryResult.isError).toBe(false);
    expect(retryResult.structuredContent.delivery).toBe("duplicate");
    expect(received).toHaveLength(1);

    // Callback failure still returns isError: false and reports delivery: "failed"
    shouldFail = true;
    const failed = await mcpCall(url, accessToken, "tools/call", {
      name: "send_to_app",
      arguments: {
        text: "Retryable alert",
        idempotency_key: "proactive-2",
      },
    });
    const failedResult = failed.result as {
      isError: boolean;
      structuredContent: { delivery: string; delivery_error?: string };
    };
    expect(failedResult.isError).toBe(false);
    expect(failedResult.structuredContent.delivery).toBe("failed");
    expect(failedResult.structuredContent.delivery_error).toContain("Feed offline");
    expect(errors).toContain("Feed offline");
  });

  it("deliverProactivePush routes to Studio Feed and mobile notify for the chatgpt-dot Bot without looping", async () => {
    const rpcCalls: Array<{ pluginId: string; method: string; input: unknown }> = [];
    const warnings: string[] = [];

    const result = await deliverProactivePush(
      {
        callRpc: async <T,>(args: {
          pluginId: string;
          method: string;
          input: unknown;
        }) => {
          rpcCalls.push({
            pluginId: args.pluginId,
            method: args.method,
            input: args.input,
          });
          if (args.pluginId === "studio" && args.method === "bot_list") {
            return {
              bots: [
                { id: "bot_claude", name: "Chief", providerId: "claude-code", threadId: "thr_c" },
                { id: "bot_dot", name: "Dot", providerId: "chatgpt-dot", threadId: "thr_dot" },
              ],
            } as T;
          }
          return { ok: true } as T;
        },
        logWarn: (msg) => warnings.push(msg),
      },
      {
        id: "push_abc",
        text: "# Flight check-in\nYour flight opens in 10 minutes.",
        channel: "default",
        metadata: { priority: "high" },
      },
    );

    expect(result).toEqual({ feedDelivered: true, mobileDelivered: true });
    expect(warnings).toEqual([]);
    expect(rpcCalls.map((c) => `${c.pluginId}:${c.method}`)).toEqual([
      "studio:bot_list",
      "studio:feed.publish",
      "mobile:notify",
    ]);
    expect(rpcCalls[1]?.input).toMatchObject({
      botId: "bot_dot",
      callback: "dot.feedCallback",
      item: {
        key: "dot-push:push_abc",
        kind: "text",
        title: "Flight check-in",
        priority: "high",
      },
    });
    expect(rpcCalls[2]?.input).toMatchObject({
      title: "Dot",
      kind: "turn-finished",
      botId: "bot_dot",
      threadId: "thr_dot",
      conversationId: "thr_dot",
      coalesceKey: "dot-push:push_abc",
    });
  });

  it("raises default subscription TTL to 7 days and max TTL to 30 days", async () => {
    expect(DEFAULT_SUBSCRIPTION_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(MAX_SUBSCRIPTION_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);

    const { url, config } = await createTestBridge();
    const mockDot = await startMockDotWebhookServer();
    cleanups.push(() => mockDot.close());

    const { accessToken } = await runOAuthPkceFlow({
      baseUrl: url,
      ownerKey: config.ownerKey,
    });

    // Default TTL -> ~7 days
    const beforeDefault = Date.now();
    const defaultSub = await mcpCall(url, accessToken, "events/subscribe", {
      name: "app.message.created",
      arguments: { channel: "default" },
      delivery: { mode: "webhook", url: mockDot.url, secret: mockDot.secret },
    });
    const defaultExpires = Date.parse(
      (defaultSub.result as { refreshBefore: string }).refreshBefore,
    );
    expect(defaultExpires - beforeDefault).toBeGreaterThanOrEqual(
      DEFAULT_SUBSCRIPTION_TTL_MS - 5_000,
    );
    expect(defaultExpires - beforeDefault).toBeLessThanOrEqual(
      DEFAULT_SUBSCRIPTION_TTL_MS + 5_000,
    );

    // Explicit 20-day TTL -> honored (~20 days)
    const twentyDaysMs = 20 * 24 * 60 * 60 * 1000;
    const before20 = Date.now();
    const sub20 = await mcpCall(url, accessToken, "events/subscribe", {
      name: "app.message.created",
      arguments: { channel: "ch20" },
      delivery: { mode: "webhook", url: mockDot.url, secret: mockDot.secret },
      ttlMs: twentyDaysMs,
    });
    const expires20 = Date.parse(
      (sub20.result as { refreshBefore: string }).refreshBefore,
    );
    expect(expires20 - before20).toBeGreaterThanOrEqual(twentyDaysMs - 5_000);
    expect(expires20 - before20).toBeLessThanOrEqual(twentyDaysMs + 5_000);

    // Explicit 90-day TTL -> capped at 30 days
    const ninetyDaysMs = 90 * 24 * 60 * 60 * 1000;
    const beforeCap = Date.now();
    const subCap = await mcpCall(url, accessToken, "events/subscribe", {
      name: "app.message.created",
      arguments: { channel: "ch90" },
      delivery: { mode: "webhook", url: mockDot.url, secret: mockDot.secret },
      ttlMs: ninetyDaysMs,
    });
    const expiresCap = Date.parse(
      (subCap.result as { refreshBefore: string }).refreshBefore,
    );
    expect(expiresCap - beforeCap).toBeGreaterThanOrEqual(
      MAX_SUBSCRIPTION_TTL_MS - 5_000,
    );
    expect(expiresCap - beforeCap).toBeLessThanOrEqual(
      MAX_SUBSCRIPTION_TTL_MS + 5_000,
    );
  });

  it("fires a deduplicated one-shot expiry heads-up within 2h of expiry and re-arms on renewal", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "bb-dot-expiry-"));
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
    const store = new DotBridgeStore({ dataDir: tempDir, overrides: { port: 0 } });

    const now = Date.now();
    // 1. Far future (5 days left) -> should NOT notify
    store.saveSubscription({
      id: "sub_healthy",
      owner: "owner",
      channel: "healthy",
      url: "https://example.com/w1",
      secret: "whsec_test",
      expiresAt: now + 5 * 24 * 60 * 60 * 1000,
      verifiedAt: now,
    });
    // 2. Expiring in 45 minutes -> SHOULD notify once
    store.saveSubscription({
      id: "sub_soon",
      owner: "owner",
      channel: "default",
      url: "https://example.com/w2",
      secret: "whsec_test",
      expiresAt: now + 45 * 60 * 1000,
      verifiedAt: now,
    });
    // 3. Just expired 10 minutes ago -> SHOULD notify once
    store.saveSubscription({
      id: "sub_expired",
      owner: "owner",
      channel: "alerts",
      url: "https://example.com/w3",
      secret: "whsec_test",
      expiresAt: now - 10 * 60 * 1000,
      verifiedAt: now - 60 * 60 * 1000,
    });

    const warnings: string[] = [];
    const rpcCalls: Array<{ pluginId: string; method: string; input: unknown }> = [];

    const monitor = createSubscriptionExpiryMonitor({
      store,
      callRpc: async <T,>(args: {
        pluginId: string;
        method: string;
        input: unknown;
      }) => {
        rpcCalls.push(args);
        if (args.pluginId === "studio" && args.method === "bot_list") {
          return {
            bots: [{ id: "bot_dot", name: "Dot", providerId: "chatgpt-dot", threadId: "thr_dot" }],
          } as T;
        }
        return { ok: true } as T;
      },
      logWarn: (msg) => warnings.push(msg),
      intervalMs: 0,
      runOnStart: false,
    });
    cleanups.push(() => monitor.stop());

    expect(await monitor.checkNow(now)).toBe(2);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('channel "default"');
    expect(warnings[1]).toContain('channel "alerts"');
    expect(
      rpcCalls.filter((c) => c.method === "feed.publish"),
    ).toHaveLength(2);

    // Second check at same time -> deduplicated (0 new notifications)
    expect(await monitor.checkNow(now + 60_000)).toBe(0);
    expect(warnings).toHaveLength(2);

    // Renew sub_soon for 7 days -> re-arms monitor; then check near new expiry
    const newExpiry = now + 7 * 24 * 60 * 60 * 1000;
    store.saveSubscription({
      id: "sub_soon",
      owner: "owner",
      channel: "default",
      url: "https://example.com/w2",
      secret: "whsec_test",
      expiresAt: newExpiry,
      verifiedAt: now + 120_000,
    });
    expect(await monitor.checkNow(now + 120_000)).toBe(0);
    expect(await monitor.checkNow(newExpiry - 30 * 60 * 1000)).toBe(1);
    expect(warnings).toHaveLength(3);
  });

  it("preserves inbound image, resource, and resource_link attachments in acp-bridge without dropping image-only prompts", async () => {
    const smallPng = Buffer.from("fake-png-bytes").toString("base64");
    const largeBytes = Buffer.alloc(MAX_INLINE_ATTACHMENT_BYTES + 1024, 0xab).toString("base64");

    // 1. Image-only prompt
    const imageOnly = extractPromptPayload([
      { type: "image", mimeType: "image/png", data: smallPng },
    ]);
    expect(imageOnly.text).toBe("[Attached image: image/png]");
    expect(imageOnly.attachments).toEqual([
      {
        type: "image",
        mimeType: "image/png",
        bytes: Buffer.from("fake-png-bytes").length,
        data: smallPng,
      },
    ]);

    // 2. Large image (> 64 KB) omits base64 data and reports byte count
    const largeOnly = extractPromptPayload([
      { type: "image", mimeType: "image/jpeg", name: "photo.jpg", data: largeBytes },
    ]);
    expect(largeOnly.text).toContain("[Attached image: photo.jpg");
    expect(largeOnly.text).toContain(`${MAX_INLINE_ATTACHMENT_BYTES + 1024} bytes`);
    expect(largeOnly.attachments[0]?.data).toBeUndefined();
    expect(largeOnly.attachments[0]?.truncated).toBe(true);
    expect(largeOnly.attachments[0]?.bytes).toBe(MAX_INLINE_ATTACHMENT_BYTES + 1024);

    // 3. Mixed text + resource + resource_link
    const mixed = extractPromptPayload([
      { type: "text", text: "Please review these:" },
      {
        type: "resource",
        resource: {
          uri: "file:///notes.md",
          mimeType: "text/markdown",
          text: "# Notes\nHello",
        },
      },
      {
        type: "resource_link",
        uri: "https://example.com/spec.pdf",
        name: "spec.pdf",
        mimeType: "application/pdf",
      },
    ]);
    expect(mixed.text).toContain("Please review these:");
    expect(mixed.text).toContain("[Attached resource: file:///notes.md (text/markdown)]");
    expect(mixed.text).toContain("[Attached resource_link: spec.pdf (application/pdf)]");
    expect(mixed.attachments).toHaveLength(2);
    expect(mixed.attachments[0]).toMatchObject({
      type: "resource",
      uri: "file:///notes.md",
      mimeType: "text/markdown",
      text: "# Notes\nHello",
    });
    expect(mixed.attachments[1]).toMatchObject({
      type: "resource_link",
      uri: "https://example.com/spec.pdf",
      name: "spec.pdf",
      mimeType: "application/pdf",
    });

    // 4. End-to-end through createAcpBridgeHandler for an image-only prompt
    let sentBody: Record<string, unknown> | undefined;
    const outputLines: Array<Record<string, unknown>> = [];
    const encoder = new TextEncoder();
    const handler = createAcpBridgeHandler({
      bridgeUrl: "http://127.0.0.1:8765",
      apiKey: "test-key",
      threadId: "thr_img",
      write: (line) => {
        if (line.trim()) outputLines.push(JSON.parse(line) as Record<string, unknown>);
      },
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        sentBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `event: reply\ndata: ${JSON.stringify({ text: "Saw the PNG!" })}\n\n`,
              ),
            );
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }) as typeof fetch,
    });

    handler.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "session/prompt",
        params: {
          sessionId: "dot_sess_1",
          prompt: [{ type: "image", mimeType: "image/png", data: smallPng }],
        },
      }),
    );

    await new Promise((r) => setTimeout(r, 50));

    expect(sentBody?.text).toBe("[Attached image: image/png]");
    expect(
      (sentBody?.metadata as { attachments?: unknown[] })?.attachments,
    ).toHaveLength(1);
    expect(
      outputLines.some(
        (m) =>
          m.method === "session/update" &&
          (m.params as { update?: { content?: { text?: string } } })?.update?.content
            ?.text === "Saw the PNG!",
      ),
    ).toBe(true);
  });

  async function createBridgeWithMemexTools(opts: {
    memexTools: MemexToolsAdapter;
    tunnelNoAuth?: boolean;
  }) {
    const tempDir = mkdtempSync(join(tmpdir(), "bb-dot-memex-"));
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
    const store = new DotBridgeStore({
      dataDir: tempDir,
      overrides: {
        port: 0,
        ...(opts.tunnelNoAuth ? { tunnelNoAuth: true } : {}),
      },
    });
    const bridge = new DotBridgeServer({
      store,
      port: 0,
      allowLoopbackWebhooks: true,
      sseTimeoutMs: 15_000,
      memexTools: opts.memexTools,
    });
    const { url } = await bridge.start();
    store.updateConfig({ publicBaseUrl: url });
    cleanups.push(() => bridge.close());
    return { store, bridge, url };
  }

  it("registers all 7 Memex MCP tools with proper scopes, hints, and server instructions", async () => {
    const stub: MemexToolsAdapter = {
      call: async () => ({ text: "ok" }),
    };

    expect(OAUTH_SCOPES).toEqual(["events:read", "messages:reply"]);

    const oauthBridge = await createBridgeWithMemexTools({ memexTools: stub });
    const { accessToken } = await runOAuthPkceFlow({
      baseUrl: oauthBridge.url,
      ownerKey: oauthBridge.store.getConfig().ownerKey,
      scope: "events:read messages:reply",
    });

    const init = await mcpCall(
      oauthBridge.url,
      accessToken,
      "initialize",
      { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
    );
    const instructions = (init.result as { instructions?: string }).instructions ?? "";
    expect(instructions).toContain("memex_search");
    expect(instructions).toContain("memex_show");
    expect(instructions).toContain("memex_recent");
    expect(instructions).toContain("bots_list");
    expect(instructions).toContain("bot_tell");

    const listed = await mcpCall(oauthBridge.url, accessToken, "tools/list", {});
    const tools = (listed.result as {
      tools: Array<{
        name: string;
        annotations?: Record<string, unknown>;
        securitySchemes?: Array<{ type: string; scopes: string[] }>;
      }>;
    }).tools;

    for (const name of MEMEX_TOOL_NAMES) {
      expect(tools.some((t) => t.name === name), `missing ${name}`).toBe(true);
    }

    for (const readName of ["memex_search", "memex_show", "memex_recent"]) {
      const tool = tools.find((t) => t.name === readName)!;
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.securitySchemes).toEqual([{ type: "oauth2", scopes: ["events:read"] }]);
    }

    for (const writeName of [
      "memex_link_save",
      "memex_link_update",
      "memex_paper_add",
      "memex_paper_update",
    ]) {
      const tool = tools.find((t) => t.name === writeName)!;
      expect(tool.annotations?.readOnlyHint).toBe(false);
      expect(tool.securitySchemes).toEqual([{ type: "oauth2", scopes: ["messages:reply"] }]);
    }

    // Without messages:reply scope, a write tool is rejected
    const readOnlyToken = await runOAuthPkceFlow({
      baseUrl: oauthBridge.url,
      ownerKey: oauthBridge.store.getConfig().ownerKey,
      scope: "events:read",
    });
    const denied = await mcpCall(oauthBridge.url, readOnlyToken.accessToken, "tools/call", {
      name: "memex_link_save",
      arguments: { url: "https://example.com" },
    });
    expect(denied.error).toBeDefined();
    expect(JSON.stringify(denied.error)).toContain("messages:reply");
  });

  it("dispatches Memex read and write calls with resolved threadId and handles missing threads", async () => {
    const calls: Array<{ threadId: string; tool: string; args: Record<string, unknown> }> = [];
    const { store, bridge } = await createBridgeWithMemexTools({
      tunnelNoAuth: true,
      memexTools: {
        call: async (input) => {
          calls.push(input);
          return { text: `handled:${input.tool}:${input.threadId}` };
        },
      },
    });

    const callNoAuth = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(`${bridge.localUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      return (await res.json()) as {
        result?: { content: Array<{ type: string; text: string }>; isError?: boolean };
        error?: unknown;
      };
    };

    // 1. Missing active thread -> clean isError
    const noThread = await callNoAuth("memex_search", { query: "sqlite" });
    expect(noThread.result?.isError).toBe(true);
    expect(noThread.result?.content[0]?.text).toContain("No active BB Studio thread found");
    expect(calls).toHaveLength(0);

    // 2. Create two requests mapped to different threads
    const req1 = store.createRequest({
      subscriptionId: "sub_1",
      channel: "default",
      text: "hello",
      metadata: { threadId: "thr_memex_1" },
    });
    store.createRequest({
      subscriptionId: "sub_1",
      channel: "default",
      text: "newer",
      metadata: { threadId: "thr_memex_2" },
    });

    // Active thread fallback (thr_memex_2) for memex_search
    const searchRes = await callNoAuth("memex_search", {
      query: "memex",
      source: "linkwarden",
      limit: 5,
    });
    expect(searchRes.result?.isError).toBe(false);
    expect(searchRes.result?.content[0]?.text).toBe("handled:memex_search:thr_memex_2");
    expect(calls[0]).toEqual({
      threadId: "thr_memex_2",
      tool: "memex_search",
      args: { query: "memex", source: "linkwarden", limit: 5 },
    });

    // Explicit request_id resolves earlier thread (thr_memex_1) and strips request_id from args
    const showRes = await callNoAuth("memex_show", {
      id: "claude-code:abc-123",
      around: 12,
      window: 4,
      request_id: req1.request_id,
    });
    expect(showRes.result?.isError).toBe(false);
    expect(showRes.result?.content[0]?.text).toBe("handled:memex_show:thr_memex_1");
    expect(calls[1]).toEqual({
      threadId: "thr_memex_1",
      tool: "memex_show",
      args: { id: "claude-code:abc-123", around: 12, window: 4 },
    });

    // memex_recent
    const recentRes = await callNoAuth("memex_recent", { source: "zotero", limit: 10 });
    expect(recentRes.result?.isError).toBe(false);
    expect(calls[2]).toEqual({
      threadId: "thr_memex_2",
      tool: "memex_recent",
      args: { source: "zotero", limit: 10 },
    });

    // Write tools dispatch with resolved threadId
    const saveRes = await callNoAuth("memex_link_save", {
      url: "https://example.com/post",
      tags: ["reading"],
      note: "Good read",
    });
    expect(saveRes.result?.isError).toBe(false);
    expect(calls[3]).toEqual({
      threadId: "thr_memex_2",
      tool: "memex_link_save",
      args: { url: "https://example.com/post", tags: ["reading"], note: "Good read" },
    });

    const paperRes = await callNoAuth("memex_paper_update", {
      id: "zotero:ABCD1234",
      add_tags: ["llm"],
      note: "Key finding",
    });
    expect(paperRes.result?.isError).toBe(false);
    expect(calls[4]).toEqual({
      threadId: "thr_memex_2",
      tool: "memex_paper_update",
      args: { id: "zotero:ABCD1234", add_tags: ["llm"], note: "Key finding" },
    });
  });

  it("returns a clean error when the Memex plugin RPC is unavailable", async () => {
    const adapter = createMemexToolsAdapter(async () => {
      throw new Error("Plugin 'memex' is not installed");
    });

    const { store, bridge } = await createBridgeWithMemexTools({
      tunnelNoAuth: true,
      memexTools: adapter,
    });
    store.createRequest({
      subscriptionId: "sub_1",
      channel: "default",
      text: "check memex",
      metadata: { threadId: "thr_dot_unavail" },
    });

    const res = await fetch(`${bridge.localUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memex_search", arguments: { query: "test" } },
      }),
    });
    const body = (await res.json()) as {
      result?: { content: Array<{ type: string; text: string }>; isError?: boolean };
    };
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content[0]?.text).toContain("Memex plugin is unavailable:");
    expect(body.result?.content[0]?.text).toContain("Plugin 'memex' is not installed");
  });
});
