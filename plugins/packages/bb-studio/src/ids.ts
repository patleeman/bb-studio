// Constants the UI imports at runtime. Kept apart from contract.ts, which
// imports @get-bb/plugin-sdk: BB installs plugins without devDependencies, so
// the frontend bundle can't resolve the SDK.

/** Realtime channel for the sidebar's tabs; payload `{}`. */
export const TABS_CHANNEL = "studio-tabs";

/** Realtime channel for agents' commands to one window's workspace; payload a WorkspaceCommand (src/workspace-presence.ts). */
export const WORKSPACE_CHANNEL = "studio-workspace";

/** Window event that opens or closes Studio search; no detail. */
export const QUICK_OPEN_EVENT = "bb-studio:quick-open";

/** Reference to a Studio item owned by a plugin. */
export interface ItemRef {
  pluginId: string;
  id: string;
}


