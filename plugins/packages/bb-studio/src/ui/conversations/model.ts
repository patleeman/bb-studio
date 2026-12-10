// The Bot sidebar's rules (round 6, with the brief's switcher), pure so they
// are tested directly (model.test.ts): the space dots at the bottom, which
// Bot a switch goes to, where the main view lands after a switch, and the
// rows: the server's view (bot_threads_view) with BB's live thread state on
// top, so a spinner or a question shows the moment BB knows.
import type { PluginThreadActionTarget } from "@get-bb/plugin-sdk/app";
import type { BotSpace, ConversationRow, WorkerRow } from "../../bot/threads-contract";
import { compareWorkers, workerDone } from "../../worker-order";

/** What BB's live sidebar view says about a thread (experimental_useSidebarThreads). */
export interface LiveThread {
  id: string;
  status?: string;
  runtimeStatus?: string;
  queuedMessageCount?: number;
  queuedWork?: string | boolean | null;
  activeBackgroundAgentCount?: number;
  activity?: {
    workflows?: number;
    backgroundAgents?: number;
    backgroundCommands?: number;
    planMode?: number;
  } | null;
  hasPendingInteraction?: boolean;
  updatedAt?: number;
  displayTitle?: string;
  /** The agent provider it runs on. */
  providerId?: string;
}

const BUSY = new Set(["starting", "active", "stopping", "provisioning", "pending"]);
const hasQueuedWork = (thread: LiveThread) =>
  (thread.queuedMessageCount ?? 0) > 0 ||
  (typeof thread.queuedWork === "boolean"
    ? thread.queuedWork
    : typeof thread.queuedWork === "string" && thread.queuedWork !== "" && thread.queuedWork !== "none");
const hasBackgroundActivity = (thread: LiveThread) =>
  (thread.activeBackgroundAgentCount ?? 0) > 0 ||
  (thread.activity?.backgroundAgents ?? 0) > 0 ||
  (thread.activity?.backgroundCommands ?? 0) > 0 ||
  (thread.activity?.workflows ?? 0) > 0;
const idlePending = (thread: LiveThread) => thread.status === "pending" && !hasQueuedWork(thread);
const isBusy = (thread: LiveThread | undefined) =>
  !!thread &&
  (hasBackgroundActivity(thread) ||
    (!idlePending(thread) && (BUSY.has(thread.status ?? "") || BUSY.has(thread.runtimeStatus ?? ""))));

export interface SpaceDot {
  id: string;
  name: string;
  active: boolean;
  /** That Bot has a conversation that needs the user. */
  amber: boolean;
  /** "Chief of Staff, needs you" for the dot's label. */
  label: string;
  /** Its number for "Studio: Show Bot <n>" (Ctrl+Option+<n>), for the first nine. */
  shortcut: number | null;
}

/** One dot per Bot, in order; the current one filled, amber when that Bot needs the user. */
export function spaceDots(bots: readonly Pick<BotSpace, "id" | "name" | "needsYou">[], currentId: string | null): SpaceDot[] {
  const current = bots.some((bot) => bot.id === currentId) ? currentId : bots[0]?.id ?? null;
  return bots.map((bot, index) => ({
    id: bot.id, name: bot.name, active: bot.id === current, amber: bot.needsYou,
    label: `${bot.name}${bot.needsYou ? ", needs you" : ""}${bot.id === current ? " (shown)" : ""}`,
    shortcut: index < 9 ? index + 1 : null,
  }));
}

/** The Bot a switch goes to: by number (Ctrl+Option+1…9, from 1) or a step left or right. Null: nowhere (no wrap). */
export function switchTarget(bots: readonly { id: string }[], currentId: string | null, move: { index: number } | { step: -1 | 1 }): string | null {
  if (!bots.length) return null;
  if ("index" in move) return bots[move.index - 1]?.id ?? null;
  const at = Math.max(0, bots.findIndex((bot) => bot.id === currentId));
  const next = bots[at + move.step];
  return next && next.id !== currentId ? next.id : null;
}

/** A two-finger swipe: horizontal wheel movement adds up until it passes this. */
export const SWIPE_THRESHOLD = 90;
/** Movement stops for this long: the gesture is over and the next one can switch again. */
export const SWIPE_IDLE_MS = 350;

export interface SwipeState { total: number; fired: boolean; lastAt: number }
export const SWIPE_START: SwipeState = { total: 0, fired: false, lastAt: 0 };

/**
 * Adds one wheel event to the gesture. Answers the step to take (one Bot to
 * the right for a leftward swipe of the content, as in Arc) and the state
 * after it. A mostly vertical wheel is scrolling, not a swipe. One switch per
 * gesture.
 */
export function swipeStep(state: SwipeState, event: { deltaX: number; deltaY: number; at: number }): { state: SwipeState; step: -1 | 1 | null } {
  const fresh = event.at - state.lastAt > SWIPE_IDLE_MS ? SWIPE_START : state;
  if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return { state: { ...fresh, lastAt: event.at }, step: null };
  const total = fresh.total + event.deltaX;
  if (fresh.fired || Math.abs(total) < SWIPE_THRESHOLD) return { state: { total, fired: fresh.fired, lastAt: event.at }, step: null };
  return { state: { total: 0, fired: true, lastAt: event.at }, step: total > 0 ? 1 : -1 };
}

/** Where the main view goes after switching to a Bot: its last-open conversation while it is listed, else Main. */
export function landingThread(space: Pick<BotSpace, "mainThreadId"> | null | undefined, last: string | null, listed: ReadonlySet<string> | null): string | null {
  if (last && (!listed || listed.has(last))) return last;
  return space?.mainThreadId ?? null;
}

export interface ConversationLine extends ConversationRow {
  /** The row of the thread in the main view. */
  selected: boolean;
  /** Its last turn failed (BB's live state says error) and nothing runs now. */
  failed?: boolean;
}

/**
 * The conversations with BB's live state on top: running now, or its own
 * question. A thread mirrored from bb keeps the server's state: it is bb's,
 * and the live view only knows the idle copy here. `cleared`: the user just
 * marked it handled or snoozed it here (src/needs-you/ui/dismiss.tsx).
 */
export function conversationLines(rows: readonly ConversationRow[], live: ReadonlyMap<string, LiveThread>, activeThreadId: string | null, cleared: (threadId: string) => boolean = () => false): ConversationLine[] {
  return rows.map((row) => {
    const thread = row.mirrored ? undefined : live.get(row.threadId);
    // BB's waiting question marks the row at once, unless the user set it aside or snoozed it; one the user just cleared here shows none.
    const needsYou = cleared(row.threadId) ? null : row.needsYou ?? (thread?.hasPendingInteraction && !row.needsYouHeld ? { reason: "Asked you a question", at: thread.updatedAt ?? row.updatedAt } : null);
    // BB's updatedAt counts only while it works: the importer moves it without any use.
    const failed = !!thread && !isBusy(thread) && (thread.status === "error" || thread.runtimeStatus === "error");
    return { ...row, running: thread ? isBusy(thread) : row.running, needsYou, failed, updatedAt: isBusy(thread) ? Math.max(row.updatedAt, thread?.updatedAt ?? 0) : row.updatedAt, selected: row.threadId === activeThreadId, providerId: row.providerId ?? live.get(row.threadId)?.providerId ?? null };
  });
}

export interface WorkerLine extends WorkerRow { selected: boolean }

/**
 * Workers with BB's live state on top (a hidden worker isn't in BB's view:
 * the server's state stays; so does a mirrored one's, which is bb's).
 */
export function workerLines(rows: readonly WorkerRow[], live: ReadonlyMap<string, LiveThread>, activeThreadId: string | null): WorkerLine[] {
  return rows.map((row) => {
    const thread = row.mirrored ? undefined : live.get(row.threadId);
    const status = !thread ? row.status : thread.hasPendingInteraction ? "needs-you" : isBusy(thread) ? "running" : thread.status === "error" ? "failed" : row.status === "running" || row.status === "needs-you" ? "done" : row.status;
    return { ...row, status, selected: row.threadId === activeThreadId, providerId: row.providerId ?? live.get(row.threadId)?.providerId ?? null };
  });
}

export function hiddenThreadTarget(row: { threadId: string; projectId: string | null }, state: "running" | "failed" | "idle"): PluginThreadActionTarget | null {
  if (!row.projectId) return null;
  return {
    id: row.threadId, projectId: row.projectId, parentThreadId: null, parentNotifications: "auto", archivedAt: null, pinnedAt: null, sectionId: null, isUnread: false,
    status: state === "running" ? "active" : state === "failed" ? "error" : "idle", environment: null,
  };
}

const MINUTE = 60_000;
/** "now", "4m", "2h", "3d", "5w": a row's time. */
export function shortAge(at: number, now: number): string {
  const ms = Math.max(0, now - at);
  if (ms < MINUTE) return "now";
  if (ms < 60 * MINUTE) return `${Math.floor(ms / MINUTE)}m`;
  if (ms < 24 * 60 * MINUTE) return `${Math.floor(ms / (60 * MINUTE))}h`;
  if (ms < 7 * 24 * 60 * MINUTE) return `${Math.floor(ms / (24 * 60 * MINUTE))}d`;
  return `${Math.floor(ms / (7 * 24 * 60 * MINUTE))}w`;
}

/** Shortens a machine name for compact sidebar pills (e.g. "Alex's Studio Mac" -> "Studio Mac", "buildbox" -> "buildbox"). */
export function shortMachineName(name: string): string {
  const trimmed = name.trim();
  const stripped = trimmed.replace(/^[^'’]+['’]s\s+/i, "").trim();
  return stripped || trimmed;
}

/** A conversation's second line: why it needs the user, else its latest reply, else what it is doing. */
export function secondLine(row: Pick<ConversationLine, "needsYou" | "latest" | "running" | "failed">): { tone: "needs-you" | "running" | "failed" | "quiet"; text: string } {
  if (row.needsYou) return { tone: "needs-you", text: `Needs you: ${row.needsYou.reason}` };
  if (row.running) return { tone: "running", text: row.latest || "Working…" };
  if (row.failed) return { tone: "failed", text: "Last reply failed" };
  return { tone: "quiet", text: row.latest ?? "" };
}

/** "Next run today 1:00 PM", "Next run tomorrow 9:00 AM", "Next run Thu 9:00 AM", "Next run Dec 12, 9:00 AM": a scheduled worker's hover. */
export function nextRunText(at: number | null, now: number): string {
  if (at === null) return "Next run not known yet";
  const when = new Date(at), today = new Date(now);
  const time = when.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  const days = Math.round((new Date(when).setHours(0, 0, 0, 0) - new Date(today).setHours(0, 0, 0, 0)) / 86_400_000);
  const day = days <= 0 ? "today" : days === 1 ? "tomorrow" : days < 7 ? when.toLocaleDateString("en-US", { weekday: "short" }) : `${when.toLocaleDateString("en-US", { month: "short", day: "numeric" })},`;
  return `Next run ${day} ${time}`;
}

/** "3 done": the sidebar's folded workers row. */
export const doneLabel = (count: number): string => `${count} done`;

/** A worker in the sidebar's nest, with the workers it started under it. */
export interface WorkerNode<Worker> { row: Worker; children: WorkerNode<Worker>[] }

/** How many workers a toggle or fold stands for, how many run, how many need the user. */
export interface WorkerCounts { total: number; running: number; needsYou: number }

/** The workers under one conversation row (or under "Other workers"), and what its toggle shows while closed. */
export interface WorkerNest<Worker> extends WorkerCounts {
  nodes: WorkerNode<Worker>[];
}

type NestedWorker = Pick<WorkerRow, "threadId" | "status" | "updatedAt" | "schedule" | "ownerConversationId" | "spawnedBy" | "nestUnder">;

/**
 * The sidebar's workers nested under their conversations, one list each:
 * each worker under the worker that started it when that one is listed too,
 * and each top worker under its conversation's row (the server's
 * `nestUnder`, else its owner when that is listed). Workers whose
 * conversation has no row go to `other`. Each level is in compareWorkers'
 * order (src/worker-order.ts), with BB's live state on top.
 */
export function workerNests<Worker extends NestedWorker>(conversations: readonly { threadId: string }[], workers: readonly Worker[]): { nests: Map<string, WorkerNest<Worker>>; other: WorkerNest<Worker> | null } {
  const listed = new Set(conversations.map((row) => row.threadId));
  const nodes = new Map(workers.map((row) => [row.threadId, { row, children: [] as WorkerNode<Worker>[] }]));
  // A worker's parent: the listed worker that started it, unless that loops back to it.
  const parentOf = (row: Worker): string | null => {
    const seen = new Set([row.threadId]);
    let at = row.spawnedBy ?? null;
    while (at && nodes.has(at)) {
      if (seen.has(at)) return null;
      seen.add(at);
      at = nodes.get(at)!.row.spawnedBy ?? null;
    }
    return row.spawnedBy && nodes.has(row.spawnedBy) ? row.spawnedBy : null;
  };
  const roots: WorkerNode<Worker>[] = [];
  for (const node of [...nodes.values()].sort((a, b) => compareWorkers(a.row, b.row))) {
    const parent = parentOf(node.row);
    if (parent) nodes.get(parent)!.children.push(node);
    else roots.push(node);
  }
  const nests = new Map<string, WorkerNest<Worker>>();
  let other: WorkerNest<Worker> | null = null;
  const empty = (): WorkerNest<Worker> => ({ nodes: [], total: 0, running: 0, needsYou: 0 });
  for (const root of roots) {
    const home = root.row.nestUnder !== undefined ? root.row.nestUnder : root.row.ownerConversationId;
    const key = home && listed.has(home) ? home : null;
    const nest = key ? nests.get(key) ?? nests.set(key, empty()).get(key)! : (other ??= empty());
    nest.nodes.push(root);
    for (const each of subtree(root)) count(nest, each.status);
  }
  return { nests, other };
}

function count(counts: WorkerCounts, status: WorkerRow["status"]): void {
  counts.total += 1;
  if (status === "running") counts.running += 1;
  if (status === "needs-you") counts.needsYou += 1;
}

/** A worker and every worker under it. */
export function subtree<Worker>(node: WorkerNode<Worker>): Worker[] {
  return [node.row, ...node.children.flatMap(subtree)];
}

/** A fold holds at least this many workers; fewer show as they are (a fold of one takes the same row). */
export const FOLD_MIN = 2;

/**
 * One level of a nest: the workers shown (not done, or with such a worker
 * under them: running, waiting, or with a next run) and the done rest,
 * folded into "N done" with the count of every worker they hold. Fewer than
 * FOLD_MIN done: nothing folds.
 */
export function foldLevel<Worker extends Pick<WorkerRow, "status" | "schedule">>(nodes: readonly WorkerNode<Worker>[]): { shown: WorkerNode<Worker>[]; done: WorkerNode<Worker>[]; doneCount: number } {
  const live = (node: WorkerNode<Worker>) => subtree(node).some((row) => !workerDone(row));
  const done = nodes.filter((node) => !live(node));
  const doneCount = done.reduce((sum, node) => sum + subtree(node).length, 0);
  if (doneCount < FOLD_MIN) return { shown: [...nodes], done: [], doneCount: 0 };
  return { shown: nodes.filter(live), done, doneCount };
}

/** The toggle's label: "3 workers, 1 running, 1 needs you". */
export function nestLabel(nest: WorkerCounts): string {
  return [`${nest.total} ${nest.total === 1 ? "worker" : "workers"}`, nest.running ? `${nest.running} running` : "", nest.needsYou ? `${nest.needsYou} ${nest.needsYou === 1 ? "needs" : "need"} you` : ""].filter(Boolean).join(", ");
}

export interface SummarySection {
  /** "Decisions", "Left open", "Made"; "" for text before the first heading. */
  heading: string;
  items: string[];
  /** The items were bullets. */
  list: boolean;
}

const inline = (text: string) => text.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").trim();

/**
 * A finished conversation's summary as the card shows it: sections under a
 * bold line or a heading ("**Decisions**", "## Left open"), each with its
 * bullets, paragraphs or quoted lines. Plain text, no markdown rendering.
 */
export function summarySections(markdown: string): SummarySection[] {
  const sections: SummarySection[] = [];
  let current: SummarySection | null = null;
  const open = (heading: string) => { current = { heading, items: [], list: false }; sections.push(current); return current; };
  for (const raw of markdown.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const heading = /^(?:#{1,6}\s+(.+?)|\*\*([^*]+?)\*\*:?)\s*(?:\((.*)\))?$/.exec(line);
    if (heading) { open(inline(heading[1] ?? heading[2] ?? "")); continue; }
    const section: SummarySection = current ?? open("");
    const bullet = /^(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    const quote = /^>\s?(.*)$/.exec(line);
    if (bullet) { section.items.push(inline(bullet[1]!)); section.list = true; }
    else if (quote) { if (quote[1]!.trim()) section.items.push(inline(quote[1]!)); }
    else section.items.push(inline(line));
  }
  return sections.filter((section) => section.items.length || section.heading);
}

/** A failure is history after this long: grey on the older list, not red. */
export const STALE_FAILURE_MS = 7 * 24 * 60 * 60_000;
export const staleFailure = (row: Pick<WorkerRow, "status" | "updatedAt">, now: number): boolean => row.status === "failed" && now - row.updatedAt > STALE_FAILURE_MS;

/** The Conversations page's address under the Studio panel. */
export const OLDER_SUBPATH = "conversations";
export const olderPath = (botId: string | null) => `${OLDER_SUBPATH}${botId ? `/${encodeURIComponent(botId)}` : ""}`;

/** The Bot a `conversations/<botId>` route names, or null. */
export function olderBotFromPath(path: string): string | null {
  const match = /^conversations\/([^/?#]+)/.exec(path.replace(/^\/+/, ""));
  if (!match) return null;
  try { return decodeURIComponent(match[1]!); } catch { return null; }
}
