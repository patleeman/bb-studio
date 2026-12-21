// Studio's API keys, kept in BB's secret files (0600, never sent to a
// browser) by key-store.ts. Studio's "API keys" section, last on its
// settings page, draws them in this order.
import { GEMINI_KEY_SETTINGS } from "../gemini-key";
import { OPENAI_KEY_SETTINGS } from "../openai-key";

export const STUDIO_KEY_SETTINGS = {
  ...OPENAI_KEY_SETTINGS,
  ...GEMINI_KEY_SETTINGS,
} as const;
