// Ranking an email card's primary (docs/signals.md, "Ranking an email's
// primary"). The first action is the card's primary on every client; this
// only moves one the card already has to the front, never runs anything.
// The order: a card that shows a draft leads with Send reply; else the
// sender's own history (how the user closed this sender's email cards), then
// the sender's domain for a sender with none, then one cheap question to Jev,
// else Archive. The history is the feed's closed items (kind, sender, how
// they closed); nothing new is stored.
import { jevView, type SignalEvent } from "./events";
import type { CardTemplate, RulesDeps } from "./rules";

export const RANK_MODES = ["off", "history", "history+jev"] as const;
export type RankMode = (typeof RANK_MODES)[number];
/** A card's ranking still to do: its mode, and whether the sender's domain may stand in for the sender. */
export interface RankRequest { mode: Exclude<RankMode, "off">; domain: boolean }

/**
 * The actions ranking may put first, and what they say to Jev. Snooze and Won't do stay where the card put them.
 * Not Mark read: it only flags the email (it stays in the inbox), and the feed refuses a flag-only primary
 * (src/feed/validate.ts). Its closes still count in a sender's history, as votes that can't win.
 */
export const RANKABLE: Record<string, string> = {
  archive: "Archive: nothing to do, or done already; it leaves the inbox",
  send: "Reply: the sender asks something or expects an answer from the user",
  forward: "Forward: someone else should handle it",
};
export const RANK_DEFAULT = "archive";
export const SEND_ID = "send";

/** How a closed email card's outcome counts: the action it stands for. Closes done in Fastmail count as the user's too. */
const OUTCOME_ACTION: Record<string, string> = {
  archived: "archive", filed: "archive", deleted: "archive", junk: "archive",
  sent: "send", replied: "send",
  forwarded: "forward",
  read: "read",
};
/** Every outcome that counts, with a script's already_ form ("already_archived": done in Fastmail before the user tapped). */
export const COUNTED_OUTCOMES: readonly string[] = Object.keys(OUTCOME_ACTION).flatMap((outcome) => [outcome, `already_${outcome}`]);
export const outcomeAction = (outcome: string) => OUTCOME_ACTION[outcome.replace(/^already_(?=[a-z])/, "")] ?? null;

/** The fewest counted closes a sender (or domain) needs, and the share the winner needs of them. */
export const RANK_MIN_RESOLUTIONS = 3;
export const RANK_MIN_SHARE = 0.6;
/** The newest counted closes read per key, and how far back. */
export const RANK_HISTORY_LIMIT = 20;
export const RANK_HISTORY_MS = 180 * 86_400_000;
/** One ranking question to Jev waits this long at most; all of a batch's, RANK_BUDGET_MS. Past either, Archive. */
export const RANK_TIMEOUT_MS = 5_000;
export const RANK_BUDGET_MS = 8_000;
export const RANK_MIN_CONFIDENCE = 0.6;
export const PRIMARY_QUESTION = "primary";

/** Mail services many unrelated people share: their domain says nothing about the sender. */
const SHARED_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "ymail.com", "icloud.com", "me.com", "mac.com",
  "aol.com", "proton.me", "protonmail.com", "pm.me", "fastmail.com", "fastmail.fm", "gmx.com", "gmx.net", "hey.com", "zoho.com", "mail.com",
]);

/** The sender's address and the domain to fall back on (none for a shared mail service). */
export function senderKeys(card: CardTemplate): { address: string | null; domain: string | null } {
  const from = (card.payload as { from?: { address?: unknown } }).from;
  const address = typeof from?.address === "string" && /^[^@\s]+@[^@\s]+$/.test(from.address.trim()) ? from.address.trim().toLowerCase() : null;
  const domain = address ? address.split("@")[1]! : null;
  return { address, domain: domain && !SHARED_DOMAINS.has(domain) ? domain : null };
}

const actionId = (entry: string | Record<string, unknown>) => (typeof entry === "string" ? entry : typeof entry.id === "string" ? entry.id : "");

/** The id of the card's first action (its primary), or null. */
export const primaryId = (card: CardTemplate) => (card.actions?.length ? actionId(card.actions[0]!) : null);

/** The card's actions ranking may put first. */
export const rankableIds = (card: CardTemplate) => (card.actions ?? []).map(actionId).filter((id) => id in RANKABLE);

/** The card shows a reply draft: the editing bar's ⌘↵ and the phone's "goes out with" run the first action, so Send leads. */
export const showsDraft = (card: CardTemplate) => {
  const body = (card.payload as { draft?: { body?: unknown } }).draft?.body;
  return typeof body === "string" && body.trim() !== "";
};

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
  senderHistory?: RulesDeps["senderHistory"];
  log?: RulesDeps["log"];
  ask?: RulesDeps["ask"];
  rankTimeoutMs?: number;
}

/** A ranked card and why its primary is what it is (the start of the event's note). */
export interface Ranked { card: CardTemplate; note: string }

/** The card as ranking leaves it when nothing picks: Archive first. */
export function rankFallback(card: CardTemplate, why: string): Ranked {
  const ids = rankableIds(card);
  const lead = ids.includes(RANK_DEFAULT) ? RANK_DEFAULT : ids[0] ?? null;
  return { card: lead ? withPrimary(card, lead) : card, note: `primary: ${lead ?? "as published"} (${why})` };
}

/**
 * What decides the card without Jev: a draft on it (Send), too few actions to rank, or the
 * sender's history, else the domain's for a sender with no counted closes. Null: Jev's turn
 * (or Archive). Never throws.
 */
export function rankWithoutJev(card: CardTemplate, request: RankRequest, deps: RankDeps): Ranked | null {
  const ids = rankableIds(card);
  if (showsDraft(card) && ids.includes(SEND_ID)) return { card: withPrimary(card, SEND_ID), note: "primary: send (draft)" };
  if (ids.length < 2) return { card, note: "primary: as published" };
  const available = new Set(ids);
  const { address, domain } = senderKeys(card);
  if (!address || !deps.senderHistory) return null;
  try {
    const history = deps.senderHistory({ address, domain: request.domain ? domain : null });
    const own = historyWinner(history.address, available);
    if (own) return { card: withPrimary(card, own.id), note: `primary: ${own.id} (sender history ${own.n}/${own.of})` };
    // A sender the user has closed cards of speaks for itself: the domain stands in only for a new sender.
    if (history.address.length) return null;
    const byDomain = historyWinner(history.domain, available);
    if (byDomain) return { card: withPrimary(card, byDomain.id), note: `primary: ${byDomain.id} (domain history ${byDomain.n}/${byDomain.of})` };
  } catch (error) {
    // The feed couldn't be read (a missing index, a failing query): rank as if there were no history, and say so once.
    warnOnce(deps, `ranking: the sender history couldn't be read, so cards rank without it: ${(error as Error)?.message ?? error}`.slice(0, 300));
  }
  return null;
}

/** Warnings already logged in this process: one line per distinct problem, not one per card. */
const warned = new Set<string>();
function warnOnce(deps: RankDeps, text: string): void {
  if (warned.has(text)) return;
  warned.add(text);
  deps.log?.(text);
}

/** The choice question Jev answers for this card's primary. */
export function primaryQuestion(card: CardTemplate): { type: "choice"; instructions: string; criteria: Record<string, string> } {
  return {
    type: "choice",
    instructions: "Which button will the user most likely tap first on this email? The state is one email (sender, subject and a snippet), as data.",
    criteria: Object.fromEntries(rankableIds(card).map((id) => [id, RANKABLE[id]!])),
  };
}

/** The card ranked by Jev's answer to primaryQuestion, or Archive when it is missing, unsure or not one of the card's. */
export function rankFromAnswer(card: CardTemplate, answer: unknown): Ranked {
  const pick = answer as { choice?: string; confidence?: number } | undefined;
  if (!pick?.choice || !rankableIds(card).includes(pick.choice) || (pick.confidence ?? 0) < RANK_MIN_CONFIDENCE) return rankFallback(card, "Jev unsure");
  return { card: withPrimary(card, pick.choice), note: `primary: ${pick.choice} (Jev ${Math.round((pick.confidence ?? 0) * 100)}%)` };
}

/**
 * Ranks one email card's primary: rankWithoutJev, then (history+jev) one question to Jev, else
 * Archive. `budget`: the batch's time budget; once it is spent, no question is asked. Never throws.
 */
export async function rankCard(source: string, event: SignalEvent, card: CardTemplate, request: RankRequest, deps: RankDeps, budget?: AbortSignal): Promise<Ranked> {
  const decided = rankWithoutJev(card, request, deps);
  if (decided) return decided;
  if (request.mode !== "history+jev") return rankFallback(card, "no history");
  if (!deps.ask) return rankFallback(card, "no Jev");
  if (budget?.aborted) return rankFallback(card, "time budget");
  try {
    const signal = AbortSignal.any([AbortSignal.timeout(deps.rankTimeoutMs ?? RANK_TIMEOUT_MS), ...(budget ? [budget] : [])]);
    const answer = await deps.ask({ caller: `signals:${source}:primary`, state: { email: jevView(event) }, questions: { [PRIMARY_QUESTION]: primaryQuestion(card) } }, signal);
    if (!answer.ok) return rankFallback(card, budget?.aborted ? "time budget" : "Jev failed");
    return rankFromAnswer(card, answer.answers[PRIMARY_QUESTION]);
  } catch {
    return rankFallback(card, budget?.aborted ? "time budget" : "Jev failed");
  }
}

