// Background approvals and questions from other plugins (`needsYou.ask`,
// src/needs-you/contract.ts; docs: docs/needs-you.md). An ask goes into a
// conversation as a BB plugin form (bb.ui.requestInput with Studio's
// "approval-ask" renderer: the question, its options, an optional answer of
// their own). BB keeps it as the thread's pending interaction, so Needs you
// (src/needs-you/marks.ts) marks the conversation and the phone is pushed
// once, as for any question. When the user answers, or the ask ends without
// an answer, the asking plugin's callback hears it, once.
//
// Asks are kept in `needs_you_plugin_asks`, so one still open when the server
// or Studio restarts (BB cancels the form then) is asked again on start.
//
// Studio's own questions go the same way (`deliver`): a decision a plugin
// still publishes to the feed (the grace path, src/feed/service.ts), and the
// feed's probation question.
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { APPROVAL_ASK_DEFAULT_MS, APPROVAL_ASK_QUESTION_ID, type ApprovalAskAnswer, type ApprovalAskSpec } from "./contract";

export const PLUGIN_ASKS_TABLE = `CREATE TABLE IF NOT EXISTS needs_you_plugin_asks (
     id TEXT PRIMARY KEY,
     plugin_id TEXT NOT NULL,
     key TEXT NOT NULL,
     thread_id TEXT NOT NULL,
     spec TEXT NOT NULL,
     status TEXT NOT NULL,
     answer TEXT,
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL,
     closed_at INTEGER,
     UNIQUE (plugin_id, key)
   )`;

/** A closed ask is kept this long for `needsYou.ask.status`, then forgotten. */
export const PLUGIN_ASK_KEEP_MS = 30 * 24 * 60 * 60_000;

export type AskStatus = "open" | "answered" | "cancelled";
type CancelReason = Extract<ApprovalAskAnswer, { outcome: "cancelled" }>["reason"];
type Row = { id: string; plugin_id: string; key: string; thread_id: string; spec: string; status: AskStatus; answer: string | null; created_at: number; expires_at: number; closed_at: number | null };

/** The form's payload: the core question shape (the phone draws it like ask-user-question's), plus the detail. */
export function askPayload(spec: Pick<ApprovalAskSpec, "title" | "question" | "detail" | "options" | "allowText">) {
  return {
    questions: [{
      id: APPROVAL_ASK_QUESTION_ID, prompt: spec.question, shortLabel: spec.title, multiSelect: false,
      options: spec.options.map((option) => ({ value: option.id, label: option.label, ...(option.description ? { description: option.description } : {}) })),
      allowFreeText: spec.allowText === true,
    }],
    ...(spec.detail ? { detail: spec.detail } : {}),
  };
}

/** The user's answer from the form's value (`{ answers: { answer: { selected, freeText? } } }`), or null when it can't be read. */
export function readAnswer(spec: Pick<ApprovalAskSpec, "options">, value: unknown): { optionId: string | null; label: string | null; text: string | null } | null {
  const answer = (value as { answers?: Record<string, { selected?: unknown; freeText?: unknown }> } | null)?.answers?.[APPROVAL_ASK_QUESTION_ID];
  if (!answer) return null;
  const picked = Array.isArray(answer.selected) ? answer.selected.find((each): each is string => typeof each === "string") : undefined;
  const option = picked ? spec.options.find((each) => each.id === picked) : undefined;
  const text = typeof answer.freeText === "string" && answer.freeText.trim() ? answer.freeText.trim().slice(0, 4000) : null;
  if (!option && !text) return null;
  return { optionId: option?.id ?? null, label: option?.label ?? null, text };
}

export interface PluginAsksDeps {
  db: Database.Database;
  /** Where an ask goes: the conversation `threadId` belongs to, else the Bot's Main; null when the user has no Bot. */
  conversationFor(threadId: string | undefined, botId: string | undefined): string | null;
  /** Whether BB still has the thread. */
  threadExists(threadId: string): Promise<boolean>;
  /** Opens the form in the thread (bb.ui.requestInput) and waits for it. */
  requestInput(request: { threadId: string; title: string; payload: unknown; timeoutMs: number; describe(value: unknown): { title?: string; detail?: string } }, signal: AbortSignal): Promise<{ outcome: "submitted"; value: unknown } | { outcome: "cancelled"; reason: string }>;
  /** Calls the asking plugin's callback method with the answer. */
  callback(pluginId: string, method: string, answer: ApprovalAskAnswer): Promise<void>;
  /** An ask was opened or ended: Needs you checks again. */
  changed?(): void;
  log?(message: string): void;
  now?(): number;
}

/** Studio's own askers (ids under a prefix): their answers go here instead of a plugin's callback, with what they kept on the ask. */
export type LocalAnswers = (askerId: string, spec: ApprovalAskSpec, meta: Record<string, unknown>, answer: ApprovalAskAnswer) => Promise<void>;
type Stored = ApprovalAskSpec & { meta?: Record<string, unknown> };

export class PluginAsks {
  private readonly waiting = new Map<string, AbortController>();
  private readonly local = new Map<string, LocalAnswers>();
  private disposed = false;

  constructor(private readonly deps: PluginAsksDeps) {
    deps.db.exec(PLUGIN_ASKS_TABLE);
  }

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  private row(pluginId: string, key: string): Row | null {
    return (this.deps.db.prepare("SELECT * FROM needs_you_plugin_asks WHERE plugin_id = ? AND key = ?").get(pluginId, key) as Row | undefined) ?? null;
  }

  /** Answers to Studio's own askers whose id starts with `prefix` (no plugin uses ":" in its id); registered at start, before `resume`. */
  answers(prefix: string, deliver: LocalAnswers): void {
    this.local.set(prefix, deliver);
  }

  /**
   * Asks, or finds the open ask with the same key (`created` false). A key
   * whose ask is closed is asked again. Throws when there is nowhere to ask.
   */
  ask(pluginId: string, spec: ApprovalAskSpec, meta?: Record<string, unknown>): { askId: string; threadId: string; created: boolean } {
    const existing = this.row(pluginId, spec.key);
    if (existing?.status === "open") return { askId: existing.id, threadId: existing.thread_id, created: false };
    const threadId = this.deps.conversationFor(spec.threadId, spec.botId);
    if (!threadId) throw new Error("There is no conversation to ask in: the user has no Bot yet.");
    const now = this.now();
    const row: Row = {
      id: `ask_${randomUUID()}`, plugin_id: pluginId, key: spec.key, thread_id: threadId, spec: JSON.stringify({ ...spec, ...(meta ? { meta } : {}) }),
      status: "open", answer: null, created_at: now, expires_at: now + (spec.timeoutMs ?? APPROVAL_ASK_DEFAULT_MS), closed_at: null,
    };
    this.deps.db.transaction(() => {
      this.deps.db.prepare("DELETE FROM needs_you_plugin_asks WHERE plugin_id = ? AND key = ?").run(pluginId, spec.key);
      this.deps.db.prepare("INSERT INTO needs_you_plugin_asks (id, plugin_id, key, thread_id, spec, status, answer, created_at, expires_at, closed_at) VALUES (@id, @plugin_id, @key, @thread_id, @spec, @status, @answer, @created_at, @expires_at, @closed_at)").run(row);
    })();
    this.open(row);
    return { askId: row.id, threadId, created: true };
  }

  status(pluginId: string, key: string): { status: AskStatus | null; answer: ApprovalAskAnswer | null } {
    const row = this.row(pluginId, key);
    return { status: row?.status ?? null, answer: row?.answer ? JSON.parse(row.answer) as ApprovalAskAnswer : null };
  }

  /** The plugin withdraws its open ask: the form closes and the callback hears "withdrawn". */
  async cancel(pluginId: string, key: string): Promise<boolean> {
    const row = this.row(pluginId, key);
    if (row?.status !== "open") return false;
    this.waiting.get(row.id)?.abort();
    await this.close(row, { outcome: "cancelled", key: row.key, askId: row.id, threadId: row.thread_id, reason: "withdrawn" });
    return true;
  }

  /** On start: asks still open are asked again (BB cancelled their forms when it stopped); the expired end; old closed ones are forgotten. */
  async resume(): Promise<void> {
    const now = this.now();
    this.deps.db.prepare("DELETE FROM needs_you_plugin_asks WHERE status != 'open' AND closed_at < ?").run(now - PLUGIN_ASK_KEEP_MS);
    const open = this.deps.db.prepare("SELECT * FROM needs_you_plugin_asks WHERE status = 'open' ORDER BY created_at").all() as Row[];
    for (const row of open) {
      if (this.disposed) return;
      if (row.expires_at <= now) { await this.close(row, { outcome: "cancelled", key: row.key, askId: row.id, threadId: row.thread_id, reason: "timeout" }); continue; }
      if (!(await this.deps.threadExists(row.thread_id).catch(() => true))) { await this.close(row, { outcome: "cancelled", key: row.key, askId: row.id, threadId: row.thread_id, reason: "thread-gone" }); continue; }
      this.open(row);
    }
  }

  private open(row: Row): void {
    if (this.disposed || this.waiting.has(row.id)) return;
    const spec = JSON.parse(row.spec) as ApprovalAskSpec;
    const controller = new AbortController();
    this.waiting.set(row.id, controller);
    const timeoutMs = Math.max(60_000, row.expires_at - this.now());
    void this.deps.requestInput({
      threadId: row.thread_id, title: spec.title, payload: askPayload(spec), timeoutMs,
      describe: (value) => {
        const answer = readAnswer(spec, value);
        return answer ? { title: "Answered", detail: [answer.label, answer.text].filter(Boolean).join(": ") } : {};
      },
    }, controller.signal).then(async (result) => {
      this.waiting.delete(row.id);
      const current = this.row(row.plugin_id, row.key);
      if (current?.id !== row.id || current.status !== "open") return;
      if (result.outcome === "submitted") {
        const answer = readAnswer(spec, result.value);
        if (answer) return this.close(row, { outcome: "answered", key: row.key, askId: row.id, threadId: row.thread_id, ...answer });
        this.deps.log?.(`Needs you: the answer to ${row.plugin_id}'s ask ${row.key} couldn't be read; asking again.`);
        return this.open(row);
      }
      // Studio or the server stopping: still open, asked again on the next start.
      if (this.disposed || result.reason === "plugin-disposed" || result.reason === "server-restarted") return;
      const reason: CancelReason = result.reason === "timeout" ? "timeout" : result.reason === "thread-deleted" ? "thread-gone" : result.reason === "request-aborted" ? "withdrawn" : "user";
      return this.close(row, { outcome: "cancelled", key: row.key, askId: row.id, threadId: row.thread_id, reason });
    }, (error: unknown) => {
      this.waiting.delete(row.id);
      this.deps.log?.(`Needs you: opening ${row.plugin_id}'s ask ${row.key} failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!this.disposed) void this.close(row, { outcome: "cancelled", key: row.key, askId: row.id, threadId: row.thread_id, reason: "thread-gone" });
    });
    this.deps.changed?.();
  }

  /** Records how the ask ended and tells the asker, once. */
  private async close(row: Row, answer: ApprovalAskAnswer): Promise<void> {
    const changed = this.deps.db.prepare("UPDATE needs_you_plugin_asks SET status = ?, answer = ?, closed_at = ? WHERE id = ? AND status = 'open'")
      .run(answer.outcome === "answered" ? "answered" : "cancelled", JSON.stringify(answer), this.now(), row.id).changes;
    if (!changed) return;
    this.deps.changed?.();
    const { meta, ...spec } = JSON.parse(row.spec) as Stored;
    try {
      const local = [...this.local].find(([prefix]) => row.plugin_id.startsWith(prefix))?.[1];
      if (local) await local(row.plugin_id, spec, meta ?? {}, answer);
      else await this.deps.callback(row.plugin_id, spec.callback, answer);
    } catch (error) {
      this.deps.log?.(`Needs you: telling ${row.plugin_id} the answer to ${row.key} failed (it can read it with needsYou.ask.status): ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const controller of this.waiting.values()) controller.abort();
    this.waiting.clear();
  }
}
