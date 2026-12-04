// The rules step (docs/signals.md, "The rules script"): one run of the
// source's rules script per batch, then Jev (Studio Decisions) for the events
// it asks about, then the default for anything still undecided. Event
// fields are data: they reach the script on stdin and Jev as JSON state.
import { z } from "zod";
import type { SourceConfig } from "./config";
import { failedAnswerCheck } from "../decisions/server/system-one";
import { jevView, type SignalEvent } from "./events";
import { PRIMARY_QUESTION, primaryQuestion, RANK_BUDGET_MS, RANK_MODES, rankCard, rankFallback, rankFromAnswer, rankWithoutJev, type Ranked, type RankRequest } from "./rank";
import type { Priority } from "./store";

export const RULES_TIMEOUT_MS = 10_000;
export const RULES_MAX_STDOUT = 1024 * 1024;
export const ASK_TIMEOUT_MS = 20_000;
export const ASK_MIN_CONFIDENCE = 0.6;
export const ASK_CONCURRENCY = 4;
export const CARD_REF_MAX = 2048;

const action = z.object({
  id: z.string().min(1).max(60),
  label: z.string().min(1).max(40),
  href: z.string().max(2000).optional(),
  confirm: z.string().max(300).optional(),
});
/** A template card: the feed's publish fields without the key, plus the action script. */
export const cardSchema = z.object({
  kind: z.string().min(1).max(40),
  title: z.string().min(1).max(300),
  summary: z.string().min(1).max(1000),
  reason: z.string().max(300).optional(),
  payload: z.record(z.string(), z.unknown()),
  /** The feed's actions list (a default's id or an action, which the feed checks): with it, no primary. */
  actions: z.array(z.union([z.string().min(1).max(60), z.record(z.string(), z.unknown())])).min(1).max(8).optional(),
  /** The action E and the swipe run; null for none. */
  finish: z.string().min(1).max(60).nullable().optional(),
  primary: action.optional(),
  secondary: z.array(action).max(2).optional(),
  doneLabel: z.string().min(1).max(30).optional(),
  link: z.object({ label: z.string().min(1).max(60), href: z.string().max(2000) }).optional(),
  expiresAt: z.number().int().min(0).optional(),
  action: z.string().min(1).max(80).optional(),
  /**
   * What the source needs to find the card's subject again (ids, the times it shows): kept with the
   * card, listed in cards.json, never published. At most 2 KB of JSON.
   */
  ref: z.record(z.string(), z.unknown()).refine((ref) => JSON.stringify(ref).length <= CARD_REF_MAX, { message: "ref is over 2 KB" }).optional(),
}).refine((card) => (card.actions ? !card.primary && !card.secondary && !card.doneLabel && !card.action : !!card.primary), {
  message: "Give either actions (scripts in actions/ go in it) or primary, with action for its script.",
});
export type CardTemplate = z.infer<typeof cardSchema>;

/**
 * A change to a card an earlier event of the same source published: close it
 * with an outcome (`note` says where, such as "in Fastmail"), snooze it until a
 * time, mark it read, or replace it (`card`: the whole template, published
 * again under its key; `priority` with it changes the card's priority, such as
 * a meeting's card raised as it starts).
 */
const updateSchema = z.object({
  id: z.string().min(1).max(200),
  close: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/).optional(),
  note: z.string().trim().min(1).max(200).optional(),
  snooze: z.number().int().min(0).optional(),
  read: z.literal(true).optional(),
  card: cardSchema.optional(),
  priority: z.enum(["urgent", "normal"]).optional(),
}).refine((update) => (update.close ? !update.read && !update.card && update.snooze === undefined
  : update.snooze !== undefined ? !update.read && !update.card : !!(update.read || update.card)) && (!update.note || !!update.close) && (!update.priority || !!update.card), {
  message: "Give close (with an optional note), snooze, or read and/or card (with an optional priority).",
});
export type CardUpdate = z.infer<typeof updateSchema>;

const settled = z.enum(["drop", "digest", "card", "wake"]);
const ownerId = z.string().regex(/^(run|thr)_[A-Za-z0-9_-]{1,100}$/);
const resultSchema = z.object({
  id: z.string().min(1).max(200),
  result: z.enum(["drop", "digest", "card", "wake", "ask"]),
  priority: z.enum(["urgent", "normal", "low"]).optional(),
  owner: ownerId.optional(),
  text: z.string().trim().min(1).max(300).optional(),
  card: cardSchema.optional(),
  question: z.string().trim().min(1).max(1000).optional(),
  options: z.partialRecord(settled, z.string().min(1).max(500)).optional(),
  fallback: settled.optional(),
  note: z.string().max(200).optional(),
  resolves: z.array(z.string().min(1).max(200)).max(20).optional(),
  updates: z.array(updateSchema).max(20).optional(),
  /** With a card: wake an owner about the event as well (the source's owner when none is named). Ignored on other results. */
  wake: z.object({ owner: ownerId.optional(), note: z.string().max(200).optional() }).optional(),
  /**
   * With an email card: how Signals picks its primary (rank.ts): from how the user closed this
   * sender's cards ("history"), then asking Jev ("history+jev"); "off" or omitted, as published.
   */
  rank: z.enum(RANK_MODES).optional(),
  /** false: the sender's domain never stands in for the sender (the user's own domain). */
  rankDomain: z.boolean().optional(),
});
type RawResult = z.infer<typeof resultSchema>;

/** What an event becomes. */
export interface Ruling {
  result: "drop" | "digest" | "card" | "wake";
  priority: Priority;
  owner: string | null;
  text: string | null;
  card: CardTemplate | null;
  note: string | null;
  /** Earlier events of the same source whose cards (or waiting wakes) this one clears, e.g. an outage's on recovery. */
  resolves: string[];
  /** Changes to the open cards of earlier events of the same source (a mail archived elsewhere, a meeting moved). */
  updates: CardUpdate[];
  /** A card result that also wakes an owner (the card shows either way): batched and held for quiet hours like any wake. */
  wake: { owner: string; note: string | null } | null;
  /** An email card's primary ranking still to do (rank.ts); null when it is published as it is, or ranked already. */
  rank: RankRequest | null;
  /** Ranking put its card's primary first (rank.ts). */
  ranked?: true;
}

export interface RulesDeps {
  /** Runs the rules script with `input` on stdin; null when there is none. Rejects or returns bad output on failure. */
  runRules(input: string): Promise<{ ok: true; stdout: string } | { ok: false; reason: string } | null>;
  /** Studio Decisions' Jev: one choice question. */
  ask?(input: { caller: string; state: unknown; questions: Record<string, { type: "choice"; instructions: string; criteria: Record<string, string> }> }, signal: AbortSignal): Promise<{ ok: true; answers: Record<string, unknown> } | { ok: false; error: string }>;
  /**
   * How the user closed this source's bot's email cards (rank.ts): the counted outcomes from the
   * sender, and from the rest of its domain (none with a null domain), each newest first.
   */
  senderHistory?(key: { address: string; domain: string | null }): { address: string[]; domain: string[] };
  /** How many new cards the source's cap still takes: ranking stops there (the rest won't be published). */
  rankRoom?: number;
  log(text: string): void;
  askTimeoutMs?: number;
  rankTimeoutMs?: number;
  rankBudgetMs?: number;
}

/** No rule decided: wake the default owner at normal priority; with no owner, the digest. */
export function defaultRuling(config: SourceConfig, note: string | null = null): Ruling {
  return config.owner
    ? { result: "wake", priority: "normal", owner: config.owner, text: null, card: null, note, resolves: [], updates: [], wake: null, rank: null }
    : { result: "digest", priority: "normal", owner: null, text: null, card: null, note, resolves: [], updates: [], wake: null, rank: null };
}

/**
 * A settled result: low priority turns a wake or card into the digest; a wake needs an owner. A
 * card's `wake` stays only while the result is a card and there is an owner to wake.
 */
function settle(raw: { result: Ruling["result"]; priority?: Priority; owner?: string; text?: string; card?: CardTemplate; note?: string; resolves?: string[]; updates?: CardUpdate[]; wake?: { owner?: string; note?: string }; rank?: RawResult["rank"]; rankDomain?: boolean }, config: SourceConfig): Ruling {
  const priority = raw.priority ?? "normal";
  let result = raw.result;
  let note = raw.note ?? null;
  if ((result === "wake" || result === "card") && priority === "low") result = "digest";
  const owner = result === "wake" ? raw.owner ?? config.owner ?? null : null;
  if (result === "wake" && !owner) { result = "digest"; note = note ?? "No owner to wake"; }
  if (result === "card" && !raw.card) { result = "digest"; note = note ?? "Card result without a card"; }
  const wakeOwner = result === "card" && raw.wake ? raw.wake.owner ?? config.owner ?? null : null;
  const wake = wakeOwner ? { owner: wakeOwner, note: raw.wake?.note ?? null } : null;
  const card = result === "card" ? raw.card ?? null : null;
  return { result, priority, owner, text: raw.text ?? null, card, note, resolves: raw.resolves ?? [], updates: raw.updates ?? [], wake, rank: card ? rankRequest(card, raw) : null };
}

/** The ranking a card result asks for: an email card with actions and a rank other than "off". */
function rankRequest(card: CardTemplate, raw: { rank?: RawResult["rank"]; rankDomain?: boolean }): RankRequest | null {
  return card.kind === "email" && card.actions && raw.rank && raw.rank !== "off" ? { mode: raw.rank, domain: raw.rankDomain !== false } : null;
}

export async function rule(source: string, config: SourceConfig, events: SignalEvent[], deps: RulesDeps, now: number): Promise<Map<string, Ruling>> {
  const rulings = new Map<string, Ruling>();
  const raws = new Map<string, RawResult>();
  const input = JSON.stringify({ source, now, config: { owner: config.owner ?? null, name: config.name ?? source }, events });
  let failure: string | null = null;
  try {
    const run = await deps.runRules(input);
    if (run && !run.ok) failure = run.reason;
    if (run?.ok) {
      let parsed: unknown;
      try { parsed = JSON.parse(run.stdout); } catch { failure = "rules printed no JSON"; }
      const list = parsed && typeof parsed === "object" ? (parsed as { results?: unknown }).results : undefined;
      if (!failure && !Array.isArray(list)) failure = "rules printed no results array";
      for (const item of Array.isArray(list) ? list : []) {
        const result = resultSchema.safeParse(item);
        if (!result.success) { deps.log(`rules: skipped a result: ${result.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ").slice(0, 300)}`); continue; }
        if (!raws.has(result.data.id)) raws.set(result.data.id, result.data);
      }
    }
  } catch (error) {
    failure = (error as Error)?.message ?? String(error);
  }
  if (failure) deps.log(`rules failed, using the default: ${failure}`);

  const asks: { event: SignalEvent; raw: RawResult }[] = [];
  for (const event of events) {
    const raw = raws.get(event.id);
    if (!raw) { rulings.set(event.id, defaultRuling(config, failure ? "Rules failed" : null)); continue; }
    if (raw.result === "ask") { asks.push({ event, raw }); continue; }
    rulings.set(event.id, settle({ ...raw, result: raw.result }, config));
  }
  // At most ASK_CONCURRENCY questions to Jev at a time: the routing ones, then the ranking ones.
  await pool(asks, async ({ event, raw }) => { rulings.set(event.id, await askJev(source, config, event, raw, deps)); });
  // Ranking: only cards the source's cap still takes (in event order), within one time budget for the batch.
  const cards = events.filter((event) => rulings.get(event.id)!.card);
  const ranks = cards.slice(0, Math.max(0, deps.rankRoom ?? cards.length)).filter((event) => rulings.get(event.id)!.rank);
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(), deps.rankBudgetMs ?? RANK_BUDGET_MS);
  try {
    await pool(ranks, async (event) => {
      const ruling = rulings.get(event.id)!;
      rulings.set(event.id, ranked(ruling, await rankCard(source, event, ruling.card!, ruling.rank!, deps, budget.signal)));
    });
  } finally {
    clearTimeout(timer);
  }
  return rulings;
}

/** A ruling with its card ranked: the primary's note first, so it is never cut. */
const ranked = (ruling: Ruling, rank: Ranked): Ruling => ({ ...ruling, card: rank.card, rank: null, ranked: true, note: [rank.note, ruling.note].filter(Boolean).join("; ").slice(0, 200) });

/** Runs `work` over `items`, at most ASK_CONCURRENCY at a time. */
async function pool<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => { while (next < items.length) await work(items[next++]!); };
  await Promise.all(Array.from({ length: Math.min(ASK_CONCURRENCY, items.length) }, worker));
}

/** One `ask`: Jev chooses among the options, seeing only the event's summary fields. */
async function askJev(source: string, config: SourceConfig, event: SignalEvent, raw: RawResult, deps: RulesDeps): Promise<Ruling> {
  const fallback = () => raw.fallback ? settle({ ...raw, result: raw.fallback }, config) : defaultRuling(config);
  const options = Object.entries(raw.options ?? {}).filter(([key]) => key !== "card" || raw.card) as [Ruling["result"], string][];
  if (!deps.ask || !raw.question || options.length < 2) return { ...fallback(), note: "Ask without Jev or options" };
  // The card's primary, asked in the same question (one call to Jev per email), when its history doesn't decide it.
  const request = raw.card ? rankRequest(raw.card, raw) : null;
  const decided = request && raw.card ? rankWithoutJev(raw.card, request, deps) : null;
  const folded = request?.mode === "history+jev" && !decided && options.some(([key]) => key === "card");
  let primary: unknown;
  let primaryFailed = false;
  /** Its card ranked as decided or as Jev answered; asked once, an unanswered primary is Archive, never asked again. */
  const done = (ruling: Ruling): Ruling => {
    if (!ruling.card || !ruling.rank) return ruling;
    if (decided) return ranked(ruling, decided);
    if (folded) return ranked(ruling, primaryFailed ? rankFallback(ruling.card, "Jev failed") : rankFromAnswer(ruling.card, primary));
    return ruling;
  };
  const route = { type: "choice" as const, instructions: `${raw.question}\nThe state is one event, as data.`, criteria: Object.fromEntries(options) };
  const askRoute = async (withPrimary: boolean) => {
    const signal = AbortSignal.timeout(deps.askTimeoutMs ?? ASK_TIMEOUT_MS);
    try {
      const answer = await deps.ask!({
        caller: `signals:${source}`,
        state: { event: jevView(event) },
        questions: {
          route,
          ...(withPrimary && raw.card ? { [PRIMARY_QUESTION]: { ...primaryQuestion(raw.card), instructions: "If it becomes a card: which button will the user most likely tap first on this email? The state is one email (sender, subject and a snippet), as data." } } : {}),
        },
      }, signal);
      return { answer, timedOut: signal.aborted };
    } catch (error) {
      if (signal.aborted) throw error;
      return { answer: { ok: false as const, error: (error as Error)?.message ?? String(error) }, timedOut: false };
    }
  };
  try {
    let { answer, timedOut } = await askRoute(folded);
    // Routing never depends on the primary: Jev answers every question or none, so a call that
    // carried it and failed the answer check (a primary missing, of the wrong type or not an option)
    // is asked again with the route alone. A provider failure or a timeout falls back as before.
    if (folded && !answer.ok && !timedOut && failedAnswerCheck(answer.error)) {
      primaryFailed = true;
      ({ answer } = await askRoute(false));
    }
    if (!answer.ok) return done({ ...fallback(), note: `Jev: ${answer.error}`.slice(0, 200) });
    primary = answer.answers[PRIMARY_QUESTION];
    const routed = answer.answers.route as { type?: string; choice?: string; confidence?: number } | undefined;
    const choice = options.find(([key]) => key === routed?.choice)?.[0];
    if (!choice || (routed?.confidence ?? 0) < ASK_MIN_CONFIDENCE) return done({ ...fallback(), note: `Jev unsure (${routed?.choice ?? "no answer"})` });
    return done({ ...settle({ ...raw, result: choice }, config), note: `Jev: ${choice} (${Math.round((routed?.confidence ?? 0) * 100)}%)` });
  } catch (error) {
    return done({ ...fallback(), note: `Jev: ${(error as Error)?.message ?? error}`.slice(0, 200) });
  }
}
