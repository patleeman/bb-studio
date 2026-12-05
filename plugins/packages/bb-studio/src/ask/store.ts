// The record of Instant chats (Ask): one row per chat, keyed by its hidden BB
// thread. Kept forever; the New page lists and searches them. `hidden(threadId)`
// is the one predicate the rest of Studio uses to leave them out (the Bot's
// lists, the feed, needs-you, nudges, digests, the cache warmer, skill review).
// Hand off (src/ask/service.ts) makes the chat itself a Work thread, so its row
// points at its own thread and it isn't hidden any more; when it can't, it
// starts a new conversation, the row points at that, and the chat stays hidden.
// In place, the row goes through three states: moved (handed_off_to set, still
// locked and hidden), unlocked (kept_thread_id is its own thread: a Work
// thread now) and handed off (kept_at, once the turn that continues it was
// sent). A hand-off that stopped part way finishes on the next press.
import type Database from "better-sqlite3";
import type { AskTier } from "./route";

/** Where a chat was started. Ask v1's field ("field" in old rows) reads as New. */
export type AskOrigin = "new" | "btw" | "home" | "item";
export const ASK_ORIGINS: readonly AskOrigin[] = ["new", "btw", "home", "item"];

export interface AskRow {
  threadId: string;
  title: string;
  question: string;
  /** One line of the latest answer, for the list. */
  summary: string;
  /** The "Used:" line of the latest answer that had one. */
  used: string | null;
  tier: AskTier;
  providerId: string;
  model: string;
  /** Tool labels across the ask ("web", "Memex"…), first use first. */
  tools: string[];
  /** The thread it was asked beside (/btw), and its title then. */
  contextThreadId: string | null;
  contextTitle: string | null;
  origin: AskOrigin;
  turns: number;
  keptAt: number | null;
  /** The thread it was handed off as: its own (handed off in place), a new conversation, or null for one an earlier version kept in place. */
  keptThreadId: string | null;
  /** Its profile (src/ask/profiles.ts); every ask before profiles is an Instant chat. */
  profileId: string;
  /** The profile it was handed off to. */
  handedOffTo: string | null;
  /** The hand-off turn's message, which the "Handed off to" divider sits above. */
  handoffSeq: number | null;
  /** Threads its answer was added to. */
  addedTo: string[];
  createdAt: number;
  updatedAt: number;
}

interface Raw {
  thread_id: string; title: string; question: string; summary: string; answer: string; used: string | null; tier: string;
  provider_id: string; model: string; tools: string; context_thread_id: string | null; context_title: string | null;
  origin: string; turns: number; kept_at: number | null; kept_thread_id: string | null; added_to: string; created_at: number; updated_at: number;
  profile_id: string | null; handed_off_to: string | null; handoff_seq: number | null;
}

/** The searchable text of an ask's answers is capped so one long answer can't bloat the table. */
const ANSWER_CAP = 40_000;

const list = (value: string): string[] => { try { const parsed = JSON.parse(value) as unknown; return Array.isArray(parsed) ? parsed.filter((each): each is string => typeof each === "string") : []; } catch { return []; } };

function row(raw: Raw): AskRow {
  return {
    threadId: raw.thread_id, title: raw.title, question: raw.question, summary: raw.summary, used: raw.used,
    tier: raw.tier === "strong" ? "strong" : "fast", providerId: raw.provider_id, model: raw.model, tools: list(raw.tools),
    contextThreadId: raw.context_thread_id, contextTitle: raw.context_title,
    origin: ASK_ORIGINS.find((each) => each === raw.origin) ?? "new",
    turns: raw.turns, keptAt: raw.kept_at, keptThreadId: raw.kept_thread_id ?? null, addedTo: list(raw.added_to), createdAt: raw.created_at, updatedAt: raw.updated_at,
    profileId: raw.profile_id || "instant", handedOffTo: raw.handed_off_to ?? null, handoffSeq: raw.handoff_seq ?? null,
  };
}

/** What an ask's spawn asked BB for, to know its thread before the row is written. */
export interface AskSpawn { title: string; providerId: string }

export class AskStore {
  private hiddenIds: Set<string> | null = null;
  private readonly spawns: AskSpawn[] = [];

  constructor(private readonly db: Database.Database, private readonly now: () => number = Date.now) {}

  private ids(): Set<string> {
    if (!this.hiddenIds) {
      this.hiddenIds = new Set((this.db.prepare(`SELECT thread_id FROM asks WHERE (kept_thread_id IS NOT NULL AND kept_thread_id != thread_id) OR (kept_thread_id IS NULL AND kept_at IS NULL)`).all() as { thread_id: string }[]).map((each) => each.thread_id));
    }
    return this.hiddenIds;
  }

  /** An Instant chat's own thread (not one handed off in place): every list of Studio's leaves it out. */
  hidden(threadId: string | null | undefined): boolean {
    return !!threadId && this.ids().has(threadId);
  }

  /**
   * An ask's thread is being spawned: BB's thread.created can come before its
   * row, so the classifier takes a new thread with this spawn's title and
   * provider for the ask. Call the result when done.
   */
  beginSpawn(spawn: AskSpawn): () => void {
    const entry = { ...spawn };
    this.spawns.push(entry);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const at = this.spawns.indexOf(entry);
      if (at >= 0) this.spawns.splice(at, 1);
    };
  }

  /** The ask spawns under way, for the classifier (src/ask/hidden.ts). */
  spawning(): readonly AskSpawn[] { return this.spawns; }

  /** The ask a thread is: its own thread, or the conversation it was kept as. */
  ofThread(threadId: string): AskRow | null {
    const raw = this.db.prepare("SELECT * FROM asks WHERE thread_id = ? OR kept_thread_id = ? LIMIT 1").get(threadId, threadId) as Raw | undefined;
    return raw ? row(raw) : null;
  }

  /** Every chat still locked (not handed off, nor unlocked by a hand-off in place), by its thread id. */
  openIds(): string[] {
    return (this.db.prepare("SELECT thread_id FROM asks WHERE kept_at IS NULL AND kept_thread_id IS NULL").all() as { thread_id: string }[]).map((each) => each.thread_id);
  }

  get(threadId: string): AskRow | null {
    const raw = this.db.prepare("SELECT * FROM asks WHERE thread_id = ?").get(threadId) as Raw | undefined;
    return raw ? row(raw) : null;
  }

  insert(input: Pick<AskRow, "threadId" | "title" | "question" | "tier" | "providerId" | "model" | "contextThreadId" | "contextTitle" | "origin"> & { profileId?: string }): AskRow {
    const at = this.now();
    this.db.prepare(`INSERT INTO asks (thread_id, title, question, tier, provider_id, model, context_thread_id, context_title, origin, profile_id, created_at, updated_at)
      VALUES (@threadId, @title, @question, @tier, @providerId, @model, @contextThreadId, @contextTitle, @origin, @profileId, @at, @at)
      ON CONFLICT(thread_id) DO NOTHING`).run({ ...input, profileId: input.profileId ?? "instant", at });
    this.ids().add(input.threadId);
    return this.get(input.threadId)!;
  }

  /** What BB says after a turn: how many questions the thread has had, and the model it runs on now (the composer's picker may have changed it). */
  turned(threadId: string, input: { turns: number; providerId: string; model: string }): void {
    this.db.prepare("UPDATE asks SET turns = MAX(turns, ?), provider_id = ?, model = ?, updated_at = ? WHERE thread_id = ?")
      .run(input.turns, input.providerId, input.model, this.now(), threadId);
  }

  /** The answers so far (all turns' text, for search), the latest one's summary and Used line, and the tools used. */
  answered(threadId: string, input: { answer: string; summary: string; used: string | null; tools: readonly string[] }): void {
    const current = this.get(threadId);
    if (!current) return;
    const tools = [...current.tools];
    for (const tool of input.tools) if (!tools.includes(tool)) tools.push(tool);
    this.db.prepare("UPDATE asks SET answer = ?, summary = ?, used = COALESCE(?, used), tools = ? WHERE thread_id = ?")
      .run(input.answer.slice(0, ANSWER_CAP), input.summary, input.used, JSON.stringify(tools), threadId);
  }

  /**
   * Handed off to profile `to` as `keptThreadId`: its own thread (in place), which isn't hidden any more, or a new
   * conversation, while the chat's own thread stays hidden.
   */
  handedOff(threadId: string, keptThreadId: string, to: string | null): void {
    this.db.prepare("UPDATE asks SET kept_at = COALESCE(kept_at, ?), kept_thread_id = COALESCE(kept_thread_id, ?), handed_off_to = COALESCE(handed_off_to, ?), updated_at = ? WHERE thread_id = ?")
      .run(this.now(), keptThreadId, to, this.now(), threadId);
    if (keptThreadId === threadId) this.ids().delete(threadId);
  }

  /** Handed off in place, step one: core moved the chat to profile `to`'s model. It is still locked and hidden. */
  moved(threadId: string, to: string): void {
    this.db.prepare("UPDATE asks SET handed_off_to = COALESCE(handed_off_to, ?), updated_at = ? WHERE thread_id = ? AND kept_at IS NULL").run(to, this.now(), threadId);
  }

  /** Moved (step one) but not unlocked: a turn on it waits for the hand-off. */
  movedLocked(threadId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM asks WHERE thread_id = ? AND handed_off_to IS NOT NULL AND kept_at IS NULL AND kept_thread_id IS NULL").get(threadId);
  }

  /** Step two: its Instant flags are gone; it is a thread of the target now, and nothing hides it. Done once handedOff(). */
  unlocked(threadId: string): void {
    this.db.prepare("UPDATE asks SET kept_thread_id = thread_id, updated_at = ? WHERE thread_id = ? AND kept_at IS NULL").run(this.now(), threadId);
    this.ids().delete(threadId);
  }

  /** The hand-off turn's message: the divider sits above it. */
  handoffAt(threadId: string, seq: number): void {
    this.db.prepare("UPDATE asks SET handoff_seq = ? WHERE thread_id = ?").run(seq, threadId);
  }

  addedTo(threadId: string, target: string): void {
    const current = this.get(threadId);
    if (!current || current.addedTo.includes(target)) return;
    this.db.prepare("UPDATE asks SET added_to = ? WHERE thread_id = ?").run(JSON.stringify([...current.addedTo, target]), threadId);
  }

  remove(threadId: string): void {
    this.db.prepare("DELETE FROM asks WHERE thread_id = ?").run(threadId);
    this.ids().delete(threadId);
  }

  /**
   * Newest first. With a query, every word must appear in the title, the
   * question, the answers or the Used line (case-insensitive).
   */
  list(input: { query?: string | null; limit?: number; before?: number | null } = {}): AskRow[] {
    const words = (input.query ?? "").toLowerCase().split(/\s+/).map((word) => word.trim()).filter(Boolean).slice(0, 8);
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (input.before != null) { where.push("updated_at < ?"); params.push(input.before); }
    for (const word of words) {
      where.push("instr(lower(title || ' ' || question || ' ' || answer || ' ' || COALESCE(used, '') || ' ' || COALESCE(context_title, '')), ?) > 0");
      params.push(word);
    }
    const limit = Math.max(1, Math.min(100, input.limit ?? 20));
    const raws = this.db.prepare(`SELECT * FROM asks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC LIMIT ${limit}`).all(...params) as Raw[];
    return raws.map(row);
  }
}
