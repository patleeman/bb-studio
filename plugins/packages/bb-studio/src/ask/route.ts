// Which model answers an Instant chat (Ask). Every question goes to one of
// two tiers: "fast" for quick facts and lookups, "strong" for anything that
// needs reasoning, writing or code. An Instant profile's Auto model
// (Settings › Profiles) maps each tier to a provider and model; an empty one
// delegates to the Studio Router (cheap-fast / primary), falling back to the
// first installed model on the preference list below. Any enabled provider can
// run an Instant chat, just like a regular BB thread.

export type AskTier = "fast" | "strong";

export interface AskModel {
  providerId: string;
  model: string;
  /** Reasoning level sent with the ask; null leaves the provider's default. */
  reasoningLevel: string | null;
}

/** Any enabled provider may run an Instant chat (regular BB thread). */
export const ASK_PROVIDERS: ReadonlySet<string> = new Set(["acp-antigravity", "codex", "claude-code", "pi"]);
export const canRunAsks = (_providerId: string): boolean => true;

/** Preference lists per tier when Router is not configured: first installed wins. */
export const ASK_MODEL_PREFERENCES: Record<AskTier, readonly AskModel[]> = {
  fast: [
    { providerId: "acp-antigravity", model: "gemini-4-flash", reasoningLevel: "low" },
    { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "low" },
    { providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "low" },
    { providerId: "codex", model: "gpt-6-luna", reasoningLevel: "low" },
  ],
  strong: [
    { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "medium" },
    { providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "medium" },
    { providerId: "codex", model: "gpt-6-luna", reasoningLevel: "max" },
  ],
};

/** Words that mark a question as needing reasoning, writing or code. */
const STRONG_CUES = /\b(why|explain|compare|comparison|versus|vs\.?|trade-?offs?|pros and cons|should i|plan|design|architect|debug|fix|refactor|review|write|draft|rewrite|summari[sz]e|analy[sz]e|evaluate|recommend|strategy|prove|derive|step by step|walk me through)\b/i;
/** Code: a fence, an inline snippet with code punctuation, or a stack trace. */
const CODE = /```|`[^`]*[(){};=<>][^`]*`|\bat [\w.$]+ \(|Traceback|\bfunction\b|=>|\bconst\b|\bimport\b/;

/**
 * The tier a question needs. Short factual questions (conversions, dates,
 * opening hours, definitions, "what is", prices) are fast; long ones, code,
 * and reasoning or writing requests are strong.
 */
export function routeQuestion(text: string): AskTier {
  const question = text.trim();
  if (!question) return "fast";
  if (question.length > 280) return "strong";
  if (CODE.test(question)) return "strong";
  if (STRONG_CUES.test(question)) return "strong";
  return "fast";
}

/** A setting's "provider/model" value; null for an empty or malformed one. */
export function parseModelSetting(value: string | null | undefined): AskModel | null {
  const text = (value ?? "").trim();
  const slash = text.indexOf("/");
  if (slash <= 0 || slash === text.length - 1) return null;
  return { providerId: text.slice(0, slash).trim(), model: text.slice(slash + 1).trim(), reasoningLevel: null };
}

/** What is installed: each enabled provider's model ids. */
export type InstalledModels = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * The model for a tier: the setting when it names an installed model of a
 * provider that may run asks, else the first installed preference, else any
 * installed model of such a provider, else null (no ask). `usable` also leaves
 * out of the fallbacks a provider that runs only with full access.
 */
export function modelForTier(tier: AskTier, setting: string | null | undefined, installed: InstalledModels, usable: (providerId: string) => boolean = () => true): AskModel | null {
  const chosen = parseModelSetting(setting);
  if (chosen && canRunAsks(chosen.providerId) && installed.get(chosen.providerId)?.has(chosen.model)) {
    const known = ASK_MODEL_PREFERENCES[tier].find((each) => each.providerId === chosen.providerId && each.model === chosen.model);
    return known ?? chosen;
  }
  const preferred = ASK_MODEL_PREFERENCES[tier].find((each) => usable(each.providerId) && installed.get(each.providerId)?.has(each.model));
  if (preferred) return preferred;
  for (const [providerId, models] of installed) {
    if (!canRunAsks(providerId) || !usable(providerId)) continue;
    const first = models.values().next();
    if (!first.done) return { providerId, model: first.value, reasoningLevel: null };
  }
  return null;
}

/** The model for one ask: its tier's, the tier from the question. */
export function chooseAskModel(input: {
  text: string;
  settings: Partial<Record<AskTier, string>>;
  installed: InstalledModels;
  usable?: (providerId: string) => boolean;
}): { tier: AskTier; model: AskModel } | null {
  const tier = routeQuestion(input.text);
  const model = modelForTier(tier, input.settings[tier], input.installed, input.usable);
  return model ? { tier, model } : null;
}
