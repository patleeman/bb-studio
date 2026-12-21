// One-shot background model calls used by Talk (titles, summaries, cleanup, notes),
// Studio Projects (status summaries), and Bot finish summaries.
// Tries the configured Local AI gateway first when no explicit model is requested,
// then falls back to a temporary hidden BB thread that is discarded immediately.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { errorMessage } from "./format";
import { personalProjectId } from "./server/index";
import { completeViaLocalAi, hasLocalAiText } from "../local-ai/service";
import { sessionTitlePrefix, type ModelSelection } from "./model-selection";

export { modelSelectionSchema, sessionTitlePrefix, type ModelSelection } from "./model-selection";

export class ModelUnavailableError extends Error {}

let localAiSettingsGetter: (() => Record<string, unknown>) | null = null;
const activeSessions = new Set<string>();

/** Wires Studio's current settings so `askModel` can route unpinned prompts through the Local AI gateway. */
export function setLocalAiSettingsGetter(getter: (() => Record<string, unknown>) | null): void {
  localAiSettingsGetter = getter;
}

/** Discards any in-flight hidden model sessions (called on plugin dispose). */
export async function discardAllModelSessions(bb: BbPluginApi): Promise<void> {
  await Promise.all([...activeSessions].map((threadId) => discardSession(bb, threadId)));
}

async function providerCatalog(bb: BbPluginApi, providerId: string): Promise<{ models: string[]; defaultModel: string } | null> {
  try {
    const { models } = (await bb.sdk.providers.models({ providerId })) as { models: readonly { model: string; isDefault?: boolean }[] };
    const first = models.find((candidate) => candidate.isDefault) ?? models[0];
    return first ? { models: models.map((candidate) => candidate.model), defaultModel: first.model } : null;
  } catch {
    return null;
  }
}

async function resolveModel(bb: BbPluginApi, providerId: string, model: string): Promise<{ model: string; replaced: boolean }> {
  const catalog = await providerCatalog(bb, providerId);
  if (!catalog || catalog.models.includes(model)) return { model, replaced: false };
  return { model: catalog.defaultModel, replaced: true };
}

async function discardSession(bb: BbPluginApi, threadId: string): Promise<void> {
  try {
    await bb.sdk.threads.stop({ threadId });
  } catch (error) {
    if (!/not found|HTTP 404/i.test(String(error))) bb.log.warn(`Studio model helper could not stop session ${threadId}: ${String(error)}`);
  }
  try {
    await bb.sdk.threads.delete({ threadId, childThreadsConfirmed: false });
    activeSessions.delete(threadId);
  } catch (error) {
    if (/not found|HTTP 404/i.test(String(error))) activeSessions.delete(threadId);
    else bb.log.warn(`Studio model helper session cleanup failed: ${String(error)}`);
  }
}

async function runHiddenThread(
  bb: BbPluginApi,
  request: { caller: string; requestId: string; hostId: string; providerId: string | null; prompt: string; modelSelection?: ModelSelection },
  signal: AbortSignal,
): Promise<{ text: string | null; via: string }> {
  signal.throwIfAborted();
  const providers = await bb.sdk.providers.list({ hostId: request.hostId });
  const wantedProviderId = request.modelSelection?.providerId ?? request.providerId;
  const provider = wantedProviderId
    ? providers.find((candidate) => candidate.id === wantedProviderId)
    : providers.find((candidate) => candidate.available);
  if (!provider?.available) {
    throw new ModelUnavailableError(
      wantedProviderId
        ? `Provider ${wantedProviderId} is signed out or unavailable.`
        : "No available provider found to run the model request.",
    );
  }
  const chosen = request.modelSelection ? await resolveModel(bb, provider.id, request.modelSelection.model) : null;
  signal.throwIfAborted();
  const model = chosen?.model;
  const chosenLevel = request.modelSelection && !chosen?.replaced ? request.modelSelection.reasoningLevel : null;
  const levels = (provider.reasoningLevels ?? []).map((level) => level.id);
  const modes = provider.capabilities?.permissionModes ?? [];
  const projectId = await personalProjectId(bb);
  signal.throwIfAborted();
  let threadId: string | undefined;
  try {
    const thread = await bb.sdk.threads.spawn({
      projectId,
      visibility: "hidden",
      title: `${sessionTitlePrefix}${request.caller} ${request.requestId}`,
      environment: { type: "host", hostId: request.hostId, workspace: { type: "personal" } },
      input: [{ type: "text", text: request.prompt, mentions: [] }],
      providerId: provider.id,
      model,
      ...(request.modelSelection?.serviceTier ? { serviceTier: request.modelSelection.serviceTier } : {}),
      reasoningLevel: chosenLevel || (levels.includes("none") ? "none" : levels.includes("low") ? "low" : undefined),
      permissionMode: modes.includes("accept-edits") ? "accept-edits" : modes.includes("auto") ? "auto" : "full",
      executionInputSources: {
        providerId: "explicit",
        ...(model ? { model: "explicit" as const } : {}),
        reasoningLevel: "explicit",
        permissionMode: "explicit",
      },
    });
    threadId = thread.id;
    activeSessions.add(threadId);
    signal.throwIfAborted();
    await bb.sdk.threads.wait({ threadId, event: "turn/completed", timeoutMs: 30_000, signal });
    signal.throwIfAborted();
    return { text: (await bb.sdk.threads.output({ threadId })).output, via: model ? `${provider.id}/${model}` : provider.id };
  } finally {
    if (threadId) await discardSession(bb, threadId);
  }
}

export async function askModel(
  bb: BbPluginApi,
  request: { caller: string; requestId: string; hostId: string; providerId: string | null; prompt: string; modelSelection?: ModelSelection },
  signal: AbortSignal,
): Promise<{ ok: true; text: string | null; via: string; ms: number }> {
  signal.throwIfAborted();
  const started = Date.now();
  const combinedSignal = AbortSignal.any([AbortSignal.timeout(60_000), signal]);
  if (!request.modelSelection && localAiSettingsGetter) {
    const allSettings = localAiSettingsGetter();
    if (hasLocalAiText(allSettings)) {
      try {
        const res = await completeViaLocalAi(allSettings, request.prompt, { signal: combinedSignal });
        return { ok: true, ...res, ms: Date.now() - started };
      } catch (error) {
        signal.throwIfAborted();
        bb.log.warn(`Local AI gateway text call for ${request.caller} failed, falling back to thread model: ${errorMessage(error)}`);
      }
    }
  }
  const res = await runHiddenThread(bb, request, combinedSignal);
  return { ok: true, ...res, ms: Date.now() - started };
}

export async function askTitle(
  bb: BbPluginApi,
  request: { caller: string; requestId: string; hostId: string; providerId: string | null; prompt: string; modelSelection?: ModelSelection },
  signal: AbortSignal,
): Promise<string | null> {
  return (await askModel(bb, request, signal)).text;
}
