// What BB's composer shows around its box, for a worker whose composer is
// the Ask box (ReadOnlyComposer.tsx): BB's experimental_replace draws the
// replacement in place of BB's whole prompt area, its footer row and model
// chip included, so the worker draws them back.
// - In the box, bottom left: the model, with BB's own model picker
//   (experimental_ProviderModelPicker), read-only ("Opus 5.5 Medium"); a
//   worker's model isn't changed from here. BB's picker always shows a
//   reasoning level, so a thread BB gives none for shows its model name
//   alone, as text.
// - Under the box: the project, the machine and the checkout on the left, as
//   BB's footer row lays them out (BB exposes no component for that row), and
//   the permission mode on the right with BB's own picker
//   (experimental_PermissionModePicker), read-only.
// The facts come from thread_footer (src/thread-footer.ts); a part BB doesn't
// say is left out.
import {
  experimental_PermissionModePicker as PermissionModePicker,
  experimental_ProviderIcon as ProviderIcon,
  experimental_ProviderModelPicker as ProviderModelPicker,
} from "@get-bb/plugin-sdk/app";
import type { ExperimentalPermissionModePickerProps } from "@get-bb/plugin-sdk/app";
import type { ThreadFooter } from "../../thread-footer";
import { Icon } from "../../kit/app/index";
import { toReasoningLevelOrNull } from "../../kit/reasoning";
import { useLive } from "../live";

type PermissionMode = ExperimentalPermissionModePickerProps["value"];
const PERMISSION_MODES: readonly string[] = ["accept-edits", "auto", "full"] satisfies readonly PermissionMode[];
const asPermissionMode = (value: string | null): PermissionMode | null => value && PERMISSION_MODES.includes(value) ? value as PermissionMode : null;
const ignore = () => {};

/** One thread's footer facts, polled without refetching on unrelated realtime broadcasts. */
export function useThreadFooter(threadId: string): ThreadFooter | null {
  return useLive("thread_footer", { threadId }, { pollMs: 30_000, realtime: false }).data?.footer ?? null;
}

const routing = (footer: ThreadFooter) => footer.environmentId ? { kind: "environment" as const, environmentId: footer.environmentId } : undefined;

const LEVELS: Record<string, string> = { none: "None", low: "Low", medium: "Medium", high: "High", xhigh: "Extra High", max: "Max", ultra: "Ultra", ultracode: "Ultracode" };

/** What a screen reader hears for the model: "Model: Opus 5.5 · Medium", or the name alone without a level. */
export function modelSpoken(footer: Pick<ThreadFooter, "model" | "modelName" | "reasoningLevel">): string {
  const level = toReasoningLevelOrNull(footer.reasoningLevel);
  return `Model: ${footer.modelName ?? footer.model}${level ? ` · ${LEVELS[level] ?? level}` : ""}`;
}

/** The worker's model, read-only, as BB's composer shows it in the box. */
export function WorkerModel({ footer }: { footer: ThreadFooter | null }) {
  if (!footer?.providerId || !footer.model) return null;
  const level = toReasoningLevelOrNull(footer.reasoningLevel);
  return (
    <span data-testid="worker-model" className="flex min-w-0 shrink items-center">
      <span className="sr-only" data-testid="worker-model-spoken">{modelSpoken(footer)}</span>
      {level ? (
        <span aria-hidden className="flex min-w-0">
          <ProviderModelPicker value={{ providerId: footer.providerId, model: footer.model, reasoningLevel: level }}
            onChange={ignore} routing={routing(footer)} allowProviderChange={false} disabled className="h-6" />
        </span>
      ) : <span aria-hidden data-testid="worker-model-name" className="min-w-0 truncate px-1 text-xs text-muted-foreground">{footer.modelName ?? footer.model}</span>}
    </span>
  );
}

const PART = "inline-flex h-6 min-w-0 shrink items-center gap-1.5 px-1 text-xs leading-tight text-muted-foreground";

/** The row under the box: project, machine and checkout, then the permission mode. Nothing when BB says none of them. */
export function WorkerFooter({ footer }: { footer: ThreadFooter | null }) {
  const mode = asPermissionMode(footer?.permissionMode ?? null);
  if (!footer || (!footer.projectName && !footer.machine && !footer.checkout && !mode)) return null;
  const machine = footer.machine;
  const cloud = machine?.type === "ephemeral" && machine.machineProviderId ? machine.machineProviderId : null;
  return (
    <div data-testid="worker-footer" className="mt-1 flex min-h-6 max-h-6 select-none items-center justify-between gap-2 overflow-hidden pl-[15px] pr-3.5">
      <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden pr-1.5">
        {footer.projectName ? (
          <span data-testid="worker-footer-project" className={`${PART} max-w-[10rem]`}>
            <Icon name="Folder" className="size-4 shrink-0" />
            <span className="sr-only">Project: </span><span className="min-w-0 truncate">{footer.projectName}</span>
          </span>
        ) : null}
        {machine ? (
          <span data-testid="worker-footer-machine" className={PART}>
            {cloud ? <ProviderIcon providerKind="machine" provider={{ id: cloud }} fallback="Cloud" className="size-4 shrink-0" aria-hidden /> : <Icon name="Laptop" className="size-4 shrink-0" />}
            <span className="sr-only">Machine: </span><span className="min-w-0 truncate">{machine.name}</span>
          </span>
        ) : null}
        {footer.checkout ? (
          <span data-testid="worker-footer-branch" className="flex min-w-0 flex-1 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground" title={footer.checkout.title}>
            <Icon name="GitBranch" className="size-3.5 shrink-0" />
            <span className="sr-only">{footer.checkout.rowLabel}: </span><span className="truncate">{footer.checkout.label}</span>
          </span>
        ) : null}
      </div>
      {mode && footer.providerId ? (
        <div data-testid="worker-footer-permission" className="flex shrink-0 items-center">
          <PermissionModePicker providerId={footer.providerId} value={mode} onChange={ignore} routing={routing(footer)} disabled className="h-6" />
        </div>
      ) : null}
    </div>
  );
}
