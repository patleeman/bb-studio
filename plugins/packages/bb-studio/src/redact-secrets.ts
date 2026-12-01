// Redacts secrets in text Studio stores, logs or prints: credential query and
// fragment parameters, URL user info, auth headers, Bearer and Basic values,
// Slack and Discord webhook paths, cookie values, Expo push tokens, apns: device tokens and
// hex runs of 64+ characters. A secret becomes "[redacted …abcd]" (its last 4
// characters) or "[redacted]". Everything below this header is a byte-for-byte
// copy of the desktop app's apps/server/src/services/plugins/redact-secrets.fork.ts;
// src/redact-secrets.test.ts pins its hash and the shared fixtures
// (bb-studio-mobile/redact-fixtures.json), as Studio Mobile's redact.test.ts does.
export const REDACTED_LABEL = "[redacted";

const SHOWN = "[A-Za-z0-9._~+/=-]{4}";
const LABEL = new RegExp(`^\\[redacted(?: …${SHOWN})?\\]$`, "u");
const LABEL_SOURCE = String.raw`\[redacted(?: …${SHOWN})?\]`;
const value = (chars: string) => `(${LABEL_SOURCE}|${chars}+)`;

const SECRET_KEYS =
  "token|access_token|refresh_token|id_token|auth|auth_token|key|api_key|apikey|secret|client_secret|password|passwd|pwd|sig|signature|code";
const SECRET_PARAM = new RegExp(
  `([?&#;](?:${SECRET_KEYS})=)${value(`[^&#;\\s"'<>]`)}`,
  "giu",
);
const URL_USER_INFO = new RegExp(
  `(\\b[a-z][a-z0-9+.-]*:\\/\\/)${value(`[^/?#@\\s"'<>]`)}@`,
  "giu",
);
const SECRET_HEADER = new RegExp(
  `(\\b(?:authorization|proxy-authorization|x-api-key|api-key|x-auth-token|x-access-token)\\s*:\\s*)([^;\\r\\n"']+)`,
  "giu",
);
// A cookie header's leading run of name=value pairs, each ended by ";" or
// the value's end, so the rest of the line stays as it was. A value is a
// label, a quoted string (also with JSON-escaped quotes), or a run of
// characters other than ";", spaces, quotes and backslashes.
const COOKIE_VALUE = `(${LABEL_SOURCE}|\\\\?"[^"\\\\\\r\\n]*\\\\?"|[^;\\s"'\\\\]+)`;
const COOKIE_HEADER = new RegExp(
  `(\\b(set-cookie|cookie)[ \\t]*:[ \\t]*)((?:[^=;\\s"'\\\\]+=${COOKIE_VALUE}?(?:;[ \\t]*)?)+)`,
  "giu",
);
const COOKIE_PAIR = new RegExp(`([^=;\\s"'\\\\]+=)${COOKIE_VALUE}`, "gu");
// The JSON form, "cookie": "…" or "set-cookie": "…" in any case: the whole
// string value, up to its closing quote.
const COOKIE_JSON = new RegExp(
  `("(?:set-cookie|cookie)"\\s*:\\s*")((?:[^"\\\\\\r\\n]|\\\\.)+)(")`,
  "giu",
);
const BEARER = new RegExp(
  `(\\b(?:Bearer|Basic)\\s+)${value(`[A-Za-z0-9._~+/=-]`)}`,
  "giu",
);
/** A Bearer or Basic value that looks like a credential, not a word: a digit, or long and mixed-case. */
const tokenLike = (text: string) =>
  text.length >= 8 &&
  (/\d/u.test(text) ||
    (text.length >= 20 && /[a-z]/u.test(text) && /[A-Z]/u.test(text)));
const WEBHOOK_PATH = new RegExp(
  `(\\bhooks\\.slack\\.com\\/(?:services|workflows|triggers)\\/|\\bdiscord(?:app)?\\.com\\/api\\/webhooks\\/\\d+\\/)${value(`[^?#\\s"'<>]`)}`,
  "giu",
);
const EXPO_TOKEN = new RegExp(
  `(\\bExpo(?:nent)?PushToken\\[)${value(`[^\\]\\s"']`)}(\\])`,
  "gu",
);
const APNS_TOKEN = /\b(apns:)([0-9a-f]{16,})\b/giu;
const LONG_HEX = /\b[0-9a-f]{64,}\b/giu;

const SHOWN_CHARS = new RegExp(`^${SHOWN}$`, "u");

export function redactedLabel(secret: string): string {
  const last = secret.slice(-4);
  return secret.length >= 16 && SHOWN_CHARS.test(last)
    ? `[redacted …${last}]`
    : "[redacted]";
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

const isLabel = (text: string) => LABEL.test(decoded(text).trim());
const redactValue = (text: string) =>
  isLabel(text) ? text : redactedLabel(decoded(text).trim());

function redactHeader(_match: string, prefix: string, secret: string): string {
  const trimmed = secret.trimEnd();
  return `${prefix}${redactValue(trimmed)}${secret.slice(trimmed.length)}`;
}

/** Cookie: every pair's value. Set-Cookie: the cookie's value; its attributes (Path, Expires…) stay. */
function redactCookies(
  _match: string,
  prefix: string,
  name: string,
  pairs: string,
): string {
  let seen = 0;
  const onlyFirst = name.toLowerCase() === "set-cookie";
  return `${prefix}${pairs.replace(
    COOKIE_PAIR,
    (pair, key: string, secret: string) =>
      onlyFirst && seen++ > 0 ? pair : `${key}${redactValue(secret)}`,
  )}`;
}

export function redactSecrets(text: string): string {
  return text
    .replace(
      COOKIE_JSON,
      (_match, prefix: string, secret: string, suffix: string) =>
        `${prefix}${redactValue(secret)}${suffix}`,
    )
    .replace(COOKIE_HEADER, redactCookies)
    .replace(SECRET_HEADER, redactHeader)
    .replace(BEARER, (match, prefix: string, secret: string) =>
      isLabel(secret) || !tokenLike(secret)
        ? match
        : `${prefix}${redactValue(secret)}`,
    )
    .replace(
      SECRET_PARAM,
      (_match, prefix: string, secret: string) =>
        `${prefix}${redactValue(secret)}`,
    )
    .replace(
      URL_USER_INFO,
      (_match, scheme: string, userInfo: string) =>
        `${scheme}${isLabel(userInfo) ? userInfo : "[redacted]"}@`,
    )
    .replace(
      WEBHOOK_PATH,
      (_match, prefix: string, secret: string) =>
        `${prefix}${redactValue(secret)}`,
    )
    .replace(
      EXPO_TOKEN,
      (_match, prefix: string, secret: string, suffix: string) =>
        `${prefix}${redactValue(secret)}${suffix}`,
    )
    .replace(
      APNS_TOKEN,
      (_match, prefix: string, secret: string) =>
        `${prefix}${redactedLabel(secret)}`,
    )
    .replace(LONG_HEX, (secret) => redactedLabel(secret));
}

export function holdsRedactedSecret(text: unknown): boolean {
  return typeof text === "string" && text.includes(REDACTED_LABEL);
}
