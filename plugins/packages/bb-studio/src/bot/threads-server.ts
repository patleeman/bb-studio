// The backend of one Bot, many conversations (src/bot-threads.ts): it keeps
// the record current from BB's thread events, fills it once from what
// exists, re-applies Studio's own facts every two minutes, and answers the
// RPC (src/bot-threads-contract.ts) and two agent tools.
//
// Events: thread.created classifies a new thread at once; archived,
// unarchived and deleted follow BB; idle stores a conversation's latest
// reply and clears its needs-you mark once the user replied after it; every
// status change of a recorded thread (active, idle, failed, a pending
// question) tells open views to reload.
import type { Appearance } from "../theme/appearance";
import type { Presence } from "../presence/schema";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { z } from "zod";
import { callText, clipLine, nextLine, pageSections, staleCursor } from "../paging";
import type { ThreadSeeds } from "../thread-seeds";
import { BotThreads, botOwnThread, forkUndecided, PLAIN_THREAD_METADATA, studioHelperFork, botActivity, botNeedsYou, conversationsPage, conversationTitle, conversationWorkers, latestLine, needsYouOf, olderView, repoTag, staleRaises, threadsView, workerStatus, type BotThreadRecord, type Signals, type ThreadFacts } from "./threads";
import type { WorkerSchedule } from "../worker-order";
import { ConversationText, plainLine, queryWords, snippetOf, summaryBody, summaryPreview } from "../conversation-text";
import { isWorkerApproval, viewOf, waitingOn, workerApprovalPush, type Interaction, type WorkerApprovalPush } from "../worker-approvals";
import { PERSONAL_PROJECT_ID } from "../project-lead";
import { modelProblem } from "../thread-model";
import { isFinishing } from "./finish";
import { kindOf, type BotChange } from "./signal";
import type { BotChangeKind } from "./threads-contract";
import type { MirroredBatch, MirrorLive } from "../mirror-live";
import { SideThreads } from "./side-threads";
import { MessageThreads, type MessageRef } from "../message-threads";
import { MirrorCatchUp } from "../mirror-catch-up";
import type { BotSpace, BotThreadInfo, ConversationRow, LibraryItem, LibraryKind, NewConversationRequest, UnassignedThreadRow, WorkerRow } from "./threads-contract";
import type { ReasoningLevel } from "../kit/reasoning";
import type { IndexedItem } from "../item-index";
import { familyHref, itemType } from "../item-model";
import type { Recording } from "../kit/talk-contract";
import { PLUGIN_ID as TALK_PLUGIN_ID, recordingHref } from "../talk/shared/format";
import { isSingleThreadBot, isSingleThreadProvider, SINGLE_THREAD_BOT_ERROR } from "./single-thread";

type Bb = Pick<BbPluginApi, "events" | "sdk" | "agents" | "onDispose">;

export interface SpaceBot {
  id: string; name: string; avatar: string; shape?: string | null; color?: string | null; primary?: boolean; threadId: string | null; appearance?: Appearance | null; presence?: Presence;
  state?: "active" | "paused" | "stopped";
  providerId?: string | null;
  defaultModel?: { providerId?: string | null } | null;
  singleThread?: boolean;
}

export interface BotThreadsServerDeps {
  /** Every Bot, the primary first. */
  bots(): readonly SpaceBot[];
  /** Studio's facts (src/bot-threads.ts Signals), without the current Bot, which the store keeps. */
  signals(): Omit<Signals, "focusedBotId">;
  /** Studio's items, newest first, for the Library. */
  items(): readonly LibrarySource[];
  /** The thread that made each item, by `<plugin>:<id>`. */
  originThreads(): ReadonlyMap<string, string>;
  /** The agent thread each item's first activity names, by `<plugin>:<id>` (a worker that made it through Main). */
  creatorThreads?(): ReadonlyMap<string, string>;
  starred?(): ReadonlySet<string>;
  botItems?(): ReadonlyMap<string, string>;
  fileFormats?(): ReadonlyMap<string, string>;
  /** Tells every window something changed (Studio's realtime channel), and the phone which Bots' threads did. */
  changed(changes: readonly BotChange[]): void;
  /** A thread just became a worker of a Bot (src/bot-threads.ts). */
  becameWorker?(threadId: string): void;
  log(message: string): void;
  /** The Bot a thread acts for, for the tools (its own conversation, a runner's, a thread it started). */
  actingBot(threadId: string | undefined): Promise<string | null>;
  /** Open Workspace tabs per conversation (src/workbench-agent/store.ts), for each row's tabCount. */
  tabCounts?(threadIds: readonly string[]): ReadonlyMap<string, number>;
  /** Where BB forked a thread (`experimental_threadForkPoint`, the fork); absent on a BB without it. */
  forkPoint?(threadId: string): Promise<{ sourceThreadId: string; sourceTurnId: string | null } | null>;
  /** bb's live state of the threads BB Studio mirrors (src/mirror-live.ts); absent without an import. */
  mirrorLive?(threadIds: readonly string[]): ReadonlyMap<string, MirrorLive>;
  mirrored?(since: number): MirroredBatch | null;
  sideThreads?: SideThreads;
  seeds?: ThreadSeeds;
  /** A Bot's default model (src/bot.ts): what its new conversations start on; null when it has none. */
  defaultModel(botId: string): { providerId: string; model: string; reasoning: ReasoningLevel | null } | null;
  /** The schedules that wake threads, by thread id (src/worker-schedules.ts): workers' badges and next runs. Answers at once. */
  workerSchedules?(): ReadonlyMap<string, WorkerSchedule>;
  /** Older summaries of a Bot's conversations kept elsewhere, by thread id (none now: memory records are retired; a conversation keeps its own). */
  conversationSummaries?(botId: string): ReadonlyMap<string, string>;
}

/** How many forks the start looks up the fork point of. */
const FORK_POINTS = 100;
/** The one-time pass that applies the fork rule (agents' forks are workers) to forks recorded before it. */
const RECLASSIFY_FORKS = "reclassified_forks_v3";
/** How many threads' latest activity one pass reads from their events, and how many at once. */
const ACTIVITY_FILL = 3000;
const ACTIVITY_PARALLEL = 8;
const ACTIVITY_PER_VIEW = 20;

const FACTS_TTL_MS = 5_000;
/** Max cached threadId -> ThreadFacts entries. */
const FACTS_CACHE_MAX = 2_000;
/** Short TTL for negative-caching unknown threadIds in `placed()`. */
const UNKNOWN_PLACED_TTL_MS = 10_000;
const UNKNOWN_PLACED_MAX = 500;
/** Max workers fetched for `bot_thread_info` before filtering down to 12. */
const INFO_WORKERS_CAP = 32;
/** How long the machine (host) list is cached in memory. */
const HOSTS_TTL_MS = 60_000;
/** Max cached environmentId -> hostId entries (an environment's host doesn't change). */
const ENV_HOST_CACHE_MAX = 2_000;
/** How long a search waits for conversations' messages to be read before it answers with what is read. */
const SEARCH_READ_WAIT_MS = 1_500;
/** How many archived conversations the Conversations page lists. */
const ARCHIVED_LISTED = 500;
const LATEST_FILL = 8;
/** A worker's approval is looked for only if the worker was active this recently. */
const APPROVAL_WINDOW_MS = 7 * 24 * 60 * 60_000;

/** The Library's flat kinds. */
export function libraryKind(type: string | null | undefined): LibraryKind {
  if (type === "doc") return "page";
  if (type === "whiteboard") return "whiteboard";
  if (type === "design") return "design";
  if (type === "mini") return "app";
  if (type === "artifact") return "artifact";
  if (type === "recording") return "recording";
  return "other";
}

export type LibrarySource = Pick<IndexedItem, "pluginId" | "id" | "title" | "createdAt" | "updatedAt" | "archived" | "template"> & { type: string; href?: string };

export function recordingFiles(recordings: readonly Pick<Recording, "id" | "kind" | "title" | "createdAt" | "updatedAt" | "archived">[]): LibrarySource[] {
  return recordings.filter((each) => each.kind === "recording").map((each) => ({
    pluginId: TALK_PLUGIN_ID, id: each.id, type: "recording", title: each.title, createdAt: each.createdAt, updatedAt: each.updatedAt, archived: each.archived, template: false, href: recordingHref(each.id),
  }));
}

/**
 * Where a file came from: the thread that made it; but when that is a
 * conversation (Main, mostly) and the agent its first activity names is a
 * worker of the same Bot, the worker (UX review 3, item 7): it made it.
 * With no thread recorded, the Bot's thread its first activity names.
 */
export function fileOrigin(key: string, origins: ReadonlyMap<string, string>, creators: ReadonlyMap<string, string> | null, record: (threadId: string) => BotThreadRecord | null): string | null {
  const origin = origins.get(key) ?? null;
  const creator = creators?.get(key) ?? null;
  if (!origin || !creator || creator === origin) return origin ?? (creator && record(creator) ? creator : null);
  const made = record(origin);
  const worker = record(creator);
  return made?.kind === "conversation" && worker?.kind === "worker" && worker.botId === made.botId ? creator : origin;
}

/**
 * The Bot's files: items its conversations and workers made, newest first.
 * An item no thread made (the user's own), or whose thread no Bot has, counts
 * as the primary Bot's.
 */
export function libraryItems(input: {
  botId: string;
  /** When `botId === "*"`, restrict to items owned by these configured bots (empty = none). */
  allowedBotIds?: ReadonlySet<string>;
  primaryId: string | null;
  items: readonly LibrarySource[];
  origins: ReadonlyMap<string, string>;
  /** The agent thread each item's first activity names; a worker there gets the credit over Main. */
  creators?: ReadonlyMap<string, string>;
  starred?: ReadonlySet<string>;
  botItems?: ReadonlyMap<string, string>;
  formats?: ReadonlyMap<string, string>;
  record(threadId: string): BotThreadRecord | null;
  title(threadId: string): string;
}): LibraryItem[] {
  const result: LibraryItem[] = [];
  for (const item of input.items) {
    if (item.archived || item.template) continue;
    const key = `${item.pluginId}:${item.id}`;
    const origin = fileOrigin(key, input.origins, input.creators ?? null, input.record);
    const rec = origin ? input.record(origin) : null;
    const maker = origin ? null : input.botItems?.get(key) ?? null;
    const owner = rec?.botId ?? maker ?? input.primaryId;
    if (input.botId === "*") {
      if (!owner || (input.allowedBotIds && !input.allowedBotIds.has(owner))) continue;
    } else if (owner !== input.botId) {
      continue;
    }
    const conversationId = rec ? (rec.kind === "conversation" ? rec.threadId : rec.ownerConversationId) : null;
    const info = itemType(item.type);
    result.push({
      pluginId: item.pluginId, id: item.id, title: item.title.trim() || "Untitled", kind: libraryKind(item.type), type: item.type, format: input.formats?.get(key) ?? null,
      href: item.href ?? (info ? familyHref(info.family, item.id) : null), updatedAt: item.updatedAt, createdAt: item.createdAt || null,
      madeIn: origin ? { threadId: origin, title: input.title(origin), kind: rec?.kind ?? "conversation", conversationId, conversationTitle: conversationId ? input.title(conversationId) : null } : null,
      starred: input.starred?.has(key) ?? false,
      byBot: !!maker,
      botId: owner ?? null,
    });
  }
  return result.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function registerBotThreads(bb: Bb, db: Database.Database, deps: BotThreadsServerDeps) {
  /** Per-threadId BB facts cache with TTL and in-flight coalescing. */
  const factsById = new Map<string, { at: number; fact: ThreadFacts | null }>();
  const factsInFlight = new Map<string, Promise<ThreadFacts | null>>();
  const rememberFact = (id: string, at: number, fact: ThreadFacts | null) => {
    if (factsById.has(id)) factsById.delete(id);
    else if (factsById.size >= FACTS_CACHE_MAX) {
      const oldest = factsById.keys().next().value;
      if (oldest !== undefined) factsById.delete(oldest);
    }
    factsById.set(id, { at, fact });
  };
  /** Short-TTL negative cache for unknown threadIds in `placed()`. */
  const unknownPlaced = new Map<string, number>();
  const invalidateFacts = (...threadIds: readonly string[]) => {
    for (const id of threadIds) {
      factsById.delete(id);
      factsInFlight.delete(id);
      unknownPlaced.delete(id);
    }
  };
  /** Cached machine list (hostId -> name) and total host count, refreshed at most once per HOSTS_TTL_MS. */
  let hostsCache: { at: number; names: Map<string, string>; count: number } | null = null;
  let hostsInFlight: Promise<{ names: Map<string, string>; count: number }> | null = null;
  /** Bounded LRU mapping environmentId -> hostId (null when unknown); an environment's host doesn't change. */
  const envHostCache = new Map<string, string | null>();
  const readHosts = async (): Promise<{ names: Map<string, string>; count: number }> => {
    const now = Date.now();
    if (hostsCache && now - hostsCache.at < HOSTS_TTL_MS) return hostsCache;
    if (hostsInFlight) return hostsInFlight;
    if (typeof bb.sdk.hosts?.list !== "function") return { names: new Map(), count: 0 };
    hostsInFlight = (async () => {
      const listed = await Promise.resolve().then(() => bb.sdk.hosts.list()).catch(() => null) as { id?: string; name?: string | null }[] | null;
      if (!Array.isArray(listed)) return hostsCache ?? { names: new Map(), count: 0 };
      const names = new Map<string, string>();
      for (const host of listed) {
        if (typeof host?.id === "string" && host.id) {
          const name = typeof host.name === "string" ? host.name.trim() : "";
          if (name) names.set(host.id, name);
        }
      }
      hostsCache = { at: Date.now(), names, count: listed.length };
      return hostsCache;
    })().finally(() => { hostsInFlight = null; });
    return hostsInFlight;
  };
  const cachedEnvHost = (environmentId: string): string | null | undefined => {
    if (!envHostCache.has(environmentId)) return undefined;
    const value = envHostCache.get(environmentId)!;
    envHostCache.delete(environmentId);
    envHostCache.set(environmentId, value);
    return value;
  };
  const rememberEnvHost = (environmentId: string, hostId: string | null) => {
    if (envHostCache.has(environmentId)) envHostCache.delete(environmentId);
    else if (envHostCache.size >= ENV_HOST_CACHE_MAX) {
      const oldest = envHostCache.keys().next().value;
      if (oldest !== undefined) envHostCache.delete(oldest);
    }
    envHostCache.set(environmentId, hostId);
  };
  /** Resolves hostName per thread (using environmentHostId when present, else cached environments.get) and whether 2+ machines exist. */
  const resolveHosts = async (threads: ReadonlyMap<string, ThreadFacts>, threadIds: readonly string[]): Promise<{ hostNameOf(threadId: string): string | null; multiHost: boolean }> => {
    const { names, count } = await readHosts();
    const missingEnvIds = new Set<string>();
    for (const threadId of threadIds) {
      const thread = threads.get(threadId);
      if (!thread || thread.environmentHostId || !thread.environmentId) continue;
      if (cachedEnvHost(thread.environmentId) === undefined) missingEnvIds.add(thread.environmentId);
    }
    if (missingEnvIds.size > 0 && typeof bb.sdk.environments?.get === "function") {
      await Promise.all([...missingEnvIds].map(async (environmentId) => {
        const env = await Promise.resolve().then(() => bb.sdk.environments.get({ environmentId })).catch(() => null) as { hostId?: string | null } | null;
        if (env !== null) rememberEnvHost(environmentId, typeof env.hostId === "string" && env.hostId ? env.hostId : null);
      }));
    }
    const hostNameOf = (threadId: string): string | null => {
      const thread = threads.get(threadId);
      if (!thread) return null;
      const hostId = thread.environmentHostId ?? (thread.environmentId ? cachedEnvHost(thread.environmentId) ?? null : null);
      return hostId ? names.get(hostId) ?? null : null;
    };
    return { hostNameOf, multiHost: count > 1 };
  };
  const changed = (changes: readonly BotChange[]) => { deps.changed(changes); };
  const threadChanged = (threadId: string, extra: readonly BotChangeKind[] = []) => {
    invalidateFacts(threadId);
    const rec = store.get(threadId);
    changed(rec ? [{ botId: rec.botId, kinds: [kindOf(rec), ...extra] }] : []);
  };
  const store = new BotThreads({
    db, sdk: bb.sdk, changed, log: deps.log,
    ...(deps.becameWorker ? { becameWorker: deps.becameWorker } : {}),
    signals: () => ({ ...deps.signals(), focusedBotId: null }),
    ...(deps.mirrorLive ? { mirrorLive: deps.mirrorLive } : {}),
  });
  const known = (threadId: string) => !!store.get(threadId);
  /** The messages of the Bots' conversations, for the Conversations page's search (src/conversation-text.ts). */
  const text = new ConversationText({ db, sdk: bb.sdk, log: deps.log });

  /** A fork's point in its source (the last copied turn), from BB where it says. */
  const lookUpForkPoint = async (threadId: string) => {
    if (!deps.forkPoint) return;
    const point = await deps.forkPoint(threadId).catch(() => null);
    if (point) store.forkedAt(threadId, { sourceThreadId: point.sourceThreadId, turnId: point.sourceTurnId });
  };

  // Thread events. A reload stops the reconcile still waiting: the old instance's handles are stale.
  let reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  // After a reload the old instance's database is closed: work it started that ends later must not touch it or reject unhandled.
  let disposed = false;
  const quiet = (error: unknown) => { if (!disposed) deps.log(`Studio threads: ${error instanceof Error ? error.message : String(error)}`); };
  bb.onDispose(() => {
    disposed = true;
    if (reconcileTimer) { clearTimeout(reconcileTimer); reconcileTimer = null; }
  });
  bb.events.on("thread.created", ({ thread }) => {
    invalidateFacts(thread.id);
    void store.created(thread as ThreadFacts).then(() => {
      if (disposed) return;
      const rec = store.get(thread.id);
      if (rec?.kind === "conversation" && rec.forkedFrom && !rec.forkedFrom.messageId) return lookUpForkPoint(thread.id);
      if (!rec) {
        const notifyBot = deps.bots()[0]?.id;
        changed(notifyBot ? [{ botId: notifyBot, kinds: ["conversations"] }] : []);
      }
    }).catch(quiet);
    // A side chat learns its reply a moment later, a runner its thread: apply them.
    // Debounce so bulk thread creation triggers a single reconcile instead of N.
    if (reconcileTimer) clearTimeout(reconcileTimer);
    reconcileTimer = setTimeout(() => {
      reconcileTimer = null;
      if (disposed) return;
      try { store.reconcile(); } catch { /* the next sweep */ }
    }, 8_000);
  });
  bb.events.on("thread.archived", ({ thread }) => { invalidateFacts(thread.id); store.archived(thread.id, true); });
  bb.events.on("thread.unarchived", ({ thread }) => { invalidateFacts(thread.id); if (known(thread.id)) store.archived(thread.id, false); else void store.created(thread as ThreadFacts).catch(quiet); });
  bb.events.on("thread.deleted", ({ thread }) => { invalidateFacts(thread.id); store.deleted(thread.id); text.forget(thread.id); });
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
    invalidateFacts(thread.id);
    if (!known(thread.id)) return;
    if (store.get(thread.id)?.kind === "conversation") text.touched(thread.id);
    store.idle(thread.id, lastAssistantText);
    void store.repliedSince(thread.id).catch(() => false);
    threadChanged(thread.id);
    // A mention of a thread Studio keeps no title for reads as its BB title once BB answers.
    void store.nameMentions(thread.id, lastAssistantText).catch(() => {});
  });
  // A turn starting or failing, or a question, is real activity (BB's updated_at isn't: the importer moves it).
  for (const event of ["thread.active", "thread.failed"] as const) bb.events.on(event, ({ thread }) => {
    invalidateFacts(thread.id);
    if (!known(thread.id)) return;
    store.touched(thread.id);
    void store.repliedSince(thread.id).catch(() => false);
    threadChanged(thread.id);
  });
  bb.events.on("interaction.pending", ({ thread }) => { invalidateFacts(thread.id); if (known(thread.id)) { store.touched(thread.id); threadChanged(thread.id, store.get(thread.id)?.kind === "conversation" ? ["needs-you"] : []); } });

  const facts = async (ids: readonly string[]): Promise<Map<string, ThreadFacts>> => {
    const unique = [...new Set(ids)];
    const result = new Map<string, ThreadFacts>();
    if (!unique.length) return result;
    const now = Date.now();
    const pending: Promise<readonly [string, ThreadFacts | null]>[] = [];
    const missing: string[] = [];
    for (const id of unique) {
      const hit = factsById.get(id);
      if (hit && now - hit.at < FACTS_TTL_MS) {
        if (hit.fact) result.set(id, hit.fact);
        continue;
      }
      const inflight = factsInFlight.get(id);
      if (inflight) {
        pending.push(inflight.then((fact) => [id, fact] as const));
        continue;
      }
      missing.push(id);
    }
    let batchPromise: Promise<Map<string, ThreadFacts>> | null = null;
    if (missing.length) {
      const batchAt = Date.now();
      const perId = new Map<string, Promise<ThreadFacts | null>>();
      const batch = store.facts(missing).then((loaded) => {
        for (const id of missing) {
          const fact = loaded.get(id) ?? null;
          if (factsInFlight.get(id) === perId.get(id)) {
            rememberFact(id, batchAt, fact);
            factsInFlight.delete(id);
          }
        }
        return loaded;
      }, (error) => {
        for (const id of missing) {
          if (factsInFlight.get(id) === perId.get(id)) factsInFlight.delete(id);
        }
        throw error;
      });
      for (const id of missing) {
        const entryPromise = batch.then((loaded) => loaded.get(id) ?? null);
        perId.set(id, entryPromise);
        factsInFlight.set(id, entryPromise);
      }
      batchPromise = batch;
    }
    if (pending.length) {
      const resolved = await Promise.all(pending);
      for (const [id, fact] of resolved) {
        if (fact) result.set(id, fact);
      }
    }
    if (batchPromise) {
      const loaded = await batchPromise;
      for (const [id, fact] of loaded) result.set(id, fact);
    }
    return result;
  };
  const botOrCurrent = (botId: string | undefined, bots: readonly SpaceBot[] = deps.bots()): string | null => {
    if (botId) return bots.some((bot) => bot.id === botId) ? botId : null;
    const focus = store.focus();
    return bots.find((bot) => bot.id === focus)?.id ?? bots[0]?.id ?? null;
  };
  const titleFrom = (all: ReadonlyMap<string, ThreadFacts>, records?: ReadonlyMap<string, BotThreadRecord>) => (threadId: string): string => {
    const rec = records ? (records.get(threadId) ?? store.get(threadId)) : store.get(threadId);
    const thread = all.get(threadId);
    if (rec?.kind === "conversation") return conversationTitle(rec, thread);
    return rec?.title?.trim() || thread?.title?.trim() || thread?.titleFallback?.trim() || "a thread";
  };
  /**
   * Conversations with no latest line yet get one, a few per read: the
   * newest reply that says something (Main's turns are mostly a quiet
   * "[PASS]", so BB's last output alone left Main's second line empty), else
   * BB's output. A row filled with nothing ("") is looked at again once per
   * run, for a reply that came before Studio read its events.
   */
  const fillLatest = async (botId: string): Promise<boolean> => {
    const missing = [...store.missingLatest(botId, LATEST_FILL), ...store.emptyLatest(botId, LATEST_FILL).filter((threadId) => !rechecked.has(threadId))].slice(0, LATEST_FILL);
    if (!missing.length) return false;
    let updated = false;
    await Promise.all(missing.map(async (threadId) => {
      if (disposed) return;
      rechecked.add(threadId);
      const events = await bb.sdk.threads.events.list({ threadId, order: "desc", limit: "60", types: ["item/completed"] } as never).catch(() => []) as { data?: { item?: { type?: string; text?: string } } }[];
      if (disposed) return;
      const reply = events.map((event) => event.data?.item).find((item) => item?.type === "agentMessage" && !!latestLine(item.text))?.text ?? null;
      if (reply) {
        const titles = await store.mentionTitles(reply);
        if (disposed) return;
        store.fillLatest(threadId, reply, true, titles);
        updated = true;
        return;
      }
      const output = await bb.sdk.threads.output({ threadId }).catch(() => null) as { output?: string | null } | null;
      if (disposed) return;
      const titles = await store.mentionTitles(output?.output);
      if (disposed) return;
      store.fillLatest(threadId, output?.output ?? null, false, titles);
      if (output?.output) updated = true;
    }));
    return updated;
  };
  const rechecked = new Set<string>();
  const fillLatestInFlight = new Set<string>();
  let fillActivityInFlight = false;
  const scheduleFill = (botId: string) => {
    if (disposed) return;
    if (!fillLatestInFlight.has(botId)) {
      const hasMissing = store.missingLatest(botId, 1).length > 0 || store.emptyLatest(botId, LATEST_FILL).some((threadId) => !rechecked.has(threadId));
      if (hasMissing) {
        fillLatestInFlight.add(botId);
        void fillLatest(botId).then((updated) => {
          if (!disposed && updated) changed([{ botId, kinds: ["conversations"] }]);
        }).catch(() => {}).finally(() => { fillLatestInFlight.delete(botId); });
      }
    }
    if (!fillActivityInFlight && store.missingActivity(1).length > 0) {
      fillActivityInFlight = true;
      void fillActivity(ACTIVITY_PER_VIEW).then((updated) => {
        if (!disposed && updated > 0) changed([{ botId, kinds: ["conversations", "workers"] }]);
      }).catch(() => {}).finally(() => { fillActivityInFlight = false; });
    }
  };

  /** Each conversation row with its Workspace's open tab count. */
  const withTabCounts = <T extends { conversations: readonly ConversationRow[] }>(view: T): T => {
    if (!deps.tabCounts || !view.conversations.length) return view;
    const counts = deps.tabCounts(view.conversations.map((row) => row.threadId));
    return { ...view, conversations: view.conversations.map((row) => ({ ...row, tabCount: counts.get(row.threadId) ?? 0 })) };
  };
  /** Attaches resolved machine names (hostName) to conversations and workers. */
  const withHosts = async <T extends { conversations: readonly ConversationRow[]; workers: readonly WorkerRow[] }>(view: T, threads: ReadonlyMap<string, ThreadFacts>): Promise<T & { multiHost: boolean }> => {
    const ids = [...view.conversations.map((row) => row.threadId), ...view.workers.map((row) => row.threadId)];
    const { hostNameOf, multiHost } = await resolveHosts(threads, ids);
    return {
      ...view,
      conversations: view.conversations.map((row) => ({ ...row, hostName: hostNameOf(row.threadId) })),
      workers: view.workers.map((row) => ({ ...row, hostName: hostNameOf(row.threadId) })),
      multiHost,
    };
  };
  /** One Bot's rows with BB's view of them, for the sidebar and its "N older" lists. */
  const botRows = async (id: string) => {
    scheduleFill(id);
    const records = store.all(id);
    const listed = records.filter((rec) => rec.archivedAt === null);
    const raisedBy = listed.flatMap((rec) => rec.needsYou?.source && store.get(rec.needsYou.source)?.kind === "worker" ? [rec.needsYou.source] : []);
    const links = [...listed.flatMap((rec) => [rec.forkedFrom?.threadId, rec.ownerConversationId].filter((each): each is string => !!each)), ...raisedBy];
    const factIds = [...listed.map((rec) => rec.threadId), ...links];
    const threads = await facts(factIds);
    let readAt = Date.now();
    for (const threadId of factIds) {
      const hit = factsById.get(threadId);
      if (hit && hit.at < readAt) readAt = hit.at;
    }
    const others = links.filter((link) => !records.some((rec) => rec.threadId === link)).flatMap((link) => store.get(link) ?? []);
    const all = [...records, ...others];
    // A worker's approval or question answered anywhere: the conversation it marked is clear.
    const stale = staleRaises(all, threads, readAt);
    for (const source of stale) store.clearNeedsYouFrom(source);
    return { records: stale.length ? [...store.all(id), ...others] : all, threads };
  };
  /** Reads the latest real activity of rows that have none yet, from their events, a few at a time. */
  const fillActivity = async (limit: number) => {
    const rows = store.missingActivity(limit);
    let updated = 0;
    for (let at = 0; at < rows.length; at += ACTIVITY_PARALLEL) {
      if (disposed) break;
      await Promise.all(rows.slice(at, at + ACTIVITY_PARALLEL).map(async (rec) => {
        const when = await store.lastActivity(rec.threadId, rec.createdAt);
        if (disposed) return;
        if (when !== null) {
          store.fillActivity(rec.threadId, when);
          updated++;
        }
      }));
    }
    return updated;
  };
  /** Never fails a view: no badges then. */
  const schedules = (): ReadonlyMap<string, WorkerSchedule> => {
    try { return deps.workerSchedules?.() ?? new Map(); } catch { return new Map(); }
  };
  const view = async (botId: string | undefined) => {
    const id = botOrCurrent(botId);
    if (!id) return { botId: null, conversations: [], workers: [], hiddenWorkers: 0, hiddenToday: 0, olderConversations: 0, multiHost: false };
    const { records, threads } = await botRows(id);
    const { runnerBot } = deps.signals();
    const base = withTabCounts(threadsView(id, records, threads, Date.now(), { ownThread: (threadId, thread) => botOwnThread(threadId, thread, runnerBot), schedules: schedules() }));
    return withHosts(base, threads);
  };
  /** What the sidebar leaves out, and the finished conversations, newest first. */
  const older = async (botId: string | undefined) => {
    const id = botOrCurrent(botId);
    if (!id) return { botId: null, conversations: [], workers: [], finished: [] };
    const { records, threads } = await botRows(id);
    const rest = olderView(id, records, threads, Date.now(), schedules());
    const done = records.filter((rec) => rec.botId === id && rec.kind === "conversation" && rec.archivedAt !== null && rec.finishedSummary !== null)
      .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0)).slice(0, 200);
    const archived = done.length
      ? await bb.sdk.threads.list({ threadIds: done.map((rec) => rec.threadId), archived: true, includeHidden: true, limit: 200 } as never).catch(() => []) as ThreadFacts[]
      : [];
    const bbTitles = new Map(archived.map((thread) => [thread.id, thread.title?.trim() || thread.titleFallback?.trim() || null]));
    const failed = new Set(archived.filter((thread) => thread.status === "error").map((thread) => thread.id));
    const finished = done.map((rec) => ({ threadId: rec.threadId, title: rec.title?.trim() || bbTitles.get(rec.threadId) || "Untitled conversation", finishedAt: rec.archivedAt!, summary: rec.finishedSummary!, failed: failed.has(rec.threadId) }));
    const { multiHost: _multiHost, ...withHostRows } = await withHosts(withTabCounts(rest), threads);
    return { ...withHostRows, finished };
  };

  /** A conversation's whole summary: what finishing it wrote, else the record it saved under "Conversations". */
  const summaryOf = (rec: BotThreadRecord, saved: ReadonlyMap<string, string>) => rec.finishedSummary?.trim() || saved.get(rec.threadId)?.trim() || null;
  /** BB's view of archived threads, which threads.list leaves out unless asked. */
  const archivedFacts = async (ids: readonly string[]): Promise<Map<string, ThreadFacts>> => {
    const result = new Map<string, ThreadFacts>();
    for (let at = 0; at < ids.length; at += 200) {
      const batch = ids.slice(at, at + 200);
      const listed = await bb.sdk.threads.list({ threadIds: batch, archived: true, includeHidden: true, limit: 200 } as never).catch(() => []) as ThreadFacts[];
      for (const thread of listed) result.set(thread.id, thread);
    }
    return result;
  };
  /** The Conversations page: every conversation, active then archived, and the workers; with each conversation's whole summary for search. */
  const conversationsAll = async (botId: string | undefined) => {
    const id = botOrCurrent(botId);
    if (!id) return { page: { botId: null, conversations: [], workers: [] }, summaries: new Map<string, string>() };
    const { records, threads } = await botRows(id);
    const archived = records.filter((rec) => rec.botId === id && rec.kind === "conversation" && rec.archivedAt !== null)
      .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0)).slice(0, ARCHIVED_LISTED);
    const all = new Map([...threads, ...(await archivedFacts(archived.map((rec) => rec.threadId)))]);
    const listed = new Set(archived.map((rec) => rec.threadId));
    const kept = records.filter((rec) => rec.archivedAt === null || listed.has(rec.threadId));
    const saved = deps.conversationSummaries?.(id) ?? new Map<string, string>();
    const replies = text.newestReplies(kept.filter((rec) => rec.kind === "conversation" && !rec.latest?.text).map((rec) => rec.threadId));
    const title = titleFrom(all);
    const summaries = new Map<string, string>();
    const page = conversationsPage(id, kept, all, {
      summary: (rec, name) => { const whole = summaryOf(rec, saved); if (whole) summaries.set(rec.threadId, summaryBody(whole, name)); return summaryPreview(whole, name); },
      latest: (rec) => latestLine(replies.get(rec.threadId), title),
    }, schedules());
    // The page is open: read what isn't read yet, for its search.
    void text.readAll(page.conversations.map((row) => row.threadId)).catch(quiet);
    return { page, summaries };
  };
  const conversationsSearch = async ({ botId, query }: { botId?: string; query: string }) => {
    const { page, summaries } = await conversationsAll(botId);
    const ids = page.conversations.map((row) => row.threadId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([text.readAll(ids).catch(quiet), new Promise((resolve) => { timer = setTimeout(resolve, SEARCH_READ_WAIT_MS); })]);
    clearTimeout(timer);
    const hits = text.search(query, page.conversations.map((row) => ({ threadId: row.threadId, title: row.title, summary: summaries.get(row.threadId) ?? null })))
      .map((hit) => ({ ...hit, kind: "conversation" as const }));
    // Workers: their titles match on the page; BB's search finds the messages of the ones it can see.
    const workers = new Set(page.workers.map((row) => row.threadId));
    const words = queryWords(query);
    const found = workers.size && words.length ? await Promise.resolve().then(() => bb.sdk.threads.search({ query, limitPerGroup: "50" })).catch(() => null) : null;
    const workerHits = found ? [...found.active.results, ...found.archived.results].flatMap((result) => {
      if (!workers.has(result.thread.id)) return [];
      const match = result.matches.find((each) => each.sourceKind !== "title" && each.sourceKind !== "title_fallback");
      return [{ threadId: result.thread.id, kind: "worker" as const, field: match ? "message" as const : "title" as const, snippet: match ? snippetOf(plainLine(match.text), words) : null }];
    }) : [];
    return { hits: [...hits, ...workerHits], indexing: text.pending(ids) };
  };

  const isSingleThreadOf = (bot: SpaceBot | undefined, botId: string): boolean => {
    if (isSingleThreadBot(bot)) return true;
    const providerId = bot?.defaultModel !== undefined ? bot.defaultModel?.providerId : deps.defaultModel(botId)?.providerId;
    return isSingleThreadProvider(providerId);
  };
  const isSingleThread = (botId: string): boolean => isSingleThreadOf(deps.bots().find((each) => each.id === botId), botId);

  const spaces = async (): Promise<{ bots: BotSpace[]; currentBotId: string | null }> => {
    const bots = deps.bots();
    const listed = store.listed();
    const records = listed.filter((rec) => rec.kind === "conversation");
    const threads = await facts(listed.map((rec) => rec.threadId));
    return {
      currentBotId: botOrCurrent(undefined, bots),
      bots: bots.map((bot, index) => ({
        id: bot.id, name: bot.name, avatar: bot.avatar, shape: bot.shape ?? null, color: bot.color ?? null,
        primary: bot.primary ?? index === 0, mainThreadId: bot.threadId, needsYou: botNeedsYou(bot.id, records, threads), appearance: bot.appearance ?? null,
        ...(bot.presence ? { presence: bot.presence } : {}), activity: botActivity(bot.id, listed, threads),
        ...(bot.state ? { state: bot.state } : {}),
        ...(isSingleThreadOf(bot, bot.id) ? { singleThread: true } : {}),
      })),
    };
  };

  const placed = async (threadId: string): Promise<BotThreadRecord | null> => {
    const known = store.get(threadId);
    if (known) {
      unknownPlaced.delete(threadId);
      return known;
    }
    const negAt = unknownPlaced.get(threadId);
    if (negAt !== undefined && Date.now() - negAt < UNKNOWN_PLACED_TTL_MS) return null;
    // A thread Studio hasn't seen (made before it ran, or brought back): place it now.
    const thread = await bb.sdk.threads.get({ threadId }).catch(() => null) as ThreadFacts | null;
    const classified = thread && !thread.archivedAt ? await store.classify(thread, "created") : null;
    if (!classified) {
      if (unknownPlaced.size >= UNKNOWN_PLACED_MAX && !unknownPlaced.has(threadId)) {
        const oldest = unknownPlaced.keys().next().value;
        if (oldest !== undefined) unknownPlaced.delete(oldest);
      }
      unknownPlaced.set(threadId, Date.now());
    }
    return classified;
  };
  const owner = async (threadId: string): Promise<string | null> => (await placed(threadId))?.botId ?? null;
  const info = async (threadId: string): Promise<BotThreadInfo | null> => {
    const rec = await placed(threadId);
    if (!rec) return null;
    const bot = deps.bots().find((each) => each.id === rec!.botId);
    const workers = rec.kind === "conversation" ? store.workersOf(rec.threadId).slice(0, INFO_WORKERS_CAP) : [];
    const linkedIds = [rec.forkedFrom?.threadId, rec.ownerConversationId].filter((each): each is string => !!each);
    const recordMap = new Map<string, BotThreadRecord>([[rec.threadId, rec], ...workers.map((each) => [each.threadId, each] as const)]);
    const missingLinked = linkedIds.filter((id) => !recordMap.has(id));
    if (missingLinked.length) {
      for (const [id, found] of store.getMany(missingLinked)) recordMap.set(id, found);
    }
    const ids = [rec.threadId, ...linkedIds, ...workers.map((each) => each.threadId)];
    const threads = await facts(ids);
    const title = titleFrom(threads, recordMap);
    const thread = threads.get(rec.threadId);
    const tag = repoTag(thread);
    const status = rec.kind === "worker" ? workerStatus(thread) : null;
    // A mirrored worker waits in bb: its pending interactions are bb's (src/mirror-live.ts).
    const waiting = status !== "needs-you" ? null
      : thread?.mirroredPending ? waitingOn(thread.mirroredPending as Interaction[])
      : waitingOn(await bb.sdk.threads.interactions.list({ threadId: rec.threadId }).catch(() => []) as Interaction[]);
    return {
      threadId: rec.threadId, botId: rec.botId, botName: bot?.name ?? "Bot", kind: rec.kind, isMain: rec.isMain, title: title(rec.threadId),
      forkedFrom: rec.forkedFrom ? { ...rec.forkedFrom, title: title(rec.forkedFrom.threadId) } : null,
      owner: rec.kind === "worker" && rec.ownerConversationId ? { threadId: rec.ownerConversationId, title: title(rec.ownerConversationId) } : null,
      status, waitingOn: waiting, startedAt: thread?.createdAt ?? rec.createdAt, tag: tag?.tag ?? null, branch: tag?.branch ?? null,
      archivedAt: rec.archivedAt, finishedSummary: rec.finishedSummary, finishing: isFinishing(db, rec.threadId), needsYou: rec.kind === "conversation" ? needsYouOf(rec, thread) : null,
      projectId: thread?.projectId ?? null,
      workers: conversationWorkers(workers, threads, Date.now()).slice(0, 12).map((worker) => ({ threadId: worker.threadId, title: title(worker.threadId), status: worker.status })),
    };
  };

  /** Sends the user's question about a worker to the Bot in the worker's conversation. */
  const askAboutWorker = async (threadId: string, text: string) => {
    const rec = store.get(threadId);
    if (!rec || rec.kind !== "worker") throw new Error("That thread isn't a worker.");
    const main = deps.bots().find((bot) => bot.id === rec.botId)?.threadId ?? null;
    const conversationId = rec.ownerConversationId && store.get(rec.ownerConversationId) ? rec.ownerConversationId : main;
    if (!conversationId) throw new Error("This worker's Bot has no conversation to ask in.");
    const threads = await facts([threadId, conversationId]);
    const worker = threads.get(threadId);
    const name = (rec.title?.trim() || worker?.title?.trim() || worker?.titleFallback?.trim() || "this worker").replace(/[[\]]/g, "");
    const link = worker?.projectId ? `/projects/${worker.projectId}/threads/${threadId}` : `/threads/${threadId}`;
    await bb.sdk.threads.send({ threadId: conversationId, mode: "auto", input: [{ type: "text", text: `About the worker [${name}](${link}): ${text.trim()}`, mentions: [] }] } as never);
    threadChanged(conversationId);
    return { conversationId, projectId: threads.get(conversationId)?.projectId ?? null };
  };

  /**
   * The approvals waiting in a conversation's workers, for its live cards
   * (src/ui/conversations/ConversationApprovals.tsx). A worker's approval
   * belongs where server.ts raises it: its conversation, else Main. Only
   * workers active in the last week are asked (a pending interaction marks
   * the worker active when it arrives), and only those BB says wait.
   */
  const pushIds = (threadId: string): { botId?: string; conversationId?: string; workerId?: string } => {
    const rec = store.get(threadId);
    if (!rec) return {};
    if (rec.kind === "conversation") return { botId: rec.botId, conversationId: rec.threadId };
    const owner = rec.ownerConversationId ? store.get(rec.ownerConversationId) : null;
    const conversationId = owner && owner.archivedAt === null ? owner.threadId : deps.bots().find((bot) => bot.id === rec.botId)?.threadId ?? null;
    return conversationId ? { botId: rec.botId, conversationId, workerId: rec.threadId } : { botId: rec.botId };
  };
  const approvalPush = async (thread: { id: string; projectId?: string | null }, interaction: Interaction): Promise<WorkerApprovalPush | null> => {
    if (!interaction.id || (interaction.status !== undefined && interaction.status !== "pending") || !isWorkerApproval(interaction)) return null;
    const { botId, conversationId, workerId } = pushIds(thread.id);
    if (!botId || !conversationId || !workerId) return null;
    const threads = await facts([conversationId, workerId]);
    const title = titleFrom(threads);
    return workerApprovalPush({
      botId, botName: deps.bots().find((bot) => bot.id === botId)?.name ?? "Bot",
      conversationId, conversationTitle: title(conversationId),
      workerId, workerTitle: title(workerId),
      projectId: threads.get(workerId)?.projectId ?? thread.projectId ?? PERSONAL_PROJECT_ID,
      interaction,
    });
  };
  const conversationApprovals = async (threadId: string) => {
    const rec = store.get(threadId);
    if (!rec || rec.kind !== "conversation" || rec.archivedAt !== null) return { approvals: [] };
    const main = deps.bots().find((bot) => bot.id === rec.botId)?.threadId ?? null;
    const now = Date.now();
    const target = (worker: BotThreadRecord) => {
      const owner = worker.ownerConversationId ? store.get(worker.ownerConversationId) : null;
      return owner && owner.archivedAt === null ? owner.threadId : main;
    };
    const candidates = store.all(rec.botId).filter((each) => each.kind === "worker" && each.archivedAt === null && target(each) === threadId && now - (each.activityAt ?? each.createdAt) < APPROVAL_WINDOW_MS);
    if (!candidates.length) return { approvals: [] };
    const threads = await facts(candidates.map((each) => each.threadId));
    const waiting = candidates.filter((each) => threads.get(each.threadId)?.hasPendingInteraction === true);
    const title = titleFrom(threads);
    const found = await Promise.all(waiting.map(async (worker) => {
      const list = await bb.sdk.threads.interactions.list({ threadId: worker.threadId }).catch(() => []) as (Interaction & { createdAt?: number })[];
      return list.filter((each) => each.status === "pending" && isWorkerApproval(each)).map((each) => ({
        at: each.createdAt ?? 0,
        worker: { threadId: worker.threadId, title: title(worker.threadId), projectId: threads.get(worker.threadId)?.projectId ?? null },
        approval: viewOf(each),
      }));
    }));
    return { approvals: found.flat().sort((a, b) => a.at - b.at).map(({ worker, approval }) => ({ worker, approval })) };
  };

  const sides = deps.sideThreads ?? new SideThreads({ db, sdk: bb.sdk, changed: () => {}, botFor: (threadId) => { const rec = store.get(threadId); return rec?.isMain ? { id: rec.botId, name: "" } : null; } });
  const messageThreads = new MessageThreads({
    sdk: bb.sdk, sides,
    source: async (threadId) => store.get(threadId) ?? await info(threadId).then(() => store.get(threadId)),
    title: async (threadId) => {
      const rec = store.get(threadId);
      const thread = rec?.isMain ? null : await bb.sdk.threads.get({ threadId }).catch(() => null) as ThreadFacts | null;
      return rec ? conversationTitle(rec, thread) : thread?.title?.trim() || "Conversation";
    },
    recordFork: (threadId, botId, from) => { store.recordFork(threadId, botId, from); },
    defaultModel: (botId) => deps.defaultModel(botId),
    changed: (threadId) => threadChanged(threadId),
    log: deps.log,
    ...(deps.seeds ? { seeds: deps.seeds } : {}),
  });
  const forkConversation = async (input: MessageRef) => {
    const { threadId, projectId } = await messageThreads.fork(input);
    return { threadId, projectId };
  };

  /**
   * A Bot's + New: BB's new-thread request (its composer, seeded with the
   * Bot's default model; the user's picks win), spawned and recorded as that
   * Bot's conversation. The Bot is focused first, so BB's thread.created
   * places it there too.
   */
  const startConversation = async ({ botId, request }: { botId: string | null; request: NewConversationRequest }) => {
    if (botId !== null) {
      if (!deps.bots().some((bot) => bot.id === botId)) throw new Error(`No Bot "${botId}".`);
      if (isSingleThread(botId)) throw new Error(SINGLE_THREAD_BOT_ERROR);
      store.setFocus(botId);
    }
    let spawnRequest = request as Record<string, unknown>;
    if (spawnRequest.providerId === "auto") {
      const { providerId: _auto, ...withoutAuto } = spawnRequest;
      spawnRequest = withoutAuto;
    }
    let thread: { id: string; projectId?: string | null };
    const metadata = botId !== null ? { pluginMetadata: { botConversation: botId } } : { pluginMetadata: { ...PLAIN_THREAD_METADATA } };
    try {
      thread = await bb.sdk.threads.spawn({ ...spawnRequest, ...metadata } as never) as typeof thread;
    } catch (error) {
      // The composer was seeded with the Bot's default model, which can't start now (its provider signed out, the model gone):
      // fall back to BB's default so + New still works. A model the user picked themselves fails as BB says.
      const preset = botId !== null ? deps.defaultModel(botId) : null;
      const asked = spawnRequest as { providerId?: string; model?: string };
      if (!preset || asked.providerId !== preset.providerId || asked.model !== preset.model || !modelProblem(error)) throw error;
      deps.log(`The default model ${preset.providerId}/${preset.model} couldn't start a conversation (${String((error as Error)?.message ?? error).slice(0, 200)}); using BB's default.`);
      const { providerId: _providerId, model: _model, reasoningLevel: _reasoning, executionInputSources: _sources, ...rest } = spawnRequest;
      thread = await bb.sdk.threads.spawn({ ...rest, ...metadata } as never) as typeof thread;
    }
    if (botId !== null) {
      store.recordConversation(thread.id, botId);
      threadChanged(thread.id);
    } else {
      const notifyBot = deps.bots()[0]?.id;
      changed(notifyBot ? [{ botId: notifyBot, kinds: ["conversations"] }] : []);
    }
    return { threadId: thread.id, projectId: thread.projectId ?? null };
  };

  /** The project of a Bot's Main, where its conversations live; null when it has no Main (being replaced). */
  const botProject = async (botId: string): Promise<string | null> => {
    const bot = deps.bots().find((each) => each.id === botId);
    return bot?.threadId ? (await facts([bot.threadId])).get(bot.threadId)?.projectId ?? null : null;
  };

  const ask = async ({ text, to }: { text: string; to: { kind: "thread"; threadId: string } | { kind: "new"; botId: string | null } }) => {
    if (to.kind === "thread") {
      if (store.get(to.threadId)?.kind === "worker") {
        const asked = await askAboutWorker(to.threadId, text);
        return { threadId: asked.conversationId, projectId: asked.projectId };
      }
      await bb.sdk.threads.send({ threadId: to.threadId, mode: "auto", input: [{ type: "text", text, mentions: [] }] } as never);
      threadChanged(to.threadId);
      return { threadId: to.threadId, projectId: (await facts([to.threadId])).get(to.threadId)?.projectId ?? null };
    }
    const id = botOrCurrent(to.botId ?? undefined);
    const bot = deps.bots().find((each) => each.id === id);
    if (!bot) throw new Error(to.botId ? `No Bot "${to.botId}".` : "Make your Bot first.");
    if (isSingleThread(bot.id)) throw new Error(SINGLE_THREAD_BOT_ERROR);
    // A Bot's conversations live in the personal project; a Main that is gone (being replaced) doesn't stop a new one.
    const projectId = (await botProject(bot.id)) ?? PERSONAL_PROJECT_ID;
    const chosen = deps.defaultModel(bot.id);
    const model = chosen ? {
      providerId: chosen.providerId, model: chosen.model, ...(chosen.reasoning ? { reasoningLevel: chosen.reasoning } : {}),
      executionInputSources: { providerId: "explicit", model: "explicit", ...(chosen.reasoning ? { reasoningLevel: "explicit" } : {}) },
    } : {};
    store.setFocus(bot.id);
    const input = [{ type: "text", text, mentions: [] }];
    const request = { projectId, environment: { type: "project-default" }, input, pluginMetadata: { botConversation: bot.id } };
    let thread: { id: string; projectId?: string | null };
    try {
      thread = await bb.sdk.threads.spawn({ ...request, ...model } as never) as typeof thread;
    } catch (error) {
      // The Bot's default model can't start (its provider signed out, or the model gone): the project's default instead.
      // Only then: a timeout may have made the thread already, and retrying would make a second conversation.
      if (!chosen || !modelProblem(error)) throw error;
      deps.log(`${bot.name}'s default model ${chosen.providerId}/${chosen.model} couldn't start a conversation (${String((error as Error)?.message ?? error).slice(0, 200)}); using the project's default.`);
      thread = await bb.sdk.threads.spawn(request as never) as typeof thread;
    }
    store.recordConversation(thread.id, bot.id);
    threadChanged(thread.id);
    return { threadId: thread.id, projectId: thread.projectId ?? projectId };
  };

  /**
   * Makes an existing thread a conversation of a Bot (a worker the user or
   * Main wants to keep talking in): listed, theirs (no sweep moves it back).
   * The workers it started move under it. Refuses a Main, an archived
   * thread, a thread BB doesn't have, and a conversation already (with only
   * a title, that renames it). Answers the record and what happened.
   */
  const adoptConversation = async ({ threadId, botId, title }: { threadId: string; botId?: string; title?: string | null }): Promise<{ rec: BotThreadRecord; renamed: boolean }> => {
    const rec = store.get(threadId);
    const main = deps.bots().find((bot) => bot.threadId === threadId);
    if (rec?.isMain || main) throw new Error(`That is ${main?.name ?? "the Bot"}'s Main, already a conversation.`);
    const id = botId ?? rec?.botId ?? botOrCurrent(undefined);
    if (!id || !deps.bots().some((bot) => bot.id === id)) throw new Error(botId ? `No Bot "${botId}".` : "Make your Bot first.");
    if (rec && rec.botId !== id) throw new Error(`That thread is another Bot's ${rec.kind}.`);
    if (rec?.kind === "conversation") {
      if (title === undefined) throw new Error("That thread is already a conversation.");
      return { rec: store.update(threadId, { title }), renamed: true };
    }
    const thread = (await store.facts([threadId])).get(threadId);
    if (!thread) throw new Error(`No thread ${threadId}.`);
    if (thread.archivedAt) throw new Error("That thread is archived; unarchive it first.");
    if (studioHelperFork(thread)) throw new Error("That's one of Studio's own helper threads; it stays a worker.");
    // A runner's thread says so in Studio's metadata on it (src/runners.ts seeds it) before the runner saves its id.
    // Unreadable (an older BB): the runner checks above stand alone.
    const metadata = await Promise.resolve().then(() => bb.sdk.threads.getPluginMetadata({ threadId })).catch(() => null) as { runner?: unknown } | null;
    if (metadata?.runner) throw new Error("That's a runner; it stays with its bot.");
    // The workers it started (at any depth, through archived ones and ones it owns already), by BB's record of who
    // spawned whom: they move under it. Only threads made after it can be its.
    const workers: string[] = [];
    const rows = store.all(id).filter((each) => each.kind === "worker" && each.threadId !== threadId && each.createdAt >= (thread.createdAt ?? 0));
    const mine = new Set([threadId, ...rows.filter((each) => each.ownerConversationId === threadId).map((each) => each.threadId)]);
    const candidates = rows.filter((each) => !mine.has(each.threadId));
    if (candidates.length) {
      const read = await store.facts(candidates.map((each) => each.threadId));
      for (let grew = true; grew;) {
        grew = false;
        for (const each of candidates) {
          const facts = read.get(each.threadId);
          const spawner = [facts?.originKind === "fork" ? facts.sourceThreadId : null, facts?.parentThreadId, facts?.lifecycleOwnerThreadId].find((one) => !!one && mine.has(one));
          if (spawner && !mine.has(each.threadId)) { mine.add(each.threadId); workers.push(each.threadId); grew = true; }
        }
      }
    }
    const adopted = store.adoptConversation(threadId, id, { ...(title !== undefined ? { title } : {}), workers });
    deps.log(`Conversations and workers: ${threadId} is a conversation of ${id} now${workers.length ? `, with ${workers.length} worker(s)` : ""}.`);
    return { rec: adopted, renamed: false };
  };

  /**
   * Unencumbered threads (no Bot assigned): visible, active threads in BB that
   * aren't owned by any Bot, aren't runners/leads/reviewers/asks/helpers, sorted
   * newest first with parentThreadId for nesting.
   */
  const unassignedThreads = async (limit?: number, archived = false): Promise<{ threads: UnassignedThreadRow[]; multiHost: boolean }> => {
    const cap = Math.min(Math.max(limit ?? 100, 1), 200);
    const listed = await bb.sdk.threads.list({ archived, includeHidden: true, limit: cap, offset: 0 } as never).catch((error: unknown) => {
      deps.log(`threads_unassigned list failed: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }) as (ThreadFacts & { deletedAt?: number | null; providerId?: string | null; model?: string | null; visibility?: string | null })[];
    const signals = deps.signals();
    const mainIds = new Set(deps.bots().map((bot) => bot.threadId).filter((id): id is string => !!id));
    const kept: (ThreadFacts & { providerId?: string | null; model?: string | null })[] = [];
    for (const thread of listed) {
      if (!thread?.id || thread.deletedAt) continue;
      if (archived ? !thread.archivedAt : !!thread.archivedAt) continue;
      if (thread.visibility === "hidden") continue;
      if (mainIds.has(thread.id)) continue;
      if (signals.runnerBot(thread.id) || signals.leadThreads.has(thread.id) || signals.internal.has(thread.id)) continue;
      if (studioHelperFork(thread)) continue;
      const rec = store.get(thread.id);
      if (rec) continue;
      kept.push(thread);
    }
    const byId = new Map<string, ThreadFacts>(kept.map((thread) => [thread.id, thread]));
    const { hostNameOf, multiHost } = await resolveHosts(byId, kept.map((thread) => thread.id));
    const rows: UnassignedThreadRow[] = kept.map((thread) => {
      const tag = repoTag(thread);
      const hostId = thread.environmentHostId ?? (thread.environmentId ? cachedEnvHost(thread.environmentId) ?? null : null);
      const status = thread.status ?? "idle";
      return {
        threadId: thread.id,
        title: thread.title?.trim() || thread.titleFallback?.trim() || "Untitled thread",
        status,
        running: status === "active" || status === "running" || status === "waiting",
        updatedAt: thread.updatedAt ?? thread.createdAt ?? 0,
        createdAt: thread.createdAt ?? 0,
        parentThreadId: thread.parentThreadId ?? null,
        projectId: thread.projectId ?? null,
        hostId,
        hostName: hostNameOf(thread.id),
        repoName: tag?.tag ?? null,
        branch: tag?.branch ?? null,
        providerId: thread.providerId ?? null,
        model: thread.model ?? null,
      };
    }).sort((a, b) => b.updatedAt - a.updatedAt);
    return { threads: rows, multiHost };
  };

  /**
   * Fluid thread ownership: move any non-Main, non-runner thread to another Bot,
   * or pass `botId: null` to detach it back to unassigned Threads.
   */
  const assignBot = async ({ threadId, botId }: { threadId: string; botId: string | null }): Promise<{ threadId: string; botId: string | null }> => {
    if (botId !== null && !deps.bots().some((bot) => bot.id === botId)) {
      throw new Error(`No Bot "${botId}".`);
    }
    const rec = store.get(threadId);
    const main = deps.bots().find((bot) => bot.threadId === threadId);
    if (rec?.isMain || main) throw new Error(`That is ${main?.name ?? "the Bot"}'s Main and can't be moved.`);
    const thread = (await store.facts([threadId])).get(threadId) as (ThreadFacts & { visibility?: string | null }) | undefined;
    if (!thread) throw new Error(`No thread ${threadId}.`);
    if (thread.archivedAt) throw new Error("That thread is archived; unarchive it first.");
    if (studioHelperFork(thread)) throw new Error("That's one of Studio's own helper threads and can't be moved.");
    const metadata = await Promise.resolve().then(() => bb.sdk.threads.getPluginMetadata({ threadId })).catch(() => null) as { runner?: unknown } | null;
    if (metadata?.runner) throw new Error("That's a runner; it stays with its bot.");

    store.reassignBot(threadId, botId);
    if (typeof bb.sdk.threads.updatePluginMetadata === "function") {
      await Promise.resolve().then(() =>
        botId !== null
          ? bb.sdk.threads.updatePluginMetadata!({ threadId, set: { botConversation: botId }, remove: ["studioPlainThread"] })
          : bb.sdk.threads.updatePluginMetadata!({ threadId, set: { ...PLAIN_THREAD_METADATA }, remove: ["botConversation", "botSideThread"] }),
      ).catch(() => undefined);
    }
    if (thread.visibility === "hidden") {
      await bb.sdk.threads.update({ threadId, visibility: "visible" } as never).catch(() => undefined);
    }
    invalidateFacts(threadId);
    // Always publish a realtime tick so unassigned Threads lists refresh too.
    const notifyBot = botId ?? rec?.botId ?? deps.bots()[0]?.id;
    changed(notifyBot ? [{ botId: notifyBot, kinds: ["conversations"] }] : []);
    return { threadId, botId };
  };

  /**
   * Fluid thread nesting: set a thread's parentThreadId (or null to make top-level),
   * rejecting self-nesting and ancestor cycles.
   */
  const reparentThread = async ({ threadId, parentThreadId }: { threadId: string; parentThreadId: string | null }): Promise<{ threadId: string; parentThreadId: string | null }> => {
    if (parentThreadId === threadId) throw new Error("A thread can't be nested under itself.");
    const thread = await bb.sdk.threads.get({ threadId }).catch(() => null) as ThreadFacts | null;
    if (!thread) throw new Error(`No thread ${threadId}.`);
    if (parentThreadId !== null) {
      let cursor: string | null = parentThreadId;
      const seen = new Set<string>([threadId]);
      for (let depth = 0; depth < 32 && cursor; depth++) {
        if (seen.has(cursor)) throw new Error("Can't nest a thread under one of its own sub-threads.");
        seen.add(cursor);
        const ancestor = await bb.sdk.threads.get({ threadId: cursor }).catch(() => null) as ThreadFacts | null;
        if (!ancestor) {
          if (depth === 0) throw new Error(`No parent thread ${parentThreadId}.`);
          break;
        }
        if (depth === 0 && ancestor.archivedAt) throw new Error("Can't nest under an archived thread.");
        cursor = ancestor.parentThreadId ?? null;
      }
    }
    await bb.sdk.threads.update({ threadId, parentThreadId } as never);
    invalidateFacts(threadId, ...(parentThreadId ? [parentThreadId] : []));
    const rec = store.get(threadId) ?? (parentThreadId ? store.get(parentThreadId) : null);
    const notifyBot = rec?.botId ?? deps.bots()[0]?.id;
    changed(notifyBot ? [{ botId: notifyBot, kinds: ["conversations", "workers"] }] : []);
    return { threadId, parentThreadId };
  };

  const library = async (botId: string | undefined) => {
    const configuredBots = deps.bots();
    const targetBotId = botId === "*" ? "*" : botOrCurrent(botId, configuredBots);
    if (!targetBotId) return { botId: null, items: [] };
    if (targetBotId === "*" && !configuredBots.length) return { botId: "*", items: [] };
    const allowedBotIds = targetBotId === "*" ? new Set(configuredBots.map((each) => each.id)) : undefined;
    const primaryId = configuredBots[0]?.id ?? null;
    const origins = deps.originThreads();
    const creators = deps.creatorThreads?.() ?? new Map<string, string>();
    const botItems = deps.botItems?.() ?? new Map<string, string>();
    const activeItems = deps.items().filter((item) => !item.archived && !item.template);
    const candidateThreadIds = [...new Set(activeItems.flatMap((item) => {
      const key = `${item.pluginId}:${item.id}`;
      return [origins.get(key), creators.get(key)].filter((each): each is string => !!each);
    }))];
    const records = store.getMany(candidateThreadIds);
    const record = (threadId: string) => records.get(threadId) ?? null;
    const keptItems: LibrarySource[] = [];
    const neededThreadIds = new Set<string>();
    const missingOwners = new Set<string>();
    for (const item of activeItems) {
      const key = `${item.pluginId}:${item.id}`;
      const origin = fileOrigin(key, origins, creators, record);
      const rec = origin ? record(origin) : null;
      const maker = origin ? null : botItems.get(key) ?? null;
      const owner = rec?.botId ?? maker ?? primaryId;
      if (targetBotId === "*") {
        if (!owner || (allowedBotIds && !allowedBotIds.has(owner))) continue;
      } else if (owner !== targetBotId) {
        continue;
      }
      keptItems.push(item);
      if (origin) neededThreadIds.add(origin);
      const conversationId = rec ? (rec.kind === "conversation" ? rec.threadId : rec.ownerConversationId) : null;
      if (conversationId) {
        neededThreadIds.add(conversationId);
        if (!records.has(conversationId)) missingOwners.add(conversationId);
      }
    }
    if (missingOwners.size) {
      for (const [id, found] of store.getMany([...missingOwners])) records.set(id, found);
    }
    const threads = neededThreadIds.size ? await facts([...neededThreadIds]) : new Map<string, ThreadFacts>();
    return {
      botId: targetBotId,
      items: libraryItems({
        botId: targetBotId,
        ...(allowedBotIds ? { allowedBotIds } : {}),
        primaryId,
        items: keptItems,
        origins,
        creators,
        starred: deps.starred?.() ?? new Set(),
        botItems,
        formats: deps.fileFormats?.() ?? new Map(),
        record,
        title: titleFrom(threads, records),
      }),
    };
  };

  const rpc = {
    bot_spaces: () => spaces(),
    bot_threads_view: ({ botId }: { botId?: string }) => view(botId),
    bot_threads_older: ({ botId }: { botId?: string }) => older(botId),
    bot_conversations_all: async ({ botId }: { botId?: string }) => (await conversationsAll(botId)).page,
    bot_summaries: async ({ botId }: { botId?: string }) => {
      const { page, summaries } = await conversationsAll(botId);
      return {
        botId: page.botId,
        summaries: page.conversations.flatMap((row) => {
          const summary = summaries.get(row.threadId);
          return row.archivedAt !== null && summary ? [{ threadId: row.threadId, title: row.title, archivedAt: row.archivedAt, summary }] : [];
        }).sort((a, b) => b.archivedAt - a.archivedAt),
      };
    },
    bot_conversations_search: (input: { botId?: string; query: string }) => conversationsSearch(input),
    bot_thread_info: async ({ threadId }: { threadId: string }) => ({ info: await info(threadId) }),
    bot_landing: async ({ botId, last }: { botId: string; last: string | null }) => {
      const main = deps.bots().find((bot) => bot.id === botId)?.threadId ?? null;
      for (const candidate of [...new Set([last, main])]) {
        if (!candidate) continue;
        const thread = await bb.sdk.threads.get({ threadId: candidate }).catch(() => null) as { deletedAt?: number | null; archivedAt?: number | null } | null;
        if (thread && !thread.deletedAt && !thread.archivedAt) return { threadId: candidate };
      }
      return { threadId: null };
    },
    bot_focus: ({ botId }: { botId: string }) => {
      if (!deps.bots().some((bot) => bot.id === botId)) throw new Error(`No Bot "${botId}".`);
      store.setFocus(botId);
      return { ok: true };
    },
    bot_worker_ask: ({ threadId, text }: { threadId: string; text: string }) => askAboutWorker(threadId, text),
    bot_conversation_approvals: ({ threadId }: { threadId: string }) => conversationApprovals(threadId),
    bot_push_ids: ({ threadId }: { threadId: string }) => pushIds(threadId),
    bot_thread_update: async ({ threadId, title, archived }: { threadId: string; title?: string | null; archived?: boolean }) => {
      invalidateFacts(threadId);
      const main = archived === true && !!store.get(threadId)?.isMain;
      store.update(threadId, { ...(title !== undefined ? { title } : {}), ...(archived !== undefined ? { archived } : {}) });
      // Archiving Main archives the thread in BB too: the Bot gets a new Main (thread.archived, server.ts).
      if (main) await bb.sdk.threads.archive({ threadId });
      return { ok: true };
    },
    bot_needs_you_set: ({ threadId, reason }: { threadId: string; reason: string | null }) => ({ ok: store.setNeedsYou(threadId, reason, reason ? "user" : null) }),
    bot_library: ({ botId }: { botId?: string }) => library(botId),
    bot_fork_conversation: (input: { threadId: string; messageId: string; turnId: string | null; sourceSeqEnd: number }) => forkConversation(input),
    bot_thread_reply: (input: { threadId: string; messageId: string; turnId?: string | null; sourceSeqEnd?: number | null }) => messageThreads.reply(input),
    bot_conversation_start: (input: { botId: string | null; request: NewConversationRequest }) => startConversation(input),
    bot_conversation_adopt: async (input: { threadId: string; botId?: string; title?: string | null }) => {
      const { rec, renamed } = await adoptConversation(input);
      return { threadId: rec.threadId, botId: rec.botId, renamed };
    },
    bot_ask: (input: { text: string; to: { kind: "thread"; threadId: string } | { kind: "new"; botId: string | null } }) => ask(input),
    threads_unassigned: (input: { limit?: number; archived?: boolean }) => unassignedThreads(input?.limit, input?.archived === true),
    thread_assign_bot: (input: { threadId: string; botId: string | null }) => assignBot(input),
    thread_reparent: (input: { threadId: string; parentThreadId: string | null }) => reparentThread(input),
  };

  // The tools: a Bot's own view of its conversations and workers, and its way to raise something with the user.
  const describe = async (botId: string, after?: string) => {
    const shown = await view(botId);
    // In parts (src/paging.ts): the next part starts after the last thread shown.
    const conversations = "Conversations (you and the user; Main gets reports and alerts):";
    const workersHead = "Workers (agents you started; each reports to the conversation that started it):";
    const rows = [
      ...shown.conversations.map((each) => ({ id: each.threadId, section: conversations, line: `- ${each.title} (/threads/${each.threadId})${each.isMain ? " [Main]" : ""}${each.forkedFrom ? `, forked from ${each.forkedFrom.title}` : ""}${each.running ? ", working" : ""}${each.needsYou ? `, needs the user: ${each.needsYou.reason}` : ""}${each.latest ? `. Latest: ${clipLine(each.latest, 160)}` : ""}` })),
      ...shown.workers.map((each) => ({ id: each.threadId, section: workersHead, line: `- ${each.title} (/threads/${each.threadId}): ${each.status}${each.ownerTitle ? `, from ${each.ownerTitle}` : ""}${each.tag ? `, in ${each.tag}${each.branch ? ` (${each.branch})` : ""}` : ""}` })),
    ];
    const part = pageSections(rows, { after });
    if (!part) return staleCursor(`Thread ${after}`, callText("bot_conversations", {}));
    const next = nextLine(part.page, (last) => callText("bot_conversations", { after: last }), "threads");
    const last = part.page.next === null;
    return [
      ...(next ? [next] : []),
      // The headings the old list always had: Conversations even when there are none, Workers "- none" at the end.
      ...(!after && !shown.conversations.length ? [conversations, "- none"] : []),
      ...part.lines,
      ...(last && !shown.workers.length ? [workersHead, "- none"] : []),
      ...(part.page.next === null && shown.olderConversations ? [`(${shown.olderConversations} older conversations not listed: not active in 14 days)`] : []),
      ...(part.page.next === null && shown.hiddenWorkers ? [`(${shown.hiddenWorkers} older finished or failed workers not listed)`] : []),
    ].join("\n");
  };
  const conversationsTool = (name: string, description: string) => bb.agents.registerTool({
    name, description, parameters: z.object({ after: z.string().min(1).max(512).optional().describe("The cursor the last part's Next names") }),
    execute: async ({ after }: { after?: string }, ctx) => {
      const botId = (ctx.threadId ? store.get(ctx.threadId)?.botId : null) ?? await deps.actingBot(ctx.threadId) ?? deps.bots()[0]?.id;
      return botId ? describe(botId, after) : "The user has no Bot yet.";
    },
  });
  conversationsTool("bot_conversations", "List your conversations with the user (Main first) and your workers (status, owner conversation, repo/branch).");
  bb.agents.registerTool({
    name: "bot_needs_you",
    description: "Only the user can answer or approve: ask in the chat, then call this. It marks this conversation as needing them (their sidebar and phone show it, with your short reason) and pushes their phone once. Raising it again while it's open updates the reason and doesn't push again; it clears when they reply. Pass reason null to clear it.",
    parameters: z.object({ reason: z.string().trim().max(200).nullable().describe("Short line; null clears") }),
    execute: async ({ reason }, ctx) => {
      const rec = ctx.threadId ? store.get(ctx.threadId) : null;
      if (!rec) return "This thread isn't one of your conversations.";
      const target = rec.kind === "conversation" ? rec.threadId : rec.ownerConversationId;
      if (!target) return "This worker has no conversation to raise it in; tell the Bot through your result instead.";
      if (rec.kind === "worker") return "A worker doesn't talk to the user. End your turn with the question; your Bot raises it in its conversation.";
      store.setNeedsYou(target, reason, "bot");
      return reason ? "Marked: this conversation shows as needing the user (one push to their phone) until they reply." : "Cleared.";
    },
  });

  bb.agents.registerTool({
    name: "conversation_adopt",
    description: "From your Main only: make an existing thread (one of your workers, or a thread with no Bot yet) one of your conversations with the user, listed in their sidebar and phone, with an optional title. The workers it started move under it; no later sweep makes it a worker again. On a thread that is already your conversation, only a title is allowed: it renames it.",
    parameters: z.object({
      threadId: z.string().min(1).max(200).describe("The thread to make a conversation (thr_…)"),
      title: z.string().trim().min(1).max(200).optional().describe("Its title in the sidebar; omitted: BB's title"),
    }),
    execute: async ({ threadId, title }, ctx) => {
      const here = ctx.threadId ? store.get(ctx.threadId) : null;
      const bot = deps.bots().find((each) => each.threadId === ctx.threadId) ?? (here?.isMain ? deps.bots().find((each) => each.id === here.botId) : undefined);
      if (!bot) return "Only your Main can make a thread a conversation. Ask in Main, or tell the user to use the worker's menu (Make a conversation).";
      const target = threadId.replace(/^@?thread:/, "").replace(/^\/threads\//, "");
      if (target === ctx.threadId) return "This is Main, already a conversation.";
      const rec = store.get(target);
      if (rec && rec.botId !== bot.id) return "That thread is another Bot's; only that Bot's Main can adopt it.";
      try {
        const { rec: done, renamed } = await adoptConversation({ threadId: target, botId: bot.id, ...(title !== undefined ? { title } : {}) });
        return renamed ? `Renamed: @thread:${done.threadId} is "${done.title}".` : `@thread:${done.threadId} is a conversation now, in the user's sidebar${done.title ? ` as "${done.title}"` : ""}.`;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
  });

  bb.agents.registerTool({
    name: "thread_assign_bot",
    description: "Move a thread (defaults to the current thread) to a Bot by botId or Bot name, or pass botId: null to detach it into the unencumbered Threads section. Use when a quick thread belongs under a Bot or should become standalone.",
    parameters: z.object({
      threadId: z.string().min(1).max(200).optional().describe("Thread to move (thr_…); defaults to the current thread"),
      botId: z.string().trim().min(1).max(200).nullable().describe("Target Bot id or Bot name, or null to move to Threads"),
    }),
    execute: async ({ threadId, botId }, ctx) => {
      const target = (threadId ?? ctx.threadId ?? "").replace(/^@?thread:/, "").replace(/^\/threads\//, "");
      if (!target) return "No threadId provided and no current thread context.";
      let resolvedBotId: string | null = null;
      let resolvedBotName: string | null = null;
      if (botId !== null) {
        const match = deps.bots().find((bot) => bot.id === botId || bot.name.toLowerCase() === botId.trim().toLowerCase());
        if (!match) return `No Bot matching "${botId}". Available Bots: ${deps.bots().map((bot) => `${bot.name} (${bot.id})`).join(", ") || "none"}.`;
        resolvedBotId = match.id;
        resolvedBotName = match.name;
      }
      try {
        await assignBot({ threadId: target, botId: resolvedBotId });
        return resolvedBotId
          ? `Moved @thread:${target} to ${resolvedBotName} (${resolvedBotId}).`
          : `Moved @thread:${target} to Threads (unassigned).`;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
  });

  bb.agents.registerTool({
    name: "thread_reparent",
    description: "Nest a thread (defaults to the current thread) under another thread, or pass parentThreadId: null to make it top-level.",
    parameters: z.object({
      threadId: z.string().min(1).max(200).optional().describe("Thread to nest or un-nest (thr_…); defaults to the current thread"),
      parentThreadId: z.string().min(1).max(200).nullable().describe("Parent thread id (thr_…), or null to make top-level"),
    }),
    execute: async ({ threadId, parentThreadId }, ctx) => {
      const target = (threadId ?? ctx.threadId ?? "").replace(/^@?thread:/, "").replace(/^\/threads\//, "");
      if (!target) return "No threadId provided and no current thread context.";
      const parent = parentThreadId ? parentThreadId.replace(/^@?thread:/, "").replace(/^\/threads\//, "") : null;
      try {
        await reparentThread({ threadId: target, parentThreadId: parent });
        return parent
          ? `Nested @thread:${target} under @thread:${parent}.`
          : `Moved @thread:${target} to top-level.`;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
  });

  const reconcile = () => { try { store.reconcile(); } catch (error) { deps.log(`Reconciling conversations and workers failed: ${error instanceof Error ? error.message : String(error)}`); } };
  /** The first fill, then the authoritative facts; safe to call again. */
  const start = async () => {
    try {
      const counts = await store.backfill();
      if (counts.conversations || counts.workers) deps.log(`Conversations and workers: adopted ${counts.conversations} conversation(s) (${counts.archived} archived past the newest ${50}) and ${counts.workers} worker(s).`);
    } catch (error) {
      deps.log(`Filling conversations and workers failed; retrying next start: ${error instanceof Error ? error.message : String(error)}`);
    }
    reconcile();
    // Every row's latest real activity, once (new rows get theirs from events and the next reads).
    try { await fillActivity(ACTIVITY_FILL); } catch (error) { deps.log(`Reading conversations' activity failed: ${error instanceof Error ? error.message : String(error)}`); }
    await reclassifyForks();
    await catchUp();
    if (deps.forkPoint) for (const rec of store.forksWithoutTurn(FORK_POINTS)) await lookUpForkPoint(rec.threadId);
  };
  /** Once: forks agents made, recorded as conversations before the fork rule knew them, become workers. */
  const reclassifyForks = async () => {
    if (store.marked(RECLASSIFY_FORKS) || store.backfilledAt() === null) return;
    try {
      const forks = store.forkConversations();
      const moved = forks.length ? await store.reclassifyForks(await store.facts(forks.map((rec) => rec.threadId))) : 0;
      store.mark(RECLASSIFY_FORKS);
      if (moved) deps.log(`Conversations and workers: ${moved} fork(s) made by agents are workers now.`);
    } catch (error) {
      deps.log(`Reclassifying forks failed; retrying next start: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const classifyMirrored = async (threadIds: readonly string[]) => {
    const read = await store.facts(threadIds);
    const settled = threadIds.filter((id) => !read.has(id));
    let classified = 0;
    for (const each of [...read.values()].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))) {
      if (store.get(each.id) || each.archivedAt) { settled.push(each.id); continue; }
      const thread = forkUndecided(each) ? await store.forkFacts(each) : each;
      if (await store.classify(thread, "reconciled")) { classified++; settled.push(each.id); }
    }
    return { classified, settled };
  };
  const mirrorCatchUp = deps.mirrored ? new MirrorCatchUp({ mirrored: deps.mirrored, known, classify: classifyMirrored }) : null;
  const catchUp = async (): Promise<{ classified: number; linked: number }> => {
    let classified = 0;
    try { classified = (await mirrorCatchUp?.run()) ?? 0; } catch (error) { deps.log(`Sorting mirrored threads failed: ${error instanceof Error ? error.message : String(error)}`); }
    if (disposed) return { classified, linked: 0 };
    const linked = sides.linkForks();
    for (const threadId of linked) void sides.recount(threadId).catch(() => undefined);
    try { await sides.correctKinds(); } catch (error) { deps.log(`Correcting reply and fork kinds failed: ${error instanceof Error ? error.message : String(error)}`); }
    if (classified) deps.log(`Conversations and workers: sorted ${classified} mirrored thread(s).`);
    return { classified, linked: linked.length };
  };

  return { store, text, rpc, startConversation, adoptConversation, unassignedThreads, assignBot, reparentThread, botProject, botOrCurrent, start, reconcile, threadChanged, catchUp, messageThreads, owner, pushIds, approvalPush, tools: ["bot_conversations", "bot_needs_you", "conversation_adopt", "thread_assign_bot", "thread_reparent"] as const };
}
