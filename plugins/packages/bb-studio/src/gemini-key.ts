// Studio's Gemini API key: Google image generation uses it. It stays secret on
// the server and falls back to GEMINI_API_KEY (or GOOGLE_API_KEY). Never log it
// or put it in an RPC answer.

export const GEMINI_KEY_SETTING = "geminiApiKey";

export const GEMINI_KEY_SETTINGS = {
  [GEMINI_KEY_SETTING]: {
    type: "string",
    label: "Gemini API key",
    description: "Google image generation. If empty, Studio uses the GEMINI_API_KEY environment variable.",
    secret: true,
    default: "",
  },
} as const;

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** The key: the setting, then GEMINI_API_KEY / GOOGLE_API_KEY; "" when there's none. */
export function geminiKey(settings: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = process.env): string {
  return text(settings[GEMINI_KEY_SETTING]) || text(env.GEMINI_API_KEY) || text(env.GOOGLE_API_KEY);
}
