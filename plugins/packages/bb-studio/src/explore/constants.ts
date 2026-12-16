// Shared by server and app. Keep runtime-free of server-only imports.

/** Explore's settings are Studio's (`explore_*` keys); it ran inside the Pages plugin before. */
export const PLUGIN_ID = "studio";

/** Where the Explore setting lives: this plugin's page in Settings. */
export const SETTINGS_HREF = `/settings/plugins/${PLUGIN_ID}`;
