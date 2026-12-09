import { createHmac, timingSafeEqual } from "node:crypto";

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

/**
 * Validate a webhook callback URL.
 * Production requires HTTPS on port 443; loopback HTTP can be opted into for tests.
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
