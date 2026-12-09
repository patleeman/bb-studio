// Shared types, URLs, and pure helpers for dataset_review (server + frontend).

export const REVIEW_ID_PATTERN = /^rev_[0-9a-f]{16}$/;
export const REVIEWS_SUBPATH = "reviews";
export const DATASET_REVIEW_TOOLS = ["dataset_review"] as const;

export type DatasetStage = "pair" | "transcript" | "single" | "custom";
export type GradingMode = "pairwise" | "binary" | "rubric";
export type ContentKind = "image" | "html" | "markdown" | "code" | "text";

export interface CandidateView {
  label?: string;
  kind: ContentKind;
  text?: string;
  assetUrl?: string;
  html?: string;
  meta?: Record<string, unknown>;
}

export interface TranscriptStep {
  index: number;
  role: string;
  name?: string;
  text?: string;
  args?: string;
  output?: string;
  error?: string;
  latencyMs?: number;
}

export interface JudgeInfo {
  verdict?: string;
  score?: number;
  rationale?: string;
  label?: string;
}

export interface DatasetRow {
  id: string;
  label: string;
  prompt?: string;
  a?: CandidateView;
  b?: CandidateView;
  output?: CandidateView;
  reference?: CandidateView;
  steps?: TranscriptStep[];
  raw?: Record<string, unknown>;
  judge?: JudgeInfo;
  meta?: Record<string, unknown>;
}

export interface StepComment {
  stepIndex: number;
  text: string;
  createdAt: number;
}

export interface VerdictRecord {
  rowId: string;
  verdict: string | null;
  tags: string[];
  comment: string;
  stepComments: StepComment[];
  updatedAt: number;
}

export interface DatasetReviewView {
  id: string;
  title: string;
  stage: DatasetStage;
  gradingMode: GradingMode;
  blind: boolean;
  sourcePath: string | null;
  threadId: string | null;
  tags: string[];
  rendererHtml: string | null;
  rows: DatasetRow[];
  verdicts: Record<string, VerdictRecord>;
  createdAt: number;
  updatedAt: number;
}

export interface DatasetReviewSummary {
  id: string;
  title: string;
  stage: DatasetStage;
  gradingMode: GradingMode;
  blind: boolean;
  rowCount: number;
  reviewedCount: number;
  agreedCount: number;
  judgeComparedCount: number;
  threadId: string | null;
  createdAt: number;
  updatedAt: number;
}

export function isReviewId(value: string): boolean {
  return REVIEW_ID_PATTERN.test(value);
}

export function reviewHref(id: string): string {
  return `/plugins/studio/studio/${REVIEWS_SUBPATH}/${encodeURIComponent(id)}`;
}

export function datasetReviewAssetUrl(reviewId: string, token: string): string {
  return `/api/v1/plugins/studio/http/dataset-review/asset?reviewId=${encodeURIComponent(reviewId)}&token=${encodeURIComponent(token)}`;
}

/** Normalizes a human or judge verdict to a canonical token for comparison. */
export function normalizeVerdict(raw: string | number | null | undefined, mode: GradingMode): string | null {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim().toLowerCase();
  if (!text) return null;
  if (text === "skip" || text === "skipped") return "skip";
  if (mode === "pairwise") {
    if (text === "a" || text === "a_wins" || text === "left" || text === "chosen" || text === "candidate_a" || text === "candidatea") return "a";
    if (text === "b" || text === "b_wins" || text === "right" || text === "rejected" || text === "candidate_b" || text === "candidateb") return "b";
    if (text === "tie" || text === "draw" || text === "equal" || text === "both") return "tie";
    return text;
  }
  if (mode === "binary") {
    if (text === "pass" || text === "passed" || text === "true" || text === "yes" || text === "1" || text === "ok" || text === "good") return "pass";
    if (text === "fail" || text === "failed" || text === "false" || text === "no" || text === "0" || text === "bad") return "fail";
    return text;
  }
  // rubric: 1-5
  if (/^[1-5]$/.test(text)) return text;
  return text;
}

export type AgreementState = "agreed" | "disagreed" | null;

/**
 * Compares a human verdict with a row's judge verdict.
 * Returns null when either side is missing or the human skipped the row.
 */
export function rowAgreement(row: DatasetRow, verdict: VerdictRecord | undefined, mode: GradingMode): AgreementState {
  const human = normalizeVerdict(verdict?.verdict, mode);
  if (!human || human === "skip") return null;
  const judgeRaw = row.judge?.verdict ?? (mode === "rubric" && row.judge?.score !== undefined ? String(Math.round(row.judge.score)) : undefined);
  const judge = normalizeVerdict(judgeRaw, mode);
  if (!judge) return null;
  return human === judge ? "agreed" : "disagreed";
}

export function hasHumanVerdict(verdict: VerdictRecord | undefined): boolean {
  return Boolean(verdict?.verdict && verdict.verdict.trim().length > 0);
}

/**
 * Computes progress and judge agreement stats across a review's rows.
 * Only rows with a human verdict count toward reviewedCount and agreement.
 */
export function computeReviewStats(
  rows: readonly DatasetRow[],
  verdicts: Readonly<Record<string, VerdictRecord>>,
  mode: GradingMode,
): {
  total: number;
  reviewed: number;
  agreed: number;
  compared: number;
  agreementPct: number | null;
} {
  let reviewed = 0;
  let agreed = 0;
  let compared = 0;
  for (const row of rows) {
    const v = verdicts[row.id];
    if (hasHumanVerdict(v)) reviewed++;
    const state = rowAgreement(row, v, mode);
    if (state !== null) {
      compared++;
      if (state === "agreed") agreed++;
    }
  }
  return {
    total: rows.length,
    reviewed,
    agreed,
    compared,
    agreementPct: compared > 0 ? Math.round((agreed / compared) * 100) : null,
  };
}

/** Compact stage·mode badge text (e.g. "pair · visual", "transcript · binary", "single · code", "custom"). */
export function stageModeBadge(stage: DatasetStage, mode: GradingMode, rows: readonly DatasetRow[]): string {
  if (stage === "custom") return "custom";
  if (stage === "pair") {
    const hasVisual = rows.some((r) => r.a?.kind === "image" || r.b?.kind === "image" || r.a?.kind === "html" || r.b?.kind === "html");
    return hasVisual ? "pair · visual" : `pair · ${mode}`;
  }
  if (stage === "single") {
    const hasCode = rows.some((r) => r.output?.kind === "code");
    return hasCode ? "single · code" : `single · ${mode}`;
  }
  return `${stage} · ${mode}`;
}

/** Whether judge & candidate identity should be hidden for a given row. */
export function isRowBlind(reviewBlind: boolean, verdict: VerdictRecord | undefined): boolean {
  return reviewBlind && !hasHumanVerdict(verdict);
}

export function formatVerdictLabel(verdict: string | null | undefined, mode: GradingMode): string {
  if (!verdict) return "—";
  const norm = normalizeVerdict(verdict, mode) ?? verdict;
  if (norm === "a") return "A wins";
  if (norm === "b") return "B wins";
  if (norm === "tie") return "Tie";
  if (norm === "pass") return "Pass";
  if (norm === "fail") return "Fail";
  if (norm === "skip") return "Skip";
  if (/^[1-5]$/.test(norm)) return `${norm}/5`;
  return verdict;
}
