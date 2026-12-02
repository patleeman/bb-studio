// BB Studio fork: approvals and app-window-only actions on a headless server.
//
// On the Mac the desktop app proves a person is there: its native dialog
// signs approvals and only its window can read the per-launch UI token. A
// headless Linux server has neither. Here a passkey is the proof: a browser
// signs in with a passkey (user presence and verification on the person's
// own device), and that browser then
//   - gets an approver session (it can answer plugin approvals), and
//   - has this process's UI token added to its requests by the server, so
//     Tool Gateway changes, context settings, bring-over and the rest work
//     without the token ever reaching the page or the disk.
// STUDIO_FORK.md, seam `headless-approver`, has the threat model.
import { createHash, randomBytes } from "node:crypto";
import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { ApiError } from "../../errors.js";
import { APPROVAL_SESSION_COOKIE } from "../fork-approvals/registry.js";
import { forkApprovalRegistry } from "../fork-approvals/index.js";
import {
  adoptGeneratedUiToken,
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
export const HEADLESS_SESSION_COOKIE = "bb_headless";
const COOKIE_PATH = "/api/v1";
const APPROVER_COOKIE_PATH = "/api/v1/fork/approvals";
const SESSION_TTL_MS = 12 * 60 * 60_000;
const CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_CHALLENGES = 20;
const CALLER_THREAD_HEADER = "x-bb-caller-thread";
const CLI_HEADER = "x-bb-cli";

interface Logger {
  info(object: object, message: string): void;
  warn(object: object, message: string): void;
}

interface Challenge {
  kind: "register" | "login";
  origin: string;
  expiresAt: number;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export class HeadlessApprover {
  private readonly challenges = new Map<string, Challenge>();
  private readonly sessions = new Map<string, number>();

  constructor(
    readonly store: HeadlessPasskeyStore,
    private readonly uiToken: string,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  private sweep(): void {
    const now = this.now();
    for (const [key, challenge] of this.challenges) {
      if (challenge.expiresAt <= now) this.challenges.delete(key);
    }
    for (const [key, expiresAt] of this.sessions) {
      if (expiresAt <= now) this.sessions.delete(key);
    }
  }

  signedIn(token: string | undefined): boolean {
    if (token === undefined || token.length === 0) return false;
    this.sweep();
    return this.sessions.has(sha256(token));
  }

  /** The UI token for a request, or null when the request does not qualify. */
  uiTokenFor(request: {
    cookie: string | undefined;
    header: (name: string) => string | undefined;
  }): string | null {
    if (request.header(CALLER_THREAD_HEADER) !== undefined) return null;
    if (request.header(CLI_HEADER) !== undefined) return null;
    if (request.header("sec-fetch-site") !== "same-origin") return null;
    return this.signedIn(request.cookie) ? this.uiToken : null;
  }

  private newChallenge(kind: Challenge["kind"], origin: string): string {
    this.sweep();
    if (this.challenges.size >= MAX_CHALLENGES) {
      throw new ApiError(429, "invalid_request", "Too many sign-in attempts");
    }
    const challenge = randomBytes(32).toString("base64url");
    this.challenges.set(challenge, {
      kind,
      origin,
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
    proof: { code: unknown; session: string | undefined },
  ) {
    const rpId = rpIdForOrigin(origin);
    if (!this.signedIn(proof.session)) {
      this.store.checkEnrollmentCode(proof.code);
    }
    return {
      challenge: this.newChallenge("register", origin),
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
    const signedIn = this.signedIn(proof.session);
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

  loginOptions(origin: string) {
    const rpId = rpIdForOrigin(origin);
    const passkeys = this.store.list().filter((key) => key.rpId === rpId);
    if (passkeys.length === 0) {
      throw new WebAuthnError("No passkey is enrolled for this address");
    }
    return {
      challenge: this.newChallenge("login", origin),
      rpId,
      allow: passkeys.map((passkey) => passkey.id),
    };
  }

  /** Verifies an assertion and returns a new session token. */
  login(origin: string, body: Record<string, unknown>): string {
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
      authData.signCount !== 0 &&
      passkey.signCount !== 0 &&
      authData.signCount <= passkey.signCount
    ) {
      throw new WebAuthnError("This passkey may have been copied");
    }
    this.store.updateSignCount(passkey.id, authData.signCount);
    const token = randomBytes(32).toString("base64url");
    this.sessions.set(sha256(token), this.now() + SESSION_TTL_MS);
    this.logger.info(
      { passkey: passkey.id.slice(0, 12) },
      "Headless approver: a browser signed in",
    );
    return token;
  }

  logout(token: string | undefined): void {
    if (token !== undefined) this.sessions.delete(sha256(token));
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
    throw new ApiError(403, "invalid_request", error.message);
  }
  throw error;
}

function sameOriginOnly(context: Context): void {
  if (
    context.req.header(CALLER_THREAD_HEADER) !== undefined ||
    context.req.header(CLI_HEADER) !== undefined ||
    context.req.header("sec-fetch-site") !== "same-origin"
  ) {
    throw new ApiError(403, "invalid_request", "Sign in from a browser");
  }
}

async function readBody(context: Context): Promise<Record<string, unknown>> {
  const body: unknown = await context.req.json().catch(() => ({}));
  return typeof body === "object" && body !== null
    ? (body as Record<string, unknown>)
    : {};
}

let active: HeadlessApprover | null = null;

export function headlessApprover(): HeadlessApprover | null {
  return active;
}

export function setHeadlessApproverForTests(
  next: HeadlessApprover | null,
): void {
  active = next;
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
  const uiToken = adoptGeneratedUiToken();
  if (uiToken === null) {
    deps.logger.warn(
      {},
      "Headless approver is off: the desktop app started this server",
    );
    return;
  }
  const store = new HeadlessPasskeyStore(deps.config.dataDir);
  const approver = new HeadlessApprover(store, uiToken, deps.logger);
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

function setSessionCookies(context: Context, session: string): void {
  const secure = new URL(requestOrigin(context)).protocol === "https:";
  setCookie(context, HEADLESS_SESSION_COOKIE, session, {
    httpOnly: true,
    sameSite: "Strict",
    secure,
    path: COOKIE_PATH,
    maxAge: SESSION_TTL_MS / 1000,
  });
  setCookie(
    context,
    APPROVAL_SESSION_COOKIE,
    forkApprovalRegistry().issueSession(SESSION_TTL_MS),
    {
      httpOnly: true,
      sameSite: "Strict",
      secure,
      path: APPROVER_COOKIE_PATH,
      maxAge: SESSION_TTL_MS / 1000,
    },
  );
}

function registerRoutes(app: Hono, approver: HeadlessApprover): void {
  // Must run before every route that reads the UI token header.
  app.use("*", async (context, next) => {
    const token = approver.uiTokenFor({
      cookie: getCookie(context, HEADLESS_SESSION_COOKIE),
      header: (name) => context.req.header(name),
    });
    if (token !== null) {
      context.req.raw.headers.set(UI_TOKEN_HEADER, token);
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
      signedIn: approver.signedIn(getCookie(context, HEADLESS_SESSION_COOKIE)),
    }),
  );

  app.post("/fork/headless/register/options", async (context) => {
    sameOriginOnly(context);
    const body = await readBody(context);
    try {
      return context.json(
        approver.registerOptions(requestOrigin(context), {
          code: body.code,
          session: getCookie(context, HEADLESS_SESSION_COOKIE),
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
        session: getCookie(context, HEADLESS_SESSION_COOKIE),
      });
    } catch (error) {
      refuse(error);
    }
    return context.json({ ok: true });
  });

  app.post("/fork/headless/login/options", (context) => {
    sameOriginOnly(context);
    try {
      return context.json(approver.loginOptions(requestOrigin(context)));
    } catch (error) {
      refuse(error);
    }
  });

  app.post("/fork/headless/login", async (context) => {
    sameOriginOnly(context);
    const body = await readBody(context);
    let session: string;
    try {
      session = approver.login(requestOrigin(context), body);
    } catch (error) {
      refuse(error);
    }
    setSessionCookies(context, session);
    return context.json({ ok: true });
  });

  app.post("/fork/headless/logout", (context) => {
    approver.logout(getCookie(context, HEADLESS_SESSION_COOKIE));
    forkApprovalRegistry().endSession(
      getCookie(context, APPROVAL_SESSION_COOKIE) ?? null,
    );
    deleteCookie(context, HEADLESS_SESSION_COOKIE, { path: COOKIE_PATH });
    deleteCookie(context, APPROVAL_SESSION_COOKIE, {
      path: APPROVER_COOKIE_PATH,
    });
    return context.json({ ok: true });
  });
}
