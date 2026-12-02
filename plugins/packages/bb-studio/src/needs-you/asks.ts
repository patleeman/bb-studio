// What waits on the user, read for the Needs you publisher
// (src/needs-you/publisher.ts), with whether each ask pushes and about which
// conversation. The push rules:
//
// - a pending BB question or approval pushes when BB doesn't push it itself:
//   the thread is hidden (Main, a hidden worker), not muted, and it isn't a
//   worker's approval (Studio's own approval push covers those);
// - a conversation's flag pushes when the agent raised it (bot_needs_you),
//   not when the user marked it themselves, and not when the conversation is
//   muted. A flag Studio raised for a waiting thread (its source is that
//   thread) is left out: the thread's pending interaction is the ask;
// - an area's item that needs the user pushes, about the conversation its
//   area reports into (else the Bot's Main), unless that one is muted.
//
// Null when any source can't be read: unknown, so nothing closes.
import { conversationTitle, type BotThreadRecord, type ThreadFacts } from "../bot/threads";
import { nudgeReason } from "../bot/nudge";
import { isWorkerApproval, type Interaction } from "../worker-approvals";
import type { NeedsYouAsk } from "./publisher";

export type AreaAsk = { threadId: string; ref: string; area: string; item: string; at: number };

export interface AskSources {
  bots(): { id: string; mainThreadId: string | null }[];
  /** A Bot's conversations (Main included) and workers that aren't archived. */
  threadsOf(botId: string): BotThreadRecord[];
  record(threadId: string): BotThreadRecord | null;
  facts(threadIds: readonly string[]): Promise<Map<string, ThreadFacts>>;
  /** A thread's pending interactions. */
  pending(threadId: string): Promise<Interaction[]>;
  /** The user muted the thread's pushes (its own level or a parent's). */
  muted(threadId: string): Promise<boolean>;
  /** Null until the areas can be read. */
  areaAsks(): AreaAsk[] | null;
  /** The Bot a thread belongs to. */
  botOf(threadId: string): string | null;
}

/** The flag sources that count: the agent's ("bot", or none on an old row) and the user's own mark. */
const ownFlag = (source: string | null) => source === null || source === "bot" || source === "user";

export async function readAsks(sources: AskSources): Promise<NeedsYouAsk[] | null> {
  const areas = sources.areaAsks();
  if (!areas) return null;
  const bots = sources.bots();
  const threads = bots.flatMap((bot) => sources.threadsOf(bot.id));
  let facts: Map<string, ThreadFacts>;
  try { facts = await sources.facts(threads.map((rec) => rec.threadId)); } catch { return null; }
  const mainOf = new Map(bots.map((bot) => [bot.id, bot.mainThreadId]));
  const live = (threadId: string | null) => {
    const rec = threadId ? sources.record(threadId) : null;
    return rec?.kind === "conversation" && rec.archivedAt === null ? rec.threadId : null;
  };
  /** The conversation a push about this thread opens: its own, a worker's owner, else the Bot's Main. */
  const conversationOf = (rec: BotThreadRecord) => (rec.kind === "conversation" ? rec.threadId : live(rec.ownerConversationId) ?? mainOf.get(rec.botId) ?? null);
  const unlessMuted = async (threadId: string | null) => (threadId && !(await sources.muted(threadId)) ? threadId : null);
  const asks: NeedsYouAsk[] = [];

  for (const rec of threads) {
    if (rec.kind === "conversation" && rec.needsYou && ownFlag(rec.needsYou.source)) {
      asks.push({
        kind: "flag", botId: rec.botId, threadId: rec.threadId, conversation: conversationTitle(rec, facts.get(rec.threadId)),
        reason: rec.needsYou.reason, at: rec.needsYou.at,
        pushTo: rec.needsYou.source === "user" ? null : await unlessMuted(rec.threadId),
      });
    }
    const fact = facts.get(rec.threadId);
    if (!fact?.hasPendingInteraction) continue;
    let pending: Interaction[];
    try { pending = await sources.pending(rec.threadId); } catch { return null; }
    const title = rec.kind === "conversation" ? conversationTitle(rec, fact) : rec.title?.trim() || fact.title?.trim() || "Worker";
    for (const interaction of pending) {
      const pushes = fact.visibility === "hidden" && !(rec.kind === "worker" && isWorkerApproval(interaction));
      asks.push({
        kind: "ask", botId: rec.botId, threadId: rec.threadId, interactionId: interaction.id, title,
        label: nudgeReason({ id: rec.threadId, title }, interaction as never),
        pushTo: pushes && !(await sources.muted(rec.threadId)) ? conversationOf(rec) : null,
      });
    }
  }

  for (const area of areas) {
    const botId = sources.botOf(area.threadId);
    const conversation = live(area.threadId) ?? (botId ? mainOf.get(botId) ?? null : null);
    asks.push({ kind: "area", botId, ...area, pushTo: await unlessMuted(conversation) });
  }
  return asks;
}
