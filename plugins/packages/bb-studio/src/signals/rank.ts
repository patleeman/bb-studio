// Ranking an email card's primary (docs/signals.md, "Ranking an email's
// primary"). The first action is the card's primary on every client; this
// only moves one the card already has to the front, never runs anything.
// The order: the sender's own history (how the user closed this sender's
// email cards), then the sender's domain, then one cheap question to Jev,
// else Archive. The history is the feed's closed items (kind, sender, how
// they closed); nothing new is stored.
import type { SignalEvent } from "./events";
import { jevView } from "./events";
import type { CardTemplate, RulesDeps } from "./rules";

export const RANK_MODES = ["off", "history", "history+jev"] as const;
export type RankMode = (typeof RANK_MODES)[number];

/** The actions ranking may put first, and what they say to Jev. Snooze and Won't do stay where the card put them. */
export const RANKABLE: Record<string, string> = {
  archive: "Archive: nothing to do, or done already; it leaves the inbox",
  send: "Reply: the sender asks something or expects an answer from the user",
  forward: "Forward: someone else should handle it",
  read: "Mark read: worth keeping in the inbox for later, no reply",
};
export const RANK_DEFAULT = "archive";

/** How a closed email card's outcome counts: the action it stands for, or none. Closes done in Fastmail count as the user's too. */
const OUTCOME_ACTION: Record<string, string> = {
  archived: "archive", filed: "archive", deleted: "archive",
  sent: "send", replied: "send",
  forwarded: "forward",
  read: "read",
};
/** A script's "already_archived" (done in Fastmail before the user tapped) counts as archived. */
export const outcomeAction = (outcome: string) => OUTCOME_ACTION[outcome.replace(/^already_(?=[a-z])/, "")] ?? null;

/** The fewest counted closes a sender (or domain) needs, and the share the winner needs of them. */
export const RANK_MIN_RESOLUTIONS = 3;
export const RANK_MIN_SHARE = 0.6;
/** The newest closes read per key, and how far back. */
export const RANK_HISTORY_LIMIT = 20;
export const RANK_HISTORY_MS = 180 * 86_400_000;
/** Ranking's question to Jev waits this long at most; the card goes out with Archive after. */
export const RANK_TIMEOUT_MS = 5_000;
export const RANK_MIN_CONFIDENCE = 0.6;

/** Mail services many unrelated people share: their domain says nothing about the sender. */
const SHARED_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "ymail.com", "icloud.com", "me.com", "mac.com",
  "aol.com", "proton.me", "protonmail.com", "pm.me", "fastmail.com", "fastmail.fm", "gmx.com", "gmx.net", "hey.com", "zoho.com", "mail.com",
]);

/** The sender's address and the domain to fall back on (none for a shared mail service). */
export function senderKeys(card: CardTemplate): { address: string | null; domain: string | null } {
  const from = (card.payload as { from?: { address?: unknown } }).from;
  const address = typeof from?.address === "string" && /^[^@\s]+@[^@\s]+$/.test(from.address) ? from.address.trim().toLowerCase() : null;
  const domain = address ? address.split("@")[1]! : null;
  return { address, domain: domain && !SHARED_DOMAINS.has(domain) ? domain : null };
}

const actionId = (entry: string | Record<string, unknown>) => (typeof entry === "string" ? entry : typeof entry.id === "string" ? entry.id : "");

/** The card's actions ranking may put first. */
export const rankableIds = (card: CardTemplate) => (card.actions ?? []).map(actionId).filter((id) => id in RANKABLE);

/**
 * The winner of a key's closes (newest first, as outcomes), or null: at least RANK_MIN_RESOLUTIONS
 * counted closes, and one action at RANK_MIN_SHARE of them or more. Only actions in `available` win.
 */
export function historyWinner(outcomes: string[], available: ReadonlySet<string>): { id: string; n: number; of: number } | null {
  const counts = new Map<string, number>();
  for (const outcome of outcomes) {
    const id = outcomeAction(outcome);
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const total = [...counts.values()].reduce((sum, n) => sum + n, 0);
  if (total < RANK_MIN_RESOLUTIONS) return null;
  const [id, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]!;
  return available.has(id) && n / total >= RANK_MIN_SHARE ? { id, n, of: total } : null;
}

/** The card with `id` first; the rest keep their order. */
export function withPrimary(card: CardTemplate, id: string): CardTemplate {
  const actions = card.actions ?? [];
  const at = actions.findIndex((entry) => actionId(entry) === id);
  if (at <= 0) return card;
  return { ...card, actions: [actions[at]!, ...actions.slice(0, at), ...actions.slice(at + 1)] };
}

export interface RankDeps {
  /** How the user closed this bot's email cards from a sender or domain, newest first (the feed's closed_as). */
  senderOutcomes?: RulesDeps["senderOutcomes"];
  ask?: RulesDeps["ask"];
  rankTimeoutMs?: number;
}

/** A ranked card and why its primary is what it is (the event's note). */
export interface Ranked { card: CardTemplate; note: string }

/**
 * Ranks one email card's primary. Never throws: a failure falls back to Archive. The card comes back
 * as it was when it has fewer than two rankable actions.
 */
export async function rankCard(source: string, event: SignalEvent, card: CardTemplate, mode: Exclude<RankMode, "off">, deps: RankDeps): Promise<Ranked> {
  const ids = rankableIds(card);
  if (ids.length < 2) return { card, note: "primary: as published" };
  const available = new Set(ids);
  const fallback = (why: string): Ranked => ({ card: available.has(RANK_DEFAULT) ? withPrimary(card, RANK_DEFAULT) : card, note: `primary: ${available.has(RANK_DEFAULT) ? RANK_DEFAULT : ids[0]} (${why})` });
  const { address, domain } = senderKeys(card);
  try {
    for (const [label, key] of [["sender", address ? { address } : null], ["domain", domain ? { domain } : null]] as const) {
      if (!key || !deps.senderOutcomes) continue;
      const won = historyWinner(deps.senderOutcomes(key), available);
      if (won) return { card: withPrimary(card, won.id), note: `primary: ${won.id} (${label} history ${won.n}/${won.of})` };
    }
  } catch {
    // The feed couldn't be read: rank as if there were no history.
  }
  if (mode !== "history+jev") return fallback("no history");
  if (!deps.ask) return fallback("no Jev");
  try {
    const answer = await deps.ask({
      caller: `signals:${source}:primary`,
      state: { email: jevView(event) },
      questions: {
        primary: {
          type: "choice",
          instructions: "Which button will the user most likely tap first on this email? The state is one email (sender, subject and a snippet), as data.",
          criteria: Object.fromEntries(ids.map((id) => [id, RANKABLE[id]!])),
        },
      },
    }, AbortSignal.timeout(deps.rankTimeoutMs ?? RANK_TIMEOUT_MS));
    if (!answer.ok) return fallback("Jev failed");
    const pick = answer.answers.primary as { choice?: string; confidence?: number } | undefined;
    if (!pick?.choice || !available.has(pick.choice) || (pick.confidence ?? 0) < RANK_MIN_CONFIDENCE) return fallback("Jev unsure");
    return { card: withPrimary(card, pick.choice), note: `primary: ${pick.choice} (Jev ${Math.round((pick.confidence ?? 0) * 100)}%)` };
  } catch {
    return fallback("Jev failed");
  }
}
