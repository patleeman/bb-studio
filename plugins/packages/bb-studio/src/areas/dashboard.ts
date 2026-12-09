import type { ConversationRow, WorkerRow } from "../bot/threads-contract";
import { parseNextItems } from "../explore/next";
import type { FeedItem } from "../feed/contract";
import type { RouterStatusOutput } from "../router/contract";
import type {
  ActivityLogEvent,
  AreasActivityLogInput,
  AreasActivityLogOutput,
  AreasDashboardInput,
  AreasDashboardOutput,
  AreasPinInput,
  AreasPinOutput,
  AreasSendInput,
  AreasSendOutput,
  AreaView,
  DashboardArea,
  DashboardAreaKind,
  DashboardFeedItem,
  DashboardFinishedItem,
  DashboardMachine,
  DashboardNextPill,
  DashboardProvider,
  DashboardSubagent,
  DashboardThread,
} from "./contract";
import { clip, statusRank } from "./derive";

export const SYSTEMS_AREA_ID = "systems";
const SYSTEMS_NAME = "Systems";
const DIRECTIVE_RE = /::next\{([^}]+)\}/g;
const ATTR_RE = /([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const ANY_DIRECTIVE_RE = /^::[a-z-]+\{[^}]*\}\s*$/gim;
const CONTENT_NAME_RE = /(\.(?:com|cards|io|org|net|dev|ai|co)\b|\b(?:blog|newsletter|content|media|site|podcast|video)\b)/i;
const SYSTEMS_KEYWORDS_RE = /\b(systems?|machines?|hosts?|servers?|nodes?|routers?|quotas?|providers?|usage|mac|linux|homelab|infra|infrastructure|billing|accounts?)\b/i;
const ENGINEERING_KEYWORDS_RE = /\b(studio|repo|code|plugin|desktop|ios|app|build|test|pr|pull request|worktree|branch|deploy|api|sdk|engineering|frontend|backend)\b/i;
const MAX_ASSISTANT_LOOKUPS = 10;
const MAX_FINISHED_LOOKUPS = 10;
const MAX_LOG_SEQ_LOOKUPS = 20;
const MAX_MESSAGE_CACHE = 200;
const DEFAULT_LOG_LIMIT = 100;
const RECENTLY_FINISHED_MAX = 15;

export interface DashboardMachineSource {
  id: string;
  name: string;
  connected: boolean;
}

export interface DashboardThreadMessage {
  text: string;
  seq: number | null;
}

export interface DashboardThreadRecord {
  id?: string;
  visibility?: string | null;
  archivedAt?: unknown;
  deletedAt?: unknown;
}

export interface AreasDashboardDeps {
  areas(): AreaView[];
  pins(): Map<string, boolean>;
  setPin(areaId: string, pinned: boolean): void;
  machines(): Promise<DashboardMachineSource[]>;
  routerStatus(): Promise<RouterStatusOutput | null>;
  threads(botId?: string): Promise<{ conversations: ConversationRow[]; workers: WorkerRow[] }>;
  feedItems(botId?: string): FeedItem[];
  latestAssistantMessage?(threadId: string): Promise<DashboardThreadMessage | null>;
  refuseAsk?(threadId: string, what: string): Promise<void>;
  getThread?(threadId: string): Promise<DashboardThreadRecord | null>;
  sendThread?(threadId: string, text: string): Promise<{ messageSeq: number | null }>;
  now?(): number;
}

/** Parses `::next{reply="..." do="..." btw="..."}` pills from an assistant reply. */
export function extractNextPillsFromText(text: string | null | undefined): DashboardNextPill[] {
  if (!text) return [];
  let lastBody: string | null = null;
  for (const match of text.matchAll(DIRECTIVE_RE)) lastBody = match[1] ?? null;
  if (!lastBody) return [];
  const attrs: Record<string, string | undefined> = {};
  for (const match of lastBody.matchAll(ATTR_RE)) {
    attrs[match[1]!] = match[2] ?? match[3] ?? "";
  }
  const parsed = parseNextItems(attrs);
  const pills: DashboardNextPill[] = [
    ...parsed.reply.map((item) => ({ kind: "reply" as const, emoji: item.emoji, label: item.label })),
    ...parsed.do.map((item) => ({ kind: "do" as const, emoji: item.emoji, label: item.label })),
  ];
  return pills.slice(0, 6);
}

/** Turns a message or latest line into 1–3 concise, scannable bullet points. */
export function extractSummaryBullets(text: string | null | undefined, fallback: string | null | undefined): string[] {
  const cleaned = (text ?? "")
    .replace(ANY_DIRECTIVE_RE, "")
    .replace(/```[\s\S]*?```/g, " ")
    .trim();
  const lines = cleaned
    .split(/\n+/)
    .map((line) =>
      line
        .replace(/^\s*(?:[-*•]|\d+[.)]|#+)\s*/, "")
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/\*([^*]+)\*/g, "$1")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\*\*|__/g, "")
        .trim(),
    )
    .filter((line) => line.length >= 4 && !/^::/.test(line) && !/^\[?pass\]?$/i.test(line) && !/:\s*$/.test(line));
  const out: string[] = [];
  for (const line of lines) {
    const clipped = clip(line, 140);
    if (!out.includes(clipped)) out.push(clipped);
    if (out.length >= 3) break;
  }
  if (!out.length && fallback?.trim()) out.push(clip(fallback, 140));
  return out;
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function areaTerms(area: Pick<AreaView, "id" | "name">): string[] {
  const full = normalize(area.name);
  const terms = new Set<string>();
  if (full.length >= 3) terms.add(full);
  const compact = full.replace(/[^a-z0-9]/g, "");
  if (compact.length >= 4 && compact !== full) terms.add(compact);
  const withoutTld = full.replace(/\.(?:com|cards|io|org|net|dev|ai|co)$/i, "");
  if (withoutTld.length >= 4 && withoutTld !== full) terms.add(withoutTld);
  return [...terms];
}

function matchesTerms(haystack: string, terms: readonly string[]): boolean {
  if (!haystack || !terms.length) return false;
  const lower = normalize(haystack);
  return terms.some((term) => lower.includes(term));
}

function isSystemsArea(area: Pick<AreaView, "id" | "name">): boolean {
  return area.id === SYSTEMS_AREA_ID || normalize(area.name) === "systems";
}

function inferAreaKind(area: Pick<AreaView, "id" | "name" | "covers" | "owner">, feedCount: number): DashboardAreaKind {
  if (isSystemsArea(area)) return "systems";
  if (CONTENT_NAME_RE.test(area.name) || CONTENT_NAME_RE.test(area.covers)) return "content";
  if (area.owner.kind === "lead" || ENGINEERING_KEYWORDS_RE.test(`${area.name} ${area.covers}`)) return "engineering";
  if (feedCount > 0) return "content";
  return "general";
}

function feedThreadId(item: FeedItem): string | null {
  return item.publisher.type === "thread" ? item.publisher.id : null;
}

function feedUrgency(priority: FeedItem["priority"]): DashboardFeedItem["urgency"] {
  if (priority === "high") return "urgent";
  if (priority === "low") return "low";
  return "normal";
}

function toDashboardFeedItem(item: FeedItem): DashboardFeedItem {
  const closeAction = (item.finish ? item.actions.find((action) => action.id === item.finish) : undefined)
    ?? item.actions.find((action) => action.type === "close")
    ?? item.actions.find((action) => action.id === "done" || action.id === "resolve" || action.outcome === "done");
  const linkAction = item.actions.find((action) => action.type === "link" && action.href);
  const ownerThreadId = feedThreadId(item);
  const openHref = item.link?.href ?? linkAction?.href ?? (ownerThreadId ? `/threads/${encodeURIComponent(ownerThreadId)}` : null);
  const openLabel = item.link?.label ?? linkAction?.label ?? (ownerThreadId ? "Open" : null);
  return {
    id: item.id,
    title: item.title,
    summary: clip(item.summary || item.title, 180),
    kind: item.kind,
    urgency: feedUrgency(item.priority),
    publisher: item.publisher.title,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    doneActionId: closeAction?.id ?? item.finish ?? null,
    openHref,
    openLabel,
    threadId: ownerThreadId,
  };
}

function feedMatchesArea(item: FeedItem, area: AreaView, nonMainThreadIds: ReadonlySet<string>): boolean {
  const ownerThreadId = feedThreadId(item);
  if (ownerThreadId && nonMainThreadIds.has(ownerThreadId)) return true;
  if (area.owner.kind === "lead" && ownerThreadId === area.owner.thread) return true;
  if (area.owner.kind === "runner" && area.owner.thread && ownerThreadId === area.owner.thread) return true;
  const terms = areaTerms(area);
  const haystack = [item.title, item.summary, ...item.tags, ...item.filters].join(" ");
  if (matchesTerms(haystack, terms)) return true;
  if (isSystemsArea(area) && SYSTEMS_KEYWORDS_RE.test(haystack)) return true;
  return false;
}

function workerMatchesArea(worker: WorkerRow, area: AreaView): boolean {
  const terms = areaTerms(area);
  const text = [worker.title, worker.tag ?? "", worker.branch ?? ""].join(" ");
  if (matchesTerms(text, terms)) return true;
  if (isSystemsArea(area) && SYSTEMS_KEYWORDS_RE.test(text)) return true;
  return false;
}

function threadOwnsArea(conv: ConversationRow, area: AreaView): boolean {
  if (area.owner.kind === "lead" && area.owner.thread === conv.threadId) return true;
  if (area.owner.kind === "runner" && area.owner.thread === conv.threadId) return true;
  if (!conv.isMain && matchesTerms(conv.title, areaTerms(area))) return true;
  return false;
}

function threadMatchesArea(
  conv: ConversationRow,
  nestedWorkers: readonly WorkerRow[],
  area: AreaView,
  exclusiveOwnerByThread?: ReadonlyMap<string, string>,
): boolean {
  if (threadOwnsArea(conv, area)) return true;
  // A non-Main conversation whose title/owner belongs to another Area must not leak into this Area via body text.
  const ownerAreaId = exclusiveOwnerByThread?.get(conv.threadId);
  if (ownerAreaId && ownerAreaId !== area.id) return false;
  const terms = areaTerms(area);
  const convText = [conv.title, conv.latest ?? "", conv.needsYou?.reason ?? ""].join(" ");
  if (matchesTerms(convText, terms)) return true;
  if (!conv.isMain && nestedWorkers.some((w) => matchesTerms([w.title, w.tag ?? "", w.branch ?? ""].join(" "), terms))) return true;
  if (isSystemsArea(area)) {
    if (SYSTEMS_KEYWORDS_RE.test(convText)) return true;
    if (!conv.isMain && nestedWorkers.some((w) => SYSTEMS_KEYWORDS_RE.test([w.title, w.tag ?? "", w.branch ?? ""].join(" ")))) return true;
  }
  return false;
}

function summarizeMachines(
  machines: readonly DashboardMachineSource[],
  conversations: readonly ConversationRow[],
  workers: readonly WorkerRow[],
): DashboardMachine[] {
  const activeByHost = new Map<string, number>();
  for (const conv of conversations) {
    if (conv.running && conv.hostName) {
      const key = normalize(conv.hostName);
      activeByHost.set(key, (activeByHost.get(key) ?? 0) + 1);
    }
  }
  for (const worker of workers) {
    if (worker.status === "running" && worker.hostName) {
      const key = normalize(worker.hostName);
      activeByHost.set(key, (activeByHost.get(key) ?? 0) + 1);
    }
  }
  return machines.map((machine) => {
    const activeCount = activeByHost.get(normalize(machine.name)) ?? activeByHost.get(normalize(machine.id)) ?? 0;
    const status: DashboardMachine["status"] = !machine.connected ? "offline" : activeCount > 0 ? "healthy" : "idle";
    const note = !machine.connected
      ? "Offline"
      : activeCount > 0
        ? `${activeCount} active`
        : "Idle";
    return { id: machine.id, name: machine.name, status, activeCount, note };
  });
}

function summarizeProviders(router: RouterStatusOutput | null): DashboardProvider[] {
  if (!router) return [];
  const primaryRole = router.roles.find((role) => role.role === "primary");
  const orderedRoles = primaryRole
    ? [primaryRole, ...router.roles.filter((role) => role.role !== "primary")]
    : router.roles;
  const seenProviders = new Set<string>();
  const out: DashboardProvider[] = [];
  let assignedPrimary = false;
  for (const role of orderedRoles) {
    for (const candidate of role.candidates) {
      if (seenProviders.has(candidate.providerId)) continue;
      if (!candidate.enabled || !candidate.providerEnabled || candidate.state === "not_installed" || candidate.state === "disabled") continue;
      seenProviders.add(candidate.providerId);
      let status: DashboardProvider["status"];
      let note: string | null = null;
      if (candidate.state === "ready" && role.role === "primary" && !assignedPrimary) {
        status = "primary";
        note = "primary";
        assignedPrimary = true;
      } else if (candidate.state === "high_usage") {
        status = "steered";
        note = "steered";
      } else if (candidate.state === "ready") {
        status = "ready";
        note = "ready";
      } else if (candidate.state === "limited") {
        status = "limited";
        note = "limited";
      } else if (candidate.state === "cooldown") {
        status = "cooldown";
        note = candidate.cooldownReason ? clip(candidate.cooldownReason, 40) : "cooldown";
      } else {
        status = "offline";
        note = candidate.state.replace(/_/g, " ");
      }
      out.push({
        key: candidate.key,
        label: candidate.label,
        providerId: candidate.providerId,
        model: candidate.model,
        usagePercent: candidate.usagePercent,
        status,
        note,
      });
      if (out.length >= 6) return out;
    }
  }
  return out;
}

function priorityScore(area: DashboardArea): [number, number, number, number, number, string] {
  const pinRank = area.pinned ? 0 : 1;
  const urgentRank = area.needsYouCount > 0 || area.status === "broken" || area.status === "flagged" ? 0 : 1;
  const activeRank = area.activeCount > 0 || area.feedItems.length > 0 || area.kind === "systems" ? 0 : 1;
  const quietRank = area.quiet ? 1 : 0;
  return [pinRank, urgentRank, activeRank, quietRank, -area.updatedAt, area.name.toLowerCase()];
}

function compareDashboardAreas(a: DashboardArea, b: DashboardArea): number {
  const sa = priorityScore(a);
  const sb = priorityScore(b);
  for (let i = 0; i < sa.length; i++) {
    if (sa[i]! < sb[i]!) return -1;
    if (sa[i]! > sb[i]!) return 1;
  }
  return statusRank(a.status) - statusRank(b.status);
}

export class AreasDashboardService {
  private readonly messageCache = new Map<string, DashboardThreadMessage | null>();

  constructor(private readonly deps: AreasDashboardDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private async cachedLatestMessage(threadId: string, updatedAt: number): Promise<DashboardThreadMessage | null> {
    if (!this.deps.latestAssistantMessage) return null;
    const key = `${threadId}:${updatedAt}`;
    if (this.messageCache.has(key)) {
      const hit = this.messageCache.get(key) ?? null;
      // Refresh recency for LRU ordering.
      this.messageCache.delete(key);
      this.messageCache.set(key, hit);
      return hit;
    }
    const msg = await this.deps.latestAssistantMessage(threadId).catch(() => null);
    this.messageCache.set(key, msg);
    if (this.messageCache.size > MAX_MESSAGE_CACHE) {
      const oldest = this.messageCache.keys().next().value;
      if (oldest !== undefined) this.messageCache.delete(oldest);
    }
    return msg;
  }

  pin(input: AreasPinInput): AreasPinOutput {
    this.deps.setPin(input.areaId, input.pinned);
    return { areaId: input.areaId, pinned: input.pinned };
  }

  async send(input: AreasSendInput): Promise<AreasSendOutput> {
    const threadId = input.threadId.trim();
    const text = input.text.trim();
    if (!threadId) throw new Error("Thread id is required.");
    if (!text) throw new Error("Message text is required.");
    if (this.deps.refuseAsk) {
      await this.deps.refuseAsk(threadId, "send a message to");
    }
    if (this.deps.getThread) {
      const thread = await this.deps.getThread(threadId);
      if (!thread) throw new Error("Thread not found.");
      if (thread.visibility === "hidden") throw new Error("Cannot send to a hidden thread.");
      if (thread.archivedAt != null) throw new Error("Cannot send to an archived thread.");
      if (thread.deletedAt != null) throw new Error("Cannot send to a deleted thread.");
    }
    if (!this.deps.sendThread) throw new Error("Sending messages is not configured.");
    const sent = await this.deps.sendThread(threadId, text);
    return { ok: true, threadId, messageSeq: sent.messageSeq };
  }

  async dashboard(input: AreasDashboardInput = {}): Promise<AreasDashboardOutput> {
    const now = this.now();
    const [machinesRes, routerRes, threadsRes] = await Promise.all([
      this.deps.machines().catch(() => [] as DashboardMachineSource[]),
      this.deps.routerStatus().catch(() => null),
      this.deps.threads(input.botId).catch(() => ({ conversations: [] as ConversationRow[], workers: [] as WorkerRow[] })),
    ]);

    const rawAreas = this.safeAreas();
    const pins = this.deps.pins();
    const openFeed = this.safeFeedItems(input.botId);
    const { conversations, workers } = threadsRes;

    // Ensure Systems area exists.
    const allAreas: AreaView[] = [...rawAreas];
    if (!allAreas.some(isSystemsArea)) {
      allAreas.push({
        id: SYSTEMS_AREA_ID,
        name: SYSTEMS_NAME,
        covers: "Machines, model providers, and routing",
        owner: { kind: "bot", botId: input.botId ?? "default" },
        ownerName: "Studio",
        cadence: null,
        status: machinesRes.some((m) => !m.connected) ? "flagged" : "ok",
        reason: null,
        now: null,
        open: [],
        runs: [],
        lastRun: null,
        nextRun: null,
        nextLabel: null,
        paused: false,
        links: [],
        statusFile: null,
        fileError: null,
        updatedAt: now,
      });
    }

    // Group workers under their parent top-level conversation.
    const workersByParent = new Map<string, WorkerRow[]>();
    for (const worker of workers) {
      const parentId = worker.nestUnder ?? worker.ownerConversationId;
      if (!parentId) continue;
      const list = workersByParent.get(parentId) ?? [];
      list.push(worker);
      workersByParent.set(parentId, list);
    }

    // Fetch latest assistant message for active/needs-you/recent top-level threads (bounded).
    const lookupCandidates = [...conversations]
      .sort((a, b) => {
        const aPri = a.needsYou ? 0 : a.running ? 1 : 2;
        const bPri = b.needsYou ? 0 : b.running ? 1 : 2;
        return aPri - bPri || b.updatedAt - a.updatedAt;
      })
      .slice(0, MAX_ASSISTANT_LOOKUPS);

    const latestMessages = new Map<string, DashboardThreadMessage>();
    if (this.deps.latestAssistantMessage) {
      await Promise.all(
        lookupCandidates.map(async (conv) => {
          const msg = await this.cachedLatestMessage(conv.threadId, conv.updatedAt);
          if (msg) latestMessages.set(conv.threadId, msg);
        }),
      );
    }

    // Also look up messageSeq for the newest finished workers (cached by threadId:updatedAt).
    const finishedWorkerSeqs = new Map<string, number | null>();
    if (this.deps.latestAssistantMessage) {
      const finishedWorkers = workers
        .filter((w) => w.status === "done" || w.status === "failed")
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, MAX_FINISHED_LOOKUPS);
      await Promise.all(
        finishedWorkers.map(async (w) => {
          const msg = await this.cachedLatestMessage(w.threadId, w.updatedAt);
          if (msg?.seq != null) finishedWorkerSeqs.set(w.threadId, msg.seq);
        }),
      );
    }

    // Synthesize Areas for active/recent non-Main conversations that don't match an existing Area
    // (e.g. website/project conversations like bufo.cards or slopfluencer.com).
    for (const conv of conversations) {
      if (conv.isMain) continue;
      const title = conv.title?.trim();
      if (!title || title.length < 2) continue;
      const nested = workersByParent.get(conv.threadId) ?? [];
      if (allAreas.some((area) => threadMatchesArea(conv, nested, area))) continue;
      allAreas.push({
        id: `area_conv_${conv.threadId}`,
        name: title,
        covers: "",
        owner: { kind: "lead", thread: conv.threadId },
        ownerName: "Studio",
        cadence: null,
        status: conv.needsYou ? "flagged" : "ok",
        reason: conv.needsYou?.reason ?? null,
        now: conv.latest ?? null,
        open: [],
        runs: [],
        lastRun: null,
        nextRun: null,
        nextLabel: null,
        paused: false,
        links: [],
        statusFile: null,
        fileError: null,
        updatedAt: conv.updatedAt,
      });
    }

    // Build exclusive owner map for non-Main conversations so a conversation like "BB Studio"
    // never leaks into "bufo.cards" just because its latest reply mentions "bufo.cards".
    const exclusiveOwnerByThread = new Map<string, string>();
    for (const conv of conversations) {
      if (conv.isMain) continue;
      const ownerArea = allAreas.find((area) => threadOwnsArea(conv, area));
      if (ownerArea) exclusiveOwnerByThread.set(conv.threadId, ownerArea.id);
    }

    // Order non-Systems areas before Systems for feed matching so project/site areas claim their own feed items first.
    const areasForMatching = [
      ...allAreas.filter((a) => !isSystemsArea(a)),
      ...allAreas.filter((a) => isSystemsArea(a)),
    ];

    const machines = summarizeMachines(machinesRes, conversations, workers);
    const providers = summarizeProviders(routerRes);
    const matchedFeedIds = new Set<string>();

    const dashboardAreas: DashboardArea[] = areasForMatching.map((area) => {
      const systems = isSystemsArea(area);
      const pinned = pins.has(area.id) ? pins.get(area.id)! : systems;

      // Match top-level conversations to this Area.
      const matchedConvs = conversations.filter((conv) =>
        threadMatchesArea(conv, workersByParent.get(conv.threadId) ?? [], area, exclusiveOwnerByThread),
      );
      const nonMainThreadIds = new Set(matchedConvs.filter((c) => !c.isMain).map((c) => c.threadId));

      const threads: DashboardThread[] = matchedConvs.map((conv) => {
        const nested = workersByParent.get(conv.threadId) ?? [];
        const relevantNested = conv.isMain ? nested.filter((w) => workerMatchesArea(w, area)) : nested;
        const activeSubagents: DashboardSubagent[] = relevantNested
          .filter((w) => w.status === "running" || w.status === "needs-you")
          .map((w) => ({
            threadId: w.threadId,
            title: w.title,
            status: w.status,
            updatedAt: w.updatedAt,
            tag: w.tag,
            branch: w.branch,
            messageSeq: null,
          }));
        const msg = latestMessages.get(conv.threadId) ?? null;
        const status: DashboardThread["status"] = conv.needsYou
          ? "needs-input"
          : conv.running
            ? "working"
            : "idle";
        return {
          threadId: conv.threadId,
          title: conv.title,
          status,
          needsReason: conv.needsYou?.reason ?? null,
          summaryBullets: extractSummaryBullets(msg?.text, conv.latest),
          nextPills: extractNextPillsFromText(msg?.text),
          subagents: activeSubagents,
          updatedAt: conv.updatedAt,
          messageSeq: msg?.seq ?? null,
          hostName: conv.hostName ?? null,
          modelName: conv.modelName ?? null,
          isMain: conv.isMain,
        };
      });

      // Sort threads: needs-input first, then working, then newest.
      threads.sort((a, b) => {
        const rank = (s: DashboardThread["status"]) => (s === "needs-input" ? 0 : s === "working" ? 1 : s === "failed" ? 2 : 3);
        return rank(a.status) - rank(b.status) || b.updatedAt - a.updatedAt;
      });

      // Match open Feed items to at most ONE Area (never duplicate across Areas).
      const matchedFeed = openFeed.filter((item) => !matchedFeedIds.has(item.id) && feedMatchesArea(item, area, nonMainThreadIds));
      for (const item of matchedFeed) matchedFeedIds.add(item.id);
      const feedItems = matchedFeed.map(toDashboardFeedItem);

      // Recently finished: done/failed workers under matched threads + area.runs.
      const finished: DashboardFinishedItem[] = [];
      const seenFinished = new Set<string>();
      for (const conv of matchedConvs) {
        for (const w of workersByParent.get(conv.threadId) ?? []) {
          if (w.status !== "done" && w.status !== "failed") continue;
          if (conv.isMain && !workerMatchesArea(w, area)) continue;
          const id = `worker:${w.threadId}`;
          if (seenFinished.has(id)) continue;
          seenFinished.add(id);
          finished.push({
            id,
            title: w.title,
            summary: w.status === "failed" ? "Failed" : (w.branch ?? w.tag ?? "Finished"),
            finishedAt: w.updatedAt,
            threadId: w.threadId,
            messageSeq: finishedWorkerSeqs.get(w.threadId) ?? null,
            kind: "worker",
          });
        }
      }
      const ownerThreadId = area.owner.kind === "lead"
        ? area.owner.thread
        : area.owner.kind === "runner"
          ? area.owner.thread
          : matchedConvs[0]?.threadId ?? null;
      const ownerSeq = ownerThreadId ? (latestMessages.get(ownerThreadId)?.seq ?? null) : null;
      for (const run of area.runs) {
        const id = `run:${area.id}:${run.taskId ?? run.at}`;
        if (seenFinished.has(id)) continue;
        seenFinished.add(id);
        finished.push({
          id,
          title: clip(run.line, 120),
          summary: run.outcome === "ok" ? "Completed" : run.outcome,
          finishedAt: run.at,
          threadId: ownerThreadId,
          messageSeq: ownerSeq,
          kind: "run",
        });
      }
      finished.sort((a, b) => b.finishedAt - a.finishedAt);

      const needsYouCount =
        threads.filter((t) => t.status === "needs-input").length +
        area.open.filter((o) => o.needsUser).length +
        feedItems.filter((f) => f.urgency === "urgent").length;

      const activeCount =
        threads.filter((t) => t.status === "working").length +
        threads.reduce((acc, t) => acc + t.subagents.filter((s) => s.status === "running").length, 0);

      const kind = inferAreaKind(area, feedItems.length);
      const bullets: string[] = [];
      if (area.now) bullets.push(clip(area.now, 160));
      for (const item of area.open.slice(0, 3)) {
        bullets.push(item.needsUser ? `Needs input: ${item.title}` : item.title);
      }

      const quiet =
        !systems &&
        needsYouCount === 0 &&
        activeCount === 0 &&
        feedItems.length === 0 &&
        threads.length === 0 &&
        area.status !== "broken" &&
        area.status !== "flagged";

      const latestActivityAt = Math.max(
        area.updatedAt,
        ...threads.map((t) => t.updatedAt),
        ...feedItems.map((f) => f.updatedAt),
        ...finished.map((f) => f.finishedAt),
      );

      return {
        id: area.id,
        name: area.name,
        covers: area.covers,
        kind,
        status: systems && machines.some((m) => m.status === "offline") ? "flagged" : area.status,
        pinned,
        quiet,
        needsYouCount,
        activeCount,
        now: area.now,
        bullets,
        threads,
        feedItems,
        recentlyFinished: finished.slice(0, RECENTLY_FINISHED_MAX),
        ...(systems ? { machines, providers } : {}),
        updatedAt: latestActivityAt,
      };
    });

    dashboardAreas.sort(compareDashboardAreas);

    const generalFeed = openFeed
      .filter((item) => !matchedFeedIds.has(item.id))
      .map(toDashboardFeedItem);

    return {
      areas: dashboardAreas,
      generalFeed,
      updatedAt: now,
    };
  }

  async activityLog(input: AreasActivityLogInput = {}): Promise<AreasActivityLogOutput> {
    const [routerRes, threadsRes] = await Promise.all([
      this.deps.routerStatus().catch(() => null),
      this.deps.threads().catch(() => ({ conversations: [] as ConversationRow[], workers: [] as WorkerRow[] })),
    ]);

    const rawAreas = this.safeAreas();
    const openFeed = this.safeFeedItems();
    const { conversations, workers } = threadsRes;
    const events: ActivityLogEvent[] = [];

    const areaForThread = (threadId: string | null, text: string): { id: string | null; name: string } => {
      if (threadId) {
        const direct = rawAreas.find(
          (a) =>
            (a.owner.kind === "lead" && a.owner.thread === threadId) ||
            (a.owner.kind === "runner" && a.owner.thread === threadId),
        );
        if (direct) return { id: direct.id, name: direct.name };
      }
      for (const area of rawAreas) {
        if (matchesTerms(text, areaTerms(area))) return { id: area.id, name: area.name };
      }
      if (SYSTEMS_KEYWORDS_RE.test(text)) return { id: SYSTEMS_AREA_ID, name: SYSTEMS_NAME };
      return { id: null, name: "General" };
    };

    // 1. Conversations (NEED / WORK)
    for (const conv of conversations) {
      const target = areaForThread(conv.threadId, `${conv.title} ${conv.latest ?? ""}`);
      if (conv.needsYou) {
        events.push({
          id: `need:conv:${conv.threadId}:${conv.needsYou.at}`,
          at: conv.needsYou.at,
          type: "NEED",
          areaId: target.id,
          areaName: target.name,
          threadId: conv.threadId,
          threadTitle: conv.title,
          messageSeq: null,
          summary: clip(conv.needsYou.reason || `Needs input in ${conv.title}`, 160),
          bullets: extractSummaryBullets(conv.latest, conv.needsYou.reason),
          meta: {
            ...(conv.hostName ? { machine: conv.hostName } : {}),
            ...(conv.modelName ? { model: conv.modelName } : {}),
          },
        });
      }
      if (conv.running) {
        events.push({
          id: `work:conv:${conv.threadId}:${conv.updatedAt}`,
          at: conv.updatedAt,
          type: "WORK",
          areaId: target.id,
          areaName: target.name,
          threadId: conv.threadId,
          threadTitle: conv.title,
          messageSeq: null,
          summary: clip(conv.latest || `Working in ${conv.title}`, 160),
          bullets: conv.latest ? [clip(conv.latest, 140)] : [],
          meta: {
            ...(conv.hostName ? { machine: conv.hostName } : {}),
            ...(conv.modelName ? { model: conv.modelName } : {}),
          },
        });
      }
    }

    // 2. Workers (SHIP / WORK / NEED)
    for (const worker of workers) {
      const target = areaForThread(worker.ownerConversationId, `${worker.title} ${worker.tag ?? ""} ${worker.branch ?? ""}`);
      const type = worker.status === "done" ? "SHIP" : worker.status === "running" ? "WORK" : "NEED";
      events.push({
        id: `${type.toLowerCase()}:worker:${worker.threadId}:${worker.updatedAt}`,
        at: worker.updatedAt,
        type,
        areaId: target.id,
        areaName: target.name,
        threadId: worker.threadId,
        threadTitle: worker.title,
        messageSeq: null,
        summary: clip(
          worker.status === "done"
            ? `Finished: ${worker.title}`
            : worker.status === "failed"
              ? `Failed: ${worker.title}`
              : worker.status === "needs-you"
                ? `Needs input: ${worker.title}`
                : `Running: ${worker.title}`,
          160,
        ),
        bullets: [
          ...(worker.ownerTitle ? [`Parent thread: ${worker.ownerTitle}`] : []),
          ...(worker.branch ? [`Branch: ${worker.branch}`] : []),
          ...(worker.tag ? [`Repo: ${worker.tag}`] : []),
        ],
        meta: {
          status: worker.status,
          ...(worker.hostName ? { machine: worker.hostName } : {}),
          ...(worker.modelName ? { model: worker.modelName } : {}),
        },
      });
    }

    // 3. Area runs & needs-user open items
    for (const area of rawAreas) {
      const ownerThreadId = area.owner.kind === "lead"
        ? area.owner.thread
        : area.owner.kind === "runner"
          ? area.owner.thread
          : null;
      for (const run of area.runs) {
        const type = run.outcome === "ok" ? "SHIP" : "NEED";
        events.push({
          id: `${type.toLowerCase()}:run:${area.id}:${run.taskId ?? run.at}`,
          at: run.at,
          type,
          areaId: area.id,
          areaName: area.name,
          threadId: ownerThreadId,
          threadTitle: area.ownerName,
          messageSeq: null,
          summary: clip(run.line, 160),
          bullets: [`Outcome: ${run.outcome}`],
          meta: { outcome: run.outcome },
        });
      }
      for (const open of area.open) {
        if (!open.needsUser) continue;
        events.push({
          id: `need:open:${area.id}:${open.title}`,
          at: open.sinceAt ?? area.updatedAt,
          type: "NEED",
          areaId: area.id,
          areaName: area.name,
          threadId: ownerThreadId,
          threadTitle: area.ownerName,
          messageSeq: null,
          summary: clip(open.title, 160),
          bullets: open.since ? [`Open since ${open.since}`] : [],
          meta: { source: "area" },
        });
      }
    }

    // 4. Open Feed items (FEED)
    for (const item of openFeed) {
      const ownerThreadId = feedThreadId(item);
      const target = areaForThread(ownerThreadId, `${item.title} ${item.summary} ${item.publisher.title} ${item.tags.join(" ")}`);
      events.push({
        id: `feed:${item.id}`,
        at: item.updatedAt,
        type: "FEED",
        areaId: target.id,
        areaName: target.name,
        threadId: ownerThreadId,
        threadTitle: item.publisher.title,
        messageSeq: null,
        summary: clip(item.title, 160),
        bullets: item.summary ? [clip(item.summary, 160)] : [],
        meta: { kind: item.kind, priority: item.priority },
      });
    }

    // 5. Model Router log entries (ROUT)
    for (const entry of routerRes?.log ?? []) {
      const target = entry.model ? `${entry.providerId ?? ""}/${entry.model}`.replace(/^\//, "") : entry.providerId ?? "router";
      events.push({
        id: `rout:${entry.id}`,
        at: entry.createdAt,
        type: "ROUT",
        areaId: SYSTEMS_AREA_ID,
        areaName: SYSTEMS_NAME,
        threadId: null,
        threadTitle: entry.caller,
        messageSeq: null,
        summary: clip(`${entry.role} → ${target} (${entry.reason})`, 160),
        bullets: [
          `Caller: ${entry.caller}`,
          `Role: ${entry.role}`,
          ...(entry.family ? [`Family: ${entry.family}`] : []),
        ],
        meta: { role: entry.role, ...(entry.providerId ? { provider: entry.providerId } : {}) },
      });
    }

    // Filter by area & query.
    const areaFilter = input.area?.trim().toLowerCase() ?? "";
    const query = input.query?.trim().toLowerCase() ?? "";
    const filtered = events.filter((event) => {
      if (areaFilter && areaFilter !== "all") {
        const matchId = event.areaId?.toLowerCase() === areaFilter;
        const matchName = event.areaName.toLowerCase() === areaFilter;
        if (!matchId && !matchName) return false;
      }
      if (query) {
        const hay = [
          event.type,
          event.areaName,
          event.threadTitle ?? "",
          event.summary,
          ...event.bullets,
          ...Object.values(event.meta),
        ].join(" ").toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    filtered.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
    const limit = input.limit ?? DEFAULT_LOG_LIMIT;
    const sliced = filtered.slice(0, limit);

    // Populate messageSeq for thread-backed log events using the bounded LRU cache.
    if (this.deps.latestAssistantMessage) {
      const seenThreads = new Map<string, number>();
      for (const ev of sliced) {
        if (ev.threadId && !seenThreads.has(ev.threadId)) {
          seenThreads.set(ev.threadId, ev.at);
          if (seenThreads.size >= MAX_LOG_SEQ_LOOKUPS) break;
        }
      }
      const seqByThread = new Map<string, number | null>();
      await Promise.all(
        [...seenThreads.entries()].map(async ([threadId, at]) => {
          const msg = await this.cachedLatestMessage(threadId, at);
          if (msg?.seq != null) seqByThread.set(threadId, msg.seq);
        }),
      );
      for (const ev of sliced) {
        if (ev.threadId && ev.messageSeq == null && seqByThread.has(ev.threadId)) {
          ev.messageSeq = seqByThread.get(ev.threadId) ?? null;
        }
      }
    }

    // Build stable Area filter chip list directly in activityLog output.
    const areaMap = new Map<string, string>();
    areaMap.set(SYSTEMS_AREA_ID, SYSTEMS_NAME);
    for (const area of rawAreas) {
      areaMap.set(area.id, area.name);
    }
    const areas = [...areaMap.entries()].map(([id, name]) => ({ id, name }));

    return { areas, events: sliced };
  }

  private safeAreas(): AreaView[] {
    try {
      return this.deps.areas();
    } catch {
      return [];
    }
  }

  private safeFeedItems(botId?: string): FeedItem[] {
    try {
      return this.deps.feedItems(botId);
    } catch {
      return [];
    }
  }
}
