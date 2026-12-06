import { useCallback, useMemo, useState } from "react";
import type { NewThreadRequest } from "@get-bb/plugin-sdk";
import {
  AUTO_PROVIDER_ID,
  useStudioRouterAvailable,
  type AutoModelPickerConfig,
} from "@/components/pickers/autoModelOption.fork";

export interface UseNewThreadAutoRouterArgs {
  resetKey: string;
  seedProviderId: string | undefined;
  seedModel: string | undefined;
  lockedProvider: boolean;
}

export interface NewThreadAutoRouterState {
  auto: AutoModelPickerConfig;
  isAutoSelected: boolean;
  onManualPick: () => void;
}

export function useNewThreadAutoRouter({
  resetKey,
  seedProviderId,
  seedModel,
  lockedProvider,
}: UseNewThreadAutoRouterArgs): NewThreadAutoRouterState {
  const studioAvailable = useStudioRouterAvailable();
  const [trackedResetKey, setTrackedResetKey] = useState(resetKey);
  const [manualOverride, setManualOverride] = useState<boolean | null>(null);

  if (trackedResetKey !== resetKey) {
    setTrackedResetKey(resetKey);
    setManualOverride(null);
  }

  const available = studioAvailable && !lockedProvider;
  const defaultAuto = seedProviderId === undefined && seedModel === undefined;
  const isAutoSelected = available && (manualOverride ?? defaultAuto);

  const onSelect = useCallback(() => {
    setManualOverride(true);
  }, []);

  const onClear = useCallback(() => {
    setManualOverride(false);
  }, []);

  const auto = useMemo<AutoModelPickerConfig>(
    () => ({
      available,
      selected: isAutoSelected,
      onSelect,
      onClear,
    }),
    [available, isAutoSelected, onClear, onSelect],
  );

  return { auto, isAutoSelected, onManualPick: onClear };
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
    executionInputSources,
    ...rest
  } = request;
  const nextSources = {
    ...(executionInputSources?.permissionMode !== undefined
      ? { permissionMode: executionInputSources.permissionMode }
      : {}),
    providerId: "explicit" as const,
  };
  return {
    ...rest,
    providerId: AUTO_PROVIDER_ID,
    executionInputSources: nextSources,
  } as NewThreadRequest;
}
