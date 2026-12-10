// Server-side store, HTTP asset route, RPC handlers, and `dataset_review` agent tool.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { RefuseAsk } from "../ask/lock";
import { serveBytes } from "../kit/server/index";
import { datasetStageSchema, gradingModeSchema } from "./contract";
import { isPathInside, loadDataset, type AssetMap } from "./loader";
import {
  computeReviewStats,
  formatVerdictLabel,
  isReviewId,
  normalizeVerdict,
  rowAgreement,
  type DatasetReviewSummary,
  type DatasetReviewView,
  type DatasetRow,
  type DatasetStage,
  type GradingMode,
  type StepComment,
  type VerdictRecord,
} from "./shared";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

interface ReviewDbRow {
  id: string;
  title: string;
  stage: string;
  grading_mode: string;
  blind: number;
  source_path: string | null;
  root_dir: string | null;
  thread_id: string | null;
  tags_json: string;
  renderer_html: string | null;
  rows_json: string;
  asset_map_json: string;
  created_at: number;
  updated_at: number;
}

interface VerdictDbRow {
  review_id: string;
  row_id: string;
  verdict: string | null;
  tags_json: string;
  comment: string;
  step_comments_json: string;
  updated_at: number;
}

const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export const MAX_IMAGE_ASSET_BYTES = 20 * 1024 * 1024; // 20 MB
export const MAX_HTML_ASSET_BYTES = 5 * 1024 * 1024; // 5 MB

const TOKEN_PATTERN = /^[0-9a-f]{32}$/;

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function newReviewId(): string {
  return `rev_${randomBytes(8).toString("hex")}`;
}

export function sidecarPathFor(sourcePath: string | null): string | null {
  if (!sourcePath) return null;
  try {
    if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) return null;
  } catch {
    return null;
  }
  return `${sourcePath}.reviews.jsonl`;
}

/** Atomically writes all verdicts for a review to `<source_path>.reviews.jsonl`. */
export function writeSidecarAtomic(
  sourcePath: string | null,
  rootDir: string | null,
  reviewId: string,
  verdicts: readonly VerdictRecord[],
): string | null {
  const target = sidecarPathFor(sourcePath);
  if (!target) return null;
  if (!rootDir) {
    throw new Error("Cannot write sidecar without a dataset root directory.");
  }

  const dir = dirname(target);
  const realDir = realpathSync(dir);
  const realRoot = realpathSync(rootDir);
  if (!isPathInside(realDir, realRoot)) {
    throw new Error(`Sidecar directory escapes dataset root: "${target}".`);
  }

  if (existsSync(target)) {
    const targetStat = lstatSync(target);
    if (targetStat.isSymbolicLink() || targetStat.isDirectory()) {
      throw new Error(`Refusing to overwrite symlink or directory sidecar: "${target}".`);
    }
  }

  const lines = verdicts
    .slice()
    .sort((a, b) => a.rowId.localeCompare(b.rowId))
    .map((v) => JSON.stringify({
      reviewId,
      rowId: v.rowId,
      verdict: v.verdict,
      tags: v.tags,
      comment: v.comment,
      stepComments: v.stepComments,
      updatedAt: v.updatedAt,
    }))
    .join("\n");
  const payload = lines ? `${lines}\n` : "";

  const tmpPath = join(realDir, `.reviews.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmpPath, payload, "utf8");
    renameSync(tmpPath, target);
  } catch (error) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
  return target;
}

function safeWriteSidecar(
  sourcePath: string | null,
  rootDir: string | null,
  reviewId: string,
  verdicts: readonly VerdictRecord[],
  warn?: (message: string) => void,
): string | null {
  try {
    return writeSidecarAtomic(sourcePath, rootDir, reviewId, verdicts);
  } catch (error) {
    warn?.(`dataset_review: failed to write sidecar for ${reviewId}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export interface StoredReviewRecord {
  view: DatasetReviewView;
  rootDir: string | null;
  assetMap: AssetMap;
}

export class DatasetReviewStore {
  constructor(
    private readonly db: Database,
    private readonly warn?: (message: string) => void,
  ) {}

  create(input: {
    id: string;
    title: string;
    stage: DatasetStage;
    gradingMode: GradingMode;
    blind: boolean;
    sourcePath: string | null;
    rootDir: string | null;
    threadId: string | null;
    tags: string[];
    rendererHtml: string | null;
    rows: DatasetRow[];
    assetMap: AssetMap;
    now?: number;
  }): DatasetReviewView {
    const now = input.now ?? Date.now();
    const dedupTags = [...new Set(input.tags.map((t) => t.trim()).filter(Boolean))];
    this.db
      .prepare(
        `INSERT INTO dataset_reviews (
           id, title, stage, grading_mode, blind, source_path, root_dir, thread_id,
           tags_json, renderer_html, rows_json, asset_map_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.title,
        input.stage,
        input.gradingMode,
        input.blind ? 1 : 0,
        input.sourcePath,
        input.rootDir,
        input.threadId,
        JSON.stringify(dedupTags),
        input.rendererHtml,
        JSON.stringify(input.rows),
        JSON.stringify(input.assetMap),
        now,
        now,
      );
    return {
      id: input.id,
      title: input.title,
      stage: input.stage,
      gradingMode: input.gradingMode,
      blind: input.blind,
      sourcePath: input.sourcePath,
      threadId: input.threadId,
      tags: dedupTags,
      rendererHtml: input.rendererHtml,
      rows: input.rows,
      verdicts: {},
      createdAt: now,
      updatedAt: now,
    };
  }

  getRecord(reviewId: string): StoredReviewRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM dataset_reviews WHERE id = ?`)
      .get(reviewId) as ReviewDbRow | undefined;
    if (!row) return null;
    const verdictRows = this.db
      .prepare(`SELECT * FROM dataset_review_verdicts WHERE review_id = ?`)
      .all(reviewId) as VerdictDbRow[];
    const verdicts: Record<string, VerdictRecord> = {};
    for (const v of verdictRows) {
      verdicts[v.row_id] = {
        rowId: v.row_id,
        verdict: v.verdict,
        tags: safeJsonParse<string[]>(v.tags_json, []),
        comment: v.comment ?? "",
        stepComments: safeJsonParse<StepComment[]>(v.step_comments_json, []),
        updatedAt: v.updated_at,
      };
    }
    const view: DatasetReviewView = {
      id: row.id,
      title: row.title,
      stage: row.stage as DatasetStage,
      gradingMode: row.grading_mode as GradingMode,
      blind: row.blind !== 0,
      sourcePath: row.source_path,
      threadId: row.thread_id,
      tags: safeJsonParse<string[]>(row.tags_json, []),
      rendererHtml: row.renderer_html,
      rows: safeJsonParse<DatasetRow[]>(row.rows_json, []),
      verdicts,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    return {
      view,
      rootDir: row.root_dir,
      assetMap: safeJsonParse<AssetMap>(row.asset_map_json, {}),
    };
  }

  get(reviewId: string): DatasetReviewView | null {
    return this.getRecord(reviewId)?.view ?? null;
  }

  list(limit = 50): DatasetReviewSummary[] {
    const clamped = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.db
      .prepare(`SELECT * FROM dataset_reviews ORDER BY updated_at DESC LIMIT ?`)
      .all(clamped) as ReviewDbRow[];
    return rows.map((row) => {
      const parsedRows = safeJsonParse<DatasetRow[]>(row.rows_json, []);
      const verdictRows = this.db
        .prepare(`SELECT * FROM dataset_review_verdicts WHERE review_id = ?`)
        .all(row.id) as VerdictDbRow[];
      const verdicts: Record<string, VerdictRecord> = {};
      for (const v of verdictRows) {
        verdicts[v.row_id] = {
          rowId: v.row_id,
          verdict: v.verdict,
          tags: safeJsonParse<string[]>(v.tags_json, []),
          comment: v.comment ?? "",
          stepComments: safeJsonParse<StepComment[]>(v.step_comments_json, []),
          updatedAt: v.updated_at,
        };
      }
      const stats = computeReviewStats(parsedRows, verdicts, row.grading_mode as GradingMode);
      return {
        id: row.id,
        title: row.title,
        stage: row.stage as DatasetStage,
        gradingMode: row.grading_mode as GradingMode,
        blind: row.blind !== 0,
        rowCount: stats.total,
        reviewedCount: stats.reviewed,
        agreedCount: stats.agreed,
        judgeComparedCount: stats.compared,
        threadId: row.thread_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });
  }

  saveVerdict(input: {
    reviewId: string;
    rowId: string;
    verdict: string | null;
    tags: string[];
    comment: string;
    stepComments: StepComment[];
    now?: number;
  }): { verdict: VerdictRecord; tags: string[]; sidecarPath: string | null } {
    const existing = this.getRecord(input.reviewId);
    if (!existing) {
      throw new Error(`Dataset review "${input.reviewId}" not found.`);
    }
    const rowExists = existing.view.rows.some((r) => r.id === input.rowId);
    if (!rowExists) {
      throw new Error(`Row "${input.rowId}" does not exist in review "${input.reviewId}".`);
    }

    const now = input.now ?? Date.now();
    const cleanTags = [...new Set(input.tags.map((t) => t.trim()).filter(Boolean))];
    const normalizedVerdict = input.verdict === null ? null : (normalizeVerdict(input.verdict, existing.view.gradingMode) ?? input.verdict.trim());
    const cleanStepComments = input.stepComments
      .map((sc) => ({
        stepIndex: sc.stepIndex,
        text: sc.text.trim(),
        createdAt: sc.createdAt || now,
      }))
      .filter((sc) => sc.text.length > 0);

    this.db
      .prepare(
        `INSERT INTO dataset_review_verdicts (
           review_id, row_id, verdict, tags_json, comment, step_comments_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (review_id, row_id) DO UPDATE SET
           verdict = excluded.verdict,
           tags_json = excluded.tags_json,
           comment = excluded.comment,
           step_comments_json = excluded.step_comments_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.reviewId,
        input.rowId,
        normalizedVerdict,
        JSON.stringify(cleanTags),
        input.comment,
        JSON.stringify(cleanStepComments),
        now,
      );

    // Merge newly created tags onto the review's tag palette.
    const mergedTags = [...existing.view.tags];
    for (const tag of cleanTags) {
      if (!mergedTags.includes(tag)) mergedTags.push(tag);
    }

    this.db
      .prepare(`UPDATE dataset_reviews SET tags_json = ?, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(mergedTags), now, input.reviewId);

    const saved: VerdictRecord = {
      rowId: input.rowId,
      verdict: normalizedVerdict,
      tags: cleanTags,
      comment: input.comment,
      stepComments: cleanStepComments,
      updatedAt: now,
    };

    const allVerdicts: VerdictRecord[] = Object.values({
      ...existing.view.verdicts,
      [input.rowId]: saved,
    });
    const sidecarPath = safeWriteSidecar(
      existing.view.sourcePath,
      existing.rootDir,
      input.reviewId,
      allVerdicts,
      this.warn,
    );

    return { verdict: saved, tags: mergedTags, sidecarPath };
  }

  setBlind(reviewId: string, blind: boolean, now = Date.now()): boolean {
    const existing = this.db
      .prepare(`SELECT id FROM dataset_reviews WHERE id = ?`)
      .get(reviewId) as { id: string } | undefined;
    if (!existing) {
      throw new Error(`Dataset review "${reviewId}" not found.`);
    }
    this.db
      .prepare(`UPDATE dataset_reviews SET blind = ?, updated_at = ? WHERE id = ?`)
      .run(blind ? 1 : 0, now, reviewId);
    return blind;
  }
}

/** Builds a structured Markdown feedback summary for sending back to the thread. */
export function buildFeedbackSummary(review: DatasetReviewView, sidecarPath: string | null): string {
  const stats = computeReviewStats(review.rows, review.verdicts, review.gradingMode);
  const lines: string[] = [];

  lines.push(`## Dataset Review: ${review.title}`);
  const metaParts = [
    `Stage: \`${review.stage}\``,
    `Mode: \`${review.gradingMode}\``,
    `Reviewed: **${stats.reviewed}/${stats.total}**`,
  ];
  if (stats.agreementPct !== null) {
    metaParts.push(`Judge agreement: **${stats.agreementPct}%** (${stats.agreed}/${stats.compared})`);
  }
  lines.push(metaParts.join(" · "));

  // Verdict counts
  const verdictCounts = new Map<string, number>();
  const tagCounts = new Map<string, number>();
  for (const row of review.rows) {
    const v = review.verdicts[row.id];
    if (!v) continue;
    if (v.verdict) {
      const label = formatVerdictLabel(v.verdict, review.gradingMode);
      verdictCounts.set(label, (verdictCounts.get(label) ?? 0) + 1);
    }
    for (const tag of v.tags) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }

  if (verdictCounts.size > 0) {
    const breakdown = [...verdictCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([label, count]) => `${label}: ${count}`)
      .join(" · ");
    lines.push(`Verdicts: ${breakdown}`);
  }

  if (tagCounts.size > 0) {
    lines.push("");
    lines.push("### Top failure tags");
    const topTags = [...tagCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    for (const [tag, count] of topTags) {
      lines.push(`- \`${tag}\`: ${count}`);
    }
  }

  const rowNotes: string[] = [];
  for (const row of review.rows) {
    const v = review.verdicts[row.id];
    if (!v) continue;
    const agreement = rowAgreement(row, v, review.gradingMode);
    const hasDetails = agreement === "disagreed" || v.comment.trim().length > 0 || v.tags.length > 0 || v.stepComments.length > 0;
    if (!hasDetails) continue;

    const humanLabel = formatVerdictLabel(v.verdict, review.gradingMode);
    const judgePart = agreement === "disagreed"
      ? ` vs judge ${formatVerdictLabel(row.judge?.verdict ?? (row.judge?.score !== undefined ? String(row.judge.score) : undefined), review.gradingMode)} — disagreed`
      : "";
    const tagPart = v.tags.length > 0 ? ` [${v.tags.join(", ")}]` : "";
    const commentPart = v.comment.trim() ? `: ${v.comment.trim()}` : "";
    rowNotes.push(`- **${row.id}** (${humanLabel}${judgePart})${tagPart}${commentPart}`);
    for (const sc of v.stepComments) {
      rowNotes.push(`  - @step #${sc.stepIndex + 1}: ${sc.text}`);
    }
  }

  if (rowNotes.length > 0) {
    lines.push("");
    lines.push("### Notes & disagreements");
    lines.push(...rowNotes);
  }

  if (sidecarPath) {
    lines.push("");
    lines.push(`Sidecar JSONL: \`${sidecarPath}\``);
  }

  return lines.join("\n");
}

export const datasetReviewToolParams = z.object({
  path: z.string().trim().min(1).max(4096).optional().describe("Local path to a .jsonl file, .json file, or directory of images/datasets."),
  rows: z.array(z.record(z.string(), z.unknown())).min(1).max(200).optional().describe("Inline array of dataset row objects (alternative to `path`)."),
  title: z.string().trim().min(1).max(200).optional().describe("Display title for the dataset review."),
  stage: datasetStageSchema.optional().describe("Stage layout: pair, transcript, single, or custom (auto-inferred when omitted)."),
  gradingMode: gradingModeSchema.optional().describe("Grading dock mode: pairwise, binary, or rubric (auto-inferred when omitted)."),
  blind: z.boolean().optional().describe("Hide candidate labels and judge outcomes until each row is voted on (defaults to true)."),
  limit: z.number().int().min(1).max(200).optional().describe("Maximum rows to load (default 50, max 200)."),
  tags: z.array(z.string().trim().min(1).max(80)).max(50).optional().describe("Initial failure-mode tag chips."),
  rendererHtml: z.string().max(400_000).optional().describe("Custom HTML renderer for the `custom` stage (receives `{ type: 'dataset-review:row', row, blind }` via postMessage)."),
});

export interface SetupDatasetReviewDeps {
  bb: BbPluginApi;
  db: Database;
  refuseAsk: RefuseAsk;
  /** When true, caller invokes returned `registerTool()` later to preserve tool registration order. */
  deferTool?: boolean;
}

export function setupDatasetReview({ bb, db, refuseAsk, deferTool = false }: SetupDatasetReviewDeps) {
  const warn = (message: string) => {
    bb.log?.warn?.(message);
  };
  const store = new DatasetReviewStore(db, warn);

  // Strict token-gated local asset route: never serves arbitrary paths from query params.
  bb.http.route("GET", "/dataset-review/asset", (context) => {
    const reviewId = context.req.query("reviewId") ?? "";
    const token = context.req.query("token") ?? "";
    if (!isReviewId(reviewId) || !TOKEN_PATTERN.test(token)) {
      return context.text("Not found", 404);
    }
    const record = store.getRecord(reviewId);
    if (!record || !record.rootDir) {
      return context.text("Not found", 404);
    }
    const entry = Object.hasOwn(record.assetMap, token) ? record.assetMap[token] : undefined;
    if (!entry) {
      return context.text("Not found", 404);
    }

    // Re-validate containment on read in case a symlink or file changed on disk.
    let realAsset: string;
    let realRoot: string;
    try {
      realRoot = realpathSync(record.rootDir);
      realAsset = realpathSync(entry.path);
    } catch {
      return context.text("Not found", 404);
    }
    if (!isPathInside(realAsset, realRoot)) {
      return context.text("Forbidden", 403);
    }

    if (entry.kind === "image" && !ALLOWED_IMAGE_MIMES.has(entry.mime)) {
      return context.text("Unsupported media type", 415);
    }

    let assetStat: ReturnType<typeof statSync>;
    try {
      assetStat = statSync(realAsset);
    } catch {
      return context.text("Not found", 404);
    }
    if (!assetStat.isFile()) {
      return context.text("Not found", 404);
    }
    const maxBytes = entry.kind === "html" ? MAX_HTML_ASSET_BYTES : MAX_IMAGE_ASSET_BYTES;
    if (assetStat.size > maxBytes) {
      return context.text("Payload too large", 413);
    }

    let bytes: Buffer;
    try {
      bytes = readFileSync(realAsset);
    } catch {
      return context.text("Not found", 404);
    }

    const headers: Record<string, string> = {
      "content-type": entry.kind === "html" ? "text/html; charset=utf-8" : entry.mime,
      "x-content-type-options": "nosniff",
      "cache-control": "private, max-age=3600",
      "content-security-policy": entry.kind === "html" ? "sandbox" : "default-src 'none'; sandbox",
    };
    return serveBytes(new Uint8Array(bytes), headers);
  });

  // Agent tool: `dataset_review`
  let toolRegistered = false;
  const registerTool = () => {
    if (toolRegistered) return;
    toolRegistered = true;
    bb.agents.registerTool({
      name: "dataset_review",
      description:
        "Open an interactive Dataset Review Workbench session from a local .jsonl/.json/image directory or inline rows. "
        + "Supports pairwise visual/text comparison, agent transcript timeline with step-pinned notes, single output review, and custom HTML renderers. "
        + "Defaults to blind mode (candidate labels and judge outcomes stay hidden per row until voted on). "
        + "Returns a `::review{id=\"rev_…\"}` directive to include on its own line in your reply.",
      parameters: datasetReviewToolParams,
      execute: async (input, ctx) => {
        const reviewId = newReviewId();
        const loaded = loadDataset({
          reviewId,
          path: input.path,
          rows: input.rows,
          title: input.title,
          stage: input.stage,
          gradingMode: input.gradingMode,
          limit: input.limit,
          rendererHtml: input.rendererHtml,
        });

        const blind = input.blind ?? true;
        const view = store.create({
          id: reviewId,
          title: loaded.title,
          stage: loaded.stage,
          gradingMode: loaded.gradingMode,
          blind,
          sourcePath: loaded.sourcePath,
          rootDir: loaded.rootDir,
          threadId: ctx.threadId ?? null,
          tags: input.tags ?? [],
          rendererHtml: input.rendererHtml ?? null,
          rows: loaded.rows,
          assetMap: loaded.assetMap,
        });

        return JSON.stringify({
          reviewId: view.id,
          title: view.title,
          stage: view.stage,
          gradingMode: view.gradingMode,
          blind: view.blind,
          rowCount: view.rows.length,
          directive: `::review{id="${view.id}"}`,
        });
      },
    });
  };
  if (!deferTool) registerTool();

  const rpc = {
    "datasetReview.get": ({ reviewId }: { reviewId: string }) => {
      return { review: store.get(reviewId) };
    },
    "datasetReview.list": ({ limit }: { limit?: number }) => {
      return { reviews: store.list(limit ?? 50) };
    },
    "datasetReview.saveVerdict": (input: {
      reviewId: string;
      rowId: string;
      verdict: string | null;
      tags: string[];
      comment: string;
      stepComments: StepComment[];
    }) => {
      const { verdict, tags } = store.saveVerdict(input);
      return { verdict, tags };
    },
    "datasetReview.setBlind": ({ reviewId, blind }: { reviewId: string; blind: boolean }) => {
      return { blind: store.setBlind(reviewId, blind) };
    },
    "datasetReview.sendFeedback": async ({ reviewId, threadId }: { reviewId: string; threadId?: string }) => {
      const record = store.getRecord(reviewId);
      if (!record) {
        throw new Error(`Dataset review "${reviewId}" not found.`);
      }
      const review = record.view;
      const targetThreadId = (threadId ?? review.threadId ?? "").trim();
      if (!targetThreadId) {
        throw new Error("No target thread is associated with this dataset review.");
      }

      await refuseAsk(targetThreadId, "it cannot receive dataset review feedback");

      // Verify thread exists and is neither archived, deleted, nor hidden before sending.
      interface ThreadRecord {
        id: string;
        archivedAt?: number | null;
        deletedAt?: number | null;
        visibility?: string | null;
      }
      const threadsApi = bb.sdk.threads as unknown as {
        get?: (args: { threadId: string }) => Promise<ThreadRecord | null>;
        list?: () => Promise<ThreadRecord[]>;
        send: (args: Record<string, unknown>) => Promise<unknown>;
      };
      let found: ThreadRecord | null = null;
      if (typeof threadsApi.get === "function") {
        found = await threadsApi.get({ threadId: targetThreadId }).catch(() => null);
      } else if (typeof threadsApi.list === "function") {
        const list = await threadsApi.list().catch(() => []);
        found = list.find((t) => t.id === targetThreadId) ?? null;
      }
      if (!found) {
        throw new Error(`Target thread "${targetThreadId}" does not exist.`);
      }
      if (found.archivedAt != null) {
        throw new Error(`Target thread "${targetThreadId}" is archived.`);
      }
      if (found.deletedAt != null) {
        throw new Error(`Target thread "${targetThreadId}" is deleted.`);
      }
      // Note: Bot Main threads and Bot conversations use visibility: "hidden" in BB
      // (so they render in Studio's Bot sidebar rather than BB's project list), so
      // hidden threads must be allowed as feedback targets.

      // Ensure sidecar is up to date when backed by a local file (error-isolated).
      const sidecarPath = safeWriteSidecar(
        review.sourcePath,
        record.rootDir,
        review.id,
        Object.values(review.verdicts),
        warn,
      );

      const summary = buildFeedbackSummary(review, sidecarPath);
      await threadsApi.send({
        threadId: targetThreadId,
        mode: "auto",
        input: [{ type: "text", text: summary, mentions: [] }],
      });

      return {
        sent: true,
        threadId: targetThreadId,
        summary,
        sidecarPath,
      };
    },
  };

  return { store, rpc, registerTool };
}
