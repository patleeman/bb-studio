import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const AREA_OUTCOMES = ["ok", "flagged", "broken"] as const;
export const AREA_STATUSES = ["ok", "flagged", "broken", "unknown"] as const;
export type AreaOutcome = (typeof AREA_OUTCOMES)[number];
export type AreaStatus = (typeof AREA_STATUSES)[number];

export const KEEP_AREA_RUNS = 30;
export const MAX_OPEN_ITEMS = 30;
export const STATUS_FILE = "status.json";
export const LINE_MAX = 300;
export const NOW_MAX = 400;

export const openItem = z.object({
  title: z.string().min(1).max(200),
  since: z.string().max(40).nullable(),
  sinceAt: z.number().nullable(),
  needsUser: z.boolean(),
  taskId: z.string().nullable(),
});
export type OpenItem = z.infer<typeof openItem>;

/**
 * What Handled did to the task behind an area's open item (Areas.handleItem,
 * Areas.handleTask): closed it now, found it closed already, found it gone,
 * or refused it: a task that isn't the user's, isn't tied to the area (a run
 * or finding of its schedules, or a task Studio made for its item), is a
 * schedule, or, asked by id, is behind no open item that needs the
 * user. A refusal changes nothing.
 */
export const AREA_TASK_CLOSE = ["closed", "already-closed", "missing", "refused"] as const;
export type AreaTaskClose = (typeof AREA_TASK_CLOSE)[number];

export const areaRun = z.object({
  at: z.number(),
  outcome: z.enum(AREA_OUTCOMES),
  line: z.string().max(LINE_MAX),
  taskId: z.string().nullable(),
});
export type AreaRun = z.infer<typeof areaRun>;

export const areaOwner = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("runner"), runnerId: z.string().min(1), thread: z.string().nullable() }),
  z.object({ kind: z.literal("lead"), thread: z.string().min(1) }),
  z.object({ kind: z.literal("bot"), botId: z.string().min(1) }),
]);
export type AreaOwner = z.infer<typeof areaOwner>;

export const statedStatus = z.object({
  status: z.enum(AREA_OUTCOMES),
  at: z.number(),
  from: z.enum(["file", "agent", "notes"]),
});

export const area = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(80),
  covers: z.string().max(300),
  owner: areaOwner,
  ownerName: z.string().max(120),
  cadence: z.string().max(120).nullable(),
  stated: statedStatus.nullable(),
  now: z.string().max(NOW_MAX).nullable(),
  open: z.array(openItem).max(MAX_OPEN_ITEMS),
  runs: z.array(areaRun).max(KEEP_AREA_RUNS),
  links: z.array(z.string().min(1)).max(20),
  statusFile: z.string().nullable(),
  file: z.object({ readAt: z.number(), mtime: z.number().nullable(), error: z.string().nullable() }).nullable(),
  notesMtime: z.number().nullable().default(null),
  levels: z.record(z.string(), z.enum(["log", "tell", "urgent"])),
  /**
   * The open items the user marked handled (areaItemRef → when), left off the
   * open list while the area still lists them; each is forgotten once the
   * area's open items drop it, so the same item listed again later shows.
   */
  handled: z.record(z.string(), z.number()).default({}),
  archived: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Area = z.infer<typeof area>;

export const areaView = z.object({
  id: z.string(),
  name: z.string(),
  covers: z.string(),
  owner: areaOwner,
  ownerName: z.string(),
  cadence: z.string().nullable(),
  status: z.enum(AREA_STATUSES),
  reason: z.string().nullable().describe("Why the status isn't the latest stated one: a missed run or a broken run"),
  now: z.string().nullable(),
  open: z.array(openItem),
  runs: z.array(areaRun).describe("Newest first"),
  lastRun: z.number().nullable(),
  nextRun: z.number().nullable(),
  nextLabel: z.string().nullable().describe("The schedule the next run belongs to, when the area has more than one"),
  paused: z.boolean(),
  links: z.array(z.string()),
  statusFile: z.string().nullable(),
  fileError: z.string().nullable(),
  updatedAt: z.number(),
});
export type AreaView = z.infer<typeof areaView>;

const fileOpenItem = z.object({
  title: z.string().trim().min(1).max(200),
  since: z.string().trim().max(40).nullish(),
  needsUser: z.boolean().optional().default(false),
  taskId: z.string().regex(/^(task|loop|wc)_[A-Za-z0-9_-]+$/).nullish(),
}).strict();

export const statusFile = z.object({
  status: z.enum(AREA_OUTCOMES),
  now: z.string().trim().min(1).max(NOW_MAX),
  open: z.array(fileOpenItem).max(MAX_OPEN_ITEMS).default([]),
  updatedAt: z.string().refine((value) => Number.isFinite(Date.parse(value)), "updatedAt must be an ISO date and time"),
}).strict();
export type StatusFile = z.infer<typeof statusFile>;

export const areaUpdateInput = z.object({
  area: z.string().trim().min(1).max(80).optional().describe("The area's id or name; leave out for your own area"),
  name: z.string().trim().min(1).max(80).optional().describe("Its name; needed when you make a new area"),
  covers: z.string().trim().max(300).optional().describe("What the area covers, one short line"),
  status: z.enum(AREA_OUTCOMES).optional().describe("ok, flagged (something needs a look) or broken (it can't do its job)"),
  now: z.string().trim().max(NOW_MAX).optional().describe("Where it stands, in one or two sentences"),
  open: z.array(z.object({
    title: z.string().trim().min(1).max(200),
    since: z.string().trim().max(40).optional().describe("YYYY-MM-DD when it opened"),
    needsUser: z.boolean().optional().describe("True when the user must act on it"),
    taskId: z.string().trim().min(1).optional(),
  })).max(MAX_OPEN_ITEMS).optional().describe("Every open item; replaces the list"),
  cadence: z.string().trim().max(120).optional().describe("How often it is looked after, when no schedule says so"),
  links: z.array(z.string().trim().min(1)).max(20).optional().describe("Schedules whose runs belong to this area: a runner, check-in or watcher id or its recurring task id"),
  owner: z.string().regex(/^(me|cos|thread:.+)$/).optional().describe("\"me\" to take the area over; the Bot can give it to \"cos\" or \"thread:<id>\""),
  archive: z.boolean().optional().describe("True to take the area off the list"),
});
export type AreaUpdateInput = z.infer<typeof areaUpdateInput>;

export const DASHBOARD_AREA_KINDS = ["engineering", "systems", "content", "general"] as const;
export type DashboardAreaKind = (typeof DASHBOARD_AREA_KINDS)[number];

export const ACTIVITY_LOG_TYPES = ["SHIP", "NEED", "WORK", "FEED", "ROUT"] as const;
export type ActivityLogEventType = (typeof ACTIVITY_LOG_TYPES)[number];

export const dashboardNextPill = z.object({
  kind: z.enum(["reply", "do"]),
  emoji: z.string(),
  label: z.string(),
});
export type DashboardNextPill = z.infer<typeof dashboardNextPill>;

export const dashboardSubagent = z.object({
  threadId: z.string(),
  title: z.string(),
  status: z.enum(["running", "needs-you", "failed", "done"]),
  updatedAt: z.number(),
  tag: z.string().nullable(),
  branch: z.string().nullable(),
  messageSeq: z.number().int().nullable(),
});
export type DashboardSubagent = z.infer<typeof dashboardSubagent>;

export const dashboardThread = z.object({
  threadId: z.string(),
  title: z.string(),
  status: z.enum(["working", "needs-input", "idle", "failed"]),
  needsReason: z.string().nullable(),
  summaryBullets: z.array(z.string()),
  nextPills: z.array(dashboardNextPill),
  subagents: z.array(dashboardSubagent),
  updatedAt: z.number(),
  messageSeq: z.number().int().nullable(),
  hostName: z.string().nullable(),
  modelName: z.string().nullable(),
  isMain: z.boolean(),
});
export type DashboardThread = z.infer<typeof dashboardThread>;

export const dashboardFeedItem = z.object({
  id: z.string(),
  title: z.string(),
  summary: z.string(),
  kind: z.string(),
  urgency: z.enum(["urgent", "normal", "low"]),
  publisher: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  doneActionId: z.string().nullable(),
  openHref: z.string().nullable(),
  openLabel: z.string().nullable(),
  threadId: z.string().nullable(),
});
export type DashboardFeedItem = z.infer<typeof dashboardFeedItem>;

export const dashboardFinishedItem = z.object({
  id: z.string(),
  title: z.string(),
  summary: z.string(),
  finishedAt: z.number(),
  threadId: z.string().nullable(),
  messageSeq: z.number().int().nullable(),
  kind: z.enum(["worker", "run", "feed"]),
});
export type DashboardFinishedItem = z.infer<typeof dashboardFinishedItem>;

export const dashboardMachine = z.object({
  id: z.string(),
  name: z.string(),
  status: z.enum(["healthy", "idle", "offline"]),
  activeCount: z.number().int().min(0),
  note: z.string().nullable(),
});
export type DashboardMachine = z.infer<typeof dashboardMachine>;

export const dashboardProvider = z.object({
  key: z.string(),
  label: z.string(),
  providerId: z.string(),
  model: z.string(),
  usagePercent: z.number().nullable(),
  status: z.enum(["primary", "steered", "ready", "limited", "cooldown", "offline"]),
  note: z.string().nullable(),
});
export type DashboardProvider = z.infer<typeof dashboardProvider>;

export const dashboardArea = z.object({
  id: z.string(),
  name: z.string(),
  covers: z.string(),
  kind: z.enum(DASHBOARD_AREA_KINDS),
  status: z.enum(AREA_STATUSES),
  pinned: z.boolean(),
  quiet: z.boolean(),
  needsYouCount: z.number().int().min(0),
  activeCount: z.number().int().min(0),
  now: z.string().nullable(),
  bullets: z.array(z.string()),
  threads: z.array(dashboardThread),
  feedItems: z.array(dashboardFeedItem),
  recentlyFinished: z.array(dashboardFinishedItem),
  machines: z.array(dashboardMachine).optional(),
  providers: z.array(dashboardProvider).optional(),
  updatedAt: z.number(),
});
export type DashboardArea = z.infer<typeof dashboardArea>;

export const areasDashboardInput = z.object({
  botId: z.string().min(1).max(100).optional(),
});
export type AreasDashboardInput = z.infer<typeof areasDashboardInput>;

export const areasDashboardOutput = z.object({
  areas: z.array(dashboardArea),
  generalFeed: z.array(dashboardFeedItem),
  updatedAt: z.number(),
});
export type AreasDashboardOutput = z.infer<typeof areasDashboardOutput>;

export const areasPinInput = z.object({
  areaId: z.string().min(1).max(120),
  pinned: z.boolean(),
});
export type AreasPinInput = z.infer<typeof areasPinInput>;

export const areasPinOutput = z.object({
  areaId: z.string(),
  pinned: z.boolean(),
});
export type AreasPinOutput = z.infer<typeof areasPinOutput>;

export const activityLogEvent = z.object({
  id: z.string(),
  at: z.number(),
  type: z.enum(ACTIVITY_LOG_TYPES),
  areaId: z.string().nullable(),
  areaName: z.string(),
  threadId: z.string().nullable(),
  threadTitle: z.string().nullable(),
  messageSeq: z.number().int().nullable(),
  summary: z.string(),
  bullets: z.array(z.string()),
  meta: z.record(z.string(), z.string()),
});
export type ActivityLogEvent = z.infer<typeof activityLogEvent>;

export const areasActivityLogInput = z.object({
  area: z.string().max(120).optional(),
  query: z.string().max(200).optional(),
  limit: z.number().int().min(1).max(500).optional(),
});
export type AreasActivityLogInput = z.infer<typeof areasActivityLogInput>;

export const areasActivityLogOutput = z.object({
  areas: z.array(z.object({ id: z.string(), name: z.string() })),
  events: z.array(activityLogEvent),
});
export type AreasActivityLogOutput = z.infer<typeof areasActivityLogOutput>;

export const areasSendInput = z.object({
  threadId: z.string().trim().min(1).max(200),
  text: z.string().trim().min(1).max(20_000),
});
export type AreasSendInput = z.infer<typeof areasSendInput>;

export const areasSendOutput = z.object({
  ok: z.literal(true),
  threadId: z.string(),
  messageSeq: z.number().int().nullable(),
});
export type AreasSendOutput = z.infer<typeof areasSendOutput>;

export const areasRpcContract = defineRpcContract({
  "areas.dashboard": {
    experimental_description: "Dynamic Areas dashboard: priority-ordered Areas of Concern, Systems health, threads with nested subagents, ::next pills, and matched/general open Feed items.",
    input: areasDashboardInput,
    output: areasDashboardOutput,
  },
  "areas.pin": {
    experimental_description: "Pin or unpin an Area on the Home Areas dashboard.",
    input: areasPinInput,
    output: areasPinOutput,
  },
  "areas.activityLog": {
    experimental_description: "Dense chronological Activity Log across Areas, threads, Feed items, and Model Router events.",
    input: areasActivityLogInput,
    output: areasActivityLogOutput,
  },
  "areas.send": {
    experimental_description: "Send a message to a top-level thread from the Home Areas dashboard composer.",
    input: areasSendInput,
    output: areasSendOutput,
  },
});
