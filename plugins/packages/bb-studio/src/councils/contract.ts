import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const councilMemberSpec = z.object({
  id: z.string().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(60),
  providerId: z.string().trim().min(1).max(60),
  model: z.string().trim().min(1).max(120).nullable().optional(),
  reasoningLevel: z.string().trim().min(1).max(40).nullable().optional(),
  instructions: z.string().max(4000).nullable().optional(),
});
export type CouncilMemberSpec = z.infer<typeof councilMemberSpec>;

export const councilPreset = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  members: z.array(councilMemberSpec.extend({ id: z.string() })),
  isDefault: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type CouncilPreset = z.infer<typeof councilPreset>;

export const councilTimelineEntry = z.object({
  id: z.string(),
  kind: z.enum(["user", "assistant", "work", "turn", "system"]),
  text: z.string(),
  title: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  summaryCount: z.number().int().nullable().optional(),
  workKind: z.string().nullable().optional(),
  toolName: z.string().nullable().optional(),
  command: z.string().nullable().optional(),
  createdAt: z.number().nullable().optional(),
});
export type CouncilTimelineEntry = z.infer<typeof councilTimelineEntry>;

export const councilMemberState = z.object({
  id: z.string(),
  councilId: z.string(),
  position: z.number().int(),
  name: z.string(),
  providerId: z.string(),
  model: z.string().nullable(),
  reasoningLevel: z.string().nullable(),
  instructions: z.string().nullable(),
  threadId: z.string().nullable(),
  status: z.enum(["idle", "running", "needs_input", "error"]),
  latestText: z.string().nullable(),
  updatedAt: z.number(),
  timeline: z.array(councilTimelineEntry).optional(),
  pendingInteractions: z.number().int().optional(),
});
export type CouncilMemberState = z.infer<typeof councilMemberState>;

export const councilSummary = z.object({
  id: z.string(),
  title: z.string(),
  presetId: z.string().nullable(),
  projectId: z.string().nullable(),
  botId: z.string().nullable(),
  archivedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  memberCount: z.number().int(),
  runningCount: z.number().int(),
  needsInputCount: z.number().int(),
  members: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      providerId: z.string(),
      model: z.string().nullable(),
      status: z.enum(["idle", "running", "needs_input", "error"]),
    }),
  ),
});
export type CouncilSummary = z.infer<typeof councilSummary>;

export const councilSynthesis = z.object({
  id: z.string(),
  councilId: z.string(),
  roundKey: z.string(),
  status: z.enum(["running", "ready", "error"]),
  content: z.string().nullable(),
  threadId: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type CouncilSynthesis = z.infer<typeof councilSynthesis>;

export const councilDetail = z.object({
  id: z.string(),
  title: z.string(),
  presetId: z.string().nullable(),
  projectId: z.string().nullable(),
  botId: z.string().nullable(),
  archivedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  members: z.array(councilMemberState),
  syntheses: z.array(councilSynthesis).optional(),
});
export type CouncilDetail = z.infer<typeof councilDetail>;

export const councilProviderOption = z.object({
  id: z.string(),
  name: z.string(),
  models: z.array(z.string()),
});
export type CouncilProviderOption = z.infer<typeof councilProviderOption>;

export const councilsContract = defineRpcContract({
  "councils.presets": {
    input: z.object({}).optional(),
    output: z.object({
      presets: z.array(councilPreset),
      providers: z.array(councilProviderOption),
    }),
  },
  "councils.presetSave": {
    input: z.object({
      id: z.string().optional(),
      name: z.string().trim().min(1).max(80),
      description: z.string().max(400).optional(),
      isDefault: z.boolean().optional(),
      members: z.array(councilMemberSpec).min(1).max(8),
    }),
    output: z.object({ preset: councilPreset }),
  },
  "councils.presetDelete": {
    input: z.object({ id: z.string().min(1) }),
    output: z.object({ ok: z.boolean() }),
  },
  "councils.list": {
    input: z.object({ archived: z.boolean().optional() }).optional(),
    output: z.object({ councils: z.array(councilSummary) }),
  },
  "councils.get": {
    input: z.object({ councilId: z.string().min(1), includeTimelines: z.boolean().optional() }),
    output: z.object({ council: councilDetail.nullable() }),
  },
  "councils.convene": {
    input: z.object({
      title: z.string().trim().max(160).optional(),
      prompt: z.string().trim().min(1).max(40_000),
      input: z.array(z.any()).optional(),
      presetId: z.string().optional(),
      members: z.array(councilMemberSpec).min(1).max(8).optional(),
      projectId: z.string().nullable().optional(),
      botId: z.string().nullable().optional(),
    }),
    output: z.object({ council: councilDetail }),
  },
  "councils.message": {
    input: z.object({
      councilId: z.string().min(1),
      text: z.string().trim().min(1).max(40_000),
      input: z.array(z.any()).optional(),
      targets: z.array(z.string()).optional(),
      mode: z.enum(["auto", "queue-if-active", "steer"]).optional(),
    }),
    output: z.object({ council: councilDetail }),
  },
  "councils.stop": {
    input: z.object({ councilId: z.string().min(1) }),
    output: z.object({ council: councilDetail }),
  },
  "councils.transcribe": {
    input: z.object({
      audioBase64: z.string().min(1),
      mimeType: z.string().min(1).max(100),
    }),
    output: z.object({ text: z.string() }),
  },
  "councils.crossCheck": {
    input: z.object({
      councilId: z.string().min(1),
      prompt: z.string().max(4000).optional(),
    }),
    output: z.object({ council: councilDetail }),
  },
  "councils.synthesize": {
    input: z.object({
      councilId: z.string().min(1),
      force: z.boolean().optional(),
    }),
    output: z.object({ council: councilDetail }),
  },
  "councils.memberAdd": {
    input: z.object({
      councilId: z.string().min(1),
      member: councilMemberSpec,
      catchUpPrompt: z.string().max(4000).optional(),
    }),
    output: z.object({ council: councilDetail }),
  },
  "councils.memberRemove": {
    input: z.object({
      councilId: z.string().min(1),
      memberId: z.string().min(1),
    }),
    output: z.object({ council: councilDetail }),
  },
  "councils.archive": {
    input: z.object({ councilId: z.string().min(1), archived: z.boolean().optional() }),
    output: z.object({ ok: z.boolean() }),
  },
  "councils.delete": {
    input: z.object({ councilId: z.string().min(1) }),
    output: z.object({ ok: z.boolean() }),
  },
});
