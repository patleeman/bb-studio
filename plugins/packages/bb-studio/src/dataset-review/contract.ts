// RPC contract schemas for dataset_review (spread into src/contract.ts).
import { z } from "zod";

export const datasetStageSchema = z.enum(["pair", "transcript", "single", "custom"]);
export const gradingModeSchema = z.enum(["pairwise", "binary", "rubric"]);
export const contentKindSchema = z.enum(["image", "html", "markdown", "code", "text"]);

export const candidateViewSchema = z.object({
  label: z.string().optional(),
  kind: contentKindSchema,
  text: z.string().optional(),
  assetUrl: z.string().optional(),
  html: z.string().optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
});

export const transcriptStepSchema = z.object({
  index: z.number().int().min(0),
  role: z.string(),
  name: z.string().optional(),
  text: z.string().optional(),
  args: z.string().optional(),
  output: z.string().optional(),
  error: z.string().optional(),
  latencyMs: z.number().optional(),
});

export const judgeInfoSchema = z.object({
  verdict: z.string().optional(),
  score: z.number().optional(),
  rationale: z.string().optional(),
  label: z.string().optional(),
});

export const datasetRowSchema = z.object({
  id: z.string(),
  label: z.string(),
  prompt: z.string().optional(),
  a: candidateViewSchema.optional(),
  b: candidateViewSchema.optional(),
  output: candidateViewSchema.optional(),
  reference: candidateViewSchema.optional(),
  steps: z.array(transcriptStepSchema).optional(),
  raw: z.record(z.string(), z.unknown()).optional(),
  judge: judgeInfoSchema.optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
});

export const stepCommentSchema = z.object({
  stepIndex: z.number().int().min(0),
  text: z.string().min(1).max(4000),
  createdAt: z.number(),
});

export const verdictRecordSchema = z.object({
  rowId: z.string().min(1).max(200),
  verdict: z.string().max(40).nullable(),
  tags: z.array(z.string().min(1).max(80)).max(50),
  comment: z.string().max(10_000),
  stepComments: z.array(stepCommentSchema).max(200),
  updatedAt: z.number(),
});

export const datasetReviewViewSchema = z.object({
  id: z.string(),
  title: z.string(),
  stage: datasetStageSchema,
  gradingMode: gradingModeSchema,
  blind: z.boolean(),
  sourcePath: z.string().nullable(),
  threadId: z.string().nullable(),
  tags: z.array(z.string()),
  rendererHtml: z.string().nullable(),
  rows: z.array(datasetRowSchema),
  verdicts: z.record(z.string(), verdictRecordSchema),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const datasetReviewSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  stage: datasetStageSchema,
  gradingMode: gradingModeSchema,
  blind: z.boolean(),
  rowCount: z.number().int().min(0),
  reviewedCount: z.number().int().min(0),
  agreedCount: z.number().int().min(0),
  judgeComparedCount: z.number().int().min(0),
  threadId: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const reviewIdSchema = z.string().regex(/^rev_[0-9a-f]{16}$/);

export const datasetReviewRpcSchemas = {
  "datasetReview.get": {
    input: z.object({ reviewId: reviewIdSchema }),
    output: z.object({ review: datasetReviewViewSchema.nullable() }),
  },
  "datasetReview.list": {
    input: z.object({ limit: z.number().int().min(1).max(100).optional() }),
    output: z.object({ reviews: z.array(datasetReviewSummarySchema) }),
  },
  "datasetReview.saveVerdict": {
    input: z.object({
      reviewId: reviewIdSchema,
      rowId: z.string().min(1).max(200),
      verdict: z.string().max(40).nullable(),
      tags: z.array(z.string().trim().min(1).max(80)).max(50),
      comment: z.string().max(10_000),
      stepComments: z.array(stepCommentSchema).max(200),
    }),
    output: z.object({
      verdict: verdictRecordSchema,
      tags: z.array(z.string()),
    }),
  },
  "datasetReview.setBlind": {
    input: z.object({
      reviewId: reviewIdSchema,
      blind: z.boolean(),
    }),
    output: z.object({ blind: z.boolean() }),
  },
  "datasetReview.sendFeedback": {
    input: z.object({
      reviewId: reviewIdSchema,
      threadId: z.string().min(1).max(200).optional(),
    }),
    output: z.object({
      sent: z.boolean(),
      threadId: z.string(),
      summary: z.string(),
      sidecarPath: z.string().nullable(),
    }),
  },
} as const;
