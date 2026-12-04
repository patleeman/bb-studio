// The record of asks (Ask v1): one row per ask, keyed by its hidden BB
// thread. Kept forever; the sidebar field's dropdown lists and searches it.
// `hidden(threadId)` is the one predicate the rest of Studio uses to leave
// asks out (the Bot's lists, the feed, needs-you, nudges, digests, the cache
// warmer, skill review). Keep as thread starts a new conversation of
// the Bot: the row points at it, and the ask's own thread stays hidden.
// (Asks kept in place by an earlier version were un-hidden and aren't hidden.)
import type Database from "better-sqlite3";
import type { AskTier } from "./route";

export type AskOrigin = "field" | "btw" | "home" | "item";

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
  /** The thread it was asked beside (/btw, or the field in a thread), and its title then. */
  contextThreadId: string | null;
  contextTitle: string | null;
  origin: AskOrigin;
  turns: number;
  keptAt: number | null;
  /** The conversation it was kept as; null for one an earlier version kept in place. */
  keptThreadId: string | null;
  /** Threads its answer was added to. */
  addedTo: string[];
  createdAt: number;
  updatedAt: number;
}

interface Raw {
  thread_id: string; title: string; question: string; summary: string; answer: string; used: string | null; tier: string;
  provider_id: string; model: string; tools: string; context_thread_id: string | null; context_title: string | null;
  origin: string; turns: number; kept_at: number | null; kept_thread_id: string | null; added_to: string; created_at: number; updated_at: number;
}

/** The searchable text of an ask's answers is capped so one long answer can't bloat the table. */
const ANSWER_CAP = 40_000;

const list = (value: string): string[] => { try { const parsed = JSON.parse(value) as unknown; return Array.isArray(parsed) ? parsed.filter((each): each is string => typeof each === "string") : []; } catch { return []; } };

function row(raw: Raw): AskRow {
  return {
    threadId: raw.thread_id, title: raw.title, question: raw.question, summary: raw.summary, used: raw.used,
    tier: raw.tier === "strong" ? "strong" : "fast", providerId: raw.provider_id, model: raw.model, tools: list(raw.tools),
    contextThreadId: raw.context_thread_id, contextTitle: raw.context_title,
    origin: (["field", "btw", "home", "item"] as const).find((each) => each === raw.origin) ?? "field",
    turns: raw.turns, keptAt: raw.kept_at, keptThreadId: raw.kept_thread_id ?? null, addedTo: list(raw.added_to), createdAt: raw.created_at, updatedAt: raw.updated_at,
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
      this.hiddenIds = new Set((this.db.prepare("SELECT thread_id FROM asks WHERE kept_at IS NULL OR kept_thread_id IS NOT NULL").all() as { thread_id: string }[]).map((each) => each.thread_id));
    }
    return this.hiddenIds;
  }

  /** An ask's own thread (but one an earlier version kept in place): every list of Studio's leaves it out. */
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

  /** Every ask not kept as a thread, by its thread id. */
  openIds(): string[] {
    return (this.db.prepare("SELECT thread_id FROM asks WHERE kept_at IS NULL").all() as { thread_id: string }[]).map((each) => each.thread_id);
  }

  get(threadId: string): AskRow | null {
    const raw = this.db.prepare("SELECT * FROM asks WHERE thread_id = ?").get(threadId) as Raw | undefined;
    return raw ? row(raw) : null;
  }

  insert(input: Pick<AskRow, "threadId" | "title" | "question" | "tier" | "providerId" | "model" | "contextThreadId" | "contextTitle" | "origin">): AskRow {
    const at = this.now();
    this.db.prepare(`INSERT INTO asks (thread_id, title, question, tier, provider_id, model, context_thread_id, context_title, origin, created_at, updated_at)
      VALUES (@threadId, @title, @question, @tier, @providerId, @model, @contextThreadId, @contextTitle, @origin, @at, @at)
      ON CONFLICT(thread_id) DO NOTHING`).run({ ...input, at });
    this.ids().add(input.threadId);
    return this.get(input.threadId)!;
  }

  /** A follow-up was sent: one more turn, on this model. */
  followUp(threadId: string, model: { providerId: string; model: string; tier: AskTier }): void {
    this.db.prepare("UPDATE asks SET turns = turns + 1, provider_id = ?, model = ?, tier = ?, updated_at = ? WHERE thread_id = ?")
      .run(model.providerId, model.model, model.tier, this.now(), threadId);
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

  /** Kept as `keptThreadId`, a new conversation: the ask's own thread stays hidden. Null: kept in place (an earlier version), so it isn't hidden any more. */
  kept(threadId: string, keptThreadId: string | null): void {
    this.db.prepare("UPDATE asks SET kept_at = COALESCE(kept_at, ?), kept_thread_id = COALESCE(kept_thread_id, ?), updated_at = ? WHERE thread_id = ?").run(this.now(), keptThreadId, this.now(), threadId);
    if (!keptThreadId) this.ids().delete(threadId);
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
