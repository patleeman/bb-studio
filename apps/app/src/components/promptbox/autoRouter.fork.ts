import { useCallback, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { NewThreadRequest } from "@get-bb/plugin-sdk";
import { callPluginRpc } from "@/lib/plugin-sdk-hooks";
import {
  AUTO_PROVIDER_ID,
  STUDIO_PLUGIN_ID,
  useStudioRouterAvailable,
  type AutoModelPickerConfig,
} from "@/components/pickers/autoModelOption.fork";

export interface ThreadAutoRouterStateView {
  threadId?: string;
  role?: string;
  pinned?: boolean;
  tracked?: boolean;
}

export function isThreadAutoManaged(
  state: ThreadAutoRouterStateView | null | undefined,
): boolean {
  return Boolean(state && state.tracked !== false && state.pinned === false);
}

export function threadAutoRouterQueryKey(threadId: string) {
  return ["fork", "studio-router-thread-state", threadId] as const;
}

async function fetchThreadRouterState(
  threadId: string,
): Promise<ThreadAutoRouterStateView | null> {
  try {
    const result = await callPluginRpc(
      fetch,
      STUDIO_PLUGIN_ID,
      "router.getThreadState",
      { threadId },
    );
    if (typeof result !== "object" || result === null) {
      return null;
    }
    return result as ThreadAutoRouterStateView;
  } catch {
    return null;
  }
}

function setThreadRouterPinned(
  threadId: string,
  pinned: boolean,
): Promise<ThreadAutoRouterStateView | null> {
  return callPluginRpc(fetch, STUDIO_PLUGIN_ID, "router.setThreadPinned", {
    threadId,
    pinned,
  })
    .then((result) =>
      typeof result === "object" && result !== null
        ? (result as ThreadAutoRouterStateView)
        : null,
    )
    .catch(() => null);
}

export interface UseThreadAutoRouterArgs {
  threadId: string | undefined;
  enabled?: boolean;
  lockedProvider?: boolean;
}

export interface ThreadAutoRouterState {
  auto: AutoModelPickerConfig;
  isAutoManaged: boolean;
}

export function useThreadAutoRouter({
  threadId,
  enabled = true,
  lockedProvider = false,
}: UseThreadAutoRouterArgs): ThreadAutoRouterState {
  const studioAvailable = useStudioRouterAvailable();
  const queryClient = useQueryClient();
  const mutationSeqRef = useRef(0);
  const available = Boolean(
    enabled && !lockedProvider && studioAvailable && threadId,
  );

  const { data: routerState } = useQuery({
    queryKey: threadAutoRouterQueryKey(threadId ?? ""),
    queryFn: () =>
      threadId ? fetchThreadRouterState(threadId) : Promise.resolve(null),
    enabled: available,
    retry: false,
    staleTime: 10_000,
  });

  const isAutoManaged = available && isThreadAutoManaged(routerState);

  const onSelect = useCallback(() => {
    if (!available || !threadId) return;
    const seq = ++mutationSeqRef.current;
    const key = threadAutoRouterQueryKey(threadId);
    queryClient.setQueryData<ThreadAutoRouterStateView | null>(key, (prev) => ({
      ...prev,
      threadId,
      tracked: true,
      pinned: false,
    }));
    void setThreadRouterPinned(threadId, false).then((next) => {
      if (next && mutationSeqRef.current === seq) {
        queryClient.setQueryData<ThreadAutoRouterStateView | null>(key, next);
      }
    });
  }, [available, queryClient, threadId]);

  const onClear = useCallback(() => {
    if (!available || !threadId) return;
    const key = threadAutoRouterQueryKey(threadId);
    const current =
      queryClient.getQueryData<ThreadAutoRouterStateView | null>(key);
    if (current !== undefined && !isThreadAutoManaged(current)) {
      return;
    }
    const seq = ++mutationSeqRef.current;
    queryClient.setQueryData<ThreadAutoRouterStateView | null>(key, (prev) => ({
      ...prev,
      threadId,
      pinned: true,
    }));
    void setThreadRouterPinned(threadId, true).then((next) => {
      if (next && mutationSeqRef.current === seq) {
        queryClient.setQueryData<ThreadAutoRouterStateView | null>(key, next);
      }
    });
  }, [available, queryClient, threadId]);

  const auto = useMemo<AutoModelPickerConfig>(
    () => ({
      available,
      selected: isAutoManaged,
      showModel: true,
      onSelect,
      onClear,
    }),
    [available, isAutoManaged, onClear, onSelect],
  );

  return { auto, isAutoManaged };
}

export interface UseNewThreadAutoRouterArgs {
  enabled: boolean;
  resetKey: string;
  seedProviderId: string | undefined;
  seedModel: string | undefined;
}

export interface NewThreadAutoRouterState {
  auto: AutoModelPickerConfig;
  isAutoSelected: boolean;
  isAutoActive: (providerLocked?: boolean) => boolean;
  onManualPick: () => void;
}

export function useNewThreadAutoRouter({
  enabled,
  resetKey,
  seedProviderId,
  seedModel,
}: UseNewThreadAutoRouterArgs): NewThreadAutoRouterState {
  const studioAvailable = useStudioRouterAvailable();
  const [trackedResetKey, setTrackedResetKey] = useState(resetKey);
  const [manualOverride, setManualOverride] = useState<boolean | null>(null);

  if (trackedResetKey !== resetKey) {
    setTrackedResetKey(resetKey);
    setManualOverride(null);
  }

  const available = enabled && studioAvailable;
  const defaultAuto = seedProviderId === undefined && seedModel === undefined;
  const isAutoSelected = available && (manualOverride ?? defaultAuto);

  const onSelect = useCallback(() => {
    setManualOverride(true);
  }, []);

  const onClear = useCallback(() => {
    setManualOverride(false);
  }, []);

  const isAutoActive = useCallback(
    (providerLocked = false) => isAutoSelected && !providerLocked,
    [isAutoSelected],
  );

  const auto = useMemo<AutoModelPickerConfig>(
    () => ({
      available,
      selected: isAutoSelected,
      onSelect,
      onClear,
    }),
    [available, isAutoSelected, onClear, onSelect],
  );

  return { auto, isAutoSelected, isAutoActive, onManualPick: onClear };
}

export function autoRouterReadyCheck(
  isAutoSelected: boolean,
  selectedProviderId: string,
  selectedThreadModel: string,
): boolean {
  return (
    isAutoSelected ||
    (selectedProviderId.length > 0 && selectedThreadModel.length > 0)
  );
}

export function applyAutoRouterToRequest(
  request: NewThreadRequest,
  isAutoSelected: boolean,
): NewThreadRequest {
  if (!isAutoSelected) return request;
  const {
    model: _model,
    reasoningLevel: _reasoningLevel,
    serviceTier: _serviceTier,
    sessionOptions: _sessionOptions,
    executionInputSources: _sources,
    ...rest
  } = request;
  const nextSources = {
    ...(rest.permissionMode !== undefined
      ? { permissionMode: "explicit" as const }
      : {}),
    providerId: "explicit" as const,
  };
  return {
    ...rest,
    providerId: AUTO_PROVIDER_ID,
    executionInputSources: nextSources,
  } as NewThreadRequest;
}
