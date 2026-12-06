import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { MODEL_FAMILIES, PERMISSION_MODES, ROUTER_ROLES } from "./shared";

export const routerRoleSchema = z.enum(ROUTER_ROLES);
export const modelFamilySchema = z.enum(MODEL_FAMILIES);
export const permissionModeSchema = z.enum(PERMISSION_MODES);

export const candidateCapabilitiesSchema = z.object({
  permissionModes: z.array(permissionModeSchema),
  fork: z.boolean(),
  vision: z.boolean(),
  web: z.boolean(),
  tools: z.boolean(),
  local: z.boolean(),
});

export const routerRequirementsSchema = z.object({
  permissionMode: permissionModeSchema.optional(),
  fork: z.boolean().optional(),
  vision: z.boolean().optional(),
  web: z.boolean().optional(),
  tools: z.boolean().optional(),
  local: z.boolean().optional(),
  allowedProviders: z.array(z.string().min(1).max(120)).max(32).optional(),
});
export type RouterRequirements = z.infer<typeof routerRequirementsSchema>;

export const candidateStateSchema = z.enum([
  "ready",
  "high_usage",
  "disabled",
  "not_installed",
  "signed_out",
  "error",
  "limited",
  "cooldown",
  "unreachable",
]);
export type CandidateState = z.infer<typeof candidateStateSchema>;

export const resolvedCandidateSchema = z.object({
  key: z.string(),
  providerId: z.string(),
  model: z.string(),
  label: z.string(),
  family: modelFamilySchema,
  usagePercent: z.number().nullable(),
  capabilities: candidateCapabilitiesSchema,
});
export type ResolvedCandidate = z.infer<typeof resolvedCandidateSchema>;

export const skippedCandidateSchema = z.object({
  key: z.string(),
  providerId: z.string(),
  model: z.string(),
  reason: z.string(),
});
export type SkippedCandidate = z.infer<typeof skippedCandidateSchema>;

export const routerResolveInputSchema = z.object({
  role: routerRoleSchema.optional(),
  prompt: z.string().max(100_000).optional(),
  caller: z.string().min(1).max(120).optional(),
  excludeFamily: modelFamilySchema.optional(),
  excludeFamilies: z.array(modelFamilySchema).max(16).optional(),
  strictExcludeFamily: z.boolean().optional(),
  requires: routerRequirementsSchema.optional(),
  dryRun: z.boolean().optional(),
});
export type RouterResolveInput = z.input<typeof routerResolveInputSchema>;

export const routerResolveOutputSchema = z.object({
  ok: z.boolean(),
  role: routerRoleSchema,
  candidate: resolvedCandidateSchema.nullable(),
  reason: z.string(),
  skipped: z.array(skippedCandidateSchema),
});
export type RouterResolveOutput = z.infer<typeof routerResolveOutputSchema>;

export const candidateStatusViewSchema = z.object({
  key: z.string(),
  providerId: z.string(),
  liveProviderId: z.string().nullable(),
  model: z.string(),
  liveModel: z.string().nullable(),
  label: z.string(),
  family: modelFamilySchema,
  enabled: z.boolean(),
  providerEnabled: z.boolean(),
  state: candidateStateSchema,
  usagePercent: z.number().nullable(),
  resetAt: z.number().nullable(),
  cooldownUntil: z.number().nullable(),
  cooldownReason: z.string().nullable(),
  capabilities: candidateCapabilitiesSchema,
});
export type CandidateStatusView = z.infer<typeof candidateStatusViewSchema>;

export const roleStatusViewSchema = z.object({
  role: routerRoleSchema,
  label: z.string(),
  customized: z.boolean(),
  candidates: z.array(candidateStatusViewSchema),
});
export type RoleStatusView = z.infer<typeof roleStatusViewSchema>;

export const routingLogEntrySchema = z.object({
  id: z.number(),
  createdAt: z.number(),
  caller: z.string(),
  role: routerRoleSchema,
  providerId: z.string().nullable(),
  model: z.string().nullable(),
  family: modelFamilySchema.nullable(),
  reason: z.string(),
  detail: z.record(z.string(), z.unknown()).nullable(),
});

export const routerStatusOutputSchema = z.object({
  checkedAt: z.number(),
  roles: z.array(roleStatusViewSchema),
  disabledTargets: z.array(z.string()),
  log: z.array(routingLogEntrySchema),
});
export type RouterStatusOutput = z.infer<typeof routerStatusOutputSchema>;

export const threadRouterStateSchema = z.object({
  threadId: z.string(),
  role: routerRoleSchema,
  pinned: z.boolean(),
  lastQuotaMigrationAt: z.number().nullable(),
  refusalTurnKey: z.string().nullable(),
  refusalRotations: z.number().int().min(0),
  updatedAt: z.number(),
});
export type ThreadRouterStateView = z.infer<typeof threadRouterStateSchema>;

export const routerContract = defineRpcContract({
  "router.resolve": {
    experimental_description: "Resolve the best eligible (providerId, model) candidate for a role given live capabilities, quota headroom, health, and cooldowns.",
    input: routerResolveInputSchema,
    output: routerResolveOutputSchema,
  },
  "router.status": {
    experimental_description: "Live Model Router status: per-role ordered candidates with headroom, reachability, cooldowns, overrides, and recent routing log.",
    input: z.object({ refresh: z.boolean().optional() }),
    output: routerStatusOutputSchema,
  },
  "router.setRoleOrder": {
    experimental_description: "Set a custom candidate priority order for a role, or pass an empty list to reset to built-in defaults.",
    input: z.object({
      role: routerRoleSchema,
      candidates: z.array(z.string().min(1).max(200)).max(32),
    }),
    output: z.object({
      role: routerRoleSchema,
      candidates: z.array(z.string()),
    }),
  },
  "router.setProviderEnabled": {
    experimental_description: "Enable or disable a provider (providerId) or specific candidate (providerId/model) for routing.",
    input: z.object({
      target: z.string().min(1).max(200),
      enabled: z.boolean(),
    }),
    output: z.object({
      target: z.string(),
      enabled: z.boolean(),
    }),
  },
  "router.log": {
    experimental_description: "Read recent Model Router decisions.",
    input: z.object({
      limit: z.number().int().min(1).max(200).optional(),
      role: routerRoleSchema.optional(),
    }),
    output: z.object({
      entries: z.array(routingLogEntrySchema),
    }),
  },
  "router.getThreadState": {
    experimental_description: "Read a thread's Model Router state (assigned role, manual pin, quota migration cooldown, refusal rotations).",
    input: z.object({
      threadId: z.string().min(1).max(200),
    }),
    output: threadRouterStateSchema,
  },
  "router.setThreadPinned": {
    experimental_description: "Pin or unpin a thread so the Model Router never auto-migrates pinned threads.",
    input: z.object({
      threadId: z.string().min(1).max(200),
      pinned: z.boolean(),
      role: routerRoleSchema.optional(),
    }),
    output: threadRouterStateSchema,
  },
  "router.setThreadRole": {
    experimental_description: "Assign a Model Router role to a thread.",
    input: z.object({
      threadId: z.string().min(1).max(200),
      role: routerRoleSchema,
    }),
    output: threadRouterStateSchema,
  },
});
