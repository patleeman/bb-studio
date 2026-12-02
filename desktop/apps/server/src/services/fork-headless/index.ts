// BB Studio fork: approvals and app-window-only actions on a headless server.
//
// On the Mac the desktop app proves a person is there: its native dialog
// signs approvals and only its window can read the per-launch UI token. A
// headless Linux server has neither. Here a passkey is the proof: a browser
// signs in with a passkey (user presence and verification on the person's
// own device), and that browser then
//   - gets an approver session (it can answer plugin approvals), and
//   - counts as the app window for plugin RPC calls and bring-over: the
//     server marks those requests with an in-process flag. No token is
//     handed out or added to any request.
// Each sign-in gets its own random cookie per path (fork/headless,
// fork/bring-over, plugins), and plugin HTTP and WebSocket routes never see
// them. STUDIO_FORK.md, "Headless approver", has the threat model.
import { createHash, randomBytes } from "node:crypto";
import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { ApiError } from "../../errors.js";
import { APPROVAL_SESSION_COOKIE } from "../fork-approvals/registry.js";
import { forkApprovalRegistry } from "../fork-approvals/index.js";
import {
  enableHeadlessAppWindow,
  runAsHeadlessAppWindow,
  UI_TOKEN_HEADER,
} from "../fork-import/bring-over/ui-token.js";
import {
  HEADLESS_PAGE_CSP,
  HEADLESS_PAGE_HTML,
  HEADLESS_PAGE_SCRIPT,
} from "./page.js";
import { HeadlessPasskeyStore, type StoredPasskey } from "./store.js";
import {
  checkAuthData,
  checkClientData,
  checkPublicKey,
  decodeBase64Url,
  parseAuthData,
  rpIdForOrigin,
  verifyAssertionSignature,
  WebAuthnError,
} from "./webauthn.js";

export const HEADLESS_APPROVER_ENV = "BB_STUDIO_HEADLESS_APPROVER";

export type SessionScope = "headless" | "bring-over" | "rpc";

export const SESSION_COOKIES: Readonly<
  Record<SessionScope, { name: string; path: string }>
> = {
  headless: { name: "bb_headless", path: "/api/v1/fork/headless" },
  "bring-over": {
    name: "bb_headless_bring_over",
    path: "/api/v1/fork/bring-over",
  },
  rpc: { name: "bb_headless_rpc", path: "/api/v1/plugins" },
};
const SESSION_COOKIE_PREFIX = "bb_headless";
const APPROVER_COOKIE_PATH = "/api/v1/fork/approvals";
const SESSION_TTL_MS = 12 * 60 * 60_000;
const CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_CHALLENGES_PER_CLIENT = 5;
const MAX_CHALLENGES = 500;
const CALLER_THREAD_HEADER = "x-bb-caller-thread";
const CLI_HEADER = "x-bb-cli";

const PLUGIN_HTTP_PATH = /^(?:\/api\/v1)?\/plugins\/[^/]+\/http(?:\/|$)/u;
const PLUGIN_RPC_PATH = /^(?:\/api\/v1)?\/plugins\/[^/]+\/rpc\/[^/]+$/u;
const BRING_OVER_PATH = /^(?:\/api\/v1)?\/fork\/bring-over(?:\/|$)/u;

interface Logger {
  info(object: object, message: string): void;
  warn(object: object, message: string): void;
}

interface Challenge {
  kind: "register" | "login";
  origin: string;
  client: string;
  expiresAt: number;
}

interface Session {
  expiresAt: number;
  approverToken: string;
  tokenHashes: string[];
}

export interface SignedInSession {
  cookies: Record<SessionScope, string>;
  approverToken: string;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export class HeadlessApprover {
  private readonly challenges = new Map<string, Challenge>();
  private readonly sessions = new Map<string, Session>();
  private readonly tokens = new Map<
    string,
    { sessionId: string; scope: SessionScope }
  >();

  constructor(
    readonly store: HeadlessPasskeyStore,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  private endSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session === undefined) return;
    this.sessions.delete(sessionId);
    for (const hash of session.tokenHashes) this.tokens.delete(hash);
    forkApprovalRegistry().endSession(session.approverToken);
  }

  private sweep(): void {
    const now = this.now();
    for (const [key, challenge] of this.challenges) {
      if (challenge.expiresAt <= now) this.challenges.delete(key);
    }
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now) this.endSession(id);
    }
  }

  private sessionFor(
    scope: SessionScope,
    token: string | undefined,
  ): string | null {
    if (token === undefined || token.length === 0) return null;
    this.sweep();
    const entry = this.tokens.get(sha256(token));
    return entry !== undefined && entry.scope === scope
      ? entry.sessionId
      : null;
  }

  signedIn(scope: SessionScope, token: string | undefined): boolean {
    return this.sessionFor(scope, token) !== null;
  }

  private newChallenge(
    kind: Challenge["kind"],
    origin: string,
    client: string,
  ): string {
    this.sweep();
    const mine = [...this.challenges].filter(
      ([, entry]) => entry.client === client,
    );
    for (const [key] of mine.slice(
      0,
      Math.max(0, mine.length - MAX_CHALLENGES_PER_CLIENT + 1),
    )) {
      this.challenges.delete(key);
    }
    while (this.challenges.size >= MAX_CHALLENGES) {
      const oldest = this.challenges.keys().next().value;
      if (oldest === undefined) break;
      this.challenges.delete(oldest);
    }
    const challenge = randomBytes(32).toString("base64url");
    this.challenges.set(challenge, {
      kind,
      origin,
      client,
      expiresAt: this.now() + CHALLENGE_TTL_MS,
    });
    return challenge;
  }

  private takeChallenge(
    value: unknown,
    kind: Challenge["kind"],
    origin: string,
  ): string {
    this.sweep();
    const challenge = typeof value === "string" ? value : "";
    const entry = this.challenges.get(challenge);
    this.challenges.delete(challenge);
    if (entry === undefined || entry.kind !== kind || entry.origin !== origin) {
      throw new WebAuthnError("This sign-in expired. Try again.");
    }
    return challenge;
  }

  registerOptions(
    origin: string,
    client: string,
    proof: { code: unknown; session: string | undefined },
  ) {
    const rpId = rpIdForOrigin(origin);
    if (!this.signedIn("headless", proof.session)) {
      this.store.checkEnrollmentCode(proof.code);
    }
    return {
      challenge: this.newChallenge("register", origin, client),
      rpId,
      userId: this.store.userId(),
      exclude: this.store.list().map((passkey) => passkey.id),
    };
  }

  register(
    origin: string,
    body: Record<string, unknown>,
    proof: { code: unknown; session: string | undefined },
  ): StoredPasskey {
    const rpId = rpIdForOrigin(origin);
    const challenge = this.takeChallenge(body.challenge, "register", origin);
    const signedIn = this.signedIn("headless", proof.session);
    if (!signedIn) this.store.checkEnrollmentCode(proof.code);
    const clientDataJSON = decodeBase64Url(
      body.clientDataJSON,
      "clientDataJSON",
    );
    checkClientData(clientDataJSON, {
      type: "webauthn.create",
      challenge,
      origin,
    });
    const authData = parseAuthData(
      decodeBase64Url(body.authenticatorData, "authenticatorData"),
    );
    checkAuthData(authData, rpId, { attested: true });
    const credentialId = decodeBase64Url(body.credentialId, "credentialId");
    if (!authData.credentialId?.equals(credentialId)) {
      throw new WebAuthnError("The credential id does not match");
    }
    const spki = decodeBase64Url(body.publicKey, "publicKey");
    const algorithm = typeof body.algorithm === "number" ? body.algorithm : 0;
    checkPublicKey(spki, algorithm);
    const passkey = this.store.add({
      id: credentialId.toString("base64url"),
      publicKey: spki.toString("base64url"),
      algorithm,
      rpId,
      signCount: authData.signCount,
      name: typeof body.name === "string" ? body.name.slice(0, 80) : "Passkey",
      createdAt: this.now(),
    });
    if (!signedIn) this.store.closeEnrollment();
    this.logger.warn(
      { passkey: passkey.id.slice(0, 12), rpId, viaSession: signedIn },
      "Headless approver: a passkey was enrolled",
    );
    return passkey;
  }

  loginOptions(origin: string, client: string) {
    const rpId = rpIdForOrigin(origin);
    const passkeys = this.store.list().filter((key) => key.rpId === rpId);
    if (passkeys.length === 0) {
      throw new WebAuthnError("No passkey is enrolled for this address");
    }
    return {
      challenge: this.newChallenge("login", origin, client),
      rpId,
      allow: passkeys.map((passkey) => passkey.id),
    };
  }

  /** Verifies an assertion and opens a session: one cookie per path. */
  login(origin: string, body: Record<string, unknown>): SignedInSession {
    const rpId = rpIdForOrigin(origin);
    const challenge = this.takeChallenge(body.challenge, "login", origin);
    const credentialId = decodeBase64Url(
      body.credentialId,
      "credentialId",
    ).toString("base64url");
    const passkey = this.store
      .list()
      .find((key) => key.id === credentialId && key.rpId === rpId);
    if (passkey === undefined) throw new WebAuthnError("Unknown passkey");
    const clientDataJSON = decodeBase64Url(
      body.clientDataJSON,
      "clientDataJSON",
    );
    checkClientData(clientDataJSON, {
      type: "webauthn.get",
      challenge,
      origin,
    });
    const rawAuthData = decodeBase64Url(
      body.authenticatorData,
      "authenticatorData",
    );
    const authData = parseAuthData(rawAuthData);
    checkAuthData(authData, rpId, { attested: false });
    const valid = verifyAssertionSignature({
      spki: Buffer.from(passkey.publicKey, "base64url"),
      algorithm: passkey.algorithm,
      authData: rawAuthData,
      clientDataJSON,
      signature: decodeBase64Url(body.signature, "signature"),
    });
    if (!valid) throw new WebAuthnError("The passkey signature is wrong");
    if (
      (authData.signCount !== 0 || passkey.signCount !== 0) &&
      authData.signCount <= passkey.signCount
    ) {
      throw new WebAuthnError("This passkey may have been copied");
    }
    this.store.updateSignCount(passkey.id, authData.signCount);
    this.sweep();
    const sessionId = randomBytes(16).toString("base64url");
    const approverToken = forkApprovalRegistry().issueSession(SESSION_TTL_MS);
    const cookies = {} as Record<SessionScope, string>;
    const tokenHashes: string[] = [];
    for (const scope of Object.keys(SESSION_COOKIES) as SessionScope[]) {
      const token = randomBytes(32).toString("base64url");
      cookies[scope] = token;
      const hash = sha256(token);
      tokenHashes.push(hash);
      this.tokens.set(hash, { sessionId, scope });
    }
    this.sessions.set(sessionId, {
      expiresAt: this.now() + SESSION_TTL_MS,
      approverToken,
      tokenHashes,
    });
    this.logger.info(
      { passkey: passkey.id.slice(0, 12) },
      "Headless approver: a browser signed in",
    );
    return { cookies, approverToken };
  }

  /** Ends the session the headless cookie belongs to, approver session included. */
  logout(token: string | undefined): void {
    const sessionId = this.sessionFor("headless", token);
    if (sessionId !== null) this.endSession(sessionId);
  }
}

function requestOrigin(context: Context): string {
  const origin = context.req.header("origin");
  if (origin === undefined || origin.length === 0) {
    throw new ApiError(403, "invalid_request", "Sign in from the BB page");
  }
  return origin;
}

function refuse(error: unknown): never {
  if (error instanceof WebAuthnError) {
    throw new ApiError(error.status, "invalid_request", error.message);
  }
  throw error;
}

function isBrowserRequest(context: Context): boolean {
  return (
    context.req.header(CALLER_THREAD_HEADER) === undefined &&
    context.req.header(CLI_HEADER) === undefined &&
    context.req.header("sec-fetch-site") === "same-origin"
  );
}

function sameOriginOnly(context: Context): void {
  if (!isBrowserRequest(context)) {
    throw new ApiError(403, "invalid_request", "Sign in from a browser");
  }
}

function clientKey(context: Context): string {
  const forwarded = context.req.header("x-forwarded-for");
  const last = forwarded?.split(",").at(-1)?.trim();
  return last !== undefined && last.length > 0 ? last : "direct";
}

async function readBody(context: Context): Promise<Record<string, unknown>> {
  const body: unknown = await context.req.json().catch(() => ({}));
  return typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}

/**
 * Removes the headless session cookies and any UI token header from a request
 * that is about to reach plugin code (plugin HTTP and WebSocket routes).
 */
function isHeadlessCookie(part: string): boolean {
  return (
    part.startsWith(SESSION_COOKIE_PREFIX) ||
    part.startsWith(`${APPROVAL_SESSION_COOKIE}=`)
  );
}

/** The Cookie header without the headless session cookies, or null when empty. */
function keptCookies(cookie: string): string | null {
  const kept = cookie
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !isHeadlessCookie(part));
  return kept.length === 0 ? null : kept.join("; ");
}

interface IncomingLike {
  headers?: Record<string, string | string[] | undefined>;
  rawHeaders?: string[];
}

/** Scrubs the Node request a plugin handler could reach through context.env.incoming. */
function stripIncoming(incoming: IncomingLike): void {
  const headers = incoming.headers;
  if (headers !== undefined) {
    delete headers[UI_TOKEN_HEADER];
    const cookie = headers.cookie;
    if (cookie !== undefined) {
      const kept = keptCookies(
        Array.isArray(cookie) ? cookie.join("; ") : cookie,
      );
      if (kept === null) delete headers.cookie;
      else headers.cookie = kept;
    }
  }
  const raw = incoming.rawHeaders;
  if (Array.isArray(raw)) {
    const next: string[] = [];
    for (let index = 0; index + 1 < raw.length; index += 2) {
      const name = raw[index] ?? "";
      const value = raw[index + 1] ?? "";
      const lower = name.toLowerCase();
      if (lower === UI_TOKEN_HEADER) continue;
      if (lower === "cookie") {
        const kept = keptCookies(value);
        if (kept !== null) next.push(name, kept);
        continue;
      }
      next.push(name, value);
    }
    raw.splice(0, raw.length, ...next);
  }
}

/**
 * Removes the headless session cookies and any UI token header from a request
 * that is about to reach plugin code (plugin HTTP and WebSocket routes): the
 * Fetch request and, on a Node server, the raw IncomingMessage behind it.
 */
export function stripHeadlessCredentials(
  headers: Headers,
  incoming?: IncomingLike,
): void {
  if (incoming !== undefined) stripIncoming(incoming);
  headers.delete(UI_TOKEN_HEADER);
  const cookie = headers.get("cookie");
  if (cookie === null) return;
  const kept = keptCookies(cookie);
  if (kept === null) headers.delete("cookie");
  else headers.set("cookie", kept);
}

let active: HeadlessApprover | null = null;

export function headlessApprover(): HeadlessApprover | null {
  return active;
}

/**
 * Turns the headless approver on when `BB_STUDIO_HEADLESS_APPROVER=1` and no
 * desktop app gave this server a UI token. On a server the desktop app
 * started this does nothing, so the desktop's behaviour is unchanged.
 */
export function registerForkHeadless(
  app: Hono,
  deps: {
    config: { dataDir: string };
    logger: Logger;
  },
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  active = null;
  if (env[HEADLESS_APPROVER_ENV] !== "1") return;
  if (!enableHeadlessAppWindow()) {
    deps.logger.warn(
      {},
      "Headless approver is off: the desktop app started this server",
    );
    return;
  }
  const store = new HeadlessPasskeyStore(deps.config.dataDir);
  const approver = new HeadlessApprover(store, deps.logger);
  active = approver;
  const enrollment = store.openEnrollmentIfEmpty();
  deps.logger.warn(
    enrollment === null
      ? { passkeys: store.list().length }
      : { codeFile: enrollment.path, until: new Date(enrollment.expiresAt) },
    enrollment === null
      ? "Headless approver is on"
      : "Headless approver is on; no passkey yet, enrollment code written",
  );
  registerRoutes(app, approver);
}

function setSessionCookies(context: Context, session: SignedInSession): void {
  const secure = new URL(requestOrigin(context)).protocol === "https:";
  const options = {
    httpOnly: true,
    sameSite: "Strict" as const,
    secure,
    maxAge: SESSION_TTL_MS / 1000,
  };
  for (const scope of Object.keys(SESSION_COOKIES) as SessionScope[]) {
    const { name, path } = SESSION_COOKIES[scope];
    setCookie(context, name, session.cookies[scope], { ...options, path });
  }
  setCookie(context, APPROVAL_SESSION_COOKIE, session.approverToken, {
    ...options,
    path: APPROVER_COOKIE_PATH,
  });
}

function clearSessionCookies(context: Context): void {
  for (const { name, path } of Object.values(SESSION_COOKIES)) {
    deleteCookie(context, name, { path });
  }
  deleteCookie(context, APPROVAL_SESSION_COOKIE, {
    path: APPROVER_COOKIE_PATH,
  });
}

function registerRoutes(app: Hono, approver: HeadlessApprover): void {
  // Must run before the plugin and bring-over routes.
  app.use("*", async (context, next) => {
    const path = context.req.path;
    if (PLUGIN_HTTP_PATH.test(path)) {
      try {
        const env = context.env as { incoming?: IncomingLike } | undefined;
        stripHeadlessCredentials(context.req.raw.headers, env?.incoming);
      } catch {
        throw new ApiError(500, "internal_error", "Request headers are locked");
      }
      return next();
    }
    const scope: SessionScope | null = PLUGIN_RPC_PATH.test(path)
      ? "rpc"
      : BRING_OVER_PATH.test(path)
        ? "bring-over"
        : null;
    if (
      scope !== null &&
      isBrowserRequest(context) &&
      approver.signedIn(scope, getCookie(context, SESSION_COOKIES[scope].name))
    ) {
      return runAsHeadlessAppWindow(() => next());
    }
    return next();
  });

  app.get("/fork/headless", (context) => {
    context.header("content-security-policy", HEADLESS_PAGE_CSP);
    return context.html(HEADLESS_PAGE_HTML);
  });
  app.get("/fork/headless/page.js", (context) => {
    context.header("content-type", "text/javascript; charset=utf-8");
    context.header("content-security-policy", HEADLESS_PAGE_CSP);
    return context.body(HEADLESS_PAGE_SCRIPT);
  });

  app.get("/fork/headless/status", (context) =>
    context.json({
      enabled: true,
      passkeys: approver.store.list().map((passkey) => ({
        id: passkey.id.slice(0, 12),
        name: passkey.name,
        createdAt: passkey.createdAt,
      })),
      enrollmentOpen: approver.store.enrollmentOpen(),
      signedIn: approver.signedIn(
        "headless",
        getCookie(context, SESSION_COOKIES.headless.name),
      ),
    }),
  );

  app.post("/fork/headless/register/options", async (context) => {
    sameOriginOnly(context);
    const body = await readBody(context);
    try {
      return context.json(
        approver.registerOptions(requestOrigin(context), clientKey(context), {
          code: body.code,
          session: getCookie(context, SESSION_COOKIES.headless.name),
        }),
      );
    } catch (error) {
      refuse(error);
    }
  });

  app.post("/fork/headless/register", async (context) => {
    sameOriginOnly(context);
    const body = await readBody(context);
    const origin = requestOrigin(context);
    try {
      approver.register(origin, body, {
        code: body.code,
        session: getCookie(context, SESSION_COOKIES.headless.name),
      });
    } catch (error) {
      refuse(error);
    }
    return context.json({ ok: true });
  });

  app.post("/fork/headless/login/options", (context) => {
    sameOriginOnly(context);
    try {
      return context.json(
        approver.loginOptions(requestOrigin(context), clientKey(context)),
      );
    } catch (error) {
      refuse(error);
    }
  });

  app.post("/fork/headless/login", async (context) => {
    sameOriginOnly(context);
    const body = await readBody(context);
    let session: SignedInSession;
    try {
      session = approver.login(requestOrigin(context), body);
    } catch (error) {
      refuse(error);
    }
    setSessionCookies(context, session);
    return context.json({ ok: true });
  });

  app.post("/fork/headless/logout", (context) => {
    sameOriginOnly(context);
    approver.logout(getCookie(context, SESSION_COOKIES.headless.name));
    clearSessionCookies(context);
    return context.json({ ok: true });
  });
}
