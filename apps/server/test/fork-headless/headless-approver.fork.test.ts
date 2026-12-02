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
  UI_TOKEN_HEADER,
  uiTokenMatches,
} from "../../src/services/fork-import/bring-over/ui-token.js";
import { forkAppWindowCaller } from "../../src/services/plugins/fork-app-window-caller.js";

const ORIGIN = "https://red5.example.ts.net";
const RP_ID = "red5.example.ts.net";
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
    options: { flags?: number; signer?: KeyObject } = {},
  ): Record<string, unknown> {
    this.counter += 1;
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

async function setup(env: Record<string, string> = ENV) {
  const dataDir = await makeTempDir();
  const app = new Hono();
  app.onError((error) =>
    error instanceof HTTPException
      ? error.getResponse()
      : new Response(String(error), { status: 500 }),
  );
  registerForkHeadless(app, { config: { dataDir }, logger: silent }, env);
  app.get("/probe", (context) =>
    context.json({
      matches: uiTokenMatches(context.req.header(UI_TOKEN_HEADER)),
      appWindow:
        "studioAppWindow" in
        forkAppWindowCaller({ kind: "client" }, (name) =>
          context.req.header(name),
        ),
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
    const probe = await app.request("/probe", {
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
          { ...browserHeaders(), origin: "http://red5.example.ts.net" },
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
  it("adds the UI token only to a signed-in browser's same-origin requests", async () => {
    const context = await setup();
    const authenticator = new SoftAuthenticator();
    await enroll(context, authenticator);
    const probe = async (headers: Record<string, string>) =>
      (await (await context.app.request("/probe", { headers })).json()) as {
        matches: boolean;
        appWindow: boolean;
      };

    expect(await probe(browserHeaders())).toEqual({
      matches: false,
      appWindow: false,
    });
    const cookies = await signIn(context, authenticator);
    expect(cookieValue(cookies, "bb_headless")).not.toBeNull();

    expect(await probe(browserHeaders(cookies))).toEqual({
      matches: true,
      appWindow: true,
    });
    // An agent or the CLI holding the cookie still gets nothing.
    for (const extra of <Record<string, string>[]>[
      { "x-bb-caller-thread": "thr_agent" },
      { "x-bb-cli": "1" },
      { "sec-fetch-site": "same-site" },
    ]) {
      expect(await probe({ ...browserHeaders(cookies), ...extra })).toEqual({
        matches: false,
        appWindow: false,
      });
    }
    expect(
      await probe({
        cookie: "bb_headless=forged",
        "sec-fetch-site": "same-origin",
      }),
    ).toEqual({ matches: false, appWindow: false });

    const out = await context.post("/logout", {}, browserHeaders(cookies));
    expect(out.status).toBe(200);
    expect(await probe(browserHeaders(cookies))).toEqual({
      matches: false,
      appWindow: false,
    });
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
