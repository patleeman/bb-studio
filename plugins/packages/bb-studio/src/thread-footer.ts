// What BB's composer shows under and beside a thread's box, read off BB for a
// thread whose composer Studio replaces (a worker's Ask box,
// ReadOnlyComposer.tsx): its project, the machine it runs on, its branch, its
// model and its permission mode. Each part is null when BB doesn't say; a
// failed read leaves that part out rather than failing the rest.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Sdk = BbPluginApi["sdk"];

export interface ThreadFooter {
  projectName: string | null;
  machine: { id: string; name: string; type: string | null; machineProviderId: string | null } | null;
  branch: string | null;
  environmentId: string | null;
  providerId: string | null;
  model: string | null;
  reasoningLevel: string | null;
  permissionMode: string | null;
}

const settle = <T>(read: () => Promise<T>): Promise<T | null> => read().then((value) => value ?? null, () => null);
const text = (value: unknown): string | null => typeof value === "string" && value.trim() ? value.trim() : null;

/** The footer facts of one thread; null when BB has no such thread. */
export async function threadFooter(sdk: Sdk, threadId: string): Promise<ThreadFooter | null> {
  const [thread, options] = await Promise.all([
    settle(() => sdk.threads.get({ threadId }) as Promise<{ providerId?: string | null; projectId?: string | null; environmentId?: string | null } | null>),
    settle(() => sdk.threads.defaultExecutionOptions({ threadId }) as Promise<{ model?: string | null; reasoningLevel?: string | null; permissionMode?: string | null } | null>),
  ]);
  if (!thread) return null;
  const environmentId = text(thread.environmentId);
  const [project, environment] = await Promise.all([
    thread.projectId ? settle(() => sdk.projects.get({ projectId: thread.projectId! }) as Promise<{ name?: string | null } | null>) : null,
    environmentId ? settle(() => sdk.environments.get({ environmentId }) as Promise<{ hostId?: string | null; branchName?: string | null; isGitRepo?: boolean } | null>) : null,
  ]);
  const hostId = text(environment?.hostId);
  const host = hostId ? await settle(() => sdk.hosts.get({ hostId }) as Promise<{ id?: string; name?: string | null; type?: string | null; machineProviderId?: string | null } | null>) : null;
  const hostName = text(host?.name);
  return {
    projectName: text(project?.name),
    machine: hostId && hostName ? { id: hostId, name: hostName, type: text(host?.type), machineProviderId: text(host?.machineProviderId) } : null,
    branch: environment?.isGitRepo === false ? null : text(environment?.branchName),
    environmentId,
    providerId: text(thread.providerId),
    model: text(options?.model),
    reasoningLevel: text(options?.reasoningLevel),
    permissionMode: text(options?.permissionMode),
  };
}
