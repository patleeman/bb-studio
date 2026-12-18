// Recordings and their audio segments in the plugin's own SQLite database.
// Audio bytes live on disk (see audio-files.ts); rows hold the metadata and
// each segment's transcript.
import type Database from "better-sqlite3";
import type {
  CallInfo,
  Recording,
  RecordingKind,
  RecordingStatus,
  Segment,
  SegmentStatus,
  MeetingNotes,
  Speaker,
} from "../shared/contract";
import { MIGRATIONS as STUDIO_MIGRATIONS } from "../../migrations";
import { knownCallInfo } from "../shared/contract";
import { countWords, defaultTitle, joinTranscript, tail } from "../shared/format";

// Historical schema for standalone store tests, sourced from src/migrations.ts.
// Append schema changes only at the END of MIGRATIONS in src/migrations.ts.
export const MIGRATIONS = [...STUDIO_MIGRATIONS.slice(14, 21), STUDIO_MIGRATIONS[83]!];

interface RecordingRow {
  id: string;
  title: string;
  title_source: Recording["titleSource"];
  title_chars: number;
  kind: RecordingKind;
  status: RecordingStatus;
  project_id: string | null;
  thread_id: string | null;
  created_at: number;
  updated_at: number;
  ended_at: number | null;
  heartbeat_at: number;
  archived_at: number | null;
  meeting_notes: string | null;
  audio_removed_at: number | null;
  notes_page_id: string | null;
  notes_items: string | null;
  call: string | null;
}

interface SegmentRow {
  recording_id: string;
  id: string;
  session_id: string;
  idx: number;
  started_at: number;
  duration_ms: number;
  mime_type: string;
  bytes: number;
  file: string;
  status: SegmentStatus;
  text: string | null;
  cleaned_text: string | null;
  error: string | null;
  attempts: number;
  next_attempt_at: number;
  speaker: Speaker | null;
  echo: number;
}

export interface PendingSegment {
  recordingId: string;
  id: string;
  file: string;
  mimeType: string;
  attempts: number;
  /** The tail of the previous transcribed segment, as a continuity hint. */
  hint: string;
}

export interface NewSegment {
  recordingId: string;
  sessionId: string;
  index: number;
  startedAt: number;
  durationMs: number;
  mimeType: string;
  bytes: number;
  file: string;
}

export type RecordingMeta = Pick<
  Recording,
  | "id"
  | "title"
  | "titleSource"
  | "kind"
  | "status"
  | "projectId"
  | "threadId"
  | "createdAt"
  | "updatedAt"
  | "endedAt"
  | "archived"
  | "audioRemoved"
  | "meetingNotes"
  | "notesPageId"
  | "call"
>;

interface RecordingWithStatsRow extends RecordingRow {
  seg_count: number;
  seg_duration: number;
  seg_span: number;
  seg_pending: number;
  seg_failed: number;
}

function summarizeText(segments: readonly { sessionId: string; text: string | null; speaker?: Speaker | null }[]): { wordCount: number; preview: string } {
  let wordCount = 0;
  for (const segment of segments) {
    if (segment.text) wordCount += countWords(segment.text);
  }
  if (segments.length === 0) return { wordCount: 0, preview: "" };
  // Only join enough trailing segments to cover the 240-char preview tail.
  let start = segments.length;
  let chars = 0;
  while (start > 0 && chars < 300) {
    start--;
    const text = segments[start]!.text?.trim();
    if (text) chars += text.length + 1;
  }
  return { wordCount, preview: tail(joinTranscript(segments.slice(start)), 240) };
}

/** A piece the old call helper was transcribing itself: the queue skipped it until it was released. */
const HELD_UNTIL = 8_640_000_000_000_000;

const ORDER = "ORDER BY started_at, session_id, idx";

export class TalkStore {
  constructor(
    private readonly db: Database.Database,
    private readonly now: () => number = Date.now,
  ) {}

  create(input: {
    id: string;
    kind: RecordingKind;
    projectId: string | null;
    threadId: string | null;
  }): Recording {
    const at = this.now();
    this.db
      .prepare(
        `INSERT INTO recordings
           (id, title, title_source, kind, status, project_id, thread_id,
            created_at, updated_at, heartbeat_at)
         VALUES (?, ?, 'pending', ?, 'recording', ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        defaultTitle(at, input.kind),
        input.kind,
        input.projectId,
        input.threadId,
        at,
        at,
        at,
      );
    return this.recording(input.id)!;
  }

  /** Lightweight metadata lookup: single recordings query with no segment scans. */
  meta(id: string): RecordingMeta | null {
    const row = this.row(id);
    return row ? this.toMeta(row) : null;
  }

  recording(id: string): Recording | null {
    const row = this.row(id);
    return row ? this.toRecording(row) : null;
  }

  /** Fetches a recording and its segments in two queries, deriving stats from the fetched segments. */
  recordingWithSegments(id: string): { recording: Recording; segments: Segment[] } | null {
    const row = this.row(id);
    if (!row) return null;
    const segments = this.segments(id);
    let duration = 0;
    let pending = 0;
    let failed = 0;
    let minStart = Infinity;
    let maxEnd = -Infinity;
    const done: Segment[] = [];
    for (const segment of segments) {
      duration += segment.durationMs;
      if (segment.status === "pending") pending++;
      else if (segment.status === "failed") failed++;
      else if (segment.status === "done" && !segment.echo) done.push(segment);
      if (segment.startedAt < minStart) minStart = segment.startedAt;
      const end = segment.startedAt + segment.durationMs;
      if (end > maxEnd) maxEnd = end;
    }
    const span = segments.length > 0 ? maxEnd - minStart : 0;
    const { wordCount, preview } = summarizeText(done);
    return {
      recording: {
        ...this.toMeta(row),
        durationMs: row.call ? span : duration,
        segmentCount: segments.length,
        pendingCount: pending,
        failedCount: failed,
        wordCount,
        preview,
      },
      segments,
    };
  }

  /**
   * Newest first: last changed, or with `order: "created"` last made (id breaks ties), so a capped list
   * and its parts agree on which recordings it holds. Archived recordings are left out unless asked for.
   */
  list(options: { query?: string; limit?: number; includeArchived?: boolean; order?: "updated" | "created" } = {}): Recording[] {
    const limit = options.limit ?? 50;
    const query = options.query?.trim();
    const live = options.includeArchived ? "" : "AND r.archived_at IS NULL";
    const rOrder = options.order === "created" ? "r.created_at DESC, r.id DESC" : "r.updated_at DESC";
    const mOrder = options.order === "created" ? "m.created_at DESC, m.id DESC" : "m.updated_at DESC";
    const statsSelect = `
      SELECT m.*,
             COALESCE(s.seg_count, 0) AS seg_count,
             COALESCE(s.seg_duration, 0) AS seg_duration,
             COALESCE(s.seg_span, 0) AS seg_span,
             COALESCE(s.seg_pending, 0) AS seg_pending,
             COALESCE(s.seg_failed, 0) AS seg_failed
      FROM matched m
      LEFT JOIN (
        SELECT recording_id,
               COUNT(*) AS seg_count,
               COALESCE(SUM(duration_ms), 0) AS seg_duration,
               COALESCE(MAX(started_at + duration_ms) - MIN(started_at), 0) AS seg_span,
               COALESCE(SUM(status = 'pending'), 0) AS seg_pending,
               COALESCE(SUM(status = 'failed'), 0) AS seg_failed
        FROM segments
        WHERE recording_id IN (SELECT id FROM matched)
        GROUP BY recording_id
      ) s ON s.recording_id = m.id
      ORDER BY ${mOrder}`;
    const rows = query
      ? (this.db
          .prepare(
            `WITH matched AS (
               SELECT r.* FROM recordings r
               WHERE (r.title LIKE @like ESCAPE '\\'
                  OR EXISTS (SELECT 1 FROM segments s
                             WHERE s.recording_id = r.id AND s.text LIKE @like ESCAPE '\\')) ${live}
               ORDER BY ${rOrder} LIMIT @limit
             )
             ${statsSelect}`,
          )
          .all({ like: `%${query.replace(/[\\%_]/g, "\\$&")}%`, limit }) as RecordingWithStatsRow[])
      : (this.db
          .prepare(
            `WITH matched AS (
               SELECT r.* FROM recordings r WHERE 1 ${live} ORDER BY ${rOrder} LIMIT ?
             )
             ${statsSelect}`,
          )
          .all(limit) as RecordingWithStatsRow[]);
    if (rows.length === 0) return [];
    const textByRecording = new Map<string, { sessionId: string; text: string | null; speaker: Speaker | null }[]>();
    const CHUNK = 500;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const ids = rows.slice(i, i + CHUNK).map((row) => row.id);
      const placeholders = ids.map(() => "?").join(", ");
      const segRows = this.db
        .prepare(
          `SELECT recording_id, session_id AS sessionId, text, speaker FROM segments
           WHERE recording_id IN (${placeholders}) AND status = 'done' AND echo = 0
           ORDER BY recording_id, started_at, session_id, idx`,
        )
        .all(...ids) as { recording_id: string; sessionId: string; text: string | null; speaker: Speaker | null }[];
      for (const seg of segRows) {
        let list = textByRecording.get(seg.recording_id);
        if (!list) {
          list = [];
          textByRecording.set(seg.recording_id, list);
        }
        list.push(seg);
      }
    }
    return rows.map((row) => {
      const { wordCount, preview } = summarizeText(textByRecording.get(row.id) ?? []);
      return {
        ...this.toMeta(row),
        durationMs: row.call ? row.seg_span : row.seg_duration,
        segmentCount: row.seg_count,
        pendingCount: row.seg_pending,
        failedCount: row.seg_failed,
        wordCount,
        preview,
      };
    });
  }

  segments(recordingId: string): Segment[] {
    const rows = this.db
      .prepare(`SELECT * FROM segments WHERE recording_id = ? ${ORDER}`)
      .all(recordingId) as SegmentRow[];
    // A call's two sides overlap in time, so its pieces sit where they were spoken.
    const call = rows.some((row) => row.speaker !== null);
    const first = rows[0]?.started_at ?? 0;
    let offset = 0;
    return rows.map((row) => {
      if (call) offset = row.started_at - first;
      const segment: Segment = {
        id: row.id,
        sessionId: row.session_id,
        startedAt: row.started_at,
        offsetMs: offset,
        durationMs: row.duration_ms,
        mimeType: row.mime_type,
        bytes: row.bytes,
        status: row.status,
        text: row.text,
        cleanedText: row.cleaned_text,
        error: row.error,
        attempts: row.attempts,
        ...(row.speaker ? { speaker: row.speaker, echo: row.echo === 1 } : {}),
      };
      offset += row.duration_ms;
      return segment;
    });
  }

  /** Only expose a complete cleaned version, including after Record more. */
  cleanedTranscript(recordingId: string): string | null {
    const segments = this.segments(recordingId).filter((segment) => segment.status !== "empty" && !segment.echo);
    if (!segments.length || segments.some((segment) => segment.status !== "done" || segment.cleanedText == null)) return null;
    return joinTranscript(segments.map((segment) => ({ ...segment, text: segment.cleanedText ?? segment.text })));
  }

  saveCleanup(recordingId: string, segmentId: string, original: string, cleaned: string): boolean {
    const result = this.db.prepare(`UPDATE segments SET cleaned_text = ?
      WHERE recording_id = ? AND id = ? AND text = ? AND status = 'done'
      AND EXISTS (SELECT 1 FROM recordings WHERE id = ? AND status = 'done')`)
      .run(cleaned, recordingId, segmentId, original, recordingId);
    if (result.changes) this.touch(recordingId);
    return result.changes > 0;
  }

  /** Whether the segment was stored, even if its audio has since been removed. */
  hasSegment(recordingId: string, segmentId: string): boolean {
    return this.db.prepare(`SELECT 1 FROM segments WHERE recording_id = ? AND id = ?`).get(recordingId, segmentId) !== undefined;
  }

  segmentFile(recordingId: string, segmentId: string): { file: string; mimeType: string } | null {
    const row = this.db
      .prepare(
        `SELECT s.file, s.mime_type FROM segments s JOIN recordings r ON r.id = s.recording_id
         WHERE s.recording_id = ? AND s.id = ? AND r.audio_removed_at IS NULL`,
      )
      .get(recordingId, segmentId) as { file: string; mime_type: string } | undefined;
    return row ? { file: row.file, mimeType: row.mime_type } : null;
  }

  transcript(recordingId: string): string {
    return joinTranscript(
      this.db
        .prepare(
          `SELECT session_id AS sessionId, text, speaker FROM segments
           WHERE recording_id = ? AND status = 'done' AND echo = 0 ${ORDER}`,
        )
        .all(recordingId) as { sessionId: string; text: string | null; speaker: Speaker | null }[],
    );
  }

  saveMeetingNotes(id: string, notes: MeetingNotes): boolean {
    return this.db.prepare(`UPDATE recordings SET meeting_notes = ?, updated_at = ? WHERE id = ? AND status = 'done'`)
      .run(JSON.stringify(notes), this.now(), id).changes > 0;
  }

  /** The Studio Page made from this recording's notes. */
  setNotesPage(id: string, pageId: string | null, items?: string[]): boolean {
    return this.db
      .prepare(`UPDATE recordings SET notes_page_id = ?, notes_items = CASE WHEN ? IS NULL THEN notes_items ELSE ? END WHERE id = ?`)
      .run(pageId, items ? JSON.stringify(items) : null, items ? JSON.stringify(items) : null, id).changes > 0;
  }

  /** Keys of the action items the last notes run wrote; null for notes made before Talk kept them. */
  notesItems(id: string): string[] | null {
    const raw = this.row(id)?.notes_items;
    if (!raw) return null;
    try {
      const value: unknown = JSON.parse(raw);
      return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : null;
    } catch {
      return null;
    }
  }

  /** Idempotent: re-sending a stored segment (a retried upload) is a no-op. */
  addSegment(segment: NewSegment): boolean {
    const id = `${segment.sessionId}-${segment.index}`;
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO segments
           (recording_id, id, session_id, idx, started_at, duration_ms,
            mime_type, bytes, file, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        segment.recordingId,
        id,
        segment.sessionId,
        segment.index,
        segment.startedAt,
        segment.durationMs,
        segment.mimeType,
        segment.bytes,
        segment.file,
        this.now(),
      );
    if (result.changes === 0) return false;
    this.db.prepare(`UPDATE recordings SET meeting_notes = NULL WHERE id = ?`).run(segment.recordingId);
    this.touch(segment.recordingId, { heartbeat: true });
    return true;
  }

  /**
   * The oldest due segment per recording, in recorded order, so each
   * transcription can use the previous segment's text as its hint.
   */
  due(limit: number): PendingSegment[] {
    const at = this.now();
    const rows = this.db
      .prepare(
        `SELECT s.* FROM segments s
         WHERE s.status = 'pending' AND s.next_attempt_at <= ?
           AND NOT EXISTS (
             SELECT 1 FROM segments e
             WHERE e.recording_id = s.recording_id AND e.status = 'pending'
               AND (e.started_at, e.session_id, e.idx) < (s.started_at, s.session_id, s.idx))
         ORDER BY s.started_at LIMIT ?`,
      )
      .all(at, limit) as SegmentRow[];
    return rows.map((row) => ({
      recordingId: row.recording_id,
      id: row.id,
      file: row.file,
      mimeType: row.mime_type,
      attempts: row.attempts,
      hint: this.previousText(row),
    }));
  }

  /** When the next pending segment becomes due, or null when none waits. */
  nextDueAt(): number | null {
    const row = this.db
      .prepare(`SELECT MIN(next_attempt_at) AS at FROM segments WHERE status = 'pending'`)
      .get() as { at: number | null };
    return row.at;
  }

  markTranscribed(recordingId: string, segmentId: string, text: string): void {
    const trimmed = text.trim();
    this.db
      .prepare(
        `UPDATE segments SET status = ?, text = ?, cleaned_text = NULL, error = NULL,
           attempts = attempts + 1 WHERE recording_id = ? AND id = ?`,
      )
      .run(trimmed === "" ? "empty" : "done", trimmed === "" ? null : trimmed, recordingId, segmentId);
    this.touch(recordingId);
    this.settle(recordingId);
  }

  /**
   * Records a failed attempt. `retryInMs` null gives up on the segment; it
   * stays failed until the user retries the recording.
   */
  markFailed(recordingId: string, segmentId: string, error: string, retryInMs: number | null): void {
    this.db
      .prepare(
        `UPDATE segments SET status = ?, error = ?, attempts = attempts + 1,
           next_attempt_at = ? WHERE recording_id = ? AND id = ?`,
      )
      .run(
        retryInMs === null ? "failed" : "pending",
        error.slice(0, 500),
        this.now() + (retryInMs ?? 0),
        recordingId,
        segmentId,
      );
    this.touch(recordingId);
    this.settle(recordingId);
  }

  retryFailed(recordingId: string): number {
    const result = this.db
      .prepare(
        `UPDATE segments SET status = 'pending', attempts = 0, next_attempt_at = 0
         WHERE recording_id = ? AND status = 'failed'`,
      )
      .run(recordingId);
    // Pieces waiting out a backoff go now too.
    this.db
      .prepare(
        `UPDATE segments SET next_attempt_at = 0
         WHERE recording_id = ? AND status = 'pending' AND error IS NOT NULL`,
      )
      .run(recordingId);
    if (result.changes > 0 && this.row(recordingId)?.status === "done") {
      this.db.prepare(`UPDATE recordings SET status = 'finishing' WHERE id = ?`).run(recordingId);
    }
    this.touch(recordingId);
    return result.changes;
  }

  setStatus(id: string, status: "recording" | "paused" | "finishing"): Recording | null {
    const row = this.row(id);
    if (!row) return null;
    const at = this.now();
    this.db
      .prepare(
        `UPDATE recordings SET status = ?, ended_at = ?, heartbeat_at = ?, updated_at = ?,
         meeting_notes = CASE WHEN ? = 'recording' THEN NULL ELSE meeting_notes END
         WHERE id = ?`,
      )
      .run(status, status === "finishing" ? at : null, at, at, status, id);
    if (status === "finishing") this.settle(id);
    return this.recording(id);
  }

  heartbeat(id: string): RecordingStatus | null {
    const row = this.row(id);
    if (!row) return null;
    let status = row.status;
    // A client that heartbeats again after being declared gone is still
    // capturing (a laptop woke from sleep): take the recording back.
    if (status === "interrupted") status = "recording";
    this.db
      .prepare(`UPDATE recordings SET heartbeat_at = ?, status = ? WHERE id = ?`)
      .run(this.now(), status, id);
    return status;
  }

  /** Marks recordings whose capturing client went silent. Returns their ids. */
  interruptStale(staleAfterMs: number): string[] {
    const cutoff = this.now() - staleAfterMs;
    const rows = this.db
      .prepare(`SELECT id FROM recordings WHERE status = 'recording' AND heartbeat_at < ?`)
      .all(cutoff) as { id: string }[];
    const update = this.db.prepare(
      `UPDATE recordings SET status = 'interrupted', updated_at = ? WHERE id = ?`,
    );
    for (const { id } of rows) update.run(this.now(), id);
    return rows.map((row) => row.id);
  }

  rename(id: string, title: string, source: "auto" | "user", titledChars = 0): Recording | null {
    const result = this.db
      .prepare(
        `UPDATE recordings SET title = ?, title_source = ?, title_chars = ?, updated_at = ?
         WHERE id = ? AND (? = 'user' OR title_source != 'user')`,
      )
      .run(title, source, titledChars, this.now(), id, source);
    return result.changes > 0 ? this.recording(id) : null;
  }

  /**
   * Whether the recording's title should be (re)generated: never over a
   * user's title, first once there is enough text, then again when the
   * transcript has grown well past what the last title saw.
   */
  titleDue(id: string, minChars: number): { chars: number } | null {
    const row = this.row(id);
    if (!row || row.title_source === "user") return null;
    const chars = this.transcript(id).length;
    if (chars < minChars) return null;
    if (row.title_source === "pending") return { chars };
    const finished = row.status === "done" && row.title_chars < chars;
    return chars >= row.title_chars * 3 || (finished && chars > row.title_chars * 1.2)
      ? { chars }
      : null;
  }

  /**
   * Finished recordings with no transcribed words and no segments left to
   * transcribe or retry (see `isEmptyRecording`); all of them, or just `id`.
   */
  emptyRecordings(id?: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM recordings r
         WHERE status = 'done' AND (? IS NULL OR id = ?)
           AND NOT EXISTS (SELECT 1 FROM segments s
                           WHERE s.recording_id = r.id AND s.status IN ('done', 'pending', 'failed'))`,
      )
      .all(id ?? null, id ?? null) as { id: string }[];
    return rows.map((row) => row.id);
  }

  /**
   * Finished dictations older than `before` that still have audio. One with a
   * piece left to transcribe or retry keeps its audio, which is the only copy.
   */
  audioExpired(before: number): string[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM recordings r
         WHERE kind = 'dictation' AND status = 'done' AND audio_removed_at IS NULL
           AND COALESCE(ended_at, updated_at) < ?
           AND NOT EXISTS (SELECT 1 FROM segments s
                           WHERE s.recording_id = r.id AND s.status IN ('pending', 'failed'))`,
      )
      .all(before) as { id: string }[];
    return rows.map((row) => row.id);
  }

  /** Calls still marked as capturing: Studio no longer records calls, so they finish at startup. */
  capturingCalls(): string[] {
    const rows = this.db
      .prepare(`SELECT id FROM recordings WHERE call IS NOT NULL AND status IN ('recording', 'paused', 'interrupted')`)
      .all() as { id: string }[];
    return rows.map((row) => row.id);
  }

  call(id: string): CallInfo | null {
    const raw = this.row(id)?.call;
    return raw ? knownCallInfo(JSON.parse(raw) as CallInfo) : null;
  }

  /** Pieces the old call helper held for its own transcription go to the transcription queue. */
  releaseHeld(): number {
    const result = this.db
      .prepare(`UPDATE segments SET next_attempt_at = 0 WHERE status = 'pending' AND next_attempt_at >= ?`)
      .run(HELD_UNTIL);
    return result.changes;
  }

  markAudioRemoved(id: string): boolean {
    return this.db.prepare(`UPDATE recordings SET audio_removed_at = ? WHERE id = ?`).run(this.now(), id).changes > 0;
  }

  setKind(id: string, kind: RecordingKind): boolean {
    return this.db.prepare(`UPDATE recordings SET kind = ?, updated_at = ? WHERE id = ? AND kind != ?`).run(kind, this.now(), id, kind).changes > 0;
  }

  setProject(id: string, projectId: string | null): boolean {
    return this.db.prepare(`UPDATE recordings SET project_id = ?, updated_at = ? WHERE id = ?`).run(projectId, this.now(), id).changes > 0;
  }

  setArchived(id: string, archived: boolean): boolean {
    return (
      this.db.prepare(`UPDATE recordings SET archived_at = ? WHERE id = ?`).run(archived ? this.now() : null, id).changes > 0
    );
  }

  /** Segments go with it (ON DELETE CASCADE). */
  delete(id: string): boolean {
    return this.db.prepare(`DELETE FROM recordings WHERE id = ?`).run(id).changes > 0;
  }

  /**
   * Settles every finishing recording with nothing left to transcribe. A
   * crash between a segment's last update and its settle would otherwise
   * leave the recording finishing forever. Returns the ids it finished.
   */
  settleFinishing(): string[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM recordings r WHERE status = 'finishing'
           AND NOT EXISTS (SELECT 1 FROM segments s WHERE s.recording_id = r.id AND s.status = 'pending')`,
      )
      .all() as { id: string }[];
    for (const { id } of rows) this.settle(id);
    return rows.map((row) => row.id);
  }

  /** A finishing recording is done once nothing is left to transcribe. */
  private settle(id: string): void {
    this.db
      .prepare(
        `UPDATE recordings SET status = 'done', updated_at = ?
         WHERE id = ? AND status = 'finishing'
           AND NOT EXISTS (SELECT 1 FROM segments WHERE recording_id = ? AND status = 'pending')`,
      )
      .run(this.now(), id, id);
  }

  private touch(id: string, options: { heartbeat?: boolean } = {}): void {
    const at = this.now();
    this.db
      .prepare(
        options.heartbeat
          ? `UPDATE recordings SET updated_at = ?, heartbeat_at = ? WHERE id = ?`
          : `UPDATE recordings SET updated_at = ? WHERE id = ?`,
      )
      .run(...(options.heartbeat ? [at, at, id] : [at, id]));
  }

  private previousText(row: SegmentRow): string {
    const previous = this.db
      .prepare(
        `SELECT text FROM segments
         WHERE recording_id = ? AND status = 'done'
           AND (started_at, session_id, idx) < (?, ?, ?)
         ORDER BY started_at DESC, session_id DESC, idx DESC LIMIT 1`,
      )
      .get(row.recording_id, row.started_at, row.session_id, row.idx) as
      | { text: string | null }
      | undefined;
    return previous?.text ? tail(previous.text, 400).replace(/^…/, "") : "";
  }

  private row(id: string): RecordingRow | undefined {
    return this.db.prepare(`SELECT * FROM recordings WHERE id = ?`).get(id) as
      | RecordingRow
      | undefined;
  }

  private toMeta(row: RecordingRow): RecordingMeta {
    return {
      id: row.id,
      title: row.title,
      titleSource: row.title_source,
      kind: row.kind,
      status: row.status,
      projectId: row.project_id,
      threadId: row.thread_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      endedAt: row.ended_at,
      archived: row.archived_at !== null,
      audioRemoved: row.audio_removed_at !== null,
      meetingNotes: row.meeting_notes ? JSON.parse(row.meeting_notes) as MeetingNotes : null,
      notesPageId: row.notes_page_id ?? null,
      call: row.call ? knownCallInfo(JSON.parse(row.call) as CallInfo) : null,
    };
  }

  private toRecording(row: RecordingRow): Recording {
    const stats = this.db
      .prepare(
        `SELECT COUNT(*) AS count,
                COALESCE(SUM(duration_ms), 0) AS duration,
                COALESCE(MAX(started_at + duration_ms) - MIN(started_at), 0) AS span,
                COALESCE(SUM(status = 'pending'), 0) AS pending,
                COALESCE(SUM(status = 'failed'), 0) AS failed
         FROM segments WHERE recording_id = ?`,
      )
      .get(row.id) as { count: number; duration: number; span: number; pending: number; failed: number };
    const textRows = this.db
      .prepare(
        `SELECT session_id AS sessionId, text, speaker FROM segments
         WHERE recording_id = ? AND status = 'done' AND echo = 0 ${ORDER}`,
      )
      .all(row.id) as { sessionId: string; text: string | null; speaker: Speaker | null }[];
    const { wordCount, preview } = summarizeText(textRows);
    return {
      ...this.toMeta(row),
      // A call's sides overlap: its length is the time it ran.
      durationMs: row.call ? stats.span : stats.duration,
      segmentCount: stats.count,
      pendingCount: stats.pending,
      failedCount: stats.failed,
      wordCount,
      preview,
    };
  }
}
