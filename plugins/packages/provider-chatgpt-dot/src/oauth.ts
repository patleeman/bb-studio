import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type DotBridgeStore,
  OAUTH_SCOPES,
  type TokenRecord,
  generateSecretToken,
} from "./store.js";

const ACCESS_TOKEN_TTL_SECONDS = 3600;
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3600;
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const CONSENT_TTL_MS = 5 * 60 * 1000;
const CSRF_COOKIE_NAME = "bb_dot_oauth_csrf";
const MAX_FORM_BODY_BYTES = 64 * 1024;

const SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
};

const VALID_SCOPES = new Set<string>(OAUTH_SCOPES);

function constantTimeEquals(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a, "utf8").digest();
  const hashB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(hashA, hashB);
}

export function computePkceS256Challenge(codeVerifier: string): string {
  return createHash("sha256")
    .update(codeVerifier, "ascii")
    .digest("base64url");
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

function isSafeRedirectUri(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.hash !== "") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  if (parsed.protocol === "https:") return Boolean(parsed.hostname);
  if (
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]")
  ) {
    return true;
  }
  return false;
}

function parseRequestedScopes(rawScope: string | null): string[] | null {
  if (!rawScope || rawScope.trim() === "") {
    return [...OAUTH_SCOPES];
  }
  const scopes = Array.from(
    new Set(
      rawScope
        .trim()
        .split(/\s+/u)
        .filter(Boolean),
    ),
  );
  if (scopes.length === 0) {
    return [...OAUTH_SCOPES];
  }
  for (const scope of scopes) {
    if (!VALID_SCOPES.has(scope)) {
      return null;
    }
  }
  return scopes;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(payload);
}

function sendHtml(
  res: ServerResponse,
  status: number,
  html: string,
  extraHeaders?: Record<string, string | string[]>,
): void {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(html);
}

async function readBodyString(
  req: IncomingMessage,
  maxBytes = MAX_FORM_BODY_BYTES,
): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseFormOrJsonBody(
  contentType: string | undefined,
  raw: string,
): Record<string, string> {
  const mime = (contentType ?? "").split(";")[0]?.trim().toLowerCase();
  if (mime === "application/json") {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof val === "string") {
        out[key] = val;
      }
    }
    return out;
  }
  const params = new URLSearchParams(raw);
  const out: Record<string, string> = {};
  for (const [key, val] of params.entries()) {
    out[key] = val;
  }
  return out;
}

export type BearerAuthResult =
  | { ok: true; token: TokenRecord }
  | {
      ok: false;
      status: number;
      headers: Record<string, string>;
      body: { error: string; error_description: string };
    };

export class DotOAuthHandler {
  private readonly store: DotBridgeStore;

  constructor(store: DotBridgeStore) {
    this.store = store;
  }

  getProtectedResourceMetadata(): Record<string, unknown> {
    const { publicBaseUrl } = this.store.getConfig();
    return {
      resource: `${publicBaseUrl}/mcp`,
      authorization_servers: [publicBaseUrl],
      scopes_supported: [...OAUTH_SCOPES],
      bearer_methods_supported: ["header"],
    };
  }

  getAuthorizationServerMetadata(): Record<string, unknown> {
    const { publicBaseUrl } = this.store.getConfig();
    return {
      issuer: publicBaseUrl,
      authorization_endpoint: `${publicBaseUrl}/authorize`,
      token_endpoint: `${publicBaseUrl}/token`,
      revocation_endpoint: `${publicBaseUrl}/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [...OAUTH_SCOPES],
    };
  }

  authenticateBearer(
    req: IncomingMessage,
    requiredScope?: string,
  ): BearerAuthResult {
    const { publicBaseUrl } = this.store.getConfig();
    const resourceMetadataUrl = `${publicBaseUrl}/.well-known/oauth-protected-resource`;
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return {
        ok: false,
        status: 401,
        headers: {
          "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadataUrl}"`,
        },
        body: {
          error: "invalid_token",
          error_description: "Bearer access token is required.",
        },
      };
    }

    const rawToken = authHeader.slice("Bearer ".length).trim();
    if (!rawToken) {
      return {
        ok: false,
        status: 401,
        headers: {
          "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadataUrl}"`,
        },
        body: {
          error: "invalid_token",
          error_description: "Bearer access token is empty.",
        },
      };
    }

    const token = this.store.findAccessToken(rawToken);
    if (!token) {
      return {
        ok: false,
        status: 401,
        headers: {
          "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${resourceMetadataUrl}"`,
        },
        body: {
          error: "invalid_token",
          error_description: "Access token is invalid or expired.",
        },
      };
    }

    if (requiredScope && !token.scopes.includes(requiredScope)) {
      return {
        ok: false,
        status: 403,
        headers: {
          "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${requiredScope}", resource_metadata="${resourceMetadataUrl}"`,
        },
        body: {
          error: "insufficient_scope",
          error_description: `The ${requiredScope} OAuth scope is required.`,
        },
      };
    }

    return { ok: true, token };
  }

  /**
   * Handle OAuth routes. Returns `true` if handled, `false` otherwise.
   */
  async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = url.pathname;

    if (
      pathname === "/.well-known/oauth-protected-resource" ||
      pathname === "/.well-known/oauth-protected-resource/mcp"
    ) {
      if (method === "OPTIONS") {
        this.sendCorsPreflight(res, "GET, OPTIONS");
        return true;
      }
      if (method === "GET") {
        sendJson(res, 200, this.getProtectedResourceMetadata(), {
          "Access-Control-Allow-Origin": "*",
        });
        return true;
      }
    }

    if (pathname === "/.well-known/oauth-authorization-server") {
      if (method === "OPTIONS") {
        this.sendCorsPreflight(res, "GET, OPTIONS");
        return true;
      }
      if (method === "GET") {
        sendJson(res, 200, this.getAuthorizationServerMetadata(), {
          "Access-Control-Allow-Origin": "*",
        });
        return true;
      }
    }

    if (pathname === "/authorize") {
      if (method === "GET") {
        this.handleAuthorizeGet(res, url);
        return true;
      }
      if (method === "POST") {
        await this.handleAuthorizePost(req, res);
        return true;
      }
    }

    if (pathname === "/token") {
      if (method === "OPTIONS") {
        this.sendCorsPreflight(res, "POST, OPTIONS");
        return true;
      }
      if (method === "POST") {
        await this.handleTokenPost(req, res);
        return true;
      }
    }

    if (pathname === "/revoke") {
      if (method === "OPTIONS") {
        this.sendCorsPreflight(res, "POST, OPTIONS");
        return true;
      }
      if (method === "POST") {
        await this.handleRevokePost(req, res);
        return true;
      }
    }

    return false;
  }

  private sendCorsPreflight(res: ServerResponse, methods: string): void {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": methods,
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      ...SECURITY_HEADERS,
    });
    res.end();
  }

  private handleAuthorizeGet(res: ServerResponse, url: URL): void {
    const config = this.store.getConfig();
    const params = url.searchParams;
    const responseType = params.get("response_type");
    const clientId = params.get("client_id");
    const redirectUri = params.get("redirect_uri");
    const codeChallenge = params.get("code_challenge");
    const codeChallengeMethod = params.get("code_challenge_method");
    const state = params.get("state") ?? undefined;
    const resource = params.get("resource") ?? undefined;
    const scopes = parseRequestedScopes(params.get("scope"));

    if (clientId !== config.clientId) {
      sendHtml(res, 400, this.renderErrorPage("Unknown client_id."));
      return;
    }
    if (responseType !== "code") {
      sendHtml(
        res,
        400,
        this.renderErrorPage("Only response_type=code is supported."),
      );
      return;
    }
    if (!redirectUri || !isSafeRedirectUri(redirectUri)) {
      sendHtml(res, 400, this.renderErrorPage("Invalid redirect_uri."));
      return;
    }
    if (config.redirectUri && redirectUri !== config.redirectUri) {
      sendHtml(
        res,
        400,
        this.renderErrorPage("redirect_uri does not match configured callback."),
      );
      return;
    }
    if (
      !codeChallenge ||
      codeChallenge.length < 43 ||
      codeChallenge.length > 128 ||
      codeChallengeMethod !== "S256"
    ) {
      sendHtml(
        res,
        400,
        this.renderErrorPage("PKCE S256 code_challenge is required."),
      );
      return;
    }
    if (!scopes) {
      sendHtml(res, 400, this.renderErrorPage("Invalid scope requested."));
      return;
    }

    const consentId = randomBytes(16).toString("base64url");
    const csrfToken = randomBytes(24).toString("base64url");
    this.store.savePendingConsent({
      id: consentId,
      csrfToken,
      clientId,
      redirectUri,
      codeChallenge,
      codeChallengeMethod: "S256",
      scopes,
      ...(state !== undefined ? { state } : {}),
      ...(resource !== undefined ? { resource } : {}),
      expiresAt: Date.now() + CONSENT_TTL_MS,
    });

    const secureFlag = config.publicBaseUrl.startsWith("https://")
      ? "; Secure"
      : "";
    const cookie = `${CSRF_COOKIE_NAME}=${encodeURIComponent(csrfToken)}; Path=/authorize; HttpOnly; SameSite=Strict${secureFlag}`;

    sendHtml(
      res,
      200,
      this.renderConsentPage({
        consentId,
        csrfToken,
        clientId,
        redirectUri,
        scopes,
      }),
      { "Set-Cookie": cookie },
    );
  }

  private async handleAuthorizePost(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    let body: Record<string, string>;
    try {
      const raw = await readBodyString(req);
      body = parseFormOrJsonBody(req.headers["content-type"], raw);
    } catch {
      sendHtml(res, 400, this.renderErrorPage("Invalid request body."));
      return;
    }

    const consentId = body.consent_id ?? "";
    const csrfBody = body.csrf_token ?? "";
    const ownerKey = body.owner_key ?? "";
    const decision = body.decision ?? "approve";

    const pending = this.store.consumePendingConsent(consentId);
    if (!pending) {
      sendHtml(
        res,
        403,
        this.renderErrorPage("Consent session is invalid or expired."),
      );
      return;
    }

    const cookies = parseCookies(req.headers.cookie);
    const csrfCookie = cookies[CSRF_COOKIE_NAME] ?? "";
    if (
      !csrfCookie ||
      !csrfBody ||
      !constantTimeEquals(csrfCookie, pending.csrfToken) ||
      !constantTimeEquals(csrfBody, pending.csrfToken)
    ) {
      sendHtml(res, 403, this.renderErrorPage("Invalid CSRF token."));
      return;
    }

    const config = this.store.getConfig();
    const secureFlag = config.publicBaseUrl.startsWith("https://")
      ? "; Secure"
      : "";
    const clearCookie = `${CSRF_COOKIE_NAME}=; Path=/authorize; Max-Age=0; HttpOnly; SameSite=Strict${secureFlag}`;

    if (decision === "deny") {
      const target = new URL(pending.redirectUri);
      target.searchParams.set("error", "access_denied");
      if (pending.state !== undefined) {
        target.searchParams.set("state", pending.state);
      }
      res.writeHead(302, {
        Location: target.toString(),
        "Set-Cookie": clearCookie,
        ...SECURITY_HEADERS,
      });
      res.end();
      return;
    }

    if (!ownerKey || !constantTimeEquals(ownerKey, config.ownerKey)) {
      sendHtml(res, 403, this.renderErrorPage("Invalid owner key."), {
        "Set-Cookie": clearCookie,
      });
      return;
    }

    const code = generateSecretToken(32);
    this.store.saveAuthCode(code, {
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      codeChallengeMethod: pending.codeChallengeMethod,
      scopes: pending.scopes,
      ...(pending.resource !== undefined ? { resource: pending.resource } : {}),
      expiresAt: Date.now() + AUTH_CODE_TTL_MS,
    });

    const target = new URL(pending.redirectUri);
    target.searchParams.set("code", code);
    if (pending.state !== undefined) {
      target.searchParams.set("state", pending.state);
    }

    res.writeHead(302, {
      Location: target.toString(),
      "Set-Cookie": clearCookie,
      ...SECURITY_HEADERS,
    });
    res.end();
  }

  private async handleTokenPost(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    let body: Record<string, string>;
    try {
      const raw = await readBodyString(req);
      body = parseFormOrJsonBody(req.headers["content-type"], raw);
    } catch {
      sendJson(
        res,
        400,
        { error: "invalid_request", error_description: "Malformed request body." },
        { "Access-Control-Allow-Origin": "*" },
      );
      return;
    }

    const config = this.store.getConfig();
    const grantType = body.grant_type;
    const clientId = body.client_id;

    if (clientId && clientId !== config.clientId) {
      sendJson(
        res,
        401,
        { error: "invalid_client", error_description: "Unknown client_id." },
        { "Access-Control-Allow-Origin": "*" },
      );
      return;
    }

    if (grantType === "authorization_code") {
      const code = body.code ?? "";
      const redirectUri = body.redirect_uri ?? "";
      const codeVerifier = body.code_verifier ?? "";

      if (!code || !redirectUri || !codeVerifier) {
        sendJson(
          res,
          400,
          {
            error: "invalid_request",
            error_description:
              "code, redirect_uri, and code_verifier are required.",
          },
          { "Access-Control-Allow-Origin": "*" },
        );
        return;
      }

      const record = this.store.consumeAuthCode(code);
      if (!record) {
        sendJson(
          res,
          400,
          {
            error: "invalid_grant",
            error_description: "Authorization code is invalid or expired.",
          },
          { "Access-Control-Allow-Origin": "*" },
        );
        return;
      }

      if (
        (clientId && record.clientId !== clientId) ||
        record.redirectUri !== redirectUri
      ) {
        sendJson(
          res,
          400,
          {
            error: "invalid_grant",
            error_description:
              "redirect_uri or client_id does not match authorization code.",
          },
          { "Access-Control-Allow-Origin": "*" },
        );
        return;
      }

      const computedChallenge = computePkceS256Challenge(codeVerifier);
      if (!constantTimeEquals(computedChallenge, record.codeChallenge)) {
        sendJson(
          res,
          400,
          {
            error: "invalid_grant",
            error_description: "PKCE code_verifier verification failed.",
          },
          { "Access-Control-Allow-Origin": "*" },
        );
        return;
      }

      const accessToken = generateSecretToken(32);
      const refreshToken = generateSecretToken(32);
      this.store.saveTokenPair({
        accessToken,
        refreshToken,
        clientId: record.clientId,
        scopes: record.scopes,
        ...(record.resource !== undefined ? { resource: record.resource } : {}),
        accessTtlSeconds: ACCESS_TOKEN_TTL_SECONDS,
        refreshTtlSeconds: REFRESH_TOKEN_TTL_SECONDS,
      });

      sendJson(
        res,
        200,
        {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: ACCESS_TOKEN_TTL_SECONDS,
          refresh_token: refreshToken,
          scope: record.scopes.join(" "),
        },
        { "Access-Control-Allow-Origin": "*" },
      );
      return;
    }

    if (grantType === "refresh_token") {
      const rawRefresh = body.refresh_token ?? "";
      if (!rawRefresh) {
        sendJson(
          res,
          400,
          {
            error: "invalid_request",
            error_description: "refresh_token is required.",
          },
          { "Access-Control-Allow-Origin": "*" },
        );
        return;
      }

      const record = this.store.consumeRefreshToken(rawRefresh);
      if (!record || (clientId && record.clientId !== clientId)) {
        sendJson(
          res,
          400,
          {
            error: "invalid_grant",
            error_description: "Refresh token is invalid or expired.",
          },
          { "Access-Control-Allow-Origin": "*" },
        );
        return;
      }

      const accessToken = generateSecretToken(32);
      const refreshToken = generateSecretToken(32);
      this.store.saveTokenPair({
        accessToken,
        refreshToken,
        clientId: record.clientId,
        scopes: record.scopes,
        ...(record.resource !== undefined ? { resource: record.resource } : {}),
        accessTtlSeconds: ACCESS_TOKEN_TTL_SECONDS,
        refreshTtlSeconds: REFRESH_TOKEN_TTL_SECONDS,
      });

      sendJson(
        res,
        200,
        {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: ACCESS_TOKEN_TTL_SECONDS,
          refresh_token: refreshToken,
          scope: record.scopes.join(" "),
        },
        { "Access-Control-Allow-Origin": "*" },
      );
      return;
    }

    sendJson(
      res,
      400,
      {
        error: "unsupported_grant_type",
        error_description:
          "Supported grant types are authorization_code and refresh_token.",
      },
      { "Access-Control-Allow-Origin": "*" },
    );
  }

  private async handleRevokePost(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    let body: Record<string, string>;
    try {
      const raw = await readBodyString(req);
      body = parseFormOrJsonBody(req.headers["content-type"], raw);
    } catch {
      sendJson(
        res,
        400,
        { error: "invalid_request", error_description: "Malformed request body." },
        { "Access-Control-Allow-Origin": "*" },
      );
      return;
    }

    const token = body.token ?? "";
    if (token) {
      this.store.revokeToken(token);
    }
    res.writeHead(200, {
      "Access-Control-Allow-Origin": "*",
      ...SECURITY_HEADERS,
    });
    res.end();
  }

  private renderConsentPage(args: {
    consentId: string;
    csrfToken: string;
    clientId: string;
    redirectUri: string;
    scopes: string[];
  }): string {
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize ChatGPT Dot — BB Studio</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 460px; margin: 48px auto; padding: 0 20px; color: #111; line-height: 1.5; }
    h1 { font-size: 1.25rem; margin-bottom: 0.5rem; }
    .meta { background: #f5f5f5; padding: 12px 14px; border-radius: 8px; font-size: 0.9rem; margin: 16px 0; word-break: break-all; }
    label { display: block; font-weight: 600; margin-bottom: 6px; }
    input[type="password"] { width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1px solid #ccc; border-radius: 6px; font-size: 0.95rem; }
    .actions { display: flex; gap: 10px; margin-top: 16px; }
    button { padding: 10px 16px; border-radius: 6px; border: 1px solid #111; font-size: 0.95rem; cursor: pointer; }
    button.primary { background: #111; color: #fff; }
    button.secondary { background: #fff; color: #111; }
  </style>
</head>
<body>
  <h1>Authorize BB Studio ChatGPT Dot Bridge</h1>
  <div class="meta">
    <div><strong>Client:</strong> ${escapeHtml(args.clientId)}</div>
    <div><strong>Scopes:</strong> ${escapeHtml(args.scopes.join(", "))}</div>
    <div><strong>Callback:</strong> ${escapeHtml(args.redirectUri)}</div>
  </div>
  <form method="POST" action="/authorize">
    <input type="hidden" name="consent_id" value="${escapeHtml(args.consentId)}" />
    <input type="hidden" name="csrf_token" value="${escapeHtml(args.csrfToken)}" />
    <label for="owner_key">Owner Key</label>
    <input id="owner_key" name="owner_key" type="password" autocomplete="off" required />
    <div class="actions">
      <button class="primary" type="submit" name="decision" value="approve">Approve</button>
      <button class="secondary" type="submit" name="decision" value="deny" formnovalidate>Deny</button>
    </div>
  </form>
</body>
</html>`;
  }

  private renderErrorPage(message: string): string {
    return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Authorization Error</title></head>
<body><h1>Authorization Error</h1><p>${escapeHtml(message)}</p></body>
</html>`;
  }
}
