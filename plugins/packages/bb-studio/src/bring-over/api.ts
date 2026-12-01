// BB Studio's "Bring things over from bb" (the fork's /api/v1/fork/bring-over
// routes): what the old bb install has, and a job that brings picked projects,
// threads and settings over while BB Studio runs. On a BB without the routes,
// or with no bb install, `available` is false and nothing is shown.
import { plural } from "../kit/format";
import { PERSONAL_LEAD_PROJECT } from "../primary-thread";

export interface BringOverProject { id: string; name: string; threads: number; threadsHere: number; lastActivityAt: number | null; joins: { id: string; name: string } | null }
export interface BringOverThread { id: string; title: string; updatedAt: number; archived: boolean; attachments: number; here: boolean }
export interface BringOverSetting { id: string; label: string; detail: string; secret: boolean; count: number; names?: string[]; alreadyHere?: string[] }
export interface BringOverPlugin { id: string; version: string | null; source: string; sourceKind: string; enabled: boolean; hasData: boolean; here: boolean; sourceMissing: boolean; needsNewer?: string | null }
export interface BringOverJob {
  id: string;
  state: "running" | "done" | "failed" | "cancelled";
  threadsTotal: number;
  threadsDone: number;
  threadsImported: number;
  threadsSkipped: number;
  files: number;
  settingsApplied: string[];
  failures: { item: string; detail: string }[];
}
export interface BringOverState {
  available: boolean;
  sourceDataDir?: string;
  readAt?: number | null;
  projects?: BringOverProject[];
  settings?: BringOverSetting[];
  plugins?: BringOverPlugin[];
  job?: BringOverJob | null;
  studioData?: BringOverStudioData;
}
export type StudioImportState = "staging" | "staged" | "ready" | "applying" | "applied" | "refused" | "failed" | "rolling-back" | "rollback-failed" | "restore-requested" | "restoring" | "restored" | "unreadable";
/** bb's Studio data as the server sees it: in bb, its size, and where a bring-over of it is (the journal). */
export interface BringOverStudioData {
  inBb: boolean;
  bots: number;
  pages: number;
  tasks: number;
  journal: { state: StudioImportState; error: string | null; stagedAt: number; appliedAt?: number | null; restoredAt?: number | null } | null;
}
export interface BringOverRequest {
  picks: { kind: "project" | "thread"; id: string }[];
  attachments: boolean;
  settings: { id: string; replace: boolean }[];
  /** Bringing over BB Studio data: the Bots' own threads still in bb, which must all come over. */
  studioData?: { required: string[] };
}

const BASE = "/api/v1/fork/bring-over";

async function errorOf(response: Response): Promise<string> {
  const body = (await response.json().catch(() => ({}))) as { message?: unknown; error?: unknown };
  if (typeof body.message === "string") return body.message;
  if (typeof body.error === "string") return body.error;
  return `BB Studio answered ${String(response.status)}`;
}

async function send<T>(path: string, init: RequestInit | undefined, load: typeof fetch): Promise<T> {
  const response = await load(`${BASE}${path}`, init);
  if (!response.ok) throw new Error(await errorOf(response));
  return (await response.json()) as T;
}

const gatedPost = (token: string, body?: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json", "x-bb-studio-ui-token": token }, body: JSON.stringify(body ?? {}) });

type DesktopBridge = { bbDesktop?: { experimental_bringOverToken?: () => Promise<string | null> } };
let token: Promise<string | null> | null = null;
/** This launch's token from BB Studio's own window; null in a browser or on a phone, where bringing things over is refused. */
export function uiToken(): Promise<string | null> {
  token ??= (async () => {
    try {
      return (await (globalThis as DesktopBridge).bbDesktop?.experimental_bringOverToken?.()) ?? null;
    } catch {
      return null;
    }
  })();
  return token;
}
export function resetUiTokenForTests(): void { token = null; }

const gatedGet = async (): Promise<RequestInit | undefined> => {
  const value = await uiToken();
  return value ? { headers: { "x-bb-studio-ui-token": value } } : undefined;
};

/** Whether bb is on this Mac and the last bring-over, without reading bb's listing. */
export async function readBringOverSummary(load: typeof fetch = fetch): Promise<BringOverState> {
  try {
    const response = await load(`${BASE}?summary=1`, await gatedGet());
    if (!response.ok) return { available: false };
    const state = (await response.json()) as BringOverState;
    return typeof state?.available === "boolean" ? state : { available: false };
  } catch {
    return { available: false };
  }
}

export async function readBringOver(load: typeof fetch = fetch): Promise<BringOverState> {
  try {
    const response = await load(BASE, await gatedGet());
    if (!response.ok) return { available: false };
    const state = (await response.json()) as BringOverState;
    return typeof state?.available === "boolean" ? state : { available: false };
  } catch {
    return { available: false };
  }
}

export const readBb = (token: string, load: typeof fetch = fetch) => send<BringOverState>("/snapshot", gatedPost(token), load);
export const listProjectThreads = async (projectId: string, load: typeof fetch = fetch) => send<BringOverThread[]>(`/projects/${encodeURIComponent(projectId)}/threads`, await gatedGet(), load);
export const startBringOver = (request: BringOverRequest, token: string, load: typeof fetch = fetch) => send<BringOverJob>("/jobs", gatedPost(token, request), load);
export const currentJob = async (load: typeof fetch = fetch) => send<{ job: BringOverJob | null }>("/jobs/current", await gatedGet(), load);
export const cancelBringOver = (token: string, load: typeof fetch = fetch) => send<{ job: BringOverJob | null }>("/jobs/current/cancel", gatedPost(token), load);

export interface BringOverGate { fromApp: boolean; matches: boolean }
/** Whether the server was started by this app and takes this window's token. Null when the server can't say (an older BB Studio). */
export async function readGate(token: string, load: typeof fetch = fetch): Promise<BringOverGate | null> {
  try {
    const response = await load(`${BASE}/gate`, { headers: { "x-bb-studio-ui-token": token } });
    if (!response.ok) return null;
    const gate = (await response.json()) as BringOverGate;
    return typeof gate?.matches === "boolean" && typeof gate.fromApp === "boolean" ? gate : null;
  } catch {
    return null;
  }
}

async function sendEmpty(path: string, init: RequestInit, load: typeof fetch): Promise<void> {
  const response = await load(`${BASE}${path}`, init);
  if (!response.ok) throw new Error(await errorOf(response));
}

/**
 * bb's Studio data and where a bring-over of it is. Null on a BB Studio
 * without the route (1.0.8 and older answer 404) or with an answer of another
 * shape, so the row stays hidden there.
 */
export async function readStudioData(load: typeof fetch = fetch): Promise<BringOverStudioData | null> {
  try {
    const response = await load(`${BASE}/studio-data`, await gatedGet());
    if (!response.ok) return null;
    const data = (await response.json()) as Partial<BringOverStudioData> | null;
    const counts = typeof data?.bots === "number" && typeof data.pages === "number" && typeof data.tasks === "number";
    const journal = data?.journal === null || (typeof data?.journal === "object" && typeof data.journal?.state === "string");
    return typeof data?.inBb === "boolean" && counts && journal ? (data as BringOverStudioData) : null;
  } catch {
    return null;
  }
}
/** Copies bb's Studio data into a staging folder; nothing here changes yet. */
export const copyStudioData = (token: string, load: typeof fetch = fetch) => send<{ studioData: BringOverStudioData }>("/studio-data", gatedPost(token), load);
export const discardStudioData = (token: string, load: typeof fetch = fetch) => sendEmpty("/studio-data/discard", gatedPost(token), load);
export const putBackStudioData = (token: string, load: typeof fetch = fetch) => sendEmpty("/studio-data/put-back", gatedPost(token), load);
export const deleteOldStudioData = (token: string, load: typeof fetch = fetch) => sendEmpty("/studio-data/forget", gatedPost(token), load);

/** "2 Bots · 14 pages · 6 tasks". */
export function studioDataLine(data: Pick<BringOverStudioData, "bots" | "pages" | "tasks">): string {
  return [plural(data.bots, "Bot"), plural(data.pages, "page"), plural(data.tasks, "task")].join(" · ");
}

/** What a staged copy holds (Studio's studioData.status preview). */
export interface StudioDataPreview { bots: number; pages: number; tasks: number; memories: number; threads: { required: string[]; wanted: string[] }; minisWithSecrets: number; watchersWithEnv: number; problem: string | null }

/** The Bots' own threads split by whether bb still has them. */
export interface RequiredThreads { required: string[]; missing: string[] }

/**
 * Which of the Bots' own threads (their Mains, all in the personal project)
 * bb still has, given bb's threads there (archived ones included). A Main
 * deleted in bb is dropped: its Bot gets a new Main here after the swap. A
 * listing of another shape keeps them all, as before.
 */
export function presentRequired(required: readonly string[], threads: unknown): RequiredThreads {
  if (!Array.isArray(threads)) return { required: [...required], missing: [] };
  const inBb = new Set(threads.map((thread) => (thread as Partial<BringOverThread> | null)?.id).filter((id): id is string => typeof id === "string"));
  return { required: required.filter((id) => inBb.has(id)), missing: required.filter((id) => !inBb.has(id)) };
}

/** presentRequired against bb's personal project; when bb can't be listed, every thread stays required. */
export async function requiredInBb(required: readonly string[], load: typeof fetch = fetch): Promise<RequiredThreads> {
  if (required.length === 0) return { required: [], missing: [] };
  try {
    return presentRequired(required, await listProjectThreads(PERSONAL_LEAD_PROJECT, load));
  } catch {
    return { required: [...required], missing: [] };
  }
}

/** One plain line when some Bots' Mains were deleted in bb; null when none were. */
export function missingMainsLine(missing: number): string | null {
  if (missing <= 0) return null;
  return missing === 1
    ? "1 Bot's Main conversation was deleted in bb; that Bot gets a new Main here."
    : `${missing.toLocaleString()} Bots' Main conversations were deleted in bb; those Bots get a new Main here.`;
}

/** The confirm step, in plain words: what is replaced, what comes over, what happens next. */
export function studioDataConfirm(preview: StudioDataPreview, missingMains = 0): string[] {
  const lines = [
    `Replaces everything in BB Studio's Studio (your Assistant, its chats, pages, memory, tasks and Studio settings) with bb's: ${[plural(preview.bots, "Bot"), plural(preview.pages, "page"), plural(preview.tasks, "task"), plural(preview.memories, "memory", "memories")].join(", ")}, and ${plural(Math.max(0, preview.threads.wanted.length - missingMains), "thread")}.`,
    "Your current Studio data is kept in a folder, not deleted, and you can put it back. Your Assistant's chat stays as a thread with no Bot.",
    "The threads come over first, like any thread you bring over, and stay here even if you put your old data back.",
    "bb's Bots arrive stopped, with their check-ins, runners and watchers off, and Task reminders off. If you resume a Bot here, stop it in bb so it doesn't run twice.",
    "Project leads' heartbeats are off too; turn each back on in its lead's settings.",
    "Approvals you gave in bb (mini apps, dashboard scripts, the public skill registry) are asked for again here.",
  ];
  const secrets = [preview.minisWithSecrets > 0 ? `API keys in ${plural(preview.minisWithSecrets, "mini app")}` : null, preview.watchersWithEnv > 0 ? `environment values in ${plural(preview.watchersWithEnv, "watcher")}` : null].filter(Boolean);
  if (secrets.length > 0) lines.push(`Secrets kept in Studio's data come along: ${secrets.join(" and ")}.`);
  const gone = missingMainsLine(missingMains);
  if (gone) lines.push(gone);
  lines.push("Then quit and reopen BB Studio to finish. Open windows and the phone app reconnect after that.");
  return lines;
}

export const addOldPlugin = (id: string, token: string, load: typeof fetch = fetch) => send<{ id: string; data: boolean }>(`/plugins/${encodeURIComponent(id)}/add`, gatedPost(token), load);
/** Agent Plugins isn't added: the fork stages a copy of its data for Tool Gateway's import. */
export const AGENT_PLUGINS_ID = "agent-plugins";
export const stageToolGateway = (token: string, load: typeof fetch = fetch) => send<{ staged: string }>("/tool-gateway/stage", gatedPost(token), load);

/** What a secret setting will do, in one line: the variables it brings and the ones it replaces. */
export function secretLine(setting: BringOverSetting, replace: boolean): string {
  const names = setting.names ?? [];
  const noun = names.length === 1 ? setting.label.toLowerCase().replace(/s$/u, "") : setting.label.toLowerCase();
  const brings = names.length > 0 ? `Brings over ${String(names.length)} ${noun}: ${names.join(", ")}.` : `Brings over ${setting.label.toLowerCase()}.`;
  const replaced = replace ? (setting.alreadyHere ?? []) : [];
  return replaced.length > 0 ? `${brings} Replaces BB Studio's values for ${replaced.join(", ")}.` : brings;
}

/** The job's one line: "12 of 40 threads · 3 already here · 1 failed". */
export function jobLine(job: BringOverJob): string {
  const parts = [`${job.threadsDone.toLocaleString()} of ${plural(job.threadsTotal, "thread")}`];
  if (job.threadsSkipped > 0) parts.push(`${String(job.threadsSkipped)} already here`);
  if (job.failures.length > 0) parts.push(`${String(job.failures.length)} failed`);
  const state = job.state === "running" ? "Bringing over" : job.state === "done" ? "Done" : job.state === "cancelled" ? "Cancelled" : "Finished with errors";
  return `${state}: ${parts.join(" · ")}`;
}
