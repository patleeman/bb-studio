// The feed's rows (feed_items, feed_publishers; migrations.ts). Pure SQLite:
// no routing, timers or realtime here (src/feed/service.ts does those).
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { ENSURED_COLUMNS, ensureColumns, ensureTables, FEED_REPLIES_TABLE } from "../schema-columns";
import {
  FEED_PROBATION_DOWNS, FEED_PROBATION_RECOVERY,
  type FeedAction, type FeedItem, type FeedPublishSpec, type FeedState,
} from "./contract";

/** A publisher: a thread, a plugin, or a runner or automation whose run threads come and go (src/feed/service.ts). */
export interface PublisherRef { type: "thread" | "plugin" | "runner" | "automation"; id: string; title: string }

interface Row {
  id: string; bot_id: string; publisher_type: PublisherRef["type"]; publisher_id: string; publisher_title: string;
  key: string; kind: FeedItem["kind"]; title: string; summary: string; reason: string | null;
  payload: string; primary_action: string; secondary: string; done_label: string | null; link: string | null;
  priority: FeedItem["priority"]; state: FeedState; snooze_until: number | null; expires_at: number | null;
  created_at: number; updated_at: number; closed_at: number | null;
  feedback: "up" | "down" | null; feedback_reason: string | null; feedback_note: string | null;
  edits: string; working_action: string | null; working_at: number | null; outcome: string | null; callback: string | null;
  thread_id: string | null; notify_close: number; close_reason: string | null;
}

/** States that close an item for good: publishing its key again leaves it closed. */
const FINAL_STATES: readonly FeedState[] = ["done", "dismissed", "wont_do"];

const PRIORITY_ORDER = "CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END";

function toItem(row: Row): FeedItem {
  return {
    id: row.id,
    botId: row.bot_id,
    publisher: { type: row.publisher_type, id: row.publisher_id, title: row.publisher_title },
    key: row.key,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    reason: row.reason,
    payload: JSON.parse(row.payload),
    primary: JSON.parse(row.primary_action) as FeedAction,
    secondary: JSON.parse(row.secondary) as FeedAction[],
    doneLabel: row.done_label,
    link: row.link ? JSON.parse(row.link) : null,
    priority: row.priority,
    state: row.state,
    snoozeUntil: row.snooze_until,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    feedback: row.feedback,
    edits: JSON.parse(row.edits),
    working: row.working_action ? { actionId: row.working_action, at: row.working_at ?? row.updated_at } : null,
    outcome: row.outcome ? JSON.parse(row.outcome) : null,
    closeReason: row.close_reason ?? null,
  };
}

export interface PublishOptions {
  cap: number;
  /**
   * Studio's own in-process publishers only (FeedService.publishFromStudio):
   * a key prefix the cap counts within (the publisher's open items whose key
   * starts with it), or null for an item outside any cap. Omitted: the cap
   * counts all of the publisher's open items.
   */
  capGroup?: string | null;
  /** A plugin publisher's callback method. */
  callback?: string | null;
  /** The thread publishing it now (a thread publisher's own id, or a runner's or automation's run thread). */
  threadId?: string | null;
}

export type PublishResult =
  | { status: "created" | "updated" | "reopened"; item: FeedItem }
  /** The user closed it (Done, Won't do or Dismiss) or the publisher resolved it: a new occurrence needs a new key. */
  | { status: "closed"; item: FeedItem }
  | { status: "capped"; open: number };

const FEED_REPLY_KEEP_MS = 7 * 24 * 60 * 60_000;

export class FeedStore {
  constructor(private readonly db: Database.Database, private readonly now: () => number = Date.now) {
    ensureTables(db, [FEED_REPLIES_TABLE]);
    ensureColumns(db, { feed_items: ENSURED_COLUMNS.feed_items! });
  }

  /** Studio sent a Feed action carrying words the user typed; BB gave its request this sequence in the thread. */
  recordReply(threadId: string, sequence: number): void {
    const now = this.now();
    this.db.prepare("INSERT OR IGNORE INTO feed_replies (thread_id, sequence, at) VALUES (?, ?, ?)").run(threadId, sequence, now);
    this.db.prepare("DELETE FROM feed_replies WHERE at < ?").run(now - FEED_REPLY_KEEP_MS);
  }

  /** Whether the thread's request at `sequence` is a Feed action carrying words the user typed (recordReply). */
  isReply(threadId: string, sequence: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM feed_replies WHERE thread_id = ? AND sequence = ?").get(threadId, sequence);
  }

  get(id: string): FeedItem | null {
    const row = this.db.prepare("SELECT * FROM feed_items WHERE id = ?").get(id) as Row | undefined;
    return row ? toItem(row) : null;
  }

  byKey(botId: string, publisher: Omit<PublisherRef, "title">, key: string): FeedItem | null {
    const row = this.db.prepare("SELECT * FROM feed_items WHERE bot_id = ? AND publisher_type = ? AND publisher_id = ? AND key = ?")
      .get(botId, publisher.type, publisher.id, key) as Row | undefined;
    return row ? toItem(row) : null;
  }

  /** The thread that last published the item, and whether the publisher asked to hear when it closes. */
  delivery(id: string): { threadId: string | null; notifyClose: boolean } | null {
    const row = this.db.prepare("SELECT thread_id, notify_close FROM feed_items WHERE id = ?").get(id) as { thread_id: string | null; notify_close: number } | undefined;
    return row ? { threadId: row.thread_id, notifyClose: !!row.notify_close } : null;
  }

  /**
   * Records a thread known to run for a runner or automation: a verified
   * automation run, or one Studio started for it (`spawned`), with its Bot.
   */
  addRouteThread(threadId: string, publisher: Omit<PublisherRef, "title">, options: { botId?: string | null; spawned?: boolean } = {}): void {
    this.db.prepare(`INSERT INTO feed_route_threads (thread_id, publisher_type, publisher_id, bot_id, spawned, created_at) VALUES (@thread, @type, @id, @bot, @spawned, @now)
      ON CONFLICT (thread_id) DO UPDATE SET bot_id = COALESCE(feed_route_threads.bot_id, excluded.bot_id)
      WHERE feed_route_threads.publisher_type = excluded.publisher_type AND feed_route_threads.publisher_id = excluded.publisher_id`)
      .run({ thread: threadId, type: publisher.type, id: publisher.id, bot: options.botId ?? null, spawned: options.spawned ? 1 : 0, now: this.now() });
  }

  routeThread(threadId: string): (Omit<PublisherRef, "title"> & { botId: string | null; spawned: boolean }) | null {
    const row = this.db.prepare("SELECT publisher_type, publisher_id, bot_id, spawned FROM feed_route_threads WHERE thread_id = ?").get(threadId) as { publisher_type: PublisherRef["type"]; publisher_id: string; bot_id: string | null; spawned: number } | undefined;
    return row ? { type: row.publisher_type, id: row.publisher_id, botId: row.bot_id, spawned: !!row.spawned } : null;
  }

  /** Threads Studio started for a publisher, newest first, with when. */
  spawnedThreads(publisher: Omit<PublisherRef, "title">): { threadId: string; at: number }[] {
    return (this.db.prepare("SELECT thread_id, created_at FROM feed_route_threads WHERE publisher_type = ? AND publisher_id = ? AND spawned = 1 ORDER BY created_at DESC LIMIT 20")
      .all(publisher.type, publisher.id) as { thread_id: string; created_at: number }[]).map((row) => ({ threadId: row.thread_id, at: row.created_at }));
  }

  /** An automation's project, from a verified run (automations_* need it). */
  automationProject(automationId: string): string | null {
    return (this.db.prepare("SELECT project_id FROM feed_automations WHERE automation_id = ?").get(automationId) as { project_id: string } | undefined)?.project_id ?? null;
  }

  setAutomationProject(automationId: string, projectId: string): void {
    this.db.prepare("INSERT INTO feed_automations (automation_id, project_id, updated_at) VALUES (?, ?, ?) ON CONFLICT (automation_id) DO UPDATE SET project_id = excluded.project_id, updated_at = excluded.updated_at")
      .run(automationId, projectId, this.now());
  }

  /** Keeps a signal for a publisher with no live thread, until its next action or run. */
  addPending(publisher: Omit<PublisherRef, "title">, text: string): void {
    this.db.prepare("INSERT INTO feed_pending (publisher_type, publisher_id, text, created_at) VALUES (?, ?, ?, ?)").run(publisher.type, publisher.id, text, this.now());
    // Bounded: a publisher that never runs again doesn't pile them up.
    this.db.prepare("DELETE FROM feed_pending WHERE publisher_type = ? AND publisher_id = ? AND id NOT IN (SELECT id FROM feed_pending WHERE publisher_type = ? AND publisher_id = ? ORDER BY id DESC LIMIT 20)")
      .run(publisher.type, publisher.id, publisher.type, publisher.id);
  }

  /** Takes a publisher's kept signals, oldest first (they are gone from the store after). */
  takePending(publisher: Omit<PublisherRef, "title">): string[] {
    return this.db.transaction(() => {
      const rows = this.db.prepare("SELECT id, text FROM feed_pending WHERE publisher_type = ? AND publisher_id = ? ORDER BY id").all(publisher.type, publisher.id) as { id: number; text: string }[];
      if (rows.length) this.db.prepare(`DELETE FROM feed_pending WHERE id IN (${rows.map(() => "?").join(",")})`).run(...rows.map((row) => row.id));
      return rows.map((row) => row.text);
    })();
  }

  /** Puts taken signals back (their delivery failed). */
  restorePending(publisher: Omit<PublisherRef, "title">, texts: string[]): void {
    for (const text of texts) this.addPending(publisher, text);
  }

  /** The plugin method that receives a plugin publisher's actions. */
  callback(id: string): string | null {
    return (this.db.prepare("SELECT callback FROM feed_items WHERE id = ?").get(id) as { callback: string | null } | undefined)?.callback ?? null;
  }

  openCount(botId: string, publisher: Omit<PublisherRef, "title">, keyPrefix?: string): number {
    if (keyPrefix !== undefined) {
      return (this.db.prepare(`SELECT COUNT(*) AS n FROM feed_items WHERE bot_id = ? AND publisher_type = ? AND publisher_id = ? AND state IN ('new','snoozed') AND substr(key, 1, ?) = ?`)
        .get(botId, publisher.type, publisher.id, keyPrefix.length, keyPrefix) as { n: number }).n;
    }
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM feed_items WHERE bot_id = ? AND publisher_type = ? AND publisher_id = ? AND state IN ('new','snoozed')`)
      .get(botId, publisher.type, publisher.id) as { n: number }).n;
  }

  /**
   * Inserts or updates by key. An open item is updated in place (a snoozed
   * one stays snoozed); an expired one opens again; a closed one is left as
   * it is (FINAL_STATES). A new item past the publisher's cap is refused.
   */
  publish(botId: string, publisher: PublisherRef, spec: FeedPublishSpec, options: PublishOptions): PublishResult {
    return this.db.transaction(() => this.publishNow(botId, publisher, spec, options))();
  }

  private publishNow(botId: string, publisher: PublisherRef, spec: FeedPublishSpec, options: PublishOptions): PublishResult {
    const now = this.now();
    const existing = this.byKey(botId, publisher, spec.key);
    if (existing && FINAL_STATES.includes(existing.state)) return { status: "closed", item: existing };
    if ((!existing || existing.state === "expired") && options.capGroup !== null) {
      const open = this.openCount(botId, publisher, options.capGroup);
      if (open >= options.cap) return { status: "capped", open };
    }
    const fields = {
      publisher_title: publisher.title, kind: spec.kind, title: spec.title, summary: spec.summary, reason: spec.reason ?? null,
      payload: JSON.stringify(spec.payload), primary_action: JSON.stringify(spec.primary), secondary: JSON.stringify(spec.secondary ?? []),
      done_label: spec.doneLabel ?? null, link: spec.link ? JSON.stringify(spec.link) : null, priority: spec.priority ?? "normal",
      expires_at: spec.expiresAt ?? null, callback: options.callback ?? null,
      thread_id: options.threadId ?? null, notify_close: spec.notifyOnClose ? 1 : 0,
    };
    if (existing) {
      const reopen = existing.state === "expired";
      // New facts replace the user's edits of the old ones, and a failed attempt's note no longer applies.
      const payloadChanged = JSON.stringify(existing.payload) !== fields.payload;
      this.db.prepare(`UPDATE feed_items SET publisher_title = @publisher_title, kind = @kind, title = @title, summary = @summary, reason = @reason,
          payload = @payload, primary_action = @primary_action, secondary = @secondary, done_label = @done_label, link = @link,
          priority = @priority, expires_at = @expires_at, callback = COALESCE(@callback, callback), thread_id = COALESCE(@thread_id, thread_id), notify_close = @notify_close, updated_at = @now,
          outcome = CASE WHEN working_action IS NULL THEN NULL ELSE outcome END${payloadChanged ? ", edits = '{}'" : ""}
          ${reopen ? ", state = 'new', snooze_until = NULL, closed_at = NULL, feedback = NULL, edits = '{}', working_action = NULL, working_at = NULL, outcome = NULL, told_closed = 0" : ""}
        WHERE id = @id`).run({ ...fields, now, id: existing.id });
      return { status: reopen ? "reopened" : "updated", item: this.get(existing.id)! };
    }
    const id = `fd_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    this.db.prepare(`INSERT INTO feed_items (id, bot_id, publisher_type, publisher_id, publisher_title, key, kind, title, summary, reason,
        payload, primary_action, secondary, done_label, link, priority, state, snooze_until, expires_at, created_at, updated_at, edits, callback, thread_id, notify_close)
      VALUES (@id, @bot_id, @publisher_type, @publisher_id, @publisher_title, @key, @kind, @title, @summary, @reason,
        @payload, @primary_action, @secondary, @done_label, @link, @priority, 'new', NULL, @expires_at, @now, @now, '{}', @callback, @thread_id, @notify_close)`)
      .run({ ...fields, id, bot_id: botId, publisher_type: publisher.type, publisher_id: publisher.id, key: spec.key, now });
    return { status: "created", item: this.get(id)! };
  }

  private update(id: string, sets: string, values: Record<string, unknown> = {}): FeedItem | null {
    this.db.prepare(`UPDATE feed_items SET ${sets}, updated_at = @now WHERE id = @id`).run({ ...values, id, now: this.now() });
    return this.get(id);
  }

  /**
   * Moves an item to a state. Closing it (done, dismissed, expired, wont_do)
   * ends any action in flight. `closeReason` is Won't do's; any other move clears it.
   */
  setState(id: string, state: FeedState, snoozeUntil: number | null = null, closeReason: string | null = null): FeedItem | null {
    const open = state === "new" || state === "snoozed";
    return this.update(id, `state = @state, snooze_until = @snooze, closed_at = @closed, close_reason = @reason${open ? "" : ", working_action = NULL, working_at = NULL"}`,
      { state, snooze: snoozeUntil, closed: open ? null : this.now(), reason: state === "wont_do" ? closeReason : null });
  }

  mergeEdits(id: string, edits: Record<string, unknown>): FeedItem | null {
    return this.db.transaction(() => {
      const item = this.get(id);
      if (!item) return null;
      return this.update(id, "edits = @edits", { edits: JSON.stringify({ ...item.edits, ...edits }) });
    })();
  }

  /** The publisher was told these items closed (notifyOnClose): a reopen is told too. */
  markToldClosed(ids: string[]): void {
    const mark = this.db.prepare("UPDATE feed_items SET told_closed = 1 WHERE id = ?");
    for (const id of ids) mark.run(id);
  }

  /** Whether the item's close was told, clearing it: true once per told close. */
  takeToldClosed(id: string): boolean {
    return this.db.prepare("UPDATE feed_items SET told_closed = 0 WHERE id = ? AND told_closed = 1").run(id).changes > 0;
  }

  /** Forgets the last outcome (a failure the user has moved past). */
  clearOutcome(id: string): FeedItem | null {
    return this.update(id, "outcome = NULL", {});
  }

  /** Marks an action as sent; null when one is already working (single flight). */
  startWorking(id: string, actionId: string): FeedItem | null {
    const changed = this.db.prepare("UPDATE feed_items SET working_action = @action, working_at = @now, outcome = NULL, updated_at = @now WHERE id = @id AND working_action IS NULL")
      .run({ action: actionId, now: this.now(), id }).changes;
    return changed ? this.get(id) : null;
  }

  /** Items whose action was sent before `before` and never resolved. */
  stuck(before: number): FeedItem[] {
    return (this.db.prepare("SELECT * FROM feed_items WHERE working_action IS NOT NULL AND working_at <= ? AND state IN ('new','snoozed')").all(before) as Row[]).map(toItem);
  }

  /**
   * The publisher's answer: done leaves the feed; failed keeps the item where
   * it is (open with the note; a closed item stays closed). A Won't do item
   * stays Won't do: the user's word on it isn't turned into Done.
   */
  resolve(id: string, ok: boolean, note: string | null, gone = false): FeedItem | null {
    const outcome = JSON.stringify({ ok, note, at: this.now(), ...(gone ? { gone: true } : {}) });
    if (ok && this.get(id)?.state === "wont_do") return this.update(id, "working_action = NULL, working_at = NULL, outcome = @outcome", { outcome });
    return ok
      ? this.update(id, "state = 'done', snooze_until = NULL, closed_at = @now, working_action = NULL, working_at = NULL, outcome = @outcome", { outcome })
      : this.update(id, "working_action = NULL, working_at = NULL, outcome = @outcome", { outcome });
  }

  /** A publisher's latest item in any state (its plugin callback, when it has no open items). */
  latestOf(botId: string, publisher: Omit<PublisherRef, "title">): FeedItem | null {
    const row = this.db.prepare("SELECT * FROM feed_items WHERE bot_id = ? AND publisher_type = ? AND publisher_id = ? ORDER BY updated_at DESC LIMIT 1")
      .get(botId, publisher.type, publisher.id) as Row | undefined;
    return row ? toItem(row) : null;
  }

  setFeedback(id: string, value: "up" | "down" | null, reason: string | null, note: string | null): FeedItem | null {
    return this.update(id, "feedback = @value, feedback_reason = @reason, feedback_note = @note", { value, reason, note });
  }

  /** Snoozed items whose time came: open again. Answers their ids. */
  wake(ids?: string[]): FeedItem[] {
    return this.db.transaction(() => {
      const now = this.now();
      const rows = (ids
        ? ids.map((id) => this.db.prepare("SELECT * FROM feed_items WHERE id = ? AND state = 'snoozed' AND snooze_until <= ?").get(id, now))
        : this.db.prepare("SELECT * FROM feed_items WHERE state = 'snoozed' AND snooze_until <= ?").all(now)).filter(Boolean) as Row[];
      for (const row of rows) this.setState(row.id, "new");
      return rows.map((row) => this.get(row.id)!);
    })();
  }

  /** Open items past their expiry: expired. Answers them. */
  expire(): FeedItem[] {
    return this.db.transaction(() => {
      const rows = this.db.prepare("SELECT * FROM feed_items WHERE state IN ('new','snoozed') AND expires_at IS NOT NULL AND expires_at <= ?").all(this.now()) as Row[];
      for (const row of rows) this.setState(row.id, "expired");
      return rows.map((row) => this.get(row.id)!);
    })();
  }

  /** Items in these states for a Bot, high priority first, then newest. */
  list(botId: string, states: FeedState[]): FeedItem[] {
    const marks = states.map(() => "?").join(",");
    const order = states.length === 1 && states[0] === "snoozed" ? "snooze_until ASC" : `${PRIORITY_ORDER}, created_at DESC`;
    return (this.db.prepare(`SELECT * FROM feed_items WHERE bot_id = ? AND state IN (${marks}) AND (expires_at IS NULL OR expires_at > ?) ORDER BY ${order}`).all(botId, ...states, this.now()) as Row[]).map(toItem);
  }

  /** Open (new) items for the sidebar's count, held publishers' left out. */
  count(botId: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM feed_items i LEFT JOIN feed_publishers p ON p.bot_id = i.bot_id AND p.publisher_type = i.publisher_type AND p.publisher_id = i.publisher_id
      WHERE i.bot_id = ? AND i.state = 'new' AND (i.expires_at IS NULL OR i.expires_at > ?) AND p.probation_since IS NULL`).get(botId, this.now()) as { n: number }).n;
  }

  /** "type:id" of a Bot's publishers on probation, in one query. */
  onProbationSet(botId: string): Set<string> {
    return new Set((this.db.prepare("SELECT publisher_type, publisher_id FROM feed_publishers WHERE bot_id = ? AND probation_since IS NOT NULL").all(botId) as { publisher_type: string; publisher_id: string }[])
      .map((row) => `${row.publisher_type}:${row.publisher_id}`));
  }

  /** Items a publisher holds open, for the agent tools. */
  openOf(publisher: Omit<PublisherRef, "title">): FeedItem[] {
    return (this.db.prepare(`SELECT * FROM feed_items WHERE publisher_type = ? AND publisher_id = ? AND state IN ('new','snoozed') ORDER BY created_at DESC`)
      .all(publisher.type, publisher.id) as Row[]).map(toItem);
  }

  /** Items done since `since` (Done or resolved); Won't do and Dismiss don't count. */
  doneSince(botId: string, since: number): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM feed_items WHERE bot_id = ? AND state = 'done' AND closed_at >= ?").get(botId, since) as { n: number }).n;
  }

  // Probation -------------------------------------------------------------

  private publisherRow(botId: string, publisher: Omit<PublisherRef, "title">) {
    this.db.prepare("INSERT OR IGNORE INTO feed_publishers (bot_id, publisher_type, publisher_id) VALUES (?, ?, ?)").run(botId, publisher.type, publisher.id);
    return this.db.prepare("SELECT downs_in_row, acted_in_row, probation_since FROM feed_publishers WHERE bot_id = ? AND publisher_type = ? AND publisher_id = ?")
      .get(botId, publisher.type, publisher.id) as { downs_in_row: number; acted_in_row: number; probation_since: number | null };
  }

  private savePublisher(botId: string, publisher: Omit<PublisherRef, "title">, downs: number, acted: number, since: number | null) {
    this.db.prepare("UPDATE feed_publishers SET downs_in_row = ?, acted_in_row = ?, probation_since = ? WHERE bot_id = ? AND publisher_type = ? AND publisher_id = ?")
      .run(downs, acted, since, botId, publisher.type, publisher.id);
  }

  onProbation(botId: string, publisher: Omit<PublisherRef, "title">): boolean {
    const row = this.db.prepare("SELECT probation_since FROM feed_publishers WHERE bot_id = ? AND publisher_type = ? AND publisher_id = ?")
      .get(botId, publisher.type, publisher.id) as { probation_since: number | null } | undefined;
    return row?.probation_since != null;
  }

  /** Publishers on probation since `before` that Studio hasn't asked about and the user hasn't turned off. */
  probationDue(before: number): { botId: string; publisher: Omit<PublisherRef, "title">; since: number }[] {
    return (this.db.prepare("SELECT bot_id, publisher_type, publisher_id, probation_since FROM feed_publishers WHERE probation_since IS NOT NULL AND probation_since <= ? AND asked_at IS NULL AND off_at IS NULL")
      .all(before) as { bot_id: string; publisher_type: PublisherRef["type"]; publisher_id: string; probation_since: number }[])
      .map((row) => ({ botId: row.bot_id, publisher: { type: row.publisher_type, id: row.publisher_id }, since: row.probation_since }));
  }

  markAsked(botId: string, publisher: Omit<PublisherRef, "title">): void {
    this.publisherRow(botId, publisher);
    this.db.prepare("UPDATE feed_publishers SET asked_at = ? WHERE bot_id = ? AND publisher_type = ? AND publisher_id = ?").run(this.now(), botId, publisher.type, publisher.id);
  }

  /** Turns a publisher off in a Bot's feed (its publishes are refused), or back on. */
  setOff(botId: string, publisher: Omit<PublisherRef, "title">, off: boolean): void {
    this.publisherRow(botId, publisher);
    this.db.prepare("UPDATE feed_publishers SET off_at = ? WHERE bot_id = ? AND publisher_type = ? AND publisher_id = ?").run(off ? this.now() : null, botId, publisher.type, publisher.id);
  }

  isOff(botId: string, publisher: Omit<PublisherRef, "title">): boolean {
    const row = this.db.prepare("SELECT off_at FROM feed_publishers WHERE bot_id = ? AND publisher_type = ? AND publisher_id = ?").get(botId, publisher.type, publisher.id) as { off_at: number | null } | undefined;
    return row?.off_at != null;
  }

  /** The name a publisher's latest item carries. */
  publisherTitle(botId: string, publisher: Omit<PublisherRef, "title">): string | null {
    return (this.db.prepare("SELECT publisher_title FROM feed_items WHERE bot_id = ? AND publisher_type = ? AND publisher_id = ? ORDER BY updated_at DESC LIMIT 1")
      .get(botId, publisher.type, publisher.id) as { publisher_title: string } | undefined)?.publisher_title ?? null;
  }

  /**
   * Records a signal about a publisher and answers whether it is on
   * probation after it. 👎 counts toward probation (FEED_PROBATION_DOWNS in
   * a row); 👍 ends it; acting on an item counts toward recovery
   * (FEED_PROBATION_RECOVERY in a row) and breaks a 👎 streak. Done without
   * acting and Won't do are no signal.
   */
  signal(botId: string, publisher: Omit<PublisherRef, "title">, signal: "up" | "down" | "acted" | "undo-down"): boolean {
    return this.db.transaction(() => this.signalNow(botId, publisher, signal))();
  }

  private signalNow(botId: string, publisher: Omit<PublisherRef, "title">, signal: "up" | "down" | "acted" | "undo-down"): boolean {
    const row = this.publisherRow(botId, publisher);
    let { downs_in_row: downs, acted_in_row: acted, probation_since: since } = row;
    if (signal === "down") {
      downs += 1; acted = 0;
      if (downs >= FEED_PROBATION_DOWNS && since == null) since = this.now();
    } else if (signal === "up") {
      downs = 0; acted = 0; since = null;
    } else if (signal === "undo-down") {
      // Undo of a 👎: it no longer counts, and probation it caused ends.
      downs = Math.max(0, downs - 1);
      if (since != null && downs < FEED_PROBATION_DOWNS) since = null;
    } else {
      downs = 0; acted += 1;
      if (since != null && acted >= FEED_PROBATION_RECOVERY) { since = null; acted = 0; }
    }
    this.savePublisher(botId, publisher, downs, acted, since);
    return since != null;
  }
}
