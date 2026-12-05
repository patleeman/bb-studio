// Designs in the plugin's SQLite database. A design holds rounds; a round
// holds a few options; each option is one self-contained HTML screen.
import type { Actor } from "../../kit/server/index";
import { newId } from "../../kit/ids";
import type Database from "better-sqlite3";
import { parseScreenId, parseSteps, parseViewport, screenUrl, type CommentView, type DesignView, type ReplyView, type RoundView, type ScreenView, type Viewport } from "../shared";
import { tagOf, type PinAnchor } from "../pins";
import { parseMarks, type Mark } from "../sketch";

/**
 * Historical schema for standalone store tests; Studio freezes its own copy.
 * Append schema changes only at the END of MIGRATIONS in src/migrations.ts.
 */
export const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS designs (
       id TEXT PRIMARY KEY,
       name TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       project_id TEXT,
       updated_by TEXT,
       archived_at INTEGER,
       template INTEGER NOT NULL DEFAULT 0
     );
   CREATE TABLE IF NOT EXISTS design_rounds (
       design_id TEXT NOT NULL REFERENCES designs(id) ON DELETE CASCADE,
       round INTEGER NOT NULL,
       title TEXT NOT NULL DEFAULT '',
       intro TEXT NOT NULL DEFAULT '',
       PRIMARY KEY (design_id, round)
     );
   CREATE TABLE IF NOT EXISTS design_screens (
       design_id TEXT NOT NULL REFERENCES designs(id) ON DELETE CASCADE,
       id TEXT NOT NULL,
       round INTEGER NOT NULL,
       title TEXT NOT NULL DEFAULT '',
       caption TEXT NOT NULL DEFAULT '',
       viewport TEXT NOT NULL DEFAULT 'desktop',
       html TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       PRIMARY KEY (design_id, id)
     );`,
  `ALTER TABLE designs ADD COLUMN thread_id TEXT;`,
  `CREATE TABLE IF NOT EXISTS design_comments (
       id TEXT PRIMARY KEY,
       design_id TEXT NOT NULL REFERENCES designs(id) ON DELETE CASCADE,
       screen_id TEXT NOT NULL,
       selector TEXT NOT NULL,
       element_html TEXT NOT NULL DEFAULT '',
       element_text TEXT NOT NULL DEFAULT '',
       body TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       sent_at INTEGER,
       resolved_at INTEGER
     );
   CREATE INDEX IF NOT EXISTS design_comments_design ON design_comments(design_id, created_at);`,
  `ALTER TABLE design_comments ADD COLUMN step TEXT NOT NULL DEFAULT '';`,
  `CREATE TABLE IF NOT EXISTS design_styles (
       id TEXT PRIMARY KEY,
       name TEXT NOT NULL,
       notes TEXT NOT NULL DEFAULT '',
       css TEXT NOT NULL,
       source_design_id TEXT,
       source_screen_id TEXT,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     );`,
  // Design comments: right-click pins (a stable per-design pin number, the click point on the page as percent
  // of the frame, the point inside the element (0-1), the element's role and accessible name, each design's
  // next pin number, never reused; older comments get pins in creation order and keep no point); replies;
  // the marks drawn with a comment; and every state each screen has had, numbered from 1 per screen.
  `ALTER TABLE design_comments ADD COLUMN pin INTEGER;
   ALTER TABLE design_comments ADD COLUMN x REAL;
   ALTER TABLE design_comments ADD COLUMN y REAL;
   ALTER TABLE design_comments ADD COLUMN element_x REAL;
   ALTER TABLE design_comments ADD COLUMN element_y REAL;
   ALTER TABLE design_comments ADD COLUMN element_role TEXT NOT NULL DEFAULT '';
   ALTER TABLE design_comments ADD COLUMN element_name TEXT NOT NULL DEFAULT '';
   UPDATE design_comments SET pin = (
       SELECT COUNT(*) FROM design_comments AS earlier
       WHERE earlier.design_id = design_comments.design_id
         AND (earlier.created_at < design_comments.created_at OR (earlier.created_at = design_comments.created_at AND earlier.id <= design_comments.id))
     );
   CREATE TABLE IF NOT EXISTS design_pin_counters (
       design_id TEXT PRIMARY KEY REFERENCES designs(id) ON DELETE CASCADE,
       next_pin INTEGER NOT NULL
     );
   INSERT INTO design_pin_counters (design_id, next_pin)
     SELECT design_id, MAX(pin) + 1 FROM design_comments GROUP BY design_id;
   CREATE TABLE IF NOT EXISTS design_comment_replies (
       id TEXT PRIMARY KEY,
       comment_id TEXT NOT NULL REFERENCES design_comments(id) ON DELETE CASCADE,
       author TEXT NOT NULL,
       body TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       sent_at INTEGER
     );
   CREATE INDEX IF NOT EXISTS design_comment_replies_comment ON design_comment_replies(comment_id, created_at);
   ALTER TABLE design_comments ADD COLUMN marks TEXT NOT NULL DEFAULT '';
   CREATE TABLE IF NOT EXISTS design_screen_versions (
       design_id TEXT NOT NULL REFERENCES designs(id) ON DELETE CASCADE,
       screen_id TEXT NOT NULL,
       version INTEGER NOT NULL,
       title TEXT NOT NULL DEFAULT '',
       caption TEXT NOT NULL DEFAULT '',
       viewport TEXT NOT NULL DEFAULT 'desktop',
       html TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       created_by TEXT NOT NULL DEFAULT '',
       note TEXT NOT NULL DEFAULT '',
       PRIMARY KEY (design_id, screen_id, version)
     );
   INSERT INTO design_screen_versions (design_id, screen_id, version, title, caption, viewport, html, created_at, created_by, note)
     SELECT design_id, id, 1, title, caption, viewport, html, updated_at, '', '' FROM design_screens;`,
];

/** The id of the style Studio generates from its theme code (src/design/server/studio-style.ts); no user save replaces it. */
export const GENERATED_STYLE_ID = "dst_studio_theme";

/** The versions each screen keeps, newest first; older ones are dropped as new ones come. */
export const MAX_VERSIONS = 30;

/** Historical statements; Studio's applied sequence is frozen in src/migrations.ts. */
export const DESIGN_MIGRATIONS: readonly string[] = MIGRATIONS;

/** A look the user picked, saved so later designs and decks can start from it. */
export type StyleRow = {
  id: string;
  name: string;
  /** Fonts, colors, layout rhythm and rules, in words. */
  notes: string;
  /** The CSS that carries it: font links as @import, custom properties, base rules. */
  css: string;
  source_design_id: string | null;
  source_screen_id: string | null;
  created_at: number;
  updated_at: number;
};

export type DesignRow = {
  id: string;
  name: string;
  created_at: number;
  updated_at: number;
  project_id: string | null;
  /** "user" (canvas, app, Studio) or "agent" (agent, CLI); see writerKind. */
  updated_by: string | null;
  archived_at: number | null;
  template: number;
  /** The design's conversation: the thread its chat pane shows. */
  thread_id: string | null;
};

export type ScreenRow = {
  design_id: string;
  id: string;
  round: number;
  title: string;
  caption: string;
  viewport: string;
  html: string;
  created_at: number;
  updated_at: number;
};

export type CommentRow = {
  id: string;
  design_id: string;
  screen_id: string;
  /** The prototype step it was pinned on; "" when the screen has none. */
  step: string;
  /** Finds the element in the screen; ids where they exist, else a path of tags. */
  selector: string;
  /** The element's markup when it was picked, trimmed: what the agent edits. */
  element_html: string;
  element_text: string;
  body: string;
  created_at: number;
  /** When it went to the design's conversation. */
  sent_at: number | null;
  resolved_at: number | null;
  /** The pin's number on its design: assigned once, in order, never reused (design_pin_counters). */
  pin: number | null;
  /** Where it was dropped, as a percent of the frame; null on comments from before pins kept a point. */
  x: number | null;
  y: number | null;
  /** The point inside the element's box, 0–1. */
  element_x: number | null;
  element_y: number | null;
  /** The element's ARIA role (explicit or implied by its tag), "" for a plain box. */
  element_role: string;
  /** Its accessible name: aria-label, alt, title, placeholder or its text. */
  element_name: string;
  /** The marks drawn with it, as JSON (src/design/sketch.ts); "" for none. */
  marks: string;
};

/** A reply in a comment's thread. */
export type ReplyRow = {
  id: string;
  comment_id: string;
  /** "user" or "agent". */
  author: string;
  body: string;
  created_at: number;
  /** When it went to the design's conversation (the user's replies only). */
  sent_at: number | null;
};

/** One state of a screen. The newest version is the screen as it is now. */
export type VersionRow = {
  design_id: string;
  screen_id: string;
  version: number;
  title: string;
  caption: string;
  viewport: string;
  html: string;
  created_at: number;
  /** "user" or "agent", as writerKind; "" for screens that existed before versions. */
  created_by: string;
  /** What made it, when it wasn't a plain write: "Restored version 2". */
  note: string;
};

/** What the canvas sends for a new comment. */
export type NewComment = {
  screenId: string;
  step?: string;
  selector: string;
  elementHtml: string;
  elementText: string;
  body: string;
  anchor?: PinAnchor | null;
  elementRole?: string;
  elementName?: string;
  /** Marks drawn with it; a sketch may have no note. */
  marks?: Mark[];
};

type RoundRow = { design_id: string; round: number; title: string; intro: string };

/** Who wrote a change. The CLI counts as an agent: agents are its main users. */
export type Writer = Extract<Actor["kind"], "editor" | "agent" | "cli" | "app">;

export function writerKind(by: Writer): "user" | "agent" {
  return by === "agent" || by === "cli" ? "agent" : "user";
}

/** The name to show for a design; Studio creates them untitled. */
export function displayName(row: Pick<DesignRow, "name">): string {
  return row.name.trim() || "Untitled design";
}

function toScreenView(row: ScreenRow, version: number): ScreenView {
  return {
    id: row.id,
    round: row.round,
    option: row.id.slice(-1),
    title: row.title,
    caption: row.caption,
    viewport: parseViewport(row.viewport) ?? "desktop",
    updatedAt: row.updated_at,
    steps: parseSteps(row.html),
    url: screenUrl(row.design_id, row.id, row.updated_at),
    version,
  };
}

function toReplyView(reply: ReplyRow): ReplyView {
  return { id: reply.id, author: reply.author === "agent" ? "agent" : "user", body: reply.body, createdAt: reply.created_at };
}

function toCommentView(comment: CommentRow, replies: ReplyRow[] = []): CommentView {
  return {
    id: comment.id,
    screenId: comment.screen_id,
    step: comment.step,
    selector: comment.selector,
    elementText: comment.element_text,
    body: comment.body,
    createdAt: comment.created_at,
    sent: comment.sent_at !== null,
    pin: comment.pin ?? 0,
    x: comment.x,
    y: comment.y,
    elementX: comment.element_x,
    elementY: comment.element_y,
    elementRole: comment.element_role,
    elementName: comment.element_name,
    elementTag: tagOf(comment.element_html),
    marks: parseMarks(comment.marks),
    replies: replies.map(toReplyView),
  };
}

export class DesignStore {
  constructor(
    private readonly db: Database.Database,
    private readonly now: () => number = Date.now,
  ) {
    db.pragma("foreign_keys = ON");
  }

  get(id: string): DesignRow | null {
    return (this.db.prepare("SELECT * FROM designs WHERE id = ?").get(id) as DesignRow | undefined) ?? null;
  }

  list(options: { includeArchived?: boolean; limit?: number } = {}): DesignRow[] {
    return this.db
      .prepare(`SELECT * FROM designs ${options.includeArchived ? "" : "WHERE archived_at IS NULL"} ORDER BY updated_at DESC LIMIT ?`)
      .all(options.limit ?? -1) as DesignRow[];
  }

  create(input: { name: string; projectId?: string | null; by: Writer }): DesignRow {
    const id = newId("dsn");
    const at = this.now();
    this.db
      .prepare("INSERT INTO designs (id, name, created_at, updated_at, project_id, updated_by) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, input.name, at, at, input.projectId ?? null, writerKind(input.by));
    return this.get(id)!;
  }

  rename(id: string, name: string, by: Writer): number {
    return this.touch(id, by, name);
  }

  setProject(id: string, projectId: string | null): void {
    this.db.prepare("UPDATE designs SET project_id = ? WHERE id = ?").run(projectId, id);
  }

  setArchived(id: string, archived: boolean): void {
    this.db.prepare("UPDATE designs SET archived_at = ? WHERE id = ?").run(archived ? this.now() : null, id);
  }

  setThread(id: string, threadId: string | null): void {
    this.db.prepare("UPDATE designs SET thread_id = ? WHERE id = ?").run(threadId, id);
  }

  setTemplate(id: string, template: boolean): void {
    this.db.prepare("UPDATE designs SET template = ? WHERE id = ?").run(template ? 1 : 0, id);
  }

  delete(id: string): boolean {
    return this.db.prepare("DELETE FROM designs WHERE id = ?").run(id).changes > 0;
  }

  /** A new design with the source's rounds and screens. */
  copy(sourceId: string, input: { name: string; projectId: string | null; by: Writer }): DesignRow {
    return this.db.transaction(() => {
      const row = this.create(input);
      this.db.prepare(`INSERT INTO design_rounds (design_id, round, title, intro)
        SELECT ?, round, title, intro FROM design_rounds WHERE design_id = ?`).run(row.id, sourceId);
      this.db.prepare(`INSERT INTO design_screens (design_id, id, round, title, caption, viewport, html, created_at, updated_at)
        SELECT ?, id, round, title, caption, viewport, html, ?, ? FROM design_screens WHERE design_id = ?`).run(row.id, row.created_at, row.created_at, sourceId);
      // A copy starts its own history: each screen as version 1.
      this.db.prepare(`INSERT INTO design_screen_versions (design_id, screen_id, version, title, caption, viewport, html, created_at, created_by, note)
        SELECT design_id, id, 1, title, caption, viewport, html, created_at, ?, '' FROM design_screens WHERE design_id = ?`).run(writerKind(input.by), row.id);
      return row;
    })();
  }

  screens(designId: string): ScreenRow[] {
    return this.db.prepare("SELECT * FROM design_screens WHERE design_id = ? ORDER BY round DESC, id ASC").all(designId) as ScreenRow[];
  }

  screen(designId: string, screenId: string): ScreenRow | null {
    return (this.db.prepare("SELECT * FROM design_screens WHERE design_id = ? AND id = ?").get(designId, screenId) as ScreenRow | undefined) ?? null;
  }

  /**
   * Creates or replaces a screen, keeping what it was as a version. Returns
   * the design's new revision.
   */
  writeScreen(designId: string, input: { id: string; html: string; title?: string; caption?: string; viewport?: Viewport; note?: string }, by: Writer): number {
    const parsed = parseScreenId(input.id);
    if (!parsed) throw new Error(`Screen ids look like "1a": a round number and an option letter. Got "${input.id}".`);
    return this.db.transaction(() => {
      const at = this.touch(designId, by);
      const existing = this.screen(designId, input.id);
      this.db
        .prepare(`INSERT INTO design_screens (design_id, id, round, title, caption, viewport, html, created_at, updated_at)
          VALUES (@designId, @id, @round, @title, @caption, @viewport, @html, @at, @at)
          ON CONFLICT(design_id, id) DO UPDATE SET title = excluded.title, caption = excluded.caption,
            viewport = excluded.viewport, html = excluded.html, updated_at = excluded.updated_at`)
        .run({
          designId,
          id: input.id,
          round: parsed.round,
          title: input.title ?? existing?.title ?? "",
          caption: input.caption ?? existing?.caption ?? "",
          viewport: input.viewport ?? existing?.viewport ?? "desktop",
          html: input.html,
          at,
        });
      this.addVersion(designId, input.id, by, input.note ?? "");
      return at;
    })();
  }

  /**
   * The screen as it is now becomes its newest version; past the newest
   * MAX_VERSIONS, the oldest go. Numbers keep counting up from the newest.
   * Runs inside the caller's write transaction.
   */
  private addVersion(designId: string, screenId: string, by: Writer, note: string): number {
    const { next } = this.db.prepare("SELECT COALESCE(MAX(version), 0) + 1 AS next FROM design_screen_versions WHERE design_id = ? AND screen_id = ?").get(designId, screenId) as { next: number };
    this.db.prepare(`INSERT INTO design_screen_versions (design_id, screen_id, version, title, caption, viewport, html, created_at, created_by, note)
      SELECT design_id, id, ?, title, caption, viewport, html, updated_at, ?, ? FROM design_screens WHERE design_id = ? AND id = ?`).run(next, writerKind(by), note, designId, screenId);
    this.db.prepare("DELETE FROM design_screen_versions WHERE design_id = ? AND screen_id = ? AND version <= ?").run(designId, screenId, next - MAX_VERSIONS);
    return next;
  }

  /** A screen's versions, newest first, without their HTML. */
  versions(designId: string, screenId: string): Omit<VersionRow, "html">[] {
    return this.db.prepare(`SELECT design_id, screen_id, version, title, caption, viewport, created_at, created_by, note FROM design_screen_versions
      WHERE design_id = ? AND screen_id = ? ORDER BY version DESC`).all(designId, screenId) as Omit<VersionRow, "html">[];
  }

  version(designId: string, screenId: string, version: number): VersionRow | null {
    return (this.db.prepare("SELECT * FROM design_screen_versions WHERE design_id = ? AND screen_id = ? AND version = ?").get(designId, screenId, version) as VersionRow | undefined) ?? null;
  }

  /** A screen's newest version number; 0 when it has none. */
  screenVersion(designId: string, screenId: string): number {
    return (this.db.prepare("SELECT COALESCE(MAX(version), 0) AS version FROM design_screen_versions WHERE design_id = ? AND screen_id = ?").get(designId, screenId) as { version: number }).version;
  }

  /** Every screen's newest version number. */
  private latestVersions(designId: string): Map<string, number> {
    const rows = this.db.prepare("SELECT screen_id, MAX(version) AS version FROM design_screen_versions WHERE design_id = ? GROUP BY screen_id").all(designId) as Array<{ screen_id: string; version: number }>;
    return new Map(rows.map((row) => [row.screen_id, row.version]));
  }

  /**
   * Puts an older version back as the screen's newest one; the versions in
   * between stay. Returns the design's new revision and the new version, or
   * null when there's no such version.
   */
  restoreVersion(designId: string, screenId: string, version: number, by: Writer): { updatedAt: number; version: number } | null {
    const old = this.version(designId, screenId, version);
    if (!old) return null;
    return this.db.transaction(() => {
      const updatedAt = this.writeScreen(designId, { id: screenId, html: old.html, title: old.title, caption: old.caption, viewport: parseViewport(old.viewport) ?? "desktop", note: `Restored version ${version}` }, by);
      return { updatedAt, version: this.screenVersion(designId, screenId) };
    })();
  }

  deleteScreen(designId: string, screenId: string, by: Writer): boolean {
    return this.db.transaction(() => {
      const removed = this.db.prepare("DELETE FROM design_screens WHERE design_id = ? AND id = ?").run(designId, screenId).changes > 0;
      this.db.prepare("DELETE FROM design_screen_versions WHERE design_id = ? AND screen_id = ?").run(designId, screenId);
      if (removed) this.touch(designId, by);
      return removed;
    })();
  }

  setRound(designId: string, round: number, input: { title?: string; intro?: string }, by: Writer): number {
    return this.db.transaction(() => {
      const at = this.touch(designId, by);
      this.db
        .prepare(`INSERT INTO design_rounds (design_id, round, title, intro) VALUES (?, ?, ?, ?)
          ON CONFLICT(design_id, round) DO UPDATE SET title = COALESCE(?, title), intro = COALESCE(?, intro)`)
        .run(designId, round, input.title ?? "", input.intro ?? "", input.title ?? null, input.intro ?? null);
      return at;
    })();
  }

  comments(designId: string, options: { includeResolved?: boolean } = {}): CommentRow[] {
    return this.db
      .prepare(`SELECT * FROM design_comments WHERE design_id = ? ${options.includeResolved ? "" : "AND resolved_at IS NULL"} ORDER BY created_at ASC`)
      .all(designId) as CommentRow[];
  }

  comment(id: string): CommentRow | null {
    return (this.db.prepare("SELECT * FROM design_comments WHERE id = ?").get(id) as CommentRow | undefined) ?? null;
  }

  addComment(designId: string, input: NewComment): CommentRow {
    const id = newId("dcm");
    this.db.transaction(() => {
      // The design's counter only grows, so a deleted pin's number is never reused.
      const { next } = this.db.prepare(`INSERT INTO design_pin_counters (design_id, next_pin) VALUES (?, 2)
        ON CONFLICT(design_id) DO UPDATE SET next_pin = next_pin + 1 RETURNING next_pin - 1 AS next`).get(designId) as { next: number };
      const anchor = input.anchor ?? null;
      this.db
        .prepare(`INSERT INTO design_comments (id, design_id, screen_id, step, selector, element_html, element_text, body, created_at, pin, x, y, element_x, element_y, element_role, element_name, marks)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, designId, input.screenId, input.step ?? "", input.selector, input.elementHtml, input.elementText, input.body, this.now(), next,
          anchor?.x ?? null, anchor?.y ?? null, anchor?.elementX ?? null, anchor?.elementY ?? null, input.elementRole ?? "", input.elementName ?? "",
          input.marks?.length ? JSON.stringify(input.marks) : "");
    })();
    return this.comment(id)!;
  }

  /** The number the design's next pin gets. */
  nextPin(designId: string): number {
    return (this.db.prepare("SELECT next_pin FROM design_pin_counters WHERE design_id = ?").get(designId) as { next_pin: number } | undefined)?.next_pin ?? 1;
  }

  markSent(id: string): void {
    this.db.prepare("UPDATE design_comments SET sent_at = ? WHERE id = ?").run(this.now(), id);
  }

  setResolved(id: string, resolved: boolean): void {
    this.db.prepare("UPDATE design_comments SET resolved_at = ? WHERE id = ?").run(resolved ? this.now() : null, id);
  }

  deleteComment(id: string): boolean {
    return this.db.prepare("DELETE FROM design_comments WHERE id = ?").run(id).changes > 0;
  }

  /** A comment's replies, oldest first. */
  replies(commentId: string): ReplyRow[] {
    return this.db.prepare("SELECT * FROM design_comment_replies WHERE comment_id = ? ORDER BY created_at ASC, rowid ASC").all(commentId) as ReplyRow[];
  }

  reply(id: string): ReplyRow | null {
    return (this.db.prepare("SELECT * FROM design_comment_replies WHERE id = ?").get(id) as ReplyRow | undefined) ?? null;
  }

  addReply(commentId: string, author: "user" | "agent", body: string): ReplyRow {
    const id = newId("dcr");
    this.db.prepare("INSERT INTO design_comment_replies (id, comment_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)").run(id, commentId, author, body, this.now());
    return this.reply(id)!;
  }

  markReplySent(id: string): void {
    this.db.prepare("UPDATE design_comment_replies SET sent_at = ? WHERE id = ?").run(this.now(), id);
  }

  /** Every reply on a design's comments, by comment. */
  private repliesByComment(designId: string): Map<string, ReplyRow[]> {
    const rows = this.db.prepare(`SELECT replies.* FROM design_comment_replies AS replies JOIN design_comments AS comments ON comments.id = replies.comment_id
      WHERE comments.design_id = ? ORDER BY replies.created_at ASC, replies.rowid ASC`).all(designId) as ReplyRow[];
    const map = new Map<string, ReplyRow[]>();
    for (const row of rows) map.set(row.comment_id, [...(map.get(row.comment_id) ?? []), row]);
    return map;
  }

  styles(): StyleRow[] {
    return this.db.prepare("SELECT * FROM design_styles ORDER BY updated_at DESC").all() as StyleRow[];
  }

  style(id: string): StyleRow | null {
    return (this.db.prepare("SELECT * FROM design_styles WHERE id = ?").get(id) as StyleRow | undefined) ?? null;
  }

  /**
   * Saves a style; a name already in use is replaced, so saving again updates
   * it. The style generated from Studio's theme is never replaced this way.
   */
  saveStyle(input: { name: string; notes: string; css: string; designId?: string | null; screenId?: string | null }): StyleRow {
    const existing = this.db.prepare("SELECT id FROM design_styles WHERE lower(name) = lower(?) AND id <> ?").get(input.name, GENERATED_STYLE_ID) as { id: string } | undefined;
    return this.putStyle(existing?.id ?? newId("dst"), input);
  }

  /** Writes the style with this id, whatever its name. */
  putStyle(id: string, input: { name: string; notes: string; css: string; designId?: string | null; screenId?: string | null }): StyleRow {
    const at = this.now();
    this.db
      .prepare(`INSERT INTO design_styles (id, name, notes, css, source_design_id, source_screen_id, created_at, updated_at)
        VALUES (@id, @name, @notes, @css, @designId, @screenId, @at, @at)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name, notes = excluded.notes, css = excluded.css,
          source_design_id = excluded.source_design_id, source_screen_id = excluded.source_screen_id, updated_at = excluded.updated_at`)
      .run({ id, name: input.name, notes: input.notes, css: input.css, designId: input.designId ?? null, screenId: input.screenId ?? null, at });
    return this.style(id)!;
  }

  deleteStyle(id: string): boolean {
    return this.db.prepare("DELETE FROM design_styles WHERE id = ?").run(id).changes > 0;
  }

  /** The design as the canvas shows it: rounds newest first, options in letter order. */
  view(id: string): DesignView | null {
    const row = this.get(id);
    if (!row) return null;
    const rounds = new Map<number, RoundView>();
    for (const meta of this.db.prepare("SELECT * FROM design_rounds WHERE design_id = ?").all(id) as RoundRow[])
      rounds.set(meta.round, { round: meta.round, title: meta.title, intro: meta.intro, screens: [] });
    const versions = this.latestVersions(id);
    const replies = this.repliesByComment(id);
    for (const screen of this.screens(id)) {
      const round = rounds.get(screen.round) ?? { round: screen.round, title: "", intro: "", screens: [] };
      round.screens.push(toScreenView(screen, versions.get(screen.id) ?? 1));
      rounds.set(screen.round, round);
    }
    return {
      id: row.id,
      name: row.name,
      projectId: row.project_id,
      threadId: row.thread_id,
      updatedAt: row.updated_at,
      nextPin: this.nextPin(id),
      rounds: [...rounds.values()].sort((a, b) => b.round - a.round),
      comments: this.comments(id).map((comment) => toCommentView(comment, replies.get(comment.id))),
      resolvedComments: this.comments(id, { includeResolved: true }).filter((comment) => comment.resolved_at !== null).map((comment) => ({
        ...toCommentView(comment, replies.get(comment.id)),
        resolvedAt: comment.resolved_at!,
      })),
      review: null,
    };
  }

  /** Bumps the design's revision without other changes, e.g. when its comments change. */
  bump(id: string, by: Writer): number {
    return this.touch(id, by);
  }

  /**
   * Bumps the design's revision. Open canvases ignore revisions they've
   * already seen, so two writes in the same millisecond still differ.
   */
  private touch(id: string, by: Writer, name?: string): number {
    const current = this.get(id);
    if (!current) throw new Error(`Design ${id} not found`);
    const at = Math.max(this.now(), current.updated_at + 1);
    this.db.prepare("UPDATE designs SET name = COALESCE(?, name), updated_at = ?, updated_by = ? WHERE id = ?").run(name ?? null, at, writerKind(by), id);
    return at;
  }
}
