// What BB's composer shows under and beside a thread's box, read off BB for a
// thread whose composer Studio replaces (a worker's Ask box,
// ReadOnlyComposer.tsx): its project, the machine it runs on, its checkout,
// its model and its permission mode, read as BB's own footer reads them.
// - The project: none for the personal project (BB shows none there).
// - The machine: the host, else the name BB stored for the environment's
//   host (a removed machine keeps its name).
// - The checkout: live, from BB's Git plugin (bb--git's workspaceStatus), as
//   BB's footer reads it: the branch, "detached abc1234", "main (empty)". The
//   environment's branchName is only what BB set it up on, so it is the
//   fallback when Git can't be read. Git reads are cached per environment
//   for a minute, so Studio's frequent refreshes don't each run git.
// Each part is null when BB doesn't say; a failed read leaves that part out
// rather than failing the rest.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { GIT_PLUGIN_ID } from "./bot/maintenance";
import { ModelNames } from "./model-names";
import { PERSONAL_LEAD_PROJECT } from "./primary-thread";

type Sdk = BbPluginApi["sdk"];

/** A checkout as BB's footer labels it: the text, its tooltip, and what it is ("Branch", else "Checkout"). */
export interface CheckoutLabel { label: string; title: string; rowLabel: "Branch" | "Checkout" }

export interface ThreadFooter {
  projectName: string | null;
  machine: { id: string; name: string; type: string | null; machineProviderId: string | null } | null;
  checkout: CheckoutLabel | null;
  environmentId: string | null;
  providerId: string | null;
  model: string | null;
  /** The model's display name ("Opus 5.5"), from its provider's catalog. */
  modelName: string | null;
  reasoningLevel: string | null;
  permissionMode: string | null;
}

const checkoutSchema = z.object({
  kind: z.string(),
  branchName: z.string().nullish(),
  headSha: z.string().nullish(),
  reason: z.string().nullish(),
}).passthrough();
const statusSchema = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("available"), workspace: z.object({ checkout: checkoutSchema }).passthrough() }).passthrough(),
  z.object({ outcome: z.literal("not_applicable") }).passthrough(),
  z.object({ outcome: z.literal("unavailable") }).passthrough(),
]);
type Checkout = z.infer<typeof checkoutSchema>;

/** BB's labels for a checkout (shared-ui formatWorkspaceCheckoutDisplay). */
export function checkoutLabel(checkout: Checkout): CheckoutLabel {
  const branch = checkout.branchName ?? null;
  switch (checkout.kind) {
    case "branch":
      return branch ? { label: branch, title: `Copy branch name: ${branch}`, rowLabel: "Branch" } : { label: "unknown checkout", title: "Unknown checkout", rowLabel: "Checkout" };
    case "detached":
      return checkout.headSha
        ? { label: `detached ${checkout.headSha.slice(0, 7)}`, title: `Detached HEAD: ${checkout.headSha}`, rowLabel: "Checkout" }
        : { label: "detached HEAD", title: "Detached HEAD", rowLabel: "Checkout" };
    case "unborn":
      return branch ? { label: `${branch} (empty)`, title: `Empty branch: ${branch}`, rowLabel: "Checkout" } : { label: "empty repo", title: "Empty repository", rowLabel: "Checkout" };
    default:
      return { label: "unknown checkout", title: checkout.reason ? `Unknown checkout: ${checkout.reason}` : "Unknown checkout", rowLabel: "Checkout" };
  }
}

const settle = <T>(read: () => Promise<T>): Promise<T | null> => Promise.resolve().then(read).then((value) => value ?? null, () => null);
const text = (value: unknown): string | null => typeof value === "string" && value.trim() ? value.trim() : null;

type Live = { checkout: CheckoutLabel | null } | "none" | null;
type ThreadRead = {
  providerId?: string | null; projectId?: string | null; environmentId?: string | null;
  environment?: { hostId?: string | null; branchName?: string | null; isGitRepo?: boolean } | null;
  host?: { id?: string; name?: string | null; type?: string | null; machineProviderId?: string | null } | null;
  environmentHostName?: string | null;
};

/** How long one environment's Git read is reused. */
export const CHECKOUT_TTL_MS = 60_000;

/**
 * Reads a thread's footer facts; one per server, so the Git cache is shared.
 * `now` is for tests.
 */
export function createThreadFooter(sdk: Sdk, now: () => number = Date.now): (threadId: string) => Promise<ThreadFooter | null> {
  const cache = new Map<string, { at: number; live: Live }>();
  const names = new ModelNames(async (providerId) => (await sdk.providers.models({ providerId })).models as readonly { model?: string | null; displayName?: string | null }[]);
  // The live checkout: a label, "none" when it isn't a git checkout, null when Git can't be read.
  const liveCheckout = async (environmentId: string): Promise<Live> => {
    const hit = cache.get(environmentId);
    if (hit && now() - hit.at < CHECKOUT_TTL_MS) return hit.live;
    const status = await settle(() => sdk.plugins.callRpc({ pluginId: GIT_PLUGIN_ID, method: "workspaceStatus", input: { environmentId }, outputSchema: statusSchema }) as Promise<unknown>)
      .then((value) => { const parsed = statusSchema.safeParse(value); return parsed.success ? parsed.data : null; });
    const live: Live = status?.outcome === "available" ? { checkout: checkoutLabel(status.workspace.checkout) } : status?.outcome === "not_applicable" ? "none" : null;
    cache.set(environmentId, { at: now(), live });
    if (cache.size > 200) cache.delete(cache.keys().next().value!);
    return live;
  };
  return async (threadId) => {
    const [thread, options] = await Promise.all([
      settle(() => sdk.threads.get({ threadId, include: "environment,host" }) as Promise<ThreadRead | null>),
      settle(() => sdk.threads.defaultExecutionOptions({ threadId }) as Promise<{ model?: string | null; reasoningLevel?: string | null; permissionMode?: string | null } | null>),
    ]);
    if (!thread) return null;
    const environmentId = text(thread.environmentId);
    const projectId = text(thread.projectId);
    const [project, live] = await Promise.all([
      projectId && projectId !== PERSONAL_LEAD_PROJECT ? settle(() => sdk.projects.get({ projectId }) as Promise<{ name?: string | null } | null>) : null,
      environmentId ? liveCheckout(environmentId) : null,
    ]);
    const environment = thread.environment ?? null;
    const hostId = text(thread.host?.id) ?? text(environment?.hostId);
    const hostName = text(thread.host?.name) ?? text(thread.environmentHostName);
    const providerId = text(thread.providerId);
    const model = text(options?.model);
    if (providerId && model) await names.warm(providerId);
    const stored = environment?.isGitRepo === false ? null : text(environment?.branchName);
    return {
      projectName: text(project?.name),
      machine: hostId && hostName ? { id: hostId, name: hostName, type: text(thread.host?.type), machineProviderId: text(thread.host?.machineProviderId) } : null,
      checkout: live === "none" ? null : live ? live.checkout : stored ? { label: stored, title: `Copy branch name: ${stored}`, rowLabel: "Branch" } : null,
      environmentId,
      providerId,
      model,
      modelName: model ? names.name(providerId, model) : null,
      reasoningLevel: text(options?.reasoningLevel),
      permissionMode: text(options?.permissionMode),
    };
  };
}
