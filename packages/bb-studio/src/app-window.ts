// Who may make a change only the user at this Mac should make. Only BB Studio's
// own app window: the fork marks such a plugin RPC call
// `experimental_caller.studioAppWindow` (desktop:
// apps/server/src/services/plugins/fork-app-window-caller.ts). The CLI, agents,
// other plugins, the phone and browsers never get the flag, and stock bb never
// sets it, so there nothing gated can be changed.
import { experimental_PluginRpcRefusal } from "@get-bb/plugin-sdk";

export const APP_WINDOW_ONLY = "Approve this in the BB Studio app on this Mac.";

export function isAppWindow(context: unknown): boolean {
  const caller = (context as { experimental_caller?: { kind?: unknown; studioAppWindow?: unknown } } | null | undefined)?.experimental_caller;
  return caller?.kind === "client" && caller.studioAppWindow === true;
}

function isPluginCaller(context: unknown): boolean {
  const caller = (context as { experimental_caller?: { kind?: unknown } } | null | undefined)?.experimental_caller;
  return caller?.kind === "plugin";
}

export function rejectPluginCaller(context: unknown, message = "Only the user can change this."): void {
  if (isPluginCaller(context)) throw new experimental_PluginRpcRefusal({ code: "forbidden", message });
}

export function requireAppWindow(context: unknown): void {
  if (!isAppWindow(context)) throw new experimental_PluginRpcRefusal({ code: "forbidden", message: APP_WINDOW_ONLY });
}
