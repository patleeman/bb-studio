// The feed's rows (feed_items, feed_publishers; migrations.ts). Pure SQLite:
// no routing, timers or realtime here (src/feed/service.ts does those).
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { ENSURED_COLUMNS, ensureColumns, ensureTables, FEED_ASK_DEFAULTS_TABLE, FEED_FILTERS_TABLE, FEED_HANDLED_TABLE, FEED_REPLIES_TABLE } from "../schema-columns";
import { type LegacyClose, legacyFields, resolveActions, swipeOf } from "./actions";
import {
  FEED_PROBATION_DOWNS, FEED_PROBATION_RECOVERY,
  type FeedAction, type FeedActionSpec, type FeedAnchor, type FeedFilterSpec, type FeedHandledSpec, type FeedItem, type FeedItemAction, type FeedState,
} from "./contract";
import { anchorEnd, anchorOf, type FilterDeclaration, type HandledRow } from "./home";
import type { CheckedPublish } from "./validate";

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
  action_list: string | null; closed_as: string | null;
  anchor: string | null; ends_at: number | null; tags: string | null; filter_ids: string | null;
  unread: number | null; surfaced_at: number | null; owner_thread: string | null; digest_undone: string | null; digest_cleared: string | null;
}

interface HandledDbRow {
  id: string; bot_id: string; publisher_type: PublisherRef["type"]; publisher_id: string; publisher_title: string;
  entry_id: string; text: string; who: string | null; at: number; undo: number; link: string | null;
  callback: string | null; thread_id: string | null; undone_at: number | null; cleared_at: number | null;
}

const handledRow = (row: HandledDbRow): HandledRow => ({
  id: row.id, text: row.text, who: row.who ?? row.publisher_title, at: row.at, undo: !!row.undo,
  link: row.link ? JSON.parse(row.link) : null, undone: row.undone_at != null,
  publisher: { type: row.publisher_type, id: row.publisher_id, title: row.publisher_title },
});

/** Handled rows are kept a week (Home shows today's). */
const HANDLED_KEEP_MS = 7 * 86_400_000;

/**
 * The card's actions as saved (action_list): what the publisher gave
 * (`given`, so feed_update keeps relying on the kind's defaults; null for the
 * older primary / secondary / doneLabel) and what they resolved to.
 */
interface SavedActions {
  given: { actions?: (string | FeedActionSpec)[]; finish?: string | null } | null;
  actions: FeedItemAction[];
  finish: string | null;
}

/** An email item's sender and its domain, as feed_items_email_sender indexes them (migrations.ts); a payload that isn't JSON has none. */
export const EMAIL_SENDER = "lower(json_extract(CASE WHEN json_valid(payload) THEN payload END, '$.from.address'))";
export const EMAIL_DOMAIN = `substr(${EMAIL_SENDER}, instr(${EMAIL_SENDER}, '@') + 1)`;
/** States that close an item for good: publishing its key again leaves it closed. */
const FINAL_STATES: readonly FeedState[] = ["done", "dismissed", "wont_do"];
const CLOSED_STATES: readonly FeedState[] = ["done", "dismissed", "expired", "wont_do"];

/** Per publisher (`type:id`), its older agent action that now closes the item (FeedStoreOptions.legacyCloses). */
type LegacyCloses = Readonly<Record<string, LegacyClose>>;

export interface FeedStoreOptions {
  /**
   * Publishers whose items saved before actions carry an agent action that
   * their new items make a close (Needs you's Handled), keyed `type:id`: read
   * as that close and the finish, so a tap closes at once instead of waiting.
   */
  legacyCloses?: LegacyCloses;
}

/** A row's actions: saved, or (a row from before actions) made from its older fields. */
function actionsOf(row: Row, payload: Record<string, unknown>, legacyCloses: LegacyCloses): Pick<SavedActions, "actions" | "finish"> {
  if (row.action_list) { const saved = JSON.parse(row.action_list) as SavedActions; return { actions: saved.actions, finish: saved.finish }; }
  const resolved = resolveActions({
    kind: row.kind, payload, primary: JSON.parse(row.primary_action) as FeedAction, secondary: JSON.parse(row.secondary) as FeedAction[], doneLabel: row.done_label,
    legacyClose: legacyCloses[`${row.publisher_type}:${row.publisher_id}`],
  });
  return { actions: resolved.actions, finish: resolved.finish };
}

const PRIORITY_ORDER = "CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END";

function toItem(row: Row, legacyCloses: LegacyCloses): FeedItem {
  const payload = JSON.parse(row.payload) as Record<string, unknown>;
  const { actions, finish } = actionsOf(row, payload, legacyCloses);
  const given = row.anchor ? JSON.parse(row.anchor) as FeedAnchor : null;
  return {
    id: row.id,
    botId: row.bot_id,
    publisher: { type: row.publisher_type, id: row.publisher_id, title: row.publisher_title },
    key: row.key,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    reason: row.reason,
    payload,
    actions,
    finish,
    swipe: swipeOf(row.kind, payload, actions, finish),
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
    closedAs: CLOSED_STATES.includes(row.state) ? row.closed_as ?? row.state : null,
    anchor: anchorOf({ kind: row.kind, payload }, given),
    tags: row.tags ? JSON.parse(row.tags) as string[] : [],
    filters: row.filter_ids ? JSON.parse(row.filter_ids) as string[] : [],
    unread: row.unread === 1,
    surfacedAt: row.surfaced_at ?? row.created_at,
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
  /** The thread Ask about this goes to by default (Studio's own publishers: a Signals source's owner). */
  owner?: string | null;
  /** The thread publishing it now (a thread publisher's own id, or a runner's or automation's run thread). */
  threadId?: string | null;
}

export type PublishResult =
  | { status: "created" | "updated" | "reopened"; item: FeedItem }
  /** The user closed it (Done, Won't do or Dismiss) or the publisher resolved it: a new occurrence needs a new key. */
  | { status: "closed"; item: FeedItem }
  | { status: "capped"; open: number };

const FEED_REPLY_KEEP_MS = 7 * 24 * 60 * 60_000;

import { ALL_BOTS_ID } from "./contract";

export class FeedStore {
  private readonly legacyCloses: LegacyCloses;

  constructor(private readonly db: Database.Database, private readonly now: () => number = Date.now, options: FeedStoreOptions = {}) {
    ensureTables(db, [FEED_REPLIES_TABLE, FEED_FILTERS_TABLE, FEED_HANDLED_TABLE, FEED_ASK_DEFAULTS_TABLE]);
    ensureColumns(db, { feed_items: ENSURED_COLUMNS.feed_items! });
    this.legacyCloses = options.legacyCloses ?? {};
    this.backfillEnds();
  }

  /** Open meetings saved before ends_at: their end from the payload, so they leave the list (and the count) when they end. */
  private backfillEnds(): void {
    const rows = this.db.prepare("SELECT id, kind, payload, anchor FROM feed_items WHERE ends_at IS NULL AND kind IN ('event','invite') AND state IN ('new','snoozed')").all() as { id: string; kind: FeedItem["kind"]; payload: string; anchor: string | null }[];
    if (!rows.length) return;
    const set = this.db.prepare("UPDATE feed_items SET ends_at = ? WHERE id = ?");
    this.db.transaction(() => {
      for (const row of rows) {
        let end: number | null = null;
        try { end = anchorEnd(anchorOf({ kind: row.kind, payload: JSON.parse(row.payload) as Record<string, unknown> }, row.anchor ? JSON.parse(row.anchor) as FeedAnchor : null)); } catch { /* a row that won't parse keeps no end */ }
        if (end != null) set.run(end, row.id);
      }
    })();
  }

  private toItem = (row: Row): FeedItem => toItem(row, this.legacyCloses);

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
    return row ? this.toItem(row) : null;
  }

  byKey(botId: string, publisher: Omit<PublisherRef, "title">, key: string): FeedItem | null {
    const row = this.db.prepare("SELECT * FROM feed_items WHERE bot_id = ? AND publisher_type = ? AND publisher_id = ? AND key = ?")
      .get(botId, publisher.type, publisher.id, key) as Row | undefined;
    return row ? this.toItem(row) : null;
  }

  /** The thread that last published the item, and whether the publisher asked to hear when it closes. */
  delivery(id: string): { threadId: string | null; notifyClose: boolean } | null {
    const row = this.db.prepare("SELECT thread_id, notify_close FROM feed_items WHERE id = ?").get(id) as { thread_id: string | null; notify_close: number } | undefined;
    return row ? { threadId: row.thread_id, notifyClose: !!row.notify_close } : null;
  }

  /** What the publisher gave for the item's actions (feed_update keeps it); null for the older primary / secondary / doneLabel. */
  givenActions(id: string): SavedActions["given"] {
    const row = this.db.prepare("SELECT action_list FROM feed_items WHERE id = ?").get(id) as { action_list: string | null } | undefined;
    return row?.action_list ? (JSON.parse(row.action_list) as SavedActions).given : null;
  }

  /** What the publisher gave for the item's anchor, tags and own filters (feed_update keeps them). */
  givenHome(id: string): { anchor: FeedAnchor | null; tags: string[]; filters: string[] } {
    const row = this.db.prepare("SELECT anchor, tags, filter_ids FROM feed_items WHERE id = ?").get(id) as Pick<Row, "anchor" | "tags" | "filter_ids"> | undefined;
    return { anchor: row?.anchor ? JSON.parse(row.anchor) : null, tags: row?.tags ? JSON.parse(row.tags) : [], filters: row?.filter_ids ? JSON.parse(row.filter_ids) : [] };
  }

  /** The thread a Studio publisher named as the item's owner (Ask about this goes there by default). */
  /** Who Ask goes to by default for a Studio publisher's item: a thread id, or a runner id (its live thread is read when asked). */
  owner(id: string): string | null {
    return (this.db.prepare("SELECT owner_thread FROM feed_items WHERE id = ?").get(id) as { owner_thread: string | null } | undefined)?.owner_thread ?? null;
  }

  /** The user opened the item (read), or marked it unread. */
  setUnread(id: string, unread: boolean): FeedItem | null {
    return this.update(id, "unread = @unread", { unread: unread ? 1 : 0 });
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
  publish(botId: string, publisher: PublisherRef, spec: CheckedPublish, options: PublishOptions): PublishResult {
    return this.db.transaction(() => this.publishNow(botId, publisher, spec, options))();
  }

  private publishNow(botId: string, publisher: PublisherRef, spec: CheckedPublish, options: PublishOptions): PublishResult {
    const now = this.now();
    const existing = this.byKey(botId, publisher, spec.key);
    if (existing && FINAL_STATES.includes(existing.state)) return { status: "closed", item: existing };
    if ((!existing || existing.state === "expired") && options.capGroup !== null) {
      const open = this.openCount(botId, publisher, options.capGroup);
      if (open >= options.cap) return { status: "capped", open };
    }
    // Clients that know only primary / secondary / doneLabel still get them, made from the actions when the publisher gave those.
    const { actions, finish } = spec.resolved;
    const legacy = spec.primary ? { primary: spec.primary, secondary: spec.secondary ?? [], doneLabel: spec.doneLabel ?? null } : legacyFields(actions, finish);
    const given = spec.primary ? null : { ...(spec.actions ? { actions: spec.actions } : {}), ...(spec.finish !== undefined ? { finish: spec.finish } : {}) };
    const fields = {
      publisher_title: publisher.title, kind: spec.kind, title: spec.title, summary: spec.summary, reason: spec.reason ?? null,
      payload: JSON.stringify(spec.payload), primary_action: JSON.stringify(legacy.primary), secondary: JSON.stringify(legacy.secondary),
      done_label: legacy.doneLabel, action_list: JSON.stringify({ given, actions, finish } satisfies SavedActions),
      link: spec.link ? JSON.stringify(spec.link) : null, priority: spec.priority ?? "normal",
      expires_at: spec.expiresAt ?? null, callback: options.callback ?? null,
      thread_id: options.threadId ?? null, notify_close: spec.notifyOnClose ? 1 : 0,
      anchor: spec.anchor ? JSON.stringify(spec.anchor) : null,
      // A meeting leaves when it ends (expire() closes it then), unless it expires sooner.
      ends_at: anchorEnd(anchorOf({ kind: spec.kind, payload: spec.payload }, spec.anchor)),
      tags: spec.tags?.length ? JSON.stringify([...new Set(spec.tags)]) : null,
      filter_ids: spec.filters?.length ? JSON.stringify([...new Set(spec.filters)]) : null,
      owner_thread: options.owner ?? null,
    };
    if (existing) {
      const reopen = existing.state === "expired";
      // New facts replace the user's edits of the old ones, and a failed attempt's note no longer applies.
      const payloadChanged = JSON.stringify(existing.payload) !== fields.payload;
      this.db.prepare(`UPDATE feed_items SET publisher_title = @publisher_title, kind = @kind, title = @title, summary = @summary, reason = @reason,
          payload = @payload, primary_action = @primary_action, secondary = @secondary, done_label = @done_label, action_list = @action_list, link = @link,
          priority = @priority, expires_at = @expires_at, callback = COALESCE(@callback, callback), thread_id = COALESCE(@thread_id, thread_id), notify_close = @notify_close, updated_at = @now,
          anchor = @anchor, ends_at = @ends_at, tags = @tags, filter_ids = @filter_ids, owner_thread = COALESCE(@owner_thread, owner_thread),
          outcome = CASE WHEN working_action IS NULL THEN NULL ELSE outcome END${payloadChanged ? ", edits = '{}', unread = 1" : ""}
          ${reopen ? ", state = 'new', snooze_until = NULL, closed_at = NULL, closed_as = NULL, feedback = NULL, edits = '{}', working_action = NULL, working_at = NULL, outcome = NULL, told_closed = 0, unread = 1, surfaced_at = @now" : ""}
        WHERE id = @id`).run({ ...fields, now, id: existing.id });
      return { status: reopen ? "reopened" : "updated", item: this.get(existing.id)! };
    }
    const id = `fd_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    this.db.prepare(`INSERT INTO feed_items (id, bot_id, publisher_type, publisher_id, publisher_title, key, kind, title, summary, reason,
        payload, primary_action, secondary, done_label, action_list, link, priority, state, snooze_until, expires_at, created_at, updated_at, edits, callback, thread_id, notify_close,
        anchor, ends_at, tags, filter_ids, unread, surfaced_at, owner_thread)
      VALUES (@id, @bot_id, @publisher_type, @publisher_id, @publisher_title, @key, @kind, @title, @summary, @reason,
        @payload, @primary_action, @secondary, @done_label, @action_list, @link, @priority, 'new', NULL, @expires_at, @now, @now, '{}', @callback, @thread_id, @notify_close,
        @anchor, @ends_at, @tags, @filter_ids, 1, @now, @owner_thread)`)
      .run({ ...fields, id, bot_id: botId, publisher_type: publisher.type, publisher_id: publisher.id, key: spec.key, now });
    return { status: "created", item: this.get(id)! };
  }

  private update(id: string, sets: string, values: Record<string, unknown> = {}): FeedItem | null {
    this.db.prepare(`UPDATE feed_items SET ${sets}, updated_at = @now WHERE id = @id`).run({ ...values, id, now: this.now() });
    return this.get(id);
  }

  /**
   * Moves an item to a state. Closing it (done, dismissed, expired, wont_do)
   * ends any action in flight and records how it ended: `close.outcome`
   * (a close action's: archived, handled…), else the state. `close.reason`
   * is Won't do's; any other move clears both.
   */
  setState(id: string, state: FeedState, snoozeUntil: number | null = null, close: { reason?: string | null; outcome?: string | null } = {}): FeedItem | null {
    const open = state === "new" || state === "snoozed";
    return this.update(id, `state = @state, snooze_until = @snooze, closed_at = @closed, closed_as = @as, close_reason = @reason${open ? "" : ", working_action = NULL, working_at = NULL"}`,
      { state, snooze: snoozeUntil, closed: open ? null : this.now(), as: open ? null : close.outcome ?? state, reason: state === "wont_do" ? close.reason ?? null : null });
  }

  mergeEdits(id: string, edits: Record<string, unknown>): FeedItem | null {
    return this.db.transaction(() => {
      const item = this.get(id);
      if (!item) return null;
      return this.update(id, "edits = @edits", { edits: JSON.stringify({ ...item.edits, ...edits }) });
    })();
  }

  /** Sets the item's link (a brief's saved page). */
  setLink(id: string, link: { label: string; href: string } | null): FeedItem | null {
    return this.update(id, "link = @link", { link: link ? JSON.stringify(link) : null });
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
    return (this.db.prepare("SELECT * FROM feed_items WHERE working_action IS NOT NULL AND working_at <= ? AND state IN ('new','snoozed')").all(before) as Row[]).map(this.toItem);
  }

  /**
   * The publisher's answer: done leaves the feed as `closedAs` (the action's
   * outcome, else done); failed, or done with `keepOpen` (Draft reply: the
   * work came with an update), keeps the item where it is (open with the
   * note; a closed item stays closed). A Won't do item stays Won't do: the
   * user's word on it isn't turned into Done.
   */
  resolve(id: string, ok: boolean, note: string | null, options: { gone?: boolean; keepOpen?: boolean; closedAs?: string | null } = {}): FeedItem | null {
    const outcome = JSON.stringify({ ok, note, at: this.now(), ...(options.gone ? { gone: true } : {}) });
    const close = ok && !options.keepOpen && this.get(id)?.state !== "wont_do";
    return close
      ? this.update(id, "state = 'done', snooze_until = NULL, closed_at = @now, closed_as = @as, working_action = NULL, working_at = NULL, outcome = @outcome", { outcome, as: options.closedAs ?? "done" })
      : this.update(id, "working_action = NULL, working_at = NULL, outcome = @outcome", { outcome });
  }

  /**
   * Closes a publisher's open items quietly, as "moved" (expired, so not done
   * and not Handled; outcomesSince leaves them out). Answers the items as
   * they were.
   */
  retire(publisher: Omit<PublisherRef, "title">): FeedItem[] {
    const open = this.openOf(publisher);
    const close = this.db.prepare("UPDATE feed_items SET state = 'expired', snooze_until = NULL, closed_at = @now, closed_as = 'moved', working_action = NULL, working_at = NULL, updated_at = @now WHERE id = @id AND state IN ('new','snoozed')");
    this.db.transaction(() => { for (const item of open) close.run({ id: item.id, now: this.now() }); })();
    return open;
  }

  /** A publisher's latest item in any state (its plugin callback, when it has no open items). */
  latestOf(botId: string, publisher: Omit<PublisherRef, "title">): FeedItem | null {
    const row = this.db.prepare("SELECT * FROM feed_items WHERE bot_id = ? AND publisher_type = ? AND publisher_id = ? ORDER BY updated_at DESC LIMIT 1")
      .get(botId, publisher.type, publisher.id) as Row | undefined;
    return row ? this.toItem(row) : null;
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
      // Back at the top of the Inbox, unread.
      for (const row of rows) { this.setState(row.id, "new"); this.update(row.id, "unread = 1, surfaced_at = @now"); }
      return rows.map((row) => this.get(row.id)!);
    })();
  }

  /** Open items past their expiry, and meetings that ended: expired. Answers them. */
  expire(): FeedItem[] {
    return this.db.transaction(() => {
      const rows = this.db.prepare("SELECT * FROM feed_items WHERE state IN ('new','snoozed') AND ((expires_at IS NOT NULL AND expires_at <= @now) OR (ends_at IS NOT NULL AND ends_at <= @now))").all({ now: this.now() }) as Row[];
      for (const row of rows) this.setState(row.id, "expired");
      return rows.map((row) => this.get(row.id)!);
    })();
  }

  /** Items in these states for a Bot (or all Bots when botId is "*"), high priority first, then newest. */
  list(botId: string, states: FeedState[]): FeedItem[] {
    const marks = states.map(() => "?").join(",");
    const order = states.length === 1 && states[0] === "snoozed" ? "snooze_until ASC" : `${PRIORITY_ORDER}, created_at DESC`;
    const now = this.now();
    if (botId === ALL_BOTS_ID) {
      return (this.db.prepare(`SELECT * FROM feed_items WHERE state IN (${marks}) AND (expires_at IS NULL OR expires_at > ?) AND (ends_at IS NULL OR ends_at > ?) ORDER BY ${order}`).all(...states, now, now) as Row[]).map(this.toItem);
    }
    return (this.db.prepare(`SELECT * FROM feed_items WHERE bot_id = ? AND state IN (${marks}) AND (expires_at IS NULL OR expires_at > ?) AND (ends_at IS NULL OR ends_at > ?) ORDER BY ${order}`).all(botId, ...states, now, now) as Row[]).map(this.toItem);
  }

  /** Open (new) items for the sidebar's count, held publishers' left out. */
  count(botId: string): number {
    if (botId === ALL_BOTS_ID) {
      return (this.db.prepare(`SELECT COUNT(*) AS n FROM feed_items i LEFT JOIN feed_publishers p ON p.bot_id = i.bot_id AND p.publisher_type = i.publisher_type AND p.publisher_id = i.publisher_id
        WHERE i.state = 'new' AND (i.expires_at IS NULL OR i.expires_at > @now) AND (i.ends_at IS NULL OR i.ends_at > @now) AND p.probation_since IS NULL AND i.kind <> 'digest'`).get({ now: this.now() }) as { n: number }).n;
    }
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM feed_items i LEFT JOIN feed_publishers p ON p.bot_id = i.bot_id AND p.publisher_type = i.publisher_type AND p.publisher_id = i.publisher_id
      WHERE i.bot_id = ? AND i.state = 'new' AND (i.expires_at IS NULL OR i.expires_at > @now) AND (i.ends_at IS NULL OR i.ends_at > @now) AND p.probation_since IS NULL AND i.kind <> 'digest'`).get(botId, { now: this.now() }) as { n: number }).n;
  }

  /** "type:id" of a Bot's publishers on probation, in one query (or "botId:type:id" for "*"). */
  onProbationSet(botId: string): Set<string> {
    if (botId === ALL_BOTS_ID) {
      return new Set((this.db.prepare("SELECT bot_id, publisher_type, publisher_id FROM feed_publishers WHERE probation_since IS NOT NULL").all() as { bot_id: string; publisher_type: string; publisher_id: string }[])
        .map((row) => `${row.bot_id}:${row.publisher_type}:${row.publisher_id}`));
    }
    return new Set((this.db.prepare("SELECT publisher_type, publisher_id FROM feed_publishers WHERE bot_id = ? AND probation_since IS NOT NULL").all(botId) as { publisher_type: string; publisher_id: string }[])
      .map((row) => `${row.publisher_type}:${row.publisher_id}`));
  }

  /** Items a publisher holds open, for the agent tools. */
  openOf(publisher: Omit<PublisherRef, "title">): FeedItem[] {
    return (this.db.prepare(`SELECT * FROM feed_items WHERE publisher_type = ? AND publisher_id = ? AND state IN ('new','snoozed') ORDER BY created_at DESC`)
      .all(publisher.type, publisher.id) as Row[]).map(this.toItem);
  }

  /** Items done since `since` (Done, a close action, or resolved); Won't do and Dismiss don't count. */
  doneSince(botId: string, since: number): number {
    if (botId === ALL_BOTS_ID) {
      return (this.db.prepare("SELECT COUNT(*) AS n FROM feed_items WHERE state = 'done' AND closed_at >= ?").get(since) as { n: number }).n;
    }
    return (this.db.prepare("SELECT COUNT(*) AS n FROM feed_items WHERE bot_id = ? AND state = 'done' AND closed_at >= ?").get(botId, since) as { n: number }).n;
  }

  /**
   * How a publisher's done email items were closed, for one sender (payload.from.address, any case):
   * the outcomes in `outcomes` only, from the sender and (with `domain`, the sender's own) from the
   * rest of its domain, each newest first, closed since `since`, at most `limit` each. One query, on
   * feed_items_email_domain with the domain, else feed_items_email_sender (migrations.ts; INDEXED BY,
   * so it never walks other items); reads the sender and the outcome only (Signals ranks an email
   * card's primary with it).
   */
  emailSenderHistory(botId: string, publisher: Omit<PublisherRef, "title">, key: { address: string; domain: string | null }, outcomes: readonly string[], since: number, limit: number): { address: string[]; domain: string[] } {
    const address = key.address.trim().toLowerCase();
    const domain = address.slice(address.indexOf("@") + 1);
    const withDomain = key.domain !== null && key.domain.toLowerCase() === domain;
    // EMAIL_SENDER and EMAIL_DOMAIN are the indexes' expressions, as written there: SQLite uses an index only for the same expression.
    const rows = this.db.prepare(`SELECT own, outcome FROM (
        SELECT ${EMAIL_SENDER} = @address AS own, closed_as AS outcome,
          ROW_NUMBER() OVER (PARTITION BY ${EMAIL_SENDER} = @address ORDER BY closed_at DESC, rowid DESC) AS n
        FROM feed_items INDEXED BY ${withDomain ? "feed_items_email_domain" : "feed_items_email_sender"}
        WHERE kind = 'email' AND state = 'done' AND bot_id = @bot AND ${withDomain ? `${EMAIL_DOMAIN} = @domain` : `${EMAIL_SENDER} = @address`} AND closed_at >= @since
          AND publisher_type = @type AND publisher_id = @id AND closed_as IN (SELECT value FROM json_each(@outcomes))
      ) WHERE n <= @limit ORDER BY own DESC, n`)
      .all({ address, ...(withDomain ? { domain } : {}), bot: botId, since, type: publisher.type, id: publisher.id, outcomes: JSON.stringify(outcomes), limit }) as { own: number; outcome: string }[];
    return { address: rows.filter((row) => row.own).map((row) => row.outcome), domain: rows.filter((row) => !row.own).map((row) => row.outcome) };
  }

  /** Items closed since `since`, counted by how they ended (archived, sent, wont_do, dismissed…). */
  outcomesSince(botId: string, since: number): Record<string, number> {
    const rows = (botId === ALL_BOTS_ID
      ? this.db.prepare(`SELECT COALESCE(closed_as, state) AS outcome, COUNT(*) AS n FROM feed_items
          WHERE state IN ('done','dismissed','expired','wont_do') AND closed_at >= ? AND COALESCE(closed_as, '') != 'moved' GROUP BY 1`).all(since)
      : this.db.prepare(`SELECT COALESCE(closed_as, state) AS outcome, COUNT(*) AS n FROM feed_items
          WHERE bot_id = ? AND state IN ('done','dismissed','expired','wont_do') AND closed_at >= ? AND COALESCE(closed_as, '') != 'moved' GROUP BY 1`).all(botId, since)) as { outcome: string; n: number }[];
    // A script's "already_archived" (done before the user got to it) counts as archived.
    const counts: Record<string, number> = {};
    for (const row of rows) {
      const outcome = row.outcome.replace(/^already_(?=[a-z])/, "");
      counts[outcome] = (counts[outcome] ?? 0) + row.n;
    }
    return counts;
  }

  // Filters ----------------------------------------------------------------

  /**
   * Replaces what a publisher declared for one scope ('' for the whole
   * publisher, a Signals source's id for its part); `scopePrefix` binds
   * that scope's filters to its keys.
   */
  setFilters(publisher: Omit<PublisherRef, "title">, scope: string, filters: FeedFilterSpec[], scopePrefix: string | null = null): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM feed_filters WHERE publisher_type = ? AND publisher_id = ? AND scope = ?").run(publisher.type, publisher.id, scope);
      const insert = this.db.prepare("INSERT INTO feed_filters (publisher_type, publisher_id, scope, filter_id, spec, scope_prefix, position, declared_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      filters.forEach((filter, index) => insert.run(publisher.type, publisher.id, scope, filter.id, JSON.stringify(filter), scopePrefix, index, this.now()));
    })();
  }

  /** Every declared filter, in the order they were declared (a publisher that declares again goes last). */
  filters(): FilterDeclaration[] {
    return (this.db.prepare("SELECT publisher_type, publisher_id, spec, scope_prefix FROM feed_filters ORDER BY rowid").all() as { publisher_type: PublisherRef["type"]; publisher_id: string; spec: string; scope_prefix: string | null }[])
      .map((row) => ({ publisher: { type: row.publisher_type, id: row.publisher_id }, spec: JSON.parse(row.spec) as FeedFilterSpec, scopePrefix: row.scope_prefix }));
  }

  /** The scopes a publisher declared filters for ('' and, for Signals, its sources). */
  filterScopes(publisher: Omit<PublisherRef, "title">): string[] {
    return (this.db.prepare("SELECT DISTINCT scope FROM feed_filters WHERE publisher_type = ? AND publisher_id = ?").all(publisher.type, publisher.id) as { scope: string }[]).map((row) => row.scope);
  }

  // Handled for you ----------------------------------------------------------

  /** Adds or updates (same entry id) what a publisher handled; answers the rows. Rows older than a week go. */
  addHandled(botId: string, publisher: PublisherRef, entries: FeedHandledSpec[], options: { callback?: string | null; threadId?: string | null } = {}): HandledRow[] {
    return this.db.transaction(() => {
      const now = this.now();
      const ids: string[] = [];
      for (const entry of entries) {
        const existing = this.db.prepare("SELECT id FROM feed_handled WHERE bot_id = ? AND publisher_type = ? AND publisher_id = ? AND entry_id = ?")
          .get(botId, publisher.type, publisher.id, entry.id) as { id: string } | undefined;
        const id = existing?.id ?? `fh_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
        this.db.prepare(`INSERT INTO feed_handled (id, bot_id, publisher_type, publisher_id, publisher_title, entry_id, text, who, at, undo, link, callback, thread_id)
            VALUES (@id, @bot, @type, @publisher, @title, @entry, @text, @who, @at, @undo, @link, @callback, @thread)
          ON CONFLICT (id) DO UPDATE SET publisher_title = excluded.publisher_title, text = excluded.text, who = excluded.who, at = excluded.at, undo = excluded.undo, link = excluded.link,
            callback = COALESCE(excluded.callback, callback), thread_id = COALESCE(excluded.thread_id, thread_id)`)
          .run({
            id, bot: botId, type: publisher.type, publisher: publisher.id, title: publisher.title, entry: entry.id, text: entry.text, who: entry.who ?? null,
            at: entry.at ?? now, undo: entry.undo ? 1 : 0, link: entry.link ? JSON.stringify(entry.link) : null, callback: options.callback ?? null, thread: options.threadId ?? null,
          });
        ids.push(id);
      }
      this.db.prepare("DELETE FROM feed_handled WHERE at < ?").run(now - HANDLED_KEEP_MS);
      return ids.map((id) => this.handled(id)!.row);
    })();
  }

  /** One handled row, with what telling its publisher needs. */
  handled(id: string): { row: HandledRow; botId: string; entryId: string; callback: string | null; threadId: string | null } | null {
    const row = this.db.prepare("SELECT * FROM feed_handled WHERE id = ?").get(id) as HandledDbRow | undefined;
    return row ? { row: handledRow(row), botId: row.bot_id, entryId: row.entry_id, callback: row.callback, threadId: row.thread_id } : null;
  }

  /** A Bot's handled rows since `since` that the user hasn't cleared, newest first. */
  handledSince(botId: string, since: number): HandledRow[] {
    if (botId === ALL_BOTS_ID) {
      return (this.db.prepare("SELECT * FROM feed_handled WHERE at >= ? AND cleared_at IS NULL ORDER BY at DESC").all(since) as HandledDbRow[]).map(handledRow);
    }
    return (this.db.prepare("SELECT * FROM feed_handled WHERE bot_id = ? AND at >= ? AND cleared_at IS NULL ORDER BY at DESC").all(botId, since) as HandledDbRow[]).map(handledRow);
  }

  /** An older digest item's entries the user undid. */
  digestUndone(id: string): string[] {
    const row = this.db.prepare("SELECT digest_undone FROM feed_items WHERE id = ?").get(id) as { digest_undone: string | null } | undefined;
    return row?.digest_undone ? JSON.parse(row.digest_undone) as string[] : [];
  }

  /** An older digest item's entries the user cleared from Handled for you. */
  digestCleared(id: string): string[] {
    const row = this.db.prepare("SELECT digest_cleared FROM feed_items WHERE id = ?").get(id) as { digest_cleared: string | null } | undefined;
    return row?.digest_cleared ? JSON.parse(row.digest_cleared) as string[] : [];
  }

  /** Adds entries to a digest item's cleared ones (`clear`) or takes them back out. */
  markDigestCleared(id: string, entries: readonly string[], clear: boolean): void {
    this.db.transaction(() => {
      const cleared = new Set(this.digestCleared(id));
      for (const entry of entries) if (clear) cleared.add(entry); else cleared.delete(entry);
      this.db.prepare("UPDATE feed_items SET digest_cleared = ? WHERE id = ?").run(cleared.size ? JSON.stringify([...cleared]) : null, id);
    })();
  }

  /** Marks one digest entry undone; false when it was already. */
  markDigestUndone(id: string, entry: string): boolean {
    return this.db.transaction(() => {
      const undone = this.digestUndone(id);
      if (undone.includes(entry)) return false;
      this.db.prepare("UPDATE feed_items SET digest_undone = ? WHERE id = ?").run(JSON.stringify([...undone, entry]), id);
      return true;
    })();
  }

  /** Marks a row undone (after its publisher heard it); false when it was already. */
  markUndone(id: string): boolean {
    return this.db.prepare("UPDATE feed_handled SET undone_at = ? WHERE id = ? AND undone_at IS NULL AND undo = 1").run(this.now(), id).changes > 0;
  }

  /** Clears a Bot's handled rows since `since` (⇧E), `limit` at most, newest first; answers their ids. */
  clearHandled(botId: string, since: number, limit: number): string[] {
    return this.db.transaction(() => {
      const ids = (botId === ALL_BOTS_ID
        ? this.db.prepare("SELECT id FROM feed_handled WHERE at >= ? AND cleared_at IS NULL ORDER BY at DESC LIMIT ?").all(since, limit)
        : this.db.prepare("SELECT id FROM feed_handled WHERE bot_id = ? AND at >= ? AND cleared_at IS NULL ORDER BY at DESC LIMIT ?").all(botId, since, limit)
      ) as { id: string }[];
      const idList = ids.map((row) => row.id);
      const clear = this.db.prepare("UPDATE feed_handled SET cleared_at = ? WHERE id = ?");
      for (const id of idList) clear.run(this.now(), id);
      return idList;
    })();
  }

  /** Brings a Bot's cleared handled rows back (⇧E's Undo); answers how many. */
  restoreHandled(botId: string, ids: readonly string[]): number {
    if (botId === ALL_BOTS_ID) {
      const restore = this.db.prepare("UPDATE feed_handled SET cleared_at = NULL WHERE id = ? AND cleared_at IS NOT NULL");
      return this.db.transaction(() => ids.reduce((count, id) => count + restore.run(id).changes, 0))();
    }
    const restore = this.db.prepare("UPDATE feed_handled SET cleared_at = NULL WHERE id = ? AND bot_id = ? AND cleared_at IS NOT NULL");
    return this.db.transaction(() => ids.reduce((count, id) => count + restore.run(id, botId).changes, 0))();
  }

  // Ask about this -----------------------------------------------------------

  /** The thread the user chose for Ask in a scope ("publisher:<type>:<id>", "filter:<type>:<id>:<scope prefix>:<filter id>"); null clears it. */
  setAskDefault(botId: string, scope: string, threadId: string | null): void {
    if (threadId) {
      this.db.prepare("INSERT INTO feed_ask_defaults (bot_id, scope, thread_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (bot_id, scope) DO UPDATE SET thread_id = excluded.thread_id, updated_at = excluded.updated_at")
        .run(botId, scope, threadId, this.now());
    } else {
      this.db.prepare("DELETE FROM feed_ask_defaults WHERE bot_id = ? AND scope = ?").run(botId, scope);
    }
  }

  askDefault(botId: string, scope: string): string | null {
    return (this.db.prepare("SELECT thread_id FROM feed_ask_defaults WHERE bot_id = ? AND scope = ?").get(botId, scope) as { thread_id: string } | undefined)?.thread_id ?? null;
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
