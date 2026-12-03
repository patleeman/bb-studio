// BB Studio fork: the headless approver (passkey sign-in on a server no
// desktop app started). A software authenticator stands in for the person's
// device.
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { createAdaptorServer } from "@hono/node-server";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { makeTempDir } from "@bb/test-helpers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  forkApprovalRegistry,
  requestPluginApproval,
  setForkApprovalRegistryForTest,
} from "../../src/services/fork-approvals/index.js";
import {
  HEADLESS_APPROVER_ENV,
  headlessApprover,
  registerForkHeadless,
} from "../../src/services/fork-headless/index.js";
import {
  adoptUiTokenHash,
  resetUiTokenForTests,
  isAppWindowRequest,
  UI_TOKEN_HEADER,
} from "../../src/services/fork-import/bring-over/ui-token.js";
import {
  checkPublicKey,
  EDDSA,
  ES256,
  RS256,
} from "../../src/services/fork-headless/webauthn.js";
import { forkAppWindowCaller } from "../../src/services/plugins/fork-app-window-caller.js";

const ORIGIN = "https://server.example.ts.net";
const RP_ID = "server.example.ts.net";
const ENV = { [HEADLESS_APPROVER_ENV]: "1" };
const silent = { info: () => {}, warn: () => {} };

class SoftAuthenticator {
  readonly id = randomBytes(16);
  private readonly key: KeyObject;
  readonly spki: Buffer;
  private counter = 0;
  constructor() {
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.key = pair.privateKey;
    this.spki = pair.publicKey.export({ type: "spki", format: "der" });
  }

  private authData(flags: number, attested: boolean, rpId = RP_ID): Buffer {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.counter);
    const parts = [
      createHash("sha256").update(rpId).digest(),
      Buffer.from([flags]),
      counter,
    ];
    if (attested) {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(this.id.length);
      parts.push(Buffer.alloc(16), length, this.id, Buffer.from([0xa0]));
    }
    return Buffer.concat(parts);
  }

  create(
    challenge: string,
    options: { origin?: string; flags?: number } = {},
  ): Record<string, unknown> {
    return {
      challenge,
      credentialId: this.id.toString("base64url"),
      clientDataJSON: Buffer.from(
        JSON.stringify({
          type: "webauthn.create",
          challenge,
          origin: options.origin ?? ORIGIN,
        }),
      ).toString("base64url"),
      authenticatorData: this.authData(options.flags ?? 0x45, true).toString(
        "base64url",
      ),
      publicKey: this.spki.toString("base64url"),
      algorithm: -7,
      name: "Test key",
    };
  }

  get(
    challenge: string,
    options: { flags?: number; signer?: KeyObject; counter?: number } = {},
  ): Record<string, unknown> {
    this.counter = options.counter ?? this.counter + 1;
    const clientDataJSON = Buffer.from(
      JSON.stringify({ type: "webauthn.get", challenge, origin: ORIGIN }),
    );
    const authData = this.authData(options.flags ?? 0x05, false);
    const signature = sign(
      "sha256",
      Buffer.concat([
        authData,
        createHash("sha256").update(clientDataJSON).digest(),
      ]),
      options.signer ?? this.key,
    );
    return {
      challenge,
      credentialId: this.id.toString("base64url"),
      clientDataJSON: clientDataJSON.toString("base64url"),
      authenticatorData: authData.toString("base64url"),
      signature: signature.toString("base64url"),
    };
  }
}

function browserHeaders(cookie?: string): Record<string, string> {
  return {
    "content-type": "application/json",
    origin: ORIGIN,
    "sec-fetch-site": "same-origin",
    ...(cookie === undefined ? {} : { cookie }),
  };
}

function cookiesOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

function cookieValue(cookies: string, name: string): string | null {
  for (const part of cookies.split("; ")) {
    const [key, ...rest] = part.split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

function incomingView(env: unknown) {
  const incoming = (env as { incoming?: IncomingMessage } | undefined)
    ?.incoming;
  if (incoming === undefined) return null;
  const raw = incoming.rawHeaders;
  const pairs: [string, string][] = [];
  for (let index = 0; index + 1 < raw.length; index += 2) {
    pairs.push([raw[index]!.toLowerCase(), raw[index + 1]!]);
  }
  return {
    cookie: incoming.headers.cookie ?? null,
    token: incoming.headers[UI_TOKEN_HEADER] ?? null,
    rawCookie: pairs.filter(([name]) => name === "cookie").map(([, v]) => v),
    rawToken: pairs.filter(([name]) => name === UI_TOKEN_HEADER).length,
  };
}

async function setup(env: Record<string, string> = ENV) {
  const dataDir = await makeTempDir();
  const app = new Hono();
  app.onError((error) =>
    error instanceof HTTPException
      ? error.getResponse()
      : new Response(String(error), { status: 500 }),
  );
  registerForkHeadless(app, { config: { dataDir }, logger: silent }, env);
  const appWindow = (context: {
    req: { header(name: string): string | undefined };
  }) =>
    "studioAppWindow" in
    forkAppWindowCaller({ kind: "client" }, (name) => context.req.header(name));
  app.post("/plugins/studio/rpc/:method", (context) =>
    context.json({ appWindow: appWindow(context) }),
  );
  app.get("/fork/bring-over/gate", (context) =>
    context.json({
      matches: isAppWindowRequest(context.req.header(UI_TOKEN_HEADER)),
    }),
  );
  app.all("/plugins/studio/http/*", (context) =>
    context.json({
      incoming: incomingView(context.env),
      cookie: context.req.header("cookie") ?? null,
      token: context.req.header(UI_TOKEN_HEADER) ?? null,
      appWindow: appWindow(context),
      gate: isAppWindowRequest(context.req.header(UI_TOKEN_HEADER)),
    }),
  );
  const post = (path: string, body: unknown, headers = browserHeaders()) =>
    app.request(`/fork/headless${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  const code = () =>
    readFileSync(join(dataDir, "fork-headless", "enroll-code"), "utf8").trim();
  return { app, dataDir, post, code };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function enroll(
  { post, code }: Setup,
  authenticator: SoftAuthenticator,
): Promise<void> {
  const enrollmentCode = code();
  const options = (await (
    await post("/register/options", { code: enrollmentCode })
  ).json()) as { challenge: string };
  const response = await post("/register", {
    ...authenticator.create(options.challenge),
    code: enrollmentCode,
  });
  expect(response.status).toBe(200);
}

async function signIn(
  { post }: Setup,
  authenticator: SoftAuthenticator,
): Promise<string> {
  const options = (await (await post("/login/options", {})).json()) as {
    challenge: string;
  };
  const response = await post("/login", authenticator.get(options.challenge));
  expect(response.status).toBe(200);
  return cookiesOf(response);
}

beforeEach(() => {
  resetUiTokenForTests();
  setForkApprovalRegistryForTest(null);
});

afterEach(() => {
  resetUiTokenForTests();
  setForkApprovalRegistryForTest(null);
});

describe("headless approver switch", () => {
  it("stays off without the environment switch", async () => {
    const { app } = await setup({});
    expect(headlessApprover()).toBeNull();
    expect((await app.request("/fork/headless/status")).status).toBe(404);
  });

  it("stays off when the desktop app gave the server a UI token", async () => {
    adoptUiTokenHash({
      BB_STUDIO_UI_TOKEN_SHA256: createHash("sha256")
        .update("desktop")
        .digest("hex"),
    });
    const { app } = await setup();
    expect(headlessApprover()).toBeNull();
    expect((await app.request("/fork/headless/status")).status).toBe(404);
    const probe = await app.request("/fork/bring-over/gate", {
      headers: { [UI_TOKEN_HEADER]: "desktop" },
    });
    expect(await probe.json()).toMatchObject({ matches: true });
  });
});

describe("headless approver enrollment", () => {
  it("writes a private one-time code and closes enrollment after the first passkey", async () => {
    const context = await setup();
    const dir = join(context.dataDir, "fork-headless");
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "enroll-code")).mode & 0o777).toBe(0o600);

    expect(
      (await context.post("/register/options", { code: "WRONG-CODE-0000" }))
        .status,
    ).toBe(403);

    await enroll(context, new SoftAuthenticator());
    expect(existsSync(join(dir, "enroll-code"))).toBe(false);
    expect(statSync(join(dir, "passkeys.json")).mode & 0o777).toBe(0o600);
    const stored = readFileSync(join(dir, "passkeys.json"), "utf8");
    expect(stored).not.toMatch(/PRIVATE/u);

    const status = (await (
      await context.app.request("/fork/headless/status")
    ).json()) as { enrollmentOpen: boolean; passkeys: unknown[] };
    expect(status).toMatchObject({ enrollmentOpen: false });
    expect(status.passkeys).toHaveLength(1);
    // A second passkey without a signed-in session is refused.
    expect((await context.post("/register/options", { code: "" })).status).toBe(
      403,
    );
  });

  it("closes enrollment after five wrong codes", async () => {
    const context = await setup();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await context.post("/register/options", { code: "AAAA-AAAA-AAAA" });
    }
    expect(
      existsSync(join(context.dataDir, "fork-headless", "enroll-code")),
    ).toBe(false);
    const status = (await (
      await context.app.request("/fork/headless/status")
    ).json()) as { enrollmentOpen: boolean };
    expect(status.enrollmentOpen).toBe(false);
  });

  it("refuses a registration without user verification or from another origin", async () => {
    const context = await setup();
    const authenticator = new SoftAuthenticator();
    const enrollmentCode = context.code();
    const options = async () =>
      (
        (await (
          await context.post("/register/options", { code: enrollmentCode })
        ).json()) as { challenge: string }
      ).challenge;
    const noUv = await context.post("/register", {
      ...authenticator.create(await options(), { flags: 0x41 }),
      code: enrollmentCode,
    });
    expect(noUv.status).toBe(403);
    const otherOrigin = await context.post("/register", {
      ...authenticator.create(await options(), {
        origin: "https://evil.example",
      }),
      code: enrollmentCode,
    });
    expect(otherOrigin.status).toBe(403);
    expect(headlessApprover()?.store.list()).toHaveLength(0);
  });

  it("refuses an http origin and requests that are not same-origin browser requests", async () => {
    const context = await setup();
    const code = context.code();
    expect(
      (
        await context.post(
          "/register/options",
          { code },
          { ...browserHeaders(), origin: "http://server.example.ts.net" },
        )
      ).status,
    ).toBe(403);
    for (const extra of <Record<string, string>[]>[
      { "sec-fetch-site": "cross-site" },
      { "x-bb-caller-thread": "thr_agent" },
      { "x-bb-cli": "1" },
    ]) {
      expect(
        (
          await context.post(
            "/register/options",
            { code },
            { ...browserHeaders(), ...extra },
          )
        ).status,
      ).toBe(403);
    }
  });
});

describe("headless approver sign-in", () => {
  it("marks only a signed-in browser's plugin RPC and bring-over requests as the app window", async () => {
    const context = await setup();
    const authenticator = new SoftAuthenticator();
    await enroll(context, authenticator);
    const probe = async (headers: Record<string, string>) => {
      const rpc = (await (
        await context.app.request("/plugins/studio/rpc/whoami", {
          method: "POST",
          headers,
          body: "null",
        })
      ).json()) as { appWindow: boolean };
      const gate = (await (
        await context.app.request("/fork/bring-over/gate", { headers })
      ).json()) as { matches: boolean };
      return { rpc: rpc.appWindow, bringOver: gate.matches };
    };
    const none = { rpc: false, bringOver: false };

    expect(await probe(browserHeaders())).toEqual(none);
    const cookies = await signIn(context, authenticator);
    for (const name of [
      "bb_headless",
      "bb_headless_rpc",
      "bb_headless_bring_over",
      "bb_approver",
    ]) {
      expect(cookieValue(cookies, name)).not.toBeNull();
    }
    const loginOptions = (await (
      await context.post("/login/options", {})
    ).json()) as { challenge: string };
    const second = await context.post(
      "/login",
      authenticator.get(loginOptions.challenge),
    );
    const paths = Object.fromEntries(
      second.headers
        .getSetCookie()
        .map((line) => [line.split("=")[0], /Path=([^;]+)/u.exec(line)?.[1]]),
    );
    expect(paths).toMatchObject({
      bb_headless: "/api/v1/fork/headless",
      bb_headless_rpc: "/api/v1/plugins",
      bb_headless_bring_over: "/api/v1/fork/bring-over",
      bb_approver: "/api/v1/fork/approvals",
    });

    expect(await probe(browserHeaders(cookies))).toEqual({
      rpc: true,
      bringOver: true,
    });
    // An agent or the CLI holding the cookies still gets nothing.
    for (const extra of <Record<string, string>[]>[
      { "x-bb-caller-thread": "thr_agent" },
      { "x-bb-cli": "1" },
      { "sec-fetch-site": "same-site" },
    ]) {
      expect(await probe({ ...browserHeaders(cookies), ...extra })).toEqual(
        none,
      );
    }
    // Each cookie works only for its own path's scope.
    const rpcValue = cookieValue(cookies, "bb_headless_rpc")!;
    expect(
      await probe(
        browserHeaders(
          `bb_headless=${rpcValue}; bb_headless_bring_over=${rpcValue}`,
        ),
      ),
    ).toEqual({ rpc: false, bringOver: false });
    const register = await context.post(
      "/register/options",
      {},
      browserHeaders(`bb_headless=${rpcValue}`),
    );
    expect(register.status).toBe(403);
    expect(await probe(browserHeaders("bb_headless_rpc=forged"))).toEqual(none);
  });

  it("never hands the session cookies or a UI token to plugin HTTP and WebSocket routes", async () => {
    const context = await setup();
    const authenticator = new SoftAuthenticator();
    await enroll(context, authenticator);
    const cookies = await signIn(context, authenticator);
    for (const method of ["GET", "POST"]) {
      const response = await context.app.request("/plugins/studio/http/echo", {
        method,
        headers: {
          ...browserHeaders(`${cookies}; theme=dark`),
          [UI_TOKEN_HEADER]: "anything",
        },
        ...(method === "POST" ? { body: "{}" } : {}),
      });
      expect(await response.json()).toEqual({
        incoming: null,
        cookie: "theme=dark",
        token: null,
        appWindow: false,
        gate: false,
      });
    }
    const upgrade = await context.app.request("/plugins/studio/http/socket", {
      headers: {
        ...browserHeaders(cookies),
        upgrade: "websocket",
        connection: "Upgrade",
      },
    });
    expect(await upgrade.json()).toMatchObject({ cookie: null, token: null });
  });

  it("strips them on a real node server too", async () => {
    const context = await setup();
    const authenticator = new SoftAuthenticator();
    await enroll(context, authenticator);
    const cookies = await signIn(context, authenticator);
    const server = createAdaptorServer({ fetch: context.app.fetch });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(
        `http://127.0.0.1:${port}/plugins/studio/http/echo`,
        {
          headers: {
            ...browserHeaders(`${cookies}; theme=dark`),
            [UI_TOKEN_HEADER]: "anything",
          },
        },
      );
      expect(await response.json()).toEqual({
        incoming: {
          cookie: "theme=dark",
          token: null,
          rawCookie: ["theme=dark"],
          rawToken: 0,
        },
        cookie: "theme=dark",
        token: null,
        appWindow: false,
        gate: false,
      });
      const bare = await fetch(
        `http://127.0.0.1:${port}/plugins/studio/http/echo`,
        { headers: browserHeaders(cookies) },
      );
      expect(((await bare.json()) as { incoming: unknown }).incoming).toEqual({
        cookie: null,
        token: null,
        rawCookie: [],
        rawToken: 0,
      });
      const rpc = await fetch(
        `http://127.0.0.1:${port}/plugins/studio/rpc/whoami`,
        { method: "POST", headers: browserHeaders(cookies), body: "null" },
      );
      expect(await rpc.json()).toEqual({ appWindow: true });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("logout ends the approver session on the server", async () => {
    const context = await setup();
    const authenticator = new SoftAuthenticator();
    await enroll(context, authenticator);
    const cookies = await signIn(context, authenticator);
    const approver = cookieValue(cookies, "bb_approver");
    expect(forkApprovalRegistry().isApprover(approver)).toBe(true);

    // The browser sends only the cookie whose path matches logout.
    const headlessOnly = `bb_headless=${cookieValue(cookies, "bb_headless")}`;
    expect(
      (
        await context.post(
          "/logout",
          {},
          {
            ...browserHeaders(headlessOnly),
            "sec-fetch-site": "cross-site",
          },
        )
      ).status,
    ).toBe(403);
    expect(forkApprovalRegistry().isApprover(approver)).toBe(true);

    const out = await context.post("/logout", {}, browserHeaders(headlessOnly));
    expect(out.status).toBe(200);
    expect(forkApprovalRegistry().isApprover(approver)).toBe(false);
    const rpc = (await (
      await context.app.request("/plugins/studio/rpc/whoami", {
        method: "POST",
        headers: browserHeaders(cookies),
        body: "null",
      })
    ).json()) as { appWindow: boolean };
    expect(rpc.appWindow).toBe(false);
  });

  it("lets the signed-in browser answer a plugin approval", async () => {
    const context = await setup();
    const authenticator = new SoftAuthenticator();
    await enroll(context, authenticator);
    const cookies = await signIn(context, authenticator);
    const approverCookie = cookieValue(cookies, "bb_approver");
    expect(forkApprovalRegistry().isApprover(approverCookie)).toBe(true);

    const decision = requestPluginApproval("studio", {
      title: "Allow network",
      message: "A mini app asks for example.com",
      items: [{ id: "example.com", label: "example.com" }],
    });
    const [pending] = forkApprovalRegistry().pending();
    forkApprovalRegistry().resolve(
      pending!.id,
      { approved: true, picked: ["example.com"] },
      { channel: "session", token: approverCookie },
    );
    await expect(decision).resolves.toEqual({
      approved: true,
      picked: ["example.com"],
    });
  });

  it("refuses a wrong signature, a reused challenge and a missing verification", async () => {
    const context = await setup();
    const authenticator = new SoftAuthenticator();
    await enroll(context, authenticator);
    const challenge = async () =>
      (
        (await (await context.post("/login/options", {})).json()) as {
          challenge: string;
        }
      ).challenge;

    const otherKey = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const forged = await context.post(
      "/login",
      authenticator.get(await challenge(), { signer: otherKey.privateKey }),
    );
    expect(forged.status).toBe(403);
    expect(forged.headers.getSetCookie()).toEqual([]);

    const noUv = await context.post(
      "/login",
      authenticator.get(await challenge(), { flags: 0x01 }),
    );
    expect(noUv.status).toBe(403);

    const once = await challenge();
    expect((await context.post("/login", authenticator.get(once))).status).toBe(
      200,
    );
    expect((await context.post("/login", authenticator.get(once))).status).toBe(
      403,
    );
  });

  it("rejects a sign counter that does not grow once either side is nonzero", async () => {
    const context = await setup();
    const authenticator = new SoftAuthenticator();
    await enroll(context, authenticator);
    const challenge = async () =>
      (
        (await (await context.post("/login/options", {})).json()) as {
          challenge: string;
        }
      ).challenge;
    expect(
      (
        await context.post(
          "/login",
          authenticator.get(await challenge(), { counter: 5 }),
        )
      ).status,
    ).toBe(200);
    for (const counter of [0, 5, 4]) {
      expect(
        (
          await context.post(
            "/login",
            authenticator.get(await challenge(), { counter }),
          )
        ).status,
      ).toBe(403);
    }
    expect(
      (
        await context.post(
          "/login",
          authenticator.get(await challenge(), { counter: 6 }),
        )
      ).status,
    ).toBe(200);
  });

  it("answers malformed sign-in data with 400", async () => {
    const context = await setup();
    const authenticator = new SoftAuthenticator();
    await enroll(context, authenticator);
    const options = (await (
      await context.post("/login/options", {})
    ).json()) as {
      challenge: string;
    };
    const response = await context.post("/login", {
      ...authenticator.get(options.challenge),
      clientDataJSON: Buffer.from("null").toString("base64url"),
    });
    expect(response.status).toBe(400);
    const again = (await (await context.post("/login/options", {})).json()) as {
      challenge: string;
    };
    const empty = await context.post("/login", {
      ...authenticator.get(again.challenge),
      credentialId: "",
    });
    expect(empty.status).toBe(400);
  });

  it("keeps sign-in working while another client floods the challenge store", async () => {
    const context = await setup();
    const authenticator = new SoftAuthenticator();
    await enroll(context, authenticator);
    const mine = (await (
      await context.post(
        "/login/options",
        {},
        {
          ...browserHeaders(),
          "x-forwarded-for": "100.64.0.2",
        },
      )
    ).json()) as { challenge: string };
    for (let index = 0; index < 50; index += 1) {
      const flood = await context.post(
        "/login/options",
        {},
        {
          ...browserHeaders(),
          "x-forwarded-for": "100.64.0.9",
        },
      );
      expect(flood.status).toBe(200);
    }
    const response = await context.post(
      "/login",
      authenticator.get(mine.challenge),
    );
    expect(response.status).toBe(200);
  });

  it("adds a second passkey from a signed-in browser without a code", async () => {
    const context = await setup();
    const first = new SoftAuthenticator();
    await enroll(context, first);
    const cookies = await signIn(context, first);
    const second = new SoftAuthenticator();
    const options = (await (
      await context.post("/register/options", {}, browserHeaders(cookies))
    ).json()) as { challenge: string };
    const response = await context.post(
      "/register",
      second.create(options.challenge),
      browserHeaders(cookies),
    );
    expect(response.status).toBe(200);
    expect(headlessApprover()?.store.list()).toHaveLength(2);
  });
});

describe("passkey public keys", () => {
  const spki = (key: KeyObject) =>
    key.export({ type: "spki", format: "der" }) as Buffer;
  it("accepts P-256, Ed25519 and RSA 2048", () => {
    expect(() =>
      checkPublicKey(
        spki(generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey),
        ES256,
      ),
    ).not.toThrow();
    expect(() =>
      checkPublicKey(spki(generateKeyPairSync("ed25519").publicKey), EDDSA),
    ).not.toThrow();
    expect(() =>
      checkPublicKey(
        spki(generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey),
        RS256,
      ),
    ).not.toThrow();
  });

  it("refuses another curve, a short RSA key and a mismatched algorithm", () => {
    expect(() =>
      checkPublicKey(
        spki(generateKeyPairSync("ec", { namedCurve: "P-384" }).publicKey),
        ES256,
      ),
    ).toThrow(/does not match/u);
    expect(() =>
      checkPublicKey(
        spki(generateKeyPairSync("rsa", { modulusLength: 1024 }).publicKey),
        RS256,
      ),
    ).toThrow(/does not match/u);
    expect(() =>
      checkPublicKey(spki(generateKeyPairSync("ed25519").publicKey), ES256),
    ).toThrow(/does not match/u);
  });
});
