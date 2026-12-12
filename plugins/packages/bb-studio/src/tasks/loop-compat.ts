// Shared task trigger/owner/hold schemas and tiny helpers retained for tasks/automations.
import { z } from "zod";

export const trigger = z.object({
  type: z.enum(["none", "time", "event", "place"]),
  at: z.number().optional(),
  event: z.string().optional(),
  place: z.string().optional(),
  direction: z.enum(["arrive", "leave"]).optional(),
  label: z.string().trim().max(120).optional(),
});

export const loop = z.object({
  id: z.string(),
  title: z.string().trim().min(1).max(500),
  why: z.string(),
  source: z.object({ kind: z.string(), ref: z.string(), url: z.string().optional() }).nullable(),
  kind: z.enum(["do", "decide", "read", "waiting"]),
  options: z.array(z.string()),
  owner: z.string().regex(/^(patrick|cos|thread:.+)$/),
  trigger,
  priority: z.enum(["urgent", "normal", "low"]),
  push: z.boolean(),
  status: z.enum(["queued", "surfaced", "snoozed", "in_progress", "done", "dropped"]),
  due: z.number().nullable(),
  area: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  closedAt: z.number().nullable(),
  closedBy: z.string().nullable(),
});
export type Loop = z.infer<typeof loop>;

export const hold = z.object({ id: z.string(), reason: z.enum(["budget", "morning"]) });
export const ownerInfo = z.object({ owner: z.string(), name: z.string(), threadId: z.string().nullable() });
export const ownerText = (owner: string): string => (owner === "patrick" || owner === "user" ? "the user" : owner);
export const placeKey = (name: string): string => name.trim().toLowerCase();

type ThreadLike = { title?: string | null; titleFallback?: string | null; archivedAt?: number | null; deletedAt?: number | null };
export function threadOwner(owner: string, thread: ThreadLike | null): z.infer<typeof ownerInfo> {
  const threadId = owner.slice("thread:".length);
  if (!thread || thread.deletedAt) return { owner, name: "A thread that was removed", threadId: null };
  const title = (thread.title || thread.titleFallback || "").trim() || "Untitled thread";
  return { owner, name: thread.archivedAt ? `${title} (archived)` : title, threadId };
}
