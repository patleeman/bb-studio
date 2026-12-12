import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, timingSafeEqual } from "node:crypto";

export const UI_TOKEN_HEADER = "x-bb-studio-ui-token";
export const UI_TOKEN_HASH_ENV = "BB_STUDIO_UI_TOKEN_SHA256";

let expected: Buffer | null = null;
let headlessEnabled = false;
const headlessAppWindow = new AsyncLocalStorage<true>();

export function adoptUiTokenHash(
  env: Record<string, string | undefined>,
): void {
  const hash = env[UI_TOKEN_HASH_ENV]?.trim().toLowerCase();
  delete env[UI_TOKEN_HASH_ENV];
  expected =
    hash !== undefined && /^[0-9a-f]{64}$/u.test(hash)
      ? Buffer.from(hash, "hex")
      : null;
}

/**
 * Headless servers only (fork-headless). There is no token: fork-headless
 * marks a signed-in browser's plugin RPC and bring-over requests with an
 * in-process flag, which only the checks below read. Refused when the desktop
 * app already gave the server a hash, so the desktop's token always wins.
 */
export function enableHeadlessAppWindow(): boolean {
  if (expected !== null) return false;
  headlessEnabled = true;
  return true;
}

export function runAsHeadlessAppWindow<T>(task: () => T): T {
  return headlessAppWindow.run(true, task);
}

/** The app-window check: the desktop's token, or a headless signed-in browser. */
export function isAppWindowRequest(
  presented: string | undefined | null,
): boolean {
  if (uiTokenMatches(presented)) return true;
  return headlessEnabled && headlessAppWindow.getStore() === true;
}

export function uiTokenConfigured(): boolean {
  return expected !== null || headlessEnabled;
}

export function uiTokenMatches(presented: string | undefined | null): boolean {
  if (
    expected === null ||
    typeof presented !== "string" ||
    presented.length === 0
  ) {
    return false;
  }
  const given = createHash("sha256").update(presented).digest();
  return timingSafeEqual(expected, given);
}

export function resetUiTokenForTests(): void {
  expected = null;
  headlessEnabled = false;
}
