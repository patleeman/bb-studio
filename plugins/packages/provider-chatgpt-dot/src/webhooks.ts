import { createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;
export const MAX_WEBHOOK_RESPONSE_BYTES = 16 * 1024;
export const WEBHOOK_DELIVERY_TIMEOUT_MS = 10_000;

export interface SignedWebhookPayload {
  body: Buffer;
  headers: Record<string, string>;
}

export interface WebhookPostResponse {
  status: number;
  ok: boolean;
  bodyText: string;
  headers: Record<string, string>;
}

export type WebhookPostFn = (
  url: string,
  body: Buffer,
  headers: Record<string, string>,
) => Promise<WebhookPostResponse>;

/**
 * Decode a Standard Webhooks signing secret (`whsec_<base64>` with 24–64 bytes).
 */
export function decodeSigningSecret(secret: string): Buffer {
  if (typeof secret !== "string" || !secret.startsWith("whsec_")) {
    throw new Error("Expected a whsec_ signing secret");
  }
  const encoded = secret.slice(6);
  if (encoded.length === 0 || !/^[A-Za-z0-9+/]+=*$/u.test(encoded)) {
    throw new Error("Invalid signing secret");
  }
  const key = Buffer.from(encoded, "base64");
  if (key.length < 24 || key.length > 64) {
    throw new Error("Signing key must contain 24-64 bytes");
  }
  return key;
}

/**
 * Serialize payload to exact UTF-8 JSON bytes and sign per Standard Webhooks
 * (`v1,<base64(HMAC-SHA256(key, "${messageId}.${timestamp}.${body}"))>`).
 */
export function signWebhookBody(
  subscriptionId: string,
  secret: string,
  messageId: string,
  payload: unknown,
  options?: { oldSecret?: string; timestamp?: string },
): SignedWebhookPayload {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  if (body.length > MAX_WEBHOOK_BODY_BYTES) {
    throw new Error("Event exceeds 256 KiB");
  }
  const timestamp =
    options?.timestamp ?? String(Math.floor(Date.now() / 1000));
  const prefix = Buffer.from(`${messageId}.${timestamp}.`, "utf8");
  const signingInput = Buffer.concat([prefix, body]);

  const keys = [decodeSigningSecret(secret)];
  if (options?.oldSecret) {
    keys.push(decodeSigningSecret(options.oldSecret));
  }

  const signatures: string[] = [];
  for (const key of keys) {
    const digest = createHmac("sha256", key).update(signingInput).digest();
    const signature = `v1,${digest.toString("base64")}`;
    if (!signatures.includes(signature)) {
      signatures.push(signature);
    }
  }

  return {
    body,
    headers: {
      "Content-Type": "application/json",
      "webhook-id": messageId,
      "webhook-timestamp": timestamp,
      "webhook-signature": signatures.join(" "),
      "X-MCP-Subscription-Id": subscriptionId,
    },
  };
}

/**
 * Verify a Standard Webhooks `webhook-signature` header against the exact raw body.
 */
export function verifyWebhookSignature(args: {
  secret: string;
  messageId: string;
  timestamp: string;
  body: Buffer | string;
  signatureHeader: string;
}): boolean {
  let key: Buffer;
  try {
    key = decodeSigningSecret(args.secret);
  } catch {
    return false;
  }
  const bodyBuf =
    typeof args.body === "string" ? Buffer.from(args.body, "utf8") : args.body;
  const signingInput = Buffer.concat([
    Buffer.from(`${args.messageId}.${args.timestamp}.`, "utf8"),
    bodyBuf,
  ]);
  const expected = createHmac("sha256", key).update(signingInput).digest();

  for (const part of args.signatureHeader.trim().split(/\s+/u)) {
    if (!part.startsWith("v1,")) continue;
    const candidate = Buffer.from(part.slice(3), "base64");
    if (
      candidate.length === expected.length &&
      timingSafeEqual(candidate, expected)
    ) {
      return true;
    }
  }
  return false;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((segment) => Number.parseInt(segment, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8 (unspecified / this network)
  if (a === 10) return true; // 10.0.0.0/8 (private)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (private)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (private)
  return false;
}

function isBlockedIpv6(rawIp: string): boolean {
  const ip = rawIp.toLowerCase();
  if (ip === "::" || ip === "::1") return true;
  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or normalized ::ffff:7f00:1)
  if (ip.startsWith("::ffff:") || ip.startsWith("0:0:0:0:0:ffff:")) return true;
  // Expand leading group to check fc00::/7 (ULA) and fe80::/10 (link-local)
  const firstGroup = ip.split(":")[0] ?? "";
  if (firstGroup.length > 0) {
    const firstVal = Number.parseInt(firstGroup, 16);
    if (!Number.isNaN(firstVal)) {
      if ((firstVal & 0xfe00) === 0xfc00) return true; // fc00::/7
      if ((firstVal & 0xffc0) === 0xfe80) return true; // fe80::/10
    }
  }
  // All-zeros or loopback in expanded form (e.g. 0:0:0:0:0:0:0:0 / 0:0:0:0:0:0:0:1)
  const groups = ip.split(":");
  if (groups.every((g) => g === "" || /^0+$/u.test(g))) return true;
  if (
    groups.length === 8 &&
    groups.slice(0, 7).every((g) => /^0+$/u.test(g)) &&
    /^0*1$/u.test(groups[7] ?? "")
  ) {
    return true;
  }
  return false;
}

function isBlockedHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/u, "");
  if (normalized === "localhost" || normalized.endsWith(".localhost")) {
    return true;
  }
  const bare =
    normalized.startsWith("[") && normalized.endsWith("]")
      ? normalized.slice(1, -1)
      : normalized;
  const ipVersion = isIP(bare);
  if (ipVersion === 4) return isBlockedIpv4(bare);
  if (ipVersion === 6) return isBlockedIpv6(bare);
  return false;
}

/**
 * Validate a webhook callback URL.
 * Production requires HTTPS on port 443 and rejects private/loopback/link-local hosts;
 * loopback HTTP can be opted into for tests.
 */
export function validateWebhookUrl(
  url: string,
  options?: { allowLoopbackHttp?: boolean },
): URL {
  if (
    typeof url !== "string" ||
    url.length === 0 ||
    url.includes("\\") ||
    url.includes("#") ||
    /[\s\x00-\x1f\x7f]/u.test(url)
  ) {
    throw new Error("Callback must be an HTTPS URL on port 443");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Callback must be an HTTPS URL on port 443");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Callback URL must not include credentials");
  }
  const isLoopbackHttp =
    options?.allowLoopbackHttp === true &&
    parsed.protocol === "http:" &&
    LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());

  if (!isLoopbackHttp) {
    if (
      parsed.protocol !== "https:" ||
      !parsed.hostname ||
      (parsed.port !== "" && parsed.port !== "443")
    ) {
      throw new Error("Callback must be an HTTPS URL on port 443");
    }
    if (isBlockedHost(parsed.hostname)) {
      throw new Error(
        "Callback host must not be loopback, private, or link-local",
      );
    }
  }
  return parsed;
}

/**
 * Deliver a signed webhook POST with strict timeout, no redirects, and bounded response.
 */
export async function postWebhook(
  url: string,
  body: Buffer,
  headers: Record<string, string>,
  options?: {
    allowLoopbackHttp?: boolean;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  },
): Promise<WebhookPostResponse> {
  validateWebhookUrl(url, {
    allowLoopbackHttp: options?.allowLoopbackHttp,
  });
  if (body.length > MAX_WEBHOOK_BODY_BYTES) {
    throw new Error("Event exceeds 256 KiB");
  }

  const fetchImpl = options?.fetchImpl ?? fetch;
  const response = await fetchImpl(url, {
    method: "POST",
    headers,
    body: new Uint8Array(body),
    redirect: "error",
    signal: AbortSignal.timeout(
      options?.timeoutMs ?? WEBHOOK_DELIVERY_TIMEOUT_MS,
    ),
  });

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_WEBHOOK_RESPONSE_BYTES) {
          throw new Error("Callback response exceeds 16 KiB");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }

  const responseHeaders: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    responseHeaders[key.toLowerCase()] = value;
  });

  return {
    status: response.status,
    ok: response.ok,
    bodyText: Buffer.concat(chunks).toString("utf8"),
    headers: responseHeaders,
  };
}
