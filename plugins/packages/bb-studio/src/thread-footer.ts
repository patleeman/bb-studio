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
//   fallback when Git can't be read or takes over a few seconds. Git reads
//   are cached per environment for a minute, and requests at the same time
//   share one read, so Studio's frequent refreshes don't each run git. The
//   chip isn't a button, so its tooltip names the branch ("Branch: main")
//   rather than offering a copy.
// - The model's display name: from its provider's catalog when it has been
//   read, else BB's fallback name; the footer never waits on the catalog.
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

const branchLabel = (branch: string): CheckoutLabel => ({ label: branch, title: `Branch: ${branch}`, rowLabel: "Branch" });

/** BB's labels for a checkout (shared-ui formatWorkspaceCheckoutDisplay); a branch's tooltip just names it. */
export function checkoutLabel(checkout: Checkout): CheckoutLabel {
  const branch = checkout.branchName ?? null;
  switch (checkout.kind) {
    case "branch":
      return branch ? branchLabel(branch) : { label: "unknown checkout", title: "Unknown checkout", rowLabel: "Checkout" };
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
/** How long a background Git status refresh waits before giving up. */
export const GIT_TIMEOUT_MS = 1_500;
/** How long a provider whose catalog failed to load isn't asked again. */
export const CATALOG_RETRY_MS = 60_000;

type CacheEntry = { at: number; value: Live; pending: Promise<void> | null };

/**
 * Reads a thread's footer facts; one per server, so the Git cache is shared.
 * `now` and `gitTimeoutMs` are for tests.
 */
export function createThreadFooter(sdk: Sdk, now: () => number = Date.now, gitTimeoutMs = GIT_TIMEOUT_MS): (threadId: string) => Promise<ThreadFooter | null> {
  const cache = new Map<string, CacheEntry>();
  const names = new ModelNames(async (providerId) => (await sdk.providers.models({ providerId })).models as readonly { model?: string | null; displayName?: string | null }[], undefined, now, CATALOG_RETRY_MS);
  const readGit = async (environmentId: string): Promise<Live> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), gitTimeoutMs); });
    const read = settle(() => sdk.plugins.callRpc({ pluginId: GIT_PLUGIN_ID, method: "workspaceStatus", input: { environmentId }, outputSchema: statusSchema }) as Promise<unknown>)
      .then((value) => { const parsed = statusSchema.safeParse(value); return parsed.success ? parsed.data : null; });
    const status = await Promise.race([read, timeout]).finally(() => clearTimeout(timer));
    return status?.outcome === "available" ? { checkout: checkoutLabel(status.workspace.checkout) } : status?.outcome === "not_applicable" ? "none" : null;
  };
  // Non-blocking stale-while-revalidate checkout lookup: never stalls the RPC
  // waiting on bb--git. On a cache miss or expired TTL, returns any stale value
  // (or null so the caller falls back to stored branchName) immediately while
  // kicking off one deduplicated background refresh.
  const liveCheckout = (environmentId: string): Live => {
    const hit = cache.get(environmentId);
    if (hit && hit.at > 0 && now() - hit.at < CHECKOUT_TTL_MS) return hit.value;
    const entry: CacheEntry = hit ?? { at: 0, value: null, pending: null };
    if (!hit) {
      cache.set(environmentId, entry);
      if (cache.size > 200) cache.delete(cache.keys().next().value!);
    }
    if (!entry.pending) {
      entry.pending = readGit(environmentId)
        .then((next) => {
          if (next !== null || entry.value === null) entry.value = next;
          entry.at = now();
        })
        .catch(() => {
          entry.at = now();
        })
        .finally(() => {
          entry.pending = null;
        });
    }
    return entry.value;
  };
  return async (threadId) => {
    const [thread, options] = await Promise.all([
      settle(() => sdk.threads.get({ threadId, include: "environment,host" }) as Promise<ThreadRead | null>),
      settle(() => sdk.threads.defaultExecutionOptions({ threadId }) as Promise<{ model?: string | null; reasoningLevel?: string | null; permissionMode?: string | null } | null>),
    ]);
    if (!thread) return null;
    const environmentId = text(thread.environmentId);
    const projectId = text(thread.projectId);
    const live = environmentId ? liveCheckout(environmentId) : null;
    const project = projectId && projectId !== PERSONAL_LEAD_PROJECT
      ? await settle(() => sdk.projects.get({ projectId }) as Promise<{ name?: string | null } | null>)
      : null;
    const environment = thread.environment ?? null;
    const hostId = text(thread.host?.id) ?? text(environment?.hostId);
    const hostName = text(thread.host?.name) ?? text(thread.environmentHostName);
    const providerId = text(thread.providerId);
    const model = text(options?.model);
    if (providerId && model) void names.warm(providerId);
    const stored = environment?.isGitRepo === false ? null : text(environment?.branchName);
    return {
      projectName: text(project?.name),
      machine: hostId && hostName ? { id: hostId, name: hostName, type: text(thread.host?.type), machineProviderId: text(thread.host?.machineProviderId) } : null,
      checkout: live === "none" ? null : live ? live.checkout : stored ? branchLabel(stored) : null,
      environmentId,
      providerId,
      model,
      modelName: model ? names.name(providerId, model) : null,
      reasoningLevel: text(options?.reasoningLevel),
      permissionMode: text(options?.permissionMode),
    };
  };
}
