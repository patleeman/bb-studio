// Whether a settings page may change what only BB Studio's own app window may
// change (src/app-window.ts). The question goes with this launch's app token,
// so the fork marks it as coming from that window. In a browser, on the phone
// or on stock bb there is no token, and the answer is no.
type DesktopBridge = { bbDesktop?: { experimental_bringOverToken?: () => Promise<string | null> } };
let token: Promise<string | null> | null = null;
export function uiToken(): Promise<string | null> {
  token ??= (async () => {
    try {
      return (await (globalThis as DesktopBridge).bbDesktop?.experimental_bringOverToken?.()) ?? null;
    } catch {
      return null;
    }
  })();
  return token;
}
export function resetUiTokenForTests(): void { token = null; }

let appWindow: Promise<boolean> | null = null;
/** Whether this page may change app-window-only settings: BB Studio's own window, on a server that knows its token. */
export function canChange(load: typeof fetch = fetch): Promise<boolean> {
  appWindow ??= (async () => {
    const value = await uiToken();
    if (!value) return false;
    try {
      const response = await load("/api/v1/plugins/studio/rpc/settings.whoami", { method: "POST", headers: { "content-type": "application/json", "x-bb-studio-ui-token": value }, body: "null" });
      const body = (await response.json().catch(() => ({}))) as { ok?: boolean; result?: { appWindow?: unknown } };
      return response.ok && body.ok === true && body.result?.appWindow === true;
    } catch {
      return false;
    }
  })();
  return appWindow;
}

export const READ_ONLY_NOTE = "Changes need the BB Studio app on this Mac.";
