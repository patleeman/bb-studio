import { useCallback, useMemo, useState } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { NewThreadRequest } from "@get-bb/plugin-sdk";
import { callPluginRpc } from "@/lib/plugin-sdk-hooks";
import {
  AUTO_PROVIDER_ID,
  STUDIO_PLUGIN_ID,
  useStudioRouterAvailable,
  type AutoModelPickerConfig,
} from "@/components/pickers/autoModelOption.fork";

export interface ThreadAutoRouterStateView {
  threadId: string;
  role: string;
  pinned: boolean;
  updatedAt: number;
}

function parseThreadRouterState(
  result: unknown,
): ThreadAutoRouterStateView | null {
  if (typeof result !== "object" || result === null) {
    return null;
  }
  const record = result as Record<string, unknown>;
  if (typeof record.pinned !== "boolean") {
    return null;
  }
  return {
    threadId: typeof record.threadId === "string" ? record.threadId : "",
    role: typeof record.role === "string" ? record.role : "primary",
    pinned: record.pinned,
    updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : 0,
  };
}

export function isThreadAutoManaged(
  state: ThreadAutoRouterStateView | null | undefined,
): boolean {
  return Boolean(state && state.pinned === false);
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
    return parseThreadRouterState(result);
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
    .then((result) => parseThreadRouterState(result))
    .catch(() => null);
}

interface ThreadWriteTracker {
  tail: Promise<void>;
  latestSeq: number;
}

const threadWriteTrackersByClient = new WeakMap<
  QueryClient,
  Map<string, ThreadWriteTracker>
>();

function getThreadWriteTracker(
  queryClient: QueryClient,
  threadId: string,
): ThreadWriteTracker {
  let map = threadWriteTrackersByClient.get(queryClient);
  if (!map) {
    map = new Map();
    threadWriteTrackersByClient.set(queryClient, map);
  }
  let tracker = map.get(threadId);
  if (!tracker) {
    tracker = { tail: Promise.resolve(), latestSeq: 0 };
    map.set(threadId, tracker);
  }
  return tracker;
}

function enqueueThreadPinWrite(
  queryClient: QueryClient,
  threadId: string,
  pinned: boolean,
): void {
  const key = threadAutoRouterQueryKey(threadId);
  const tracker = getThreadWriteTracker(queryClient, threadId);
  const seq = ++tracker.latestSeq;
  const previous = queryClient.getQueryData<ThreadAutoRouterStateView | null>(
    key,
  );

  void queryClient.cancelQueries({ queryKey: key });
  queryClient.setQueryData<ThreadAutoRouterStateView | null>(key, (prev) => ({
    threadId,
    role: prev?.role ?? "primary",
    pinned,
    updatedAt: prev?.updatedAt ?? 0,
  }));

  const run = tracker.tail.then(async () => {
    const next = await setThreadRouterPinned(threadId, pinned);
    if (tracker.latestSeq !== seq) {
      return;
    }
    if (next !== null) {
      queryClient.setQueryData<ThreadAutoRouterStateView | null>(key, next);
    } else {
      queryClient.setQueryData<ThreadAutoRouterStateView | null>(
        key,
        previous ?? null,
      );
      await queryClient.invalidateQueries({ queryKey: key });
    }
  });
  tracker.tail = run.catch(() => undefined);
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
    enqueueThreadPinWrite(queryClient, threadId, false);
  }, [available, queryClient, threadId]);

  const onClear = useCallback(() => {
    if (!available || !threadId) return;
    const key = threadAutoRouterQueryKey(threadId);
    const current =
      queryClient.getQueryData<ThreadAutoRouterStateView | null>(key);
    if (current === undefined) {
      const tracker = getThreadWriteTracker(queryClient, threadId);
      const seqAtClear = tracker.latestSeq;
      void queryClient
        .fetchQuery({
          queryKey: key,
          queryFn: () => fetchThreadRouterState(threadId),
          staleTime: 10_000,
        })
        .then((resolved) => {
          if (tracker.latestSeq !== seqAtClear) return;
          if (!isThreadAutoManaged(resolved)) return;
          enqueueThreadPinWrite(queryClient, threadId, true);
        })
        .catch(() => undefined);
      return;
    }
    if (!isThreadAutoManaged(current)) {
      return;
    }
    enqueueThreadPinWrite(queryClient, threadId, true);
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
