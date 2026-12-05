// Designs in a BB Studio backup (`bb studio backup` / `bb studio restore`).
//
// Section layout (version 1):
//   items/<fileSafeId(designId)>.json            the design row, its rounds, screen metadata, versions' metadata and comments (with replies and marks)
//   files/<fileSafeId(designId)>/screens/<id>.html  each screen's HTML, kept out of the JSON
//   files/<fileSafeId(designId)>/versions/<id>/<n>.html  each version's HTML (backups from before versions have none)
//
// Restore is keyed by the original ids: a design is created, replaced when the
// backup is newer, or left alone when the copy here is the same age or newer.
import { mapProject, restoreDecision } from "../../kit/backup";
import { fileSafeId, type BackupHandlers, type BackupReader, type BackupWriter } from "../../kit/server/index";
import type Database from "better-sqlite3";
import { z } from "zod";
import { SCREEN_ID, VIEWPORT_PATTERN, parseViewport } from "../shared";
import { MAX_PAGE_PERCENT, markSchema } from "../../kit/design-contract";
import type { CommentRow, DesignRow, DesignStore, ScreenRow } from "./store";
import { parseMarks } from "../sketch";

export const DESIGN_BACKUP_VERSION = 1;
/** Matches the cap on agent-written screens, with room for older, larger ones. */
const MAX_SCREEN_CHARS = 1_000_000;

export const BACKUP_NOTES = [
  "Each design's conversation (its BB thread) isn't saved: threads don't move between BBs. A restored design starts without one.",
  "Review status isn't saved: it only lives in memory while a reviewer runs.",
];

const time = z.number().int().min(0);
const text = (max: number) => z.string().max(max);

const itemSchema = z.object({
  id: z.string().min(1).max(200),
  name: text(500),
  projectId: z.string().min(1).max(200).nullable(),
  createdAt: time,
  updatedAt: time,
  updatedBy: z.enum(["user", "agent"]).nullable(),
  archivedAt: time.nullable(),
  template: z.boolean(),
  rounds: z.array(z.object({ round: z.number().int().min(1).max(999), title: text(2000), intro: text(20_000) })).max(1000),
  screens: z.array(z.object({
    id: z.string().regex(SCREEN_ID),
    title: text(2000),
    caption: text(20_000),
    viewport: z.string().regex(VIEWPORT_PATTERN),
    createdAt: time,
    updatedAt: time,
  })).max(26_000),
  comments: z.array(z.object({
    id: z.string().min(1).max(200),
    screenId: z.string().regex(SCREEN_ID),
    step: text(100),
    selector: text(4000),
    elementHtml: text(10_000),
    elementText: text(1000),
    body: text(10_000),
    createdAt: time,
    sentAt: time.nullable(),
    resolvedAt: time.nullable(),
    // Pins; absent from backups made before comments kept a point.
    pin: z.number().int().min(1).nullable().optional(),
    x: z.number().min(0).max(MAX_PAGE_PERCENT).nullable().optional(),
    y: z.number().min(0).max(MAX_PAGE_PERCENT).nullable().optional(),
    elementX: z.number().min(0).max(1).nullable().optional(),
    elementY: z.number().min(0).max(1).nullable().optional(),
    elementRole: text(100).optional(),
    elementName: text(1000).optional(),
    // Sketches and threads; absent from backups made before them.
    marks: z.array(markSchema).max(100).optional(),
    replies: z.array(z.object({ id: z.string().min(1).max(200), author: z.enum(["user", "agent"]), body: text(10_000), createdAt: time, sentAt: time.nullable() })).max(1000).optional(),
  })).max(10_000),
  // Every screen's versions, newest last; absent from backups made before versions.
  versions: z.array(z.object({
    screenId: z.string().regex(SCREEN_ID),
    version: z.number().int().min(1),
    title: text(2000),
    caption: text(20_000),
    viewport: z.string().regex(VIEWPORT_PATTERN),
    createdAt: time,
    by: z.enum(["user", "agent", ""]),
    note: text(1000),
  })).max(100_000).optional(),
});

export type DesignBackupItem = z.infer<typeof itemSchema>;

type RoundRow = { design_id: string; round: number; title: string; intro: string };

export type DesignBackupDeps = {
  db: Database.Database;
  store: DesignStore;
  /** Tells Studio and open canvases a design changed; called after a real restore. */
  changed?(id: string, updatedAt: number): void;
};

const screenFile = (designId: string, screenId: string) => `files/${fileSafeId(designId)}/screens/${screenId}.html`;
const versionFile = (designId: string, screenId: string, version: number) => `files/${fileSafeId(designId)}/versions/${screenId}/${version}.html`;
type VersionMeta = NonNullable<DesignBackupItem["versions"]>[number];

export function designBackupHandlers(deps: DesignBackupDeps): BackupHandlers {
  const { db, store } = deps;
  const rounds = (designId: string) => db.prepare("SELECT * FROM design_rounds WHERE design_id = ? ORDER BY round ASC").all(designId) as RoundRow[];

  return {
    version: DESIGN_BACKUP_VERSION,

    async backup(writer: BackupWriter) {
      const counts = { designs: 0, rounds: 0, screens: 0, versions: 0, comments: 0 };
      for (const row of store.list({ includeArchived: true })) {
        // One design's screens in memory at a time.
        const screens = store.screens(row.id);
        const comments = store.comments(row.id, { includeResolved: true });
        const roundRows = rounds(row.id);
        const versions = screens.flatMap((screen) => store.versions(row.id, screen.id).reverse());
        const item: DesignBackupItem = {
          id: row.id,
          name: row.name,
          projectId: row.project_id,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          updatedBy: row.updated_by === "user" || row.updated_by === "agent" ? row.updated_by : null,
          archivedAt: row.archived_at,
          template: Boolean(row.template),
          rounds: roundRows.map(({ round, title, intro }) => ({ round, title, intro })),
          screens: screens.map((screen) => ({
            id: screen.id,
            title: screen.title,
            caption: screen.caption,
            viewport: parseViewport(screen.viewport) ?? "desktop",
            createdAt: screen.created_at,
            updatedAt: screen.updated_at,
          })),
          comments: comments.map((comment) => ({
            id: comment.id,
            screenId: comment.screen_id,
            step: comment.step,
            selector: comment.selector,
            elementHtml: comment.element_html,
            elementText: comment.element_text,
            body: comment.body,
            createdAt: comment.created_at,
            sentAt: comment.sent_at,
            resolvedAt: comment.resolved_at,
            pin: comment.pin,
            x: comment.x,
            y: comment.y,
            elementX: comment.element_x,
            elementY: comment.element_y,
            elementRole: comment.element_role,
            elementName: comment.element_name,
            marks: parseMarks(comment.marks),
            replies: store.replies(comment.id).map((reply) => ({ id: reply.id, author: reply.author === "agent" ? "agent" as const : "user" as const, body: reply.body, createdAt: reply.created_at, sentAt: reply.sent_at })),
          })),
          versions: versions.map((version) => ({
            screenId: version.screen_id,
            version: version.version,
            title: version.title,
            caption: version.caption,
            viewport: parseViewport(version.viewport) ?? "desktop",
            createdAt: version.created_at,
            by: version.created_by === "user" ? "user" as const : version.created_by === "agent" ? "agent" as const : "" as const,
            note: version.note,
          })),
        };
        for (const screen of screens) await writer.bytesAt(screenFile(row.id, screen.id), Buffer.from(screen.html, "utf8"));
        // One version's HTML in memory at a time.
        for (const version of versions) await writer.bytesAt(versionFile(row.id, version.screen_id, version.version), Buffer.from(store.version(row.id, version.screen_id, version.version)?.html ?? "", "utf8"));
        await writer.json(`items/${fileSafeId(row.id)}.json`, item);
        counts.designs += 1;
        counts.rounds += roundRows.length;
        counts.screens += screens.length;
        counts.versions += versions.length;
        counts.comments += comments.length;
      }
      return { counts, notes: BACKUP_NOTES };
    },

    async restore(reader: BackupReader, { dryRun, projects, tally }) {
      for (const note of BACKUP_NOTES) tally.note(note);
      type Planned = { item: DesignBackupItem; projectId: string | null; html: Map<string, string> };
      const planned: Planned[] = [];

      // Read and check everything first; only designs that will be written keep their HTML.
      for (const name of await reader.list("items")) {
        if (!name.endsWith(".json")) continue;
        const fallback = { id: name.slice(0, -5), title: null };
        let item: DesignBackupItem;
        try {
          const parsed = itemSchema.safeParse(await reader.json(`items/${name}`));
          if (!parsed.success) throw new Error(`Not a valid design: ${parsed.error.issues[0]?.path.join(".") || "item"}: ${parsed.error.issues[0]?.message ?? "invalid"}`);
          item = parsed.data;
          if (`${fileSafeId(item.id)}.json` !== name) throw new Error("Its id doesn't match its file name.");
          checkUnique(item);
        } catch (error) {
          tally.record("failed", fallback, reason(error));
          continue;
        }
        const label = { id: item.id, title: item.name };
        const decision = restoreDecision(store.get(item.id)?.updated_at ?? null, item.updatedAt);
        if (decision === "unchanged" || decision === "keep") {
          tally.decided(decision, label);
          continue;
        }
        let html: Map<string, string>;
        try {
          html = await readScreens(reader, item);
        } catch (error) {
          tally.record("failed", label, reason(error));
          continue;
        }
        const mapped = mapProject(projects, item.projectId);
        if (mapped.unmapped) tally.unmapped(label);
        tally.decided(decision, label);
        if (!dryRun) planned.push({ item, projectId: mapped.projectId, html });
      }

      if (dryRun || !planned.length) return;
      const written: Array<{ id: string; updatedAt: number }> = [];
      db.transaction(() => {
        for (const { item, projectId, html } of planned) {
          // Re-checked here: the design may have changed while files were read.
          const local = store.get(item.id);
          if (local && local.updated_at >= item.updatedAt) continue;
          writeDesign(db, item, projectId, html, local);
          written.push({ id: item.id, updatedAt: item.updatedAt });
        }
      })();
      for (const { id, updatedAt } of written) deps.changed?.(id, updatedAt);
    },
  };
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function checkUnique(item: DesignBackupItem): void {
  const dup = (values: Array<string | number>, what: string) => {
    if (new Set(values).size !== values.length) throw new Error(`It lists the same ${what} twice.`);
  };
  dup(item.rounds.map((round) => round.round), "round");
  dup(item.screens.map((screen) => screen.id), "screen");
  dup(item.comments.map((comment) => comment.id), "comment");
  dup((item.versions ?? []).map((version) => `${version.screenId}/${version.version}`), "version");
  dup(item.comments.flatMap((comment) => comment.replies ?? []).map((reply) => reply.id), "reply");
}

/** Each screen's HTML by id, and each version's by "<screen>/<version>". */
async function readScreens(reader: BackupReader, item: DesignBackupItem): Promise<Map<string, string>> {
  const html = new Map<string, string>();
  const read = async (rel: string, what: string) => {
    if (!(await reader.exists(rel))) throw new Error(`${what}'s HTML is missing from the backup.`);
    if ((await reader.size(rel)) > MAX_SCREEN_CHARS * 4) throw new Error(`${what} is too large to restore.`);
    const body = (await reader.bytes(rel)).toString("utf8");
    if (body.length > MAX_SCREEN_CHARS) throw new Error(`${what} is too large to restore.`);
    return body;
  };
  for (const screen of item.screens) html.set(screen.id, await read(screenFile(item.id, screen.id), `Screen ${screen.id}`));
  for (const version of item.versions ?? []) html.set(`${version.screenId}/${version.version}`, await read(versionFile(item.id, version.screenId, version.version), `Version ${version.version} of screen ${version.screenId}`));
  return html;
}

/** Creates the design or replaces it and its rounds, screens and comments with the backup's. */
function writeDesign(db: Database.Database, item: DesignBackupItem, projectId: string | null, html: Map<string, string>, local: DesignRow | null): void {
  const row = {
    id: item.id,
    name: item.name,
    created_at: item.createdAt,
    updated_at: item.updatedAt,
    project_id: projectId,
    updated_by: item.updatedBy,
    archived_at: item.archivedAt,
    template: item.template ? 1 : 0,
  };
  if (local) {
    // The local conversation stays: the backup's thread isn't on this BB.
    db.prepare(`UPDATE designs SET name = @name, created_at = @created_at, updated_at = @updated_at, project_id = @project_id,
      updated_by = @updated_by, archived_at = @archived_at, template = @template WHERE id = @id`).run(row);
  } else {
    db.prepare(`INSERT INTO designs (id, name, created_at, updated_at, project_id, updated_by, archived_at, template, thread_id)
      VALUES (@id, @name, @created_at, @updated_at, @project_id, @updated_by, @archived_at, @template, NULL)`).run(row);
  }

  db.prepare("DELETE FROM design_rounds WHERE design_id = ?").run(item.id);
  const round = db.prepare("INSERT INTO design_rounds (design_id, round, title, intro) VALUES (?, ?, ?, ?)");
  for (const meta of item.rounds) round.run(item.id, meta.round, meta.title, meta.intro);

  db.prepare("DELETE FROM design_screens WHERE design_id = ?").run(item.id);
  const screen = db.prepare(`INSERT INTO design_screens (design_id, id, round, title, caption, viewport, html, created_at, updated_at)
    VALUES (@design_id, @id, @round, @title, @caption, @viewport, @html, @created_at, @updated_at)`);
  for (const meta of item.screens) {
    const values: ScreenRow = {
      design_id: item.id,
      id: meta.id,
      round: Number(SCREEN_ID.exec(meta.id)![1]),
      title: meta.title,
      caption: meta.caption,
      viewport: meta.viewport,
      html: html.get(meta.id) ?? "",
      created_at: meta.createdAt,
      updated_at: meta.updatedAt,
    };
    screen.run(values);
  }

  // Comments are keyed by their own ids; one that belongs to another design here is left alone.
  const keep = new Set(item.comments.map((comment) => comment.id));
  const existing = db.prepare("SELECT id FROM design_comments WHERE design_id = ?").all(item.id) as Array<{ id: string }>;
  const remove = db.prepare("DELETE FROM design_comments WHERE id = ?");
  for (const { id } of existing) if (!keep.has(id)) remove.run(id);
  const comment = db.prepare(`INSERT INTO design_comments (id, design_id, screen_id, step, selector, element_html, element_text, body, created_at, sent_at, resolved_at,
      pin, x, y, element_x, element_y, element_role, element_name, marks)
    VALUES (@id, @design_id, @screen_id, @step, @selector, @element_html, @element_text, @body, @created_at, @sent_at, @resolved_at,
      @pin, @x, @y, @element_x, @element_y, @element_role, @element_name, @marks)
    ON CONFLICT(id) DO UPDATE SET screen_id = excluded.screen_id, step = excluded.step, selector = excluded.selector,
      element_html = excluded.element_html, element_text = excluded.element_text, body = excluded.body,
      created_at = excluded.created_at, sent_at = excluded.sent_at, resolved_at = excluded.resolved_at,
      pin = excluded.pin, x = excluded.x, y = excluded.y, element_x = excluded.element_x, element_y = excluded.element_y,
      element_role = excluded.element_role, element_name = excluded.element_name, marks = excluded.marks
    WHERE design_comments.design_id = excluded.design_id`);
  const ownComment = db.prepare("SELECT 1 FROM design_comments WHERE id = ? AND design_id = ?");
  const clearReplies = db.prepare("DELETE FROM design_comment_replies WHERE comment_id = ?");
  const reply = db.prepare(`INSERT INTO design_comment_replies (id, comment_id, author, body, created_at, sent_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET author = excluded.author, body = excluded.body, created_at = excluded.created_at, sent_at = excluded.sent_at
    WHERE design_comment_replies.comment_id = excluded.comment_id`);
  // Backups from before pins number their comments in creation order.
  const ordered = [...item.comments].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  const pins = new Map(ordered.map((meta, index) => [meta.id, index + 1]));
  for (const meta of item.comments) {
    const values: CommentRow = {
      id: meta.id,
      design_id: item.id,
      screen_id: meta.screenId,
      step: meta.step,
      selector: meta.selector,
      element_html: meta.elementHtml,
      element_text: meta.elementText,
      body: meta.body,
      created_at: meta.createdAt,
      sent_at: meta.sentAt,
      resolved_at: meta.resolvedAt,
      pin: meta.pin ?? pins.get(meta.id) ?? null,
      x: meta.x ?? null,
      y: meta.y ?? null,
      element_x: meta.elementX ?? null,
      element_y: meta.elementY ?? null,
      element_role: meta.elementRole ?? "",
      element_name: meta.elementName ?? "",
      marks: meta.marks?.length ? JSON.stringify(meta.marks) : "",
    };
    comment.run(values);
    // The thread comes back as the backup has it, on comments of this design only.
    if (!ownComment.get(meta.id, item.id)) continue;
    clearReplies.run(meta.id);
    for (const each of meta.replies ?? []) reply.run(each.id, meta.id, each.author, each.body, each.createdAt, each.sentAt);
  }

  // Versions as the backup has them; a backup from before versions starts each screen at version 1.
  db.prepare("DELETE FROM design_screen_versions WHERE design_id = ?").run(item.id);
  const version = db.prepare(`INSERT INTO design_screen_versions (design_id, screen_id, version, title, caption, viewport, html, created_at, created_by, note)
    VALUES (@design_id, @screen_id, @version, @title, @caption, @viewport, @html, @created_at, @created_by, @note)`);
  const versions: VersionMeta[] = item.versions ?? [];
  const screensWith = new Set(versions.map((each) => each.screenId));
  for (const meta of versions)
    version.run({ design_id: item.id, screen_id: meta.screenId, version: meta.version, title: meta.title, caption: meta.caption, viewport: meta.viewport, html: html.get(`${meta.screenId}/${meta.version}`) ?? "", created_at: meta.createdAt, created_by: meta.by, note: meta.note });
  for (const meta of item.screens) {
    if (screensWith.has(meta.id)) continue;
    version.run({ design_id: item.id, screen_id: meta.id, version: 1, title: meta.title, caption: meta.caption, viewport: meta.viewport, html: html.get(meta.id) ?? "", created_at: meta.updatedAt, created_by: "", note: "" });
  }
  // Pin numbers go on from the highest restored one.
  db.prepare(`INSERT INTO design_pin_counters (design_id, next_pin)
      SELECT design_id, MAX(pin) + 1 FROM design_comments WHERE design_id = ? AND pin IS NOT NULL GROUP BY design_id
    ON CONFLICT(design_id) DO UPDATE SET next_pin = MAX(next_pin, excluded.next_pin)`).run(item.id);
}
