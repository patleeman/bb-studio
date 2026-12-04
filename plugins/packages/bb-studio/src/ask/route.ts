// Which model answers an ask (Ask v1). Every question goes to one of two
// tiers: "fast" for quick facts and lookups, "strong" for anything that needs
// reasoning, writing or code. Settings › Ask maps each tier to a provider and
// model; an empty setting means the first model on the preference list below
// that an installed, enabled provider offers. The ask's composer (BB's own
// model picker) changes the model for its follow-ups.
//
// The defaults follow the measured time to first word on the staged BB
// (Dec 2026): Claude Sonnet 5.5 through Antigravity answered first (about 1 s
// on a warm session, 2.2 s cold), ahead of Gemini 4 Hydrogen (1.5–2.8 s warm,
// 2.8–3.4 s cold) and Gemini 4 Neon (about 4.8 s cold). Claude Code and Codex
// follow as fallbacks for machines without Antigravity.
//
// The frontend imports this file: keep it free of server imports.

export type AskTier = "fast" | "strong";
export const ASK_TIERS: readonly AskTier[] = ["fast", "strong"];

export interface AskModel {
  providerId: string;
  model: string;
  /** Reasoning level sent with the ask; null leaves the provider's default. */
  reasoningLevel: string | null;
}

/** Preference lists per tier: the first one an installed provider offers wins. */
export const ASK_MODEL_PREFERENCES: Record<AskTier, readonly AskModel[]> = {
  fast: [
    { providerId: "antigravity", model: "claude-sonnet-5-5", reasoningLevel: null },
    { providerId: "antigravity", model: "gemini-4-hydrogen", reasoningLevel: null },
    { providerId: "claude-code", model: "claude-haiku-5-5", reasoningLevel: "low" },
    { providerId: "codex", model: "gpt-6-luna", reasoningLevel: "low" },
  ],
  strong: [
    { providerId: "antigravity", model: "claude-opus-5-5", reasoningLevel: null },
    { providerId: "antigravity", model: "gemini-4-neon", reasoningLevel: null },
    { providerId: "claude-code", model: "claude-sonnet-5-5", reasoningLevel: "medium" },
    { providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "medium" },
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

export function modelSetting(model: Pick<AskModel, "providerId" | "model">): string {
  return `${model.providerId}/${model.model}`;
}

/** What is installed: each enabled provider's model ids. */
export type InstalledModels = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * The model for a tier: the setting when it names an installed model, else
 * the first installed preference, else any installed model (the provider's
 * first), else null (no provider at all).
 */
/**
 * `usable` leaves providers out of the fallbacks (not an explicit setting,
 * whose refusal says why): one that runs only with full access.
 */
export function modelForTier(tier: AskTier, setting: string | null | undefined, installed: InstalledModels, usable: (providerId: string) => boolean = () => true): AskModel | null {
  const chosen = parseModelSetting(setting);
  if (chosen && installed.get(chosen.providerId)?.has(chosen.model)) {
    const known = ASK_MODEL_PREFERENCES[tier].find((each) => each.providerId === chosen.providerId && each.model === chosen.model);
    return known ?? chosen;
  }
  const preferred = ASK_MODEL_PREFERENCES[tier].find((each) => usable(each.providerId) && installed.get(each.providerId)?.has(each.model));
  if (preferred) return preferred;
  for (const [providerId, models] of installed) {
    if (!usable(providerId)) continue;
    const first = models.values().next();
    if (!first.done) return { providerId, model: first.value, reasoningLevel: null };
  }
  return null;
}

/** The model for one ask: an explicit pick, else the tier's (the tier from the picker, else from the question). */
export function chooseAskModel(input: {
  text: string;
  tier?: AskTier | null;
  pick?: Pick<AskModel, "providerId" | "model"> | null;
  settings: Partial<Record<AskTier, string>>;
  installed: InstalledModels;
  usable?: (providerId: string) => boolean;
}): { tier: AskTier; model: AskModel } | null {
  const tier = input.tier ?? routeQuestion(input.text);
  if (input.pick && input.installed.get(input.pick.providerId)?.has(input.pick.model)) {
    const known = ASK_TIERS.flatMap((each) => ASK_MODEL_PREFERENCES[each]).find((each) => each.providerId === input.pick!.providerId && each.model === input.pick!.model);
    return { tier, model: known ?? { ...input.pick, reasoningLevel: null } };
  }
  const model = modelForTier(tier, input.settings[tier], input.installed, input.usable);
  return model ? { tier, model } : null;
}
