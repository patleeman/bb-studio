// The Signals event log on Studio's database (the signals_* tables in
// migrations.ts). One row per (source, event id): a repeat is a duplicate.
import type Database from "better-sqlite3";
import { ENSURED_COLUMNS, ensureColumns } from "../schema-columns";
import type { SignalEvent } from "./events";

export const RETENTION_MS = 14 * 86_400_000;

export type Result = "drop" | "digest" | "card" | "wake" | "limited";
export type Priority = "urgent" | "normal" | "low";
export type Status = "pending" | "queued" | "held" | "done" | "failed";

export interface EventRow {
  source: string;
  event_id: string;
  kind: string;
  at: number;
  received_at: number;
  summary: string;
  body: string;
  result: Result | null;
  priority: Priority | null;
  owner: string | null;
  bot_id: string | null;
  status: Status;
  release_at: number | null;
  card: string | null;
  note: string | null;
  handled_at: number | null;
  /** A card's wake (wakeRowId) that was delivered naming its card: that card's key. */
  wake_card?: string | null;
}

export interface Decision {
  result: Result;
  priority: Priority;
  owner?: string | null;
  botId?: string | null;
  status: Status;
  releaseAt?: number | null;
  card?: unknown;
  note?: string | null;
}

export const rowEvent = (row: Pick<EventRow, "body">): SignalEvent => JSON.parse(row.body) as SignalEvent;

export class SignalsStore {
  constructor(private readonly db: Database.Database) {
    ensureColumns(db, { signals_events: ENSURED_COLUMNS.signals_events! });
  }

  /** A delivered card's wake named its card (`key`): the owner it woke may put one draft on it. */
  wakeNamedCard(source: string, id: string, key: string): void {
    this.db.prepare("UPDATE signals_events SET wake_card = ? WHERE source = ? AND event_id = ? AND result = 'wake'").run(key, source, id);
  }

  /** Adds the events not seen before (pending) and returns them; repeats are dropped here. */
  insertNew(events: SignalEvent[], now: number): SignalEvent[] {
    const insert = this.db.prepare(`INSERT OR IGNORE INTO signals_events (source, event_id, kind, at, received_at, summary, body, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`);
    const fresh: SignalEvent[] = [];
    const seen = new Set<string>();
    this.db.transaction(() => {
      for (const event of events) {
        if (seen.has(event.id)) continue;
        seen.add(event.id);
        if (insert.run(event.source, event.id, event.kind, event.at, now, event.summary, JSON.stringify(event)).changes) fresh.push(event);
      }
    })();
    return fresh;
  }

  /**
   * The wake a card ruling asks for as well (Ruling.wake): its own row under `id` (wakeRowId),
   * holding the card's event, so it batches, waits for quiet hours and retries like any wake.
   * Answers false when it's already there (the event ruled again after a restart).
   */
  insertWake(event: SignalEvent, id: string, decision: Omit<Decision, "result" | "card">, now: number): boolean {
    return this.db.prepare(`INSERT OR IGNORE INTO signals_events (source, event_id, kind, at, received_at, summary, body, result, priority, owner, bot_id, status, release_at, note)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'wake', ?, ?, ?, ?, ?, ?)`)
      .run(event.source, id, event.kind, event.at, now, event.summary, JSON.stringify(event), decision.priority, decision.owner ?? null, decision.botId ?? null,
        decision.status, decision.releaseAt ?? null, decision.note ?? null).changes > 0;
  }

  /** An event over the source's rate: logged as limited, never handled. */
  insertLimited(event: SignalEvent, now: number): boolean {
    return this.db.prepare(`INSERT OR IGNORE INTO signals_events (source, event_id, kind, at, received_at, summary, body, result, status, note, handled_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'limited', 'done', 'Over the source''s rate limit', ?)`)
      .run(event.source, event.id, event.kind, event.at, now, event.summary, JSON.stringify(event), now).changes > 0;
  }

  decide(source: string, id: string, decision: Decision, now: number): void {
    this.db.prepare(`UPDATE signals_events SET result = ?, priority = ?, owner = ?, bot_id = ?, status = ?, release_at = ?, card = ?, note = ?,
        handled_at = CASE WHEN ? IN ('done', 'failed') THEN ? ELSE handled_at END
      WHERE source = ? AND event_id = ?`)
      .run(decision.result, decision.priority, decision.owner ?? null, decision.botId ?? null, decision.status, decision.releaseAt ?? null,
        decision.card === undefined ? null : JSON.stringify(decision.card), decision.note ?? null, decision.status, now, source, id);
  }

  /** Replaces a published card's template (a draft added to it). */
  /** A card's template after an update; with `priority`, its priority too (the next update keeps it). */
  setCard(source: string, id: string, card: unknown, priority?: Priority): void {
    this.db.prepare("UPDATE signals_events SET card = ?, priority = COALESCE(?, priority) WHERE source = ? AND event_id = ? AND result = 'card'").run(JSON.stringify(card), priority ?? null, source, id);
  }

  /** Ends an event. With `from`, only while it is in one of those statuses; answers whether it changed. */
  finish(source: string, id: string, status: "done" | "failed", note: string | null, now: number, from?: Status[]): boolean {
    const guard = from ? ` AND status IN (${from.map(() => "?").join(", ")})` : "";
    return this.db.prepare(`UPDATE signals_events SET status = ?, note = COALESCE(?, note), handled_at = ?, release_at = NULL WHERE source = ? AND event_id = ?${guard}`)
      .run(status, note, now, source, id, ...(from ?? [])).changes > 0;
  }

  /** Moves a held or queued event (only while it is one of `from`) to queued or held with a release time (a quiet-hours end, a batch window). */
  requeue(source: string, id: string, status: "queued" | "held", releaseAt: number, from: Status[] = ["queued", "held"]): boolean {
    return this.db.prepare(`UPDATE signals_events SET status = ?, release_at = ? WHERE source = ? AND event_id = ? AND status IN (${from.map(() => "?").join(", ")})`)
      .run(status, releaseAt, source, id, ...from).changes > 0;
  }

  /** Events not yet delivered that wake `from` wake `to` (a moved thread). */
  repointOwner(from: string, to: string): number {
    return this.db.prepare("UPDATE signals_events SET owner = ? WHERE owner = ? AND status IN ('pending', 'queued', 'held')").run(to, from).changes;
  }

  get(source: string, id: string): EventRow | null {
    return (this.db.prepare("SELECT * FROM signals_events WHERE source = ? AND event_id = ?").get(source, id) as EventRow | undefined) ?? null;
  }

  /** A source's cards held for quiet hours (the open ones are the feed's to list), newest first. */
  /** A source's card events received since `since`, newest first, at most `limit` (cards.json's `closed`). */
  recentCards(source: string, since: number, limit: number): EventRow[] {
    return this.db.prepare("SELECT * FROM signals_events WHERE source = ? AND result = 'card' AND received_at >= ? ORDER BY received_at DESC, rowid DESC LIMIT ?").all(source, since, limit) as EventRow[];
  }

  heldCards(source: string): EventRow[] {
    return this.db.prepare("SELECT * FROM signals_events WHERE source = ? AND result = 'card' AND status = 'held' ORDER BY received_at DESC, rowid DESC").all(source) as EventRow[];
  }

  /** Events not ruled yet (Studio stopped mid-batch). */
  pending(source: string): EventRow[] {
    return this.db.prepare("SELECT * FROM signals_events WHERE source = ? AND status = 'pending' ORDER BY received_at, rowid").all(source) as EventRow[];
  }

  /** Queued and held events, oldest first. */
  waiting(): EventRow[] {
    return this.db.prepare("SELECT * FROM signals_events WHERE status IN ('queued', 'held') ORDER BY release_at, received_at, rowid").all() as EventRow[];
  }

  recent(limit: number, source?: string): EventRow[] {
    return source
      ? this.db.prepare("SELECT * FROM signals_events WHERE source = ? ORDER BY received_at DESC, rowid DESC LIMIT ?").all(source, limit) as EventRow[]
      : this.db.prepare("SELECT * FROM signals_events ORDER BY received_at DESC, rowid DESC LIMIT ?").all(limit) as EventRow[];
  }

  /** Events received since `since` per source and result (null result: not ruled yet). */
  countsSince(since: number): { source: string; result: Result | null; n: number }[] {
    return this.db.prepare("SELECT source, result, COUNT(*) AS n FROM signals_events WHERE received_at >= ? GROUP BY source, result").all(since) as { source: string; result: Result | null; n: number }[];
  }

  /** The newest event of a source (received_at, at). */
  last(source: string): { received_at: number; at: number } | null {
    return (this.db.prepare("SELECT received_at, at FROM signals_events WHERE source = ? ORDER BY received_at DESC, rowid DESC LIMIT 1").get(source) as { received_at: number; at: number } | undefined) ?? null;
  }

  /** Removes finished events older than the retention. */
  purge(now: number, keepMs = RETENTION_MS): number {
    return this.db.prepare("DELETE FROM signals_events WHERE received_at < ? AND status IN ('done', 'failed')").run(now - keepMs).changes;
  }

  // Alerts --------------------------------------------------------------------

  alert(key: string): AlertRow | null {
    return (this.db.prepare("SELECT * FROM signals_alerts WHERE key = ?").get(key) as never) ?? null;
  }

  alerts(source?: string): AlertRow[] {
    return (source ? this.db.prepare("SELECT * FROM signals_alerts WHERE source = ?").all(source) : this.db.prepare("SELECT * FROM signals_alerts").all()) as never;
  }

  /** Records an alert episode once its card is published; true when it wasn't open. */
  raise(key: string, source: string, kind: string, botId: string | null, feedKey: string, now: number): boolean {
    return this.db.prepare("INSERT OR IGNORE INTO signals_alerts (key, source, kind, bot_id, feed_key, raised_at) VALUES (?, ?, ?, ?, ?, ?)").run(key, source, kind, botId, feedKey, now).changes > 0;
  }

  clear(key: string): boolean {
    return this.db.prepare("DELETE FROM signals_alerts WHERE key = ?").run(key).changes > 0;
  }
}

export interface AlertRow { key: string; source: string; kind: string; bot_id: string | null; feed_key: string; raised_at: number }

