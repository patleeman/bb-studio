/** Providers whose Bots run as one continuous Main conversation rather than separate threads. */
const SINGLE_THREAD_PROVIDERS = new Set(["chatgpt-dot"]);

export const SINGLE_THREAD_BOT_ERROR =
  "ChatGPT Dot uses one continuous Main conversation and doesn't support separate threads.";

export function isSingleThreadProvider(providerId: string | null | undefined): boolean {
  return !!providerId && SINGLE_THREAD_PROVIDERS.has(providerId);
}

export interface SingleThreadBotLike {
  providerId?: string | null;
  defaultModel?: { providerId?: string | null } | null;
  singleThread?: boolean | null;
}

export function isSingleThreadBot(bot: SingleThreadBotLike | null | undefined): boolean {
  if (!bot) return false;
  if (bot.singleThread) return true;
  return isSingleThreadProvider(bot.providerId) || isSingleThreadProvider(bot.defaultModel?.providerId);
}
