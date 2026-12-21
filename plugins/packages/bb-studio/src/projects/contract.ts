import { z } from "zod";

const projectId = z.string().min(1).max(120);
const threadId = z.string().min(1).max(200);

export const studioProjectThreadView = z.object({
  threadId: z.string(),
  title: z.string(),
  botId: z.string().nullable(),
  botName: z.string().nullable(),
  status: z.enum(["running", "needs-you", "failed", "idle"]),
  unread: z.boolean(),
  updatedAt: z.number(),
  latest: z.string().nullable(),
  attachedAt: z.number(),
});

export const studioProjectItemView = z.object({
  itemKey: z.string(),
  pluginId: z.string(),
  itemId: z.string(),
  title: z.string(),
  kind: z.string(),
  updatedAt: z.number().nullable(),
  attachedAt: z.number(),
});

export const studioProjectRepoView = z.object({
  bbProjectId: z.string(),
  repoName: z.string(),
  repoPath: z.string().nullable(),
  attachedAt: z.number(),
});

export const studioProjectWorklogView = z.object({
  id: z.string(),
  projectId: z.string(),
  threadId: z.string().nullable(),
  botId: z.string().nullable(),
  botName: z.string().nullable(),
  summary: z.string(),
  createdAt: z.number(),
});

export const studioProjectSummary = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  icon: z.string().nullable(),
  color: z.string().nullable(),
  statusSummary: z.string(),
  briefPageId: z.string().nullable(),
  archivedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  runningCount: z.number().int().min(0),
  needsYouCount: z.number().int().min(0),
  failedCount: z.number().int().min(0),
  unreadCount: z.number().int().min(0),
  threadCount: z.number().int().min(0),
  itemCount: z.number().int().min(0),
  repoCount: z.number().int().min(0),
  threads: z.array(studioProjectThreadView),
  groupIds: z.array(z.string()),
});

export const studioProjectDetail = studioProjectSummary.extend({
  brief: z.string(),
  items: z.array(studioProjectItemView),
  repos: z.array(studioProjectRepoView),
  worklog: z.array(studioProjectWorklogView),
});

export const studioProjectRef = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  icon: z.string().nullable(),
  color: z.string().nullable(),
});

export type StudioProjectSummary = z.infer<typeof studioProjectSummary>;
export type StudioProjectDetail = z.infer<typeof studioProjectDetail>;
export type StudioProjectRef = z.infer<typeof studioProjectRef>;
export type StudioProjectThreadView = z.infer<typeof studioProjectThreadView>;
export type StudioProjectItemView = z.infer<typeof studioProjectItemView>;
export type StudioProjectRepoView = z.infer<typeof studioProjectRepoView>;
export type StudioProjectWorklogView = z.infer<typeof studioProjectWorklogView>;

export const studioProjectsSchemas = {
  /** Lists Studio Projects (Mission Control summaries + live threads across all Bots). */
  studio_projects_list: {
    input: z.object({ includeArchived: z.boolean().optional() }),
    output: z.object({
      projects: z.array(studioProjectSummary),
      importableTagCount: z.number().int().min(0),
    }),
  },
  /** Full Mission Control + Context detail for one Studio Project. */
  studio_projects_get: {
    input: z.object({ projectId }),
    output: z.object({ project: studioProjectDetail.nullable() }),
  },
  /** Creates a new Studio Project (Context Hub). */
  studio_projects_create: {
    input: z.object({
      name: z.string().trim().min(1).max(120),
      icon: z.string().trim().max(16).nullable().optional(),
      color: z.string().trim().max(32).nullable().optional(),
      brief: z.string().max(40_000).optional(),
      statusSummary: z.string().max(1_000).optional(),
    }),
    output: z.object({ project: studioProjectDetail }),
  },
  /** Updates a Studio Project's name, icon, color, statusSummary, brief, or briefPageId. */
  studio_projects_update: {
    input: z.object({
      projectId,
      name: z.string().trim().min(1).max(120).optional(),
      icon: z.string().trim().max(16).nullable().optional(),
      color: z.string().trim().max(32).nullable().optional(),
      statusSummary: z.string().max(1_000).optional(),
      brief: z.string().max(40_000).optional(),
      briefPageId: z.string().max(200).nullable().optional(),
    }),
    output: z.object({ project: studioProjectDetail }),
  },
  /** Archives or unarchives a Studio Project. */
  studio_projects_archive: {
    input: z.object({ projectId, archived: z.boolean() }),
    output: z.object({ ok: z.literal(true) }),
  },
  /** Permanently deletes a Studio Project (keeps all underlying threads, docs, and repos). */
  studio_projects_delete: {
    input: z.object({ projectId }),
    output: z.object({ ok: z.literal(true) }),
  },
  /** Attaches a thread to a Studio Project (many-to-many). */
  studio_projects_attach_thread: {
    input: z.object({ projectId, threadId }),
    output: z.object({ ok: z.literal(true) }),
  },
  /** Detaches a thread from a Studio Project. */
  studio_projects_detach_thread: {
    input: z.object({ projectId, threadId }),
    output: z.object({ ok: z.literal(true) }),
  },
  /** Lists Studio Projects attached to a given thread (for composer pills & iOS chips). */
  studio_projects_for_thread: {
    input: z.object({ threadId }),
    output: z.object({ projects: z.array(studioProjectRef) }),
  },
  /** Attaches a Studio item (pluginId:itemId) to a Project. */
  studio_projects_attach_item: {
    input: z.object({ projectId, itemKey: z.string().min(1).max(240) }),
    output: z.object({ ok: z.literal(true) }),
  },
  /** Detaches a Studio item from a Project. */
  studio_projects_detach_item: {
    input: z.object({ projectId, itemKey: z.string().min(1).max(240) }),
    output: z.object({ ok: z.literal(true) }),
  },
  /** Links a BB git-repo project to a Studio Project (0, 1, or many). */
  studio_projects_attach_repo: {
    input: z.object({
      projectId,
      bbProjectId: z.string().min(1).max(200),
      repoName: z.string().trim().min(1).max(200),
      repoPath: z.string().max(1000).nullable().optional(),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  /** Unlinks a BB git-repo project from a Studio Project. */
  studio_projects_detach_repo: {
    input: z.object({ projectId, bbProjectId: z.string().min(1).max(200) }),
    output: z.object({ ok: z.literal(true) }),
  },
  /** Appends an entry to a Project's worklog (and optionally updates statusSummary). */
  studio_projects_log_work: {
    input: z.object({
      projectId,
      summary: z.string().trim().min(1).max(1_000),
      threadId: threadId.optional(),
      botId: z.string().max(120).optional(),
      statusSummary: z.string().max(1_000).optional(),
    }),
    output: z.object({ entry: studioProjectWorklogView }),
  },
  /** Promotes existing Studio tags (and their tagged items) into Studio Projects. */
  studio_projects_import_tags: {
    input: z.object({}),
    output: z.object({ created: z.number().int().min(0), linkedItems: z.number().int().min(0) }),
  },
  /** Triggers an immediate local llmgw refresh of a Project's Current Status summary. */
  studio_projects_refresh_status: {
    input: z.object({ projectId }),
    output: z.object({ statusSummary: z.string() }),
  },
} as const;
