// BB Studio fork: the small part of WebAuthn the headless approver needs.
// Registration takes the public key the browser reports
// (AuthenticatorAttestationResponse.getPublicKey(), SPKI DER) with
// attestation "none"; what makes a registration trusted is the enrollment
// code or signed-in session that came with it, not the authenticator.
// Sign-in checks a signed assertion against that stored key.
import {
  createHash,
  createPublicKey,
  type KeyObject,
  verify,
} from "node:crypto";

export const ES256 = -7;
export const EDDSA = -8;
export const RS256 = -257;
export const SUPPORTED_ALGORITHMS: readonly number[] = [ES256, EDDSA, RS256];

const MIN_RSA_BITS = 2048;
const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_ATTESTED_DATA = 0x40;

export class WebAuthnError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 = 403,
  ) {
    super(message);
  }
}

export interface ClientDataCheck {
  type: "webauthn.create" | "webauthn.get";
  challenge: string;
  origin: string;
}

export interface ParsedAuthData {
  rpIdHash: Buffer;
  flags: number;
  signCount: number;
  credentialId: Buffer | null;
}

function fail(message: string): never {
  throw new WebAuthnError(message);
}

function malformed(message: string): never {
  throw new WebAuthnError(message, 400);
}

export function decodeBase64Url(value: unknown, what: string): Buffer {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]*$/u.test(value)) {
    malformed(`${what} is not base64url`);
  }
  const decoded = Buffer.from(value, "base64url");
  if (decoded.length === 0) malformed(`${what} is empty`);
  return decoded;
}

export function rpIdForOrigin(origin: string): string {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    fail("The request has no valid origin");
  }
  const localhost =
    url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && localhost)) {
    fail("Passkeys need an https address");
  }
  return url.hostname;
}

export function checkClientData(
  clientDataJSON: Buffer,
  expected: ClientDataCheck,
): void {
  let data: unknown;
  try {
    data = JSON.parse(clientDataJSON.toString("utf8"));
  } catch {
    malformed("clientDataJSON is not JSON");
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    malformed("clientDataJSON is not an object");
  }
  const client = data as Record<string, unknown>;
  if (client.type !== expected.type) fail("Wrong WebAuthn ceremony");
  if (client.challenge !== expected.challenge) fail("Wrong challenge");
  if (client.origin !== expected.origin) fail("Wrong origin");
  if (client.crossOrigin === true) fail("Cross-origin ceremony refused");
}

export function parseAuthData(authData: Buffer): ParsedAuthData {
  if (authData.length < 37) malformed("authenticatorData is too short");
  const flags = authData[32] ?? 0;
  let credentialId: Buffer | null = null;
  if ((flags & FLAG_ATTESTED_DATA) !== 0) {
    if (authData.length < 55)
      malformed("attested credential data is too short");
    const length = authData.readUInt16BE(53);
    if (authData.length < 55 + length) malformed("credential id is truncated");
    credentialId = authData.subarray(55, 55 + length);
  }
  return {
    rpIdHash: authData.subarray(0, 32),
    flags,
    signCount: authData.readUInt32BE(33),
    credentialId,
  };
}

export function checkAuthData(
  parsed: ParsedAuthData,
  rpId: string,
  options: { attested: boolean },
): void {
  const expectedHash = createHash("sha256").update(rpId).digest();
  if (!parsed.rpIdHash.equals(expectedHash)) fail("Wrong relying party");
  if ((parsed.flags & FLAG_USER_PRESENT) === 0) fail("User not present");
  if ((parsed.flags & FLAG_USER_VERIFIED) === 0) fail("User not verified");
  if (options.attested && parsed.credentialId === null) {
    fail("No credential in the registration");
  }
}

export function checkPublicKey(spki: Buffer, algorithm: number): void {
  if (!SUPPORTED_ALGORITHMS.includes(algorithm)) fail("Unsupported algorithm");
  let key: KeyObject;
  try {
    key = createPublicKey({ key: spki, format: "der", type: "spki" });
  } catch {
    fail("The public key cannot be read");
  }
  const details = key.asymmetricKeyDetails ?? {};
  const fits =
    algorithm === ES256
      ? key.asymmetricKeyType === "ec" && details.namedCurve === "prime256v1"
      : algorithm === EDDSA
        ? key.asymmetricKeyType === "ed25519"
        : key.asymmetricKeyType === "rsa" &&
          (details.modulusLength ?? 0) >= MIN_RSA_BITS;
  if (!fits) fail("The public key does not match its algorithm");
}

export function verifyAssertionSignature(args: {
  spki: Buffer;
  algorithm: number;
  authData: Buffer;
  clientDataJSON: Buffer;
  signature: Buffer;
}): boolean {
  const key = createPublicKey({ key: args.spki, format: "der", type: "spki" });
  const signed = Buffer.concat([
    args.authData,
    createHash("sha256").update(args.clientDataJSON).digest(),
  ]);
  try {
    if (args.algorithm === EDDSA) {
      return verify(null, signed, key, args.signature);
    }
    if (args.algorithm === ES256) {
      return verify(
        "sha256",
        signed,
        { key, dsaEncoding: "der" },
        args.signature,
      );
    }
    if (args.algorithm === RS256) {
      return verify("sha256", signed, key, args.signature);
    }
  } catch {
    return false;
  }
  return false;
}
