// Shared model selection schema and hidden-session title prefix.
// Imported by both frontend and server code; keep free of Node/root-SDK imports.
import { z } from "zod";

const id = z.string().trim().min(1).max(200);

/** A caller's explicit provider/model choice for one-shot background model calls. */
export const modelSelectionSchema = z.object({
  providerId: z.string().trim().min(1).max(100),
  model: id,
  reasoningLevel: z.enum(["none", "low", "medium", "high", "xhigh", "max", "ultra", "ultracode"]).nullable(),
  serviceTier: z.string().trim().min(1).max(100).optional(),
}).strict();
export type ModelSelection = z.infer<typeof modelSelectionSchema>;

/** Prefix on hidden one-shot model threads spawned by Studio (excluded from agent tools, live activity, and provider moves). */
export const sessionTitlePrefix = "Studio Decisions · ";
