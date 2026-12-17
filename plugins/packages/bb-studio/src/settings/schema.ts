// Studio's own settings: every setting that isn't an API key. They live in
// Studio's storage (store.ts), not BB's declared settings, so Studio can
// draw them in grouped sections (ui/sections.tsx) with plain labels.
// `bb studio settings` reads and changes them (cli.ts). API keys stay in BB's
// secret files (keys.ts, key-store.ts). Key names are the ones BB's settings used, so a
// value migrates as is (migrate.ts).
//
// The frontend imports this file: keep it free of server and root SDK imports.
import { HOLD_KEY_OPTIONS } from "../kit/talk-contract";
import { DEFAULT_REPLIES } from "../kit/pages-contract";
import { DEFAULT_EMOJI_ITEMS } from "../reactions/emoji-items";
import { jevProviderChoices, renamedJevProviders } from "../decisions/server/jev-providers";
import { isTimeZone } from "../tasks/clock";

/** Studio publishes `{}` on this realtime channel after its settings change. */
export const SETTINGS_CHANNEL = "studio-settings";

/** Where a setting shows. `attention` is on the Bot page (Controls ▸ Attention), not the settings page. */
export type SettingGroup = "voice" | "recordings" | "replies" | "threads" | "windows" | "jev" | "images" | "advanced" | "attention";

interface Base { label: string; description?: string; group: SettingGroup }
export type StudioSetting = Base & (
  | { type: "boolean"; default: boolean }
  | { type: "number"; default: number; min: number; max: number; integer?: boolean }
  | { type: "string"; default: string; maxLength: number; multiline?: boolean; timeZone?: true }
  | { type: "select"; default: string; options: readonly string[]; optionLabels?: Record<string, string>; /** Old option values and the option each now means. */ renamedOptions?: Record<string, string> }
);
export type SettingValue = boolean | number | string;

export const SETTINGS_GROUPS: readonly { id: Exclude<SettingGroup, "attention">; title: string }[] = [
  { id: "voice", title: "Voice" },
  { id: "recordings", title: "Recordings" },
  { id: "replies", title: "Agent replies" },
  { id: "threads", title: "Threads" },
  { id: "windows", title: "Windows" },
  { id: "jev", title: "Smart Queue model" },
  { id: "images", title: "Images" },
  { id: "advanced", title: "Advanced" },
];

export const STUDIO_SETTINGS = {
  // Voice
  holdToTalkKey: { group: "voice", type: "select", label: "Hold-to-talk key", options: HOLD_KEY_OPTIONS, default: HOLD_KEY_OPTIONS[0] },
  replaceBuiltInDictation: { group: "voice", type: "boolean", label: "Microphone button starts Talk", description: "Off uses BB’s one-shot dictation.", default: true },

  // Recordings
  autoTitle: { group: "recordings", type: "boolean", label: "Name recordings", default: true },
  autoMeetingNotes: { group: "recordings", type: "boolean", label: "Summarize recordings", default: false },
  dictationAudioDays: { group: "recordings", type: "number", label: "Keep dictation audio (days)", description: "0 keeps it forever.", default: 1, min: 0, max: 3650, integer: true },

  // Agent replies
  explore_next: { group: "replies", type: "boolean", label: "Next row", description: "Applies to sessions started after the change.", default: true },
  explore_explore: { group: "replies", type: "boolean", label: "Things to explore", default: true },
  explore_quickReplies: { group: "replies", type: "boolean", label: "Quick replies", default: true },
  appCards: { group: "replies", type: "boolean", label: "App cards", description: "Agents show saved and interactive apps with ::app instead of ::artifact and ::mini. Applies to sessions started after the change.", default: false },
  explore_replyItems: { group: "replies", type: "string", label: "Your usual quick replies", description: "Emoji and label pairs, such as “👍 Looks good”, separated by commas or lines.", default: DEFAULT_REPLIES.join(", "), maxLength: 10_000 },
  emojiItems: { group: "replies", type: "string", label: "Reactions", description: "Up to eight emoji and label pairs, separated by commas or lines. Empty hides them.", default: DEFAULT_EMOJI_ITEMS, maxLength: 2000, multiline: true },
  reactionDefaultPack: { group: "replies", type: "select", label: "Default reaction pack", description: "Which emoji pack opens first in the reaction picker (Bufos or regular emojis).", options: ["bufo", "emoji"], optionLabels: { bufo: "Bufos", emoji: "Regular emojis" }, default: "bufo" },
  showInSelectionMenu: { group: "replies", type: "boolean", label: "Show reactions when you select text", description: "In the menu that opens when you select text, and the right-click menu.", default: true },
  showInAssistantBar: { group: "replies", type: "boolean", label: "Show reactions under Studio’s replies", default: true },
  showInUserBar: { group: "replies", type: "boolean", label: "Show reactions under your messages", default: true },
  quoteSelection: { group: "replies", type: "boolean", label: "Quote the selected text", default: true },
  quotePosition: { group: "replies", type: "select", label: "Quote position", options: ["before", "after"], optionLabels: { before: "Before the reaction", after: "After the reaction" }, default: "before" },

  // Threads
  vimMode: { group: "threads", type: "boolean", label: "Vim mode", description: "Modal Normal/Insert navigation (Esc, h/j/k/l across Sidebar, Chat, and Workbench; i to type; [ / ] for tabs).", default: false },
  decisions_enabled: { group: "threads", type: "boolean", label: "Smart Queue", description: "Pauses while the standalone Smart Queue plugin is on.", default: true },
  autoResumeThreads: { group: "threads", type: "boolean", label: "Resume after a restart", description: "Up to 2 times an hour.", default: true },
  snapshotsPerPage: { group: "threads", type: "number", label: "Page history", description: "Keep this many versions of each page, or 0 for all.", default: 50, min: 0, max: 1000, integer: true },
  exportDeletedThreads: { group: "threads", type: "boolean", label: "Export deleted threads", description: "If the file cannot be written, the thread is not deleted.", default: false },
  exportDeletedThreadsFolder: { group: "threads", type: "string", label: "Export folder", description: "An absolute folder path on this computer, such as /Users/you/bb-thread-exports. One .jsonl file per thread.", default: "", maxLength: 500 },
  workerProviderId: { group: "threads", type: "string", label: "Worker provider", description: "Provider for worker-tier subtasks spawned with worker_spawn. Empty uses the orchestrator's model.", default: "", maxLength: 100 },
  workerModel: { group: "threads", type: "string", label: "Worker model", description: "Model for worker-tier subtasks spawned with worker_spawn. Empty uses the orchestrator's model.", default: "", maxLength: 200 },
  workerReasoning: { group: "threads", type: "string", label: "Worker reasoning", description: "Reasoning level for worker-tier subtasks. Empty uses the provider default.", default: "", maxLength: 40 },
  workerOfflineFallback: { group: "threads", type: "select", label: "If worker model is offline", description: "What worker_spawn does when the worker model fails or is cooling down.", options: ["frontier", "fail"], optionLabels: { frontier: "Fall back to orchestrator model", fail: "Return an error" }, default: "frontier" },

  // Windows (only a BB with plugin windows uses them; src/launcher)
  launcherHotkey: { group: "windows", type: "string", label: "Launcher shortcut", description: "Written like Alt+Space or Control+Shift+L. Empty for none.", default: "Alt+Space", maxLength: 40 },

  // Smart Queue model
  decisions_jevProvider: { group: "jev", type: "select", label: "Provider", description: "The decision model Smart Queue asks first: it decides whether a message to a busy thread steers it or waits. Auto tries each provider with a key.", options: jevProviderChoices, optionLabels: { auto: "Auto", typesafe: "TypeSafe", vercel: "Vercel AI Gateway", openrouter: "OpenRouter", "opencode-go": "OpenCode Go", custom: "Your own endpoint" }, renamedOptions: renamedJevProviders, default: "auto" },
  decisions_customJevEndpoint: { group: "jev", type: "string", label: "Endpoint URL", description: "Any endpoint that speaks TypeSafe’s System One API, such as https://gateway.example.com/v1/systemone. HTTPS except on localhost.", default: "", maxLength: 2000 },
  decisions_customJevApiKeyCommand: { group: "jev", type: "string", label: "Or a command that prints the key", description: "Runs on this computer; the token is reused until its JWT expires, or for five minutes.", default: "", maxLength: 2000 },
  decisions_customJevHeaders: { group: "jev", type: "string", label: "Extra headers", description: "`name: value` pairs separated by semicolons, such as `source: bb; org-id: 2`.", default: "", maxLength: 4000 },
  decisions_customJevModel: { group: "jev", type: "string", label: "Model name", description: "The model the endpoint expects, such as jev-latest.", default: "", maxLength: 200 },

  // Images
  imageGenProvider: { group: "images", type: "select", label: "Provider", options: ["openai", "google"], optionLabels: { openai: "OpenAI", google: "Google" }, default: "openai" },
  imageGenOpenaiModel: { group: "images", type: "string", label: "OpenAI model", description: "gpt-image-1 family model. Default: gpt-image-1.", default: "gpt-image-1", maxLength: 100 },
  imageGenGoogleModel: { group: "images", type: "string", label: "Google model", description: "Gemini or Imagen model. Default: gemini-nano-banana-3.", default: "gemini-nano-banana-3", maxLength: 100 },

  // Advanced
  decisions_batchConfidence: { group: "advanced", type: "number", label: "Smart Queue batch confidence", description: "From 0 to 1. When a thread frees up, queued follow-ups the decision model is this sure belong together go as one turn. 1 sends each on its own.", default: 0.5, min: 0, max: 1 },
  localAiEndpoint: { group: "advanced", type: "string", label: "Local AI gateway URL", description: "OpenAI-compatible base URL (such as http://127.0.0.1:4000/v1) for thread titles, commit messages, summaries, and voice transcription. HTTPS except on localhost. Empty turns it off.", default: "", maxLength: 2000 },
  localAiTextModel: { group: "advanced", type: "string", label: "Local text model", description: "Model name for thread titles, commit messages, and Talk/Finish summaries (such as decision).", default: "", maxLength: 200 },
  localAiTranscribeModel: { group: "advanced", type: "string", label: "Local transcription model", description: "Model name for /audio/transcriptions voice dictation (such as transcribe or whisper-large-v3-turbo).", default: "", maxLength: 200 },

  // Bot ▸ Controls ▸ Attention
  todosTimeZone: { group: "attention", type: "string", label: "Time zone", description: "Scheduled items show and run in this zone. Empty uses this computer’s.", default: "", maxLength: 100, timeZone: true },
} as const satisfies Record<string, StudioSetting>;

export type StudioSettingKey = keyof typeof STUDIO_SETTINGS;
type ValueOf<D> = D extends { type: "boolean" } ? boolean : D extends { type: "number" } ? number : string;
export type StudioSettingValues = { [K in StudioSettingKey]: ValueOf<(typeof STUDIO_SETTINGS)[K]> };

export const STUDIO_SETTING_KEYS = Object.keys(STUDIO_SETTINGS) as StudioSettingKey[];

/** Some settings' definitions, for the module that reads them. */
export function pickSettings<K extends StudioSettingKey>(keys: readonly K[]): { [P in K]: (typeof STUDIO_SETTINGS)[P] } {
  return Object.fromEntries(keys.map((key) => [key, STUDIO_SETTINGS[key]])) as { [P in K]: (typeof STUDIO_SETTINGS)[P] };
}

export function isStudioSettingKey(key: string): key is StudioSettingKey {
  return Object.hasOwn(STUDIO_SETTINGS, key);
}

export function settingDefaults(): StudioSettingValues {
  return Object.fromEntries(STUDIO_SETTING_KEYS.map((key) => [key, STUDIO_SETTINGS[key].default])) as StudioSettingValues;
}

/** A value for `key`, checked against its type and range; an error in plain words otherwise. */
export function checkSetting(key: string, value: unknown): { ok: true; value: SettingValue } | { ok: false; error: string } {
  if (!isStudioSettingKey(key)) return { ok: false, error: `There's no Studio setting called ${key}.` };
  const setting: StudioSetting = STUDIO_SETTINGS[key];
  switch (setting.type) {
    case "boolean":
      return typeof value === "boolean" ? { ok: true, value } : { ok: false, error: `${key} is on or off: true or false.` };
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) return { ok: false, error: `${key} needs a number.` };
      if (setting.integer && !Number.isInteger(value)) return { ok: false, error: `${key} needs a whole number.` };
      if (value < setting.min || value > setting.max) return { ok: false, error: `${key} goes from ${setting.min} to ${setting.max}.` };
      return { ok: true, value };
    }
    case "string":
      if (typeof value !== "string") return { ok: false, error: `${key} needs text.` };
      if (value.length > setting.maxLength) return { ok: false, error: `${key} can be at most ${setting.maxLength} characters.` };
      if (setting.timeZone && value.trim() && !isTimeZone(value)) return { ok: false, error: `${value} isn't a time zone, such as America/Los_Angeles.` };
      return { ok: true, value: setting.timeZone ? value.trim() : value };
    case "select": {
      const renamed = typeof value === "string" && setting.renamedOptions && Object.hasOwn(setting.renamedOptions, value) ? setting.renamedOptions[value] : value;
      const known = typeof renamed === "string" ? setting.options.find((option) => option === renamed || renamed.startsWith(`${option} (`)) : undefined;
      return known !== undefined
        ? { ok: true, value: known }
        : { ok: false, error: `${key} is one of: ${setting.options.join(", ")}.` };
    }
  }
}

/** A command-line value as the setting's type: "true"/"on", numbers, or the text as is. */
export function parseSettingText(key: string, raw: string): { ok: true; value: SettingValue } | { ok: false; error: string } {
  if (!isStudioSettingKey(key)) return checkSetting(key, raw);
  const setting: StudioSetting = STUDIO_SETTINGS[key];
  if (setting.type === "boolean") {
    const text = raw.trim().toLowerCase();
    if (["true", "on", "yes", "1"].includes(text)) return { ok: true, value: true };
    if (["false", "off", "no", "0"].includes(text)) return { ok: true, value: false };
    return { ok: false, error: `${key} is on or off: true or false.` };
  }
  if (setting.type === "number") return checkSetting(key, raw.trim() === "" ? Number.NaN : Number(raw));
  return checkSetting(key, raw);
}

/** Stored values with defaults filled in; a stored value that no longer fits (an option removed) is dropped. */
export function effectiveSettings(stored: Record<string, unknown>): StudioSettingValues {
  const values = settingDefaults() as Record<string, SettingValue>;
  for (const key of STUDIO_SETTING_KEYS) {
    if (!Object.hasOwn(stored, key)) continue;
    const checked = checkSetting(key, stored[key]);
    if (checked.ok) values[key] = checked.value;
  }
  return values as StudioSettingValues;
}
