// What waits on the user, read for Needs you (src/needs-you/marks.ts), with
// the conversation each ask marks and whether it pushes. The push rules:
//
// - a pending BB question or approval pushes when BB doesn't push it itself:
//   the thread is hidden and not muted. That covers Main, a hidden worker,
//   and any other thread the Bot owns that raised a mark on a conversation (a
//   runner, a thread a worker started); a worker's approval is left to
//   Studio's own approval push;
// - a conversation's mark pushes when the agent raised it (bot_needs_you),
//   not when the user marked it themselves, and not when the conversation is
//   muted. A mark a waiting thread raised is that thread's pending
//   interaction, read as an ask of its own;
// - an area's item that needs the user pushes, about the conversation its
//   area reports into (else the Bot's Main), unless that one is muted.
//
// Null when any source can't be read: unknown, so nothing clears. `checked`
// names the threads whose interactions were read (or that are gone): only
// their marks may clear.
import { conversationTitle, type BotThreadRecord, type ThreadFacts } from "../bot/threads";
import { nudgeReason } from "../bot/nudge";
import { isWorkerApproval, type Interaction } from "../worker-approvals";
import type { NeedsYouAsk } from "./marks";

/**
 * An area's open item that needs the user. `areaId`, `taskId`: the area and
 * the task behind it, which Handled closes; `tellThread`: the thread that
 * keeps the area (a runner's own), told when the user handles it.
 */
export type AreaAsk = { threadId: string; ref: string; area: string; item: string; at: number; areaId: string; taskId: string | null; tellThread: string };
export type NeedsYouMark = { threadId: string; source: string; reason: string; at: number };
export type AskRead = { asks: NeedsYouAsk[]; checked: Set<string> };

/** An area's mark on a conversation: its source names the area item, not a thread. */
export const AREA_SOURCE = "area:";

export interface AskSources {
  bots(): { id: string; mainThreadId: string | null }[];
  /** A Bot's conversations (Main included) and workers that aren't archived. */
  threadsOf(botId: string): BotThreadRecord[];
  record(threadId: string): BotThreadRecord | null;
  /** Each raiser's mark on a conversation (src/bot/threads.ts needsYouFlags). */
  marks(): NeedsYouMark[];
  /** BB's facts for these threads; a thread BB doesn't have is left out. Throws when BB can't be read. */
  facts(threadIds: readonly string[]): Promise<Map<string, ThreadFacts>>;
  /** A thread's pending interactions; throws when they can't be read. */
  pending(threadId: string): Promise<Interaction[]>;
  /** The user muted the thread's pushes (its own level or a parent's). */
  muted(threadId: string): Promise<boolean>;
  /** Null until the areas can be read. */
  areaAsks(): AreaAsk[] | null;
  /** The Bot a thread belongs to. */
  botOf(threadId: string): string | null;
}

const OWN_MARKS = new Set(["bot", "user"]);

/**
 * A plugin ask's own id (src/needs-you/plugin-asks.ts askPayload): the same
 * ask keeps it when its form opens again with a new interaction id.
 */
function refOf(interaction: Interaction): { ref?: string } {
  const payload = interaction.payload as { kind?: string; data?: { ref?: unknown } } | undefined;
  return payload?.kind === "plugin" && typeof payload.data?.ref === "string" && payload.data.ref ? { ref: payload.data.ref } : {};
}

/** A thread to read pending interactions in: whose Bot, which conversation a push opens, and how it is titled. */
type Watched = { threadId: string; botId: string; conversation: string | null; worker: boolean; title: (fact: ThreadFacts) => string };

/** Every open ask now; the threads behind marks they raised are read too, so an answered one clears. */
export async function readAsks(sources: AskSources): Promise<AskRead | null> {
  const areas = sources.areaAsks();
  if (!areas) return null;
  const bots = sources.bots();
  const mainOf = new Map(bots.map((bot) => [bot.id, bot.mainThreadId]));
  const live = (threadId: string | null) => {
    const rec = threadId ? sources.record(threadId) : null;
    return rec?.kind === "conversation" && rec.archivedAt === null ? rec : null;
  };
  const unlessMuted = async (threadId: string | null) => (threadId && !(await sources.muted(threadId)) ? threadId : null);

  const watched = new Map<string, Watched>();
  for (const bot of bots) {
    for (const rec of sources.threadsOf(bot.id)) {
      watched.set(rec.threadId, {
        threadId: rec.threadId, botId: rec.botId, worker: rec.kind === "worker",
        conversation: rec.kind === "conversation" ? rec.threadId : live(rec.ownerConversationId)?.threadId ?? mainOf.get(rec.botId) ?? null,
        title: (fact) => (rec.kind === "conversation" ? conversationTitle(rec, fact) : rec.title?.trim() || fact.title?.trim() || "Worker"),
      });
    }
  }

  const asks: NeedsYouAsk[] = [];
  for (const mark of sources.marks()) {
    const rec = live(mark.threadId);
    if (!rec) continue;
    if (mark.source.startsWith(AREA_SOURCE)) continue;
    if (OWN_MARKS.has(mark.source)) {
      asks.push({
        kind: "flag", botId: rec.botId, threadId: rec.threadId, source: mark.source, conversation: conversationTitle(rec, undefined),
        reason: mark.reason, at: mark.at, pushTo: mark.source === "user" ? null : await unlessMuted(rec.threadId),
      });
    } else if (!watched.has(mark.source)) {
      // A thread the Bot owns that isn't one of its conversations or workers (a runner, a thread a worker started).
      watched.set(mark.source, { threadId: mark.source, botId: rec.botId, worker: false, conversation: rec.threadId, title: (fact) => fact.title?.trim() || fact.titleFallback?.trim() || "A thread" });
    }
  }

  let facts: Map<string, ThreadFacts>;
  try { facts = await sources.facts([...watched.keys()]); } catch { return null; }
  const checked = new Set<string>();
  for (const thread of watched.values()) {
    const fact = facts.get(thread.threadId);
    checked.add(thread.threadId);
    // Gone from BB, or nothing pending: no ask here.
    if (!fact?.hasPendingInteraction) continue;
    let pending: Interaction[];
    try { pending = await sources.pending(thread.threadId); } catch { return null; }
    const title = thread.title(fact);
    for (const interaction of pending) {
      const pushes = fact.visibility === "hidden" && !(thread.worker && isWorkerApproval(interaction));
      asks.push({
        kind: "ask", botId: thread.botId, threadId: thread.threadId, conversation: thread.conversation, interactionId: interaction.id, ...refOf(interaction), title,
        label: nudgeReason({ id: thread.threadId, title }, interaction as never),
        pushTo: pushes && !(await sources.muted(thread.threadId)) ? thread.conversation : null,
      });
    }
  }

  for (const area of areas) {
    const botId = sources.botOf(area.threadId);
    const conversation = live(area.threadId)?.threadId ?? (botId ? mainOf.get(botId) ?? null : null);
    asks.push({ kind: "area", botId, ...area, conversation, pushTo: await unlessMuted(conversation) });
  }
  return { asks, checked };
}
