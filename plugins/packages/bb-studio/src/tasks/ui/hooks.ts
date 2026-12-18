// What a to-do's tab (TodoTab.tsx) and card (src/tasks/ui/TaskCard.tsx)
// read besides the to-do: the people it can belong to, and its actions.
import { useSdk } from "@get-bb/plugin-sdk/app";
import { visiblePoll } from "../../kit/app/visible-poll";
import { useStudioSettings } from "../../settings/ui/use-settings";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useLive } from "../../ui/live";

const PERSONAL_PROJECT_ID = "proj_personal";

export function useTodosZone(): string | undefined {
  const { timeZone } = useStudioSettings();
  return timeZone ?? undefined;
}

const PROJECT_NAMES_MS = 30_000;
const EMPTY_PROJECTS: ReadonlyMap<string, string> = new Map();

let projectsSnapshot: ReadonlyMap<string, string> = EMPTY_PROJECTS;
let projectsJson = "[]";
let projectsAt = 0;
let projectsInflight = false;
let projectsFetch: (() => Promise<unknown>) | null = null;
let stopProjectsPoll: (() => void) | null = null;
const projectListeners = new Set<() => void>();

function loadProjects(force = false): void {
  if (!projectsFetch || !projectListeners.size || projectsInflight) return;
  if (!force && projectsAt > 0 && Date.now() - projectsAt < PROJECT_NAMES_MS) return;
  projectsInflight = true;
  void projectsFetch()
    .then((list) => {
      projectsAt = Date.now();
      const entries = (list as { id: string; name: string }[]).map(({ id, name }) => [id, name] as const);
      const nextJson = JSON.stringify(entries);
      if (nextJson === projectsJson) return;
      projectsJson = nextJson;
      projectsSnapshot = new Map(entries);
      for (const listener of projectListeners) listener();
    })
    .catch(() => {
      // Keep the existing snapshot and retry on the next poll or mount.
    })
    .finally(() => {
      projectsInflight = false;
    });
}

function useProjectNames(): ReadonlyMap<string, string> {
  const sdk = useSdk();
  const subscribe = useCallback((listener: () => void) => {
    projectsFetch = () => sdk.projects.list({ includePersonal: true });
    projectListeners.add(listener);
    stopProjectsPoll ??= visiblePoll(() => loadProjects(true), PROJECT_NAMES_MS);
    loadProjects(false);
    return () => {
      projectListeners.delete(listener);
      if (projectListeners.size) return;
      stopProjectsPoll?.();
      stopProjectsPoll = null;
      projectsFetch = null;
    };
  }, [sdk]);
  return useSyncExternalStore(subscribe, () => projectsSnapshot, () => EMPTY_PROJECTS);
}

export interface LoopPeople {
  /** The primary Bot: todos belong to it (the Chief of Staff). */
  botId: string | null;
  botName: string;
  botThreadId: string | null;
  /** Lead thread id → "Larkspur lead". */
  leads: ReadonlyMap<string, string>;
  /** Hand off targets: the Bot, then each project's lead (decision 9). */
  targets: { owner: string; name: string }[];
  projects?: ReadonlyMap<string, string>;
}

/** The Bot and the active project leads, named. */
export function useLoopPeople(): LoopPeople {
  const bot = useLive("bot_get", {}, { pollMs: 120_000 }).data?.bot ?? null;
  const leads = useLive("project_leads", {}, { pollMs: 120_000 }).data?.leads ?? [];
  const projects = useProjectNames();
  return useMemo(() => {
    const botName = bot?.name ?? "Chief of Staff";
    const named = leads
      .filter((lead) => lead.leadThreadId && lead.projectId !== PERSONAL_PROJECT_ID)
      .map((lead) => [lead.leadThreadId!, `${projects.get(lead.projectId) ?? "Project"} lead`] as const)
      .sort((a, b) => a[1].localeCompare(b[1]));
    return {
      botId: bot?.id ?? null,
      botName,
      botThreadId: bot?.threadId ?? null,
      leads: new Map(named),
      targets: [{ owner: "cos", name: botName }, ...named.map(([threadId, name]) => ({ owner: `thread:${threadId}`, name }))],
      projects,
    };
  }, [bot?.id, bot?.name, bot?.threadId, leads, projects]);
}


