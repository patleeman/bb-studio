import { Icon } from "@bb/shared-ui/icon";
import { LIST_HOVER_TRANSITION } from "@bb/shared-ui/motion";
import { cn } from "@bb/shared-ui/lib/utils";
import { usePluginList } from "@/hooks/queries/plugin-settings-queries";

export const AUTO_PROVIDER_ID = "auto";
export const STUDIO_PLUGIN_ID = "studio";

export interface AutoModelPickerConfig {
  available: boolean;
  selected: boolean;
  showModel?: boolean;
  onSelect: () => void;
  onClear: () => void;
}

let studioRouterAvailableOverride: boolean | null = null;

export function setStudioRouterAvailableForTest(value: boolean | null): void {
  studioRouterAvailableOverride = value;
}

export function useStudioRouterAvailable(): boolean {
  const { data } = usePluginList({
    enabled: studioRouterAvailableOverride === null,
  });
  if (studioRouterAvailableOverride !== null) {
    return studioRouterAvailableOverride;
  }
  return (
    data?.plugins.some(
      (plugin) =>
        plugin.id === STUDIO_PLUGIN_ID &&
        plugin.enabled &&
        plugin.status === "running",
    ) ?? false
  );
}

export function autoTriggerState(auto?: AutoModelPickerConfig): {
  isAuto: boolean;
  isBareAuto: boolean;
  isRunningAuto: boolean;
} {
  const isAuto = Boolean(auto?.available && auto.selected);
  const isRunningAuto = isAuto && Boolean(auto?.showModel);
  return {
    isAuto,
    isBareAuto: isAuto && !isRunningAuto,
    isRunningAuto,
  };
}

export function formatAutoTriggerTitle(
  autoState: ReturnType<typeof autoTriggerState>,
  concreteTitle: string,
): string {
  if (autoState.isBareAuto) return "Auto";
  if (autoState.isRunningAuto) return `Auto · ${concreteTitle}`;
  return concreteTitle;
}

export function AutoRunningPrefix({ active }: { active: boolean }) {
  if (!active) return null;
  return (
    <span
      data-testid="model-picker-auto-prefix"
      className="shrink-0 text-subtle-foreground"
    >
      {"Auto · "}
    </span>
  );
}

export function shouldClearAutoOnProviderCommit(
  handoff: { sourceProviderId: string } | undefined,
  handoffMode: boolean,
  providerId: string,
): boolean {
  return (
    handoff === undefined ||
    (!handoffMode && providerId === handoff.sourceProviderId)
  );
}

export function AutoTriggerIcon() {
  return (
    <Icon
      name="Zap"
      className="size-3.5 shrink-0 text-subtle-foreground"
      aria-hidden
    />
  );
}

export function AutoModelMenuRow({
  auto,
  onPicked,
}: {
  auto?: AutoModelPickerConfig;
  onPicked: () => void;
}) {
  if (!auto?.available) return null;
  return (
    <div className="shrink-0 border-b border-border p-1">
      <button
        type="button"
        data-testid="model-picker-auto-option"
        aria-pressed={auto.selected}
        onClick={() => {
          auto.onSelect();
          onPicked();
        }}
        className={cn(
          "flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs text-foreground hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none",
          LIST_HOVER_TRANSITION,
          auto.selected && "bg-state-hover/60 font-medium",
        )}
      >
        <Icon
          name="Zap"
          className="size-3.5 shrink-0 text-subtle-foreground"
          aria-hidden
        />
        <span className="min-w-0 flex-1 truncate">Auto</span>
        {auto.selected ? (
          <Icon
            name="Check"
            className="size-3.5 shrink-0 text-foreground"
            aria-hidden
          />
        ) : null}
      </button>
    </div>
  );
}
