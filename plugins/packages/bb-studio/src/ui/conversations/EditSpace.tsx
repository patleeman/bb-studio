// Edit space: one view over BB's main view (in the sidebar, in place of the
// lists, where BB has none). The Bot's name, its presence (src/presence: a
// form, its color source and motion), its appearance (the theme picker: a scene or
// a classic theme, its sliders and effects) and its default model (what its
// new conversations start on, bb's provider and model picker). Save writes
// bot_set, bot_set_presence, bot_set_appearance and bot_set_default_model;
// Cancel and Esc leave it as it was. The window shows the chosen theme and
// presence while it is open.
//
// Every control is bb's own, as its Settings pages compose them (vendored in
// src/kit/ui): SettingsWithControl for the form, Input, Button and the
// segmented ToggleGroup (bb's model picker's Reasoning row).
import { useEffect, useState } from "react";
import type { BotSpace } from "../../bot/threads-contract";
import { errorMessage } from "../../kit/format";
import { Button } from "../../kit/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../kit/ui/dialog";
import { Icon } from "../../kit/ui/icon";
import { Input } from "../../kit/ui/input";
import { SettingsWithControl } from "../../kit/ui/settings-section";
import { Textarea } from "../../kit/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "../../kit/ui/toggle-group";
import { BotPresence } from "../../presence/ui/BotPresence";
import { PresenceSection } from "../../presence/ui/PresenceSection";
import { markPresenceSaved, setPresenceDraft } from "../../presence/ui/state";
import { defaultPresence, samePresence, type Presence } from "../../presence/schema";
import { defaultChanged, DefaultModelPicker, saveDefault, startingDefault, type DefaultModelChoice } from "../bot/DefaultModel";
import { useCall, useLive } from "../live";
import { resolveTheme, sameAppearance, type Appearance } from "../../theme/appearance";
import { ThemePicker } from "../../theme/ui/ThemePicker";
import { forgetSavedAppearance, markAppearanceSaved, setAppearanceDraft, useThemeRegistry } from "../../theme/ui/state";
import { EditSpaceStage, type StageRect } from "./EditSpaceStage";
import { useAppMode } from "./app-mode";
import { useGlass } from "../../theme/glass";

export const SIDEBAR_ACTIONS = "sticky bottom-0 z-20 -mx-1 flex justify-end gap-2 border-t border-border bg-[var(--sidebar,var(--background))] px-2 py-2";
export const STAGE_SURFACE = "bg-[var(--canvas,var(--background))]";
export const STAGE_ACTIONS = `sticky -bottom-5 z-20 -mx-5 -mb-5 rounded-b-xl border-t border-border ${STAGE_SURFACE} px-5 py-3`;
export const STAGE_TITLE_ROW = `sticky top-0 z-20 -mx-5 flex h-11 shrink-0 items-center gap-2 rounded-t-xl ${STAGE_SURFACE} px-5`;
export const STAGE_PANE_BARE = "mx-auto flex max-h-full w-full min-w-0 max-w-[900px] flex-col gap-3 overflow-x-hidden overflow-y-auto rounded-[var(--studio-card-radius,8px)] bg-[color-mix(in_oklab,var(--background)_80%,transparent)] px-5 pt-4 pb-5 shadow-lg backdrop-blur-xl";
export const STAGE_BARE_TITLE_ROW = "mx-auto flex h-(--bb-window-title-bar-height,2.75rem) w-full max-w-[900px] shrink-0 items-center gap-2 px-5";
export const STAGE_FRAME_BARE = "flex min-h-0 flex-1 flex-col overflow-hidden px-4";
export const STAGE_FRAME = "flex min-h-0 flex-1 flex-col overflow-hidden px-4 pt-[calc(var(--bb-window-title-bar-height,2.75rem)+1px)]";
export const STAGE_PANE = "mx-auto flex max-h-full w-full min-w-0 max-w-[900px] flex-col gap-3 overflow-x-hidden overflow-y-auto rounded-xl border border-border bg-[color-mix(in_oklab,var(--background)_80%,transparent)] px-5 pb-5 shadow-lg backdrop-blur-xl";

export function appearanceTargets(botId: string, before: Appearance | null, next: Appearance | null, everyBot: readonly { id: string; appearance?: Appearance | null }[] | null): string[] {
  return everyBot ? everyBot.filter((each) => !sameAppearance(each.appearance ?? null, next)).map((each) => each.id) : sameAppearance(before, next) ? [] : [botId];
}

export async function saveAppearance(call: ReturnType<typeof useCall>, botId: string, before: Appearance | null, next: Appearance | null, everyBot: readonly { id: string; appearance?: Appearance | null }[] | null): Promise<void> {
  const targets = appearanceTargets(botId, before, next, everyBot);
  markAppearanceSaved(targets, next);
  try {
    for (const id of targets) await call("bot_set_appearance", { botId: id, appearance: next });
  } catch (cause) {
    forgetSavedAppearance(targets);
    throw cause;
  }
}

export function EditSpace({ bot, bots, onClose, stage = null, page = false, onRemoved }: { bot: BotSpace; bots?: readonly BotSpace[]; onClose(): void; stage?: StageRect | null; page?: boolean; onRemoved?(): void }) {
  const call = useCall();
  const stored = useLive("bot_get", { botId: bot.id }, { pollMs: 0 });
  const [model, setModel] = useState<DefaultModelChoice | null>(null);
  const storedWorkerMode = stored.data?.bot?.workerMode ?? "inherit";
  const storedWorkerModel: DefaultModelChoice | null = stored.data?.bot?.workerModel
    ? {
        providerId: stored.data.bot.workerModel.providerId,
        model: stored.data.bot.workerModel.model,
        reasoningLevel: stored.data.bot.workerModel.reasoningLevel ?? "medium",
      }
    : null;
  const [workerMode, setWorkerMode] = useState<"inherit" | "orchestrator" | "custom" | null>(null);
  const [workerModel, setWorkerModel] = useState<DefaultModelChoice | null>(null);
  const effectiveWorkerMode = workerMode ?? storedWorkerMode;
  const effectiveWorkerModel = workerModel ?? storedWorkerModel;
  const [name, setName] = useState(bot.name);
  const [role, setRole] = useState<string | null>(null);
  const storedRole = stored.data?.bot?.role ?? "";
  const shownRole = role ?? storedRole;
  const [saved] = useState<Presence>(() => bot.presence ?? defaultPresence(bot.id, bot.primary));
  const [presence, setPresence] = useState<Presence>(saved);
  const [appearance, setAppearance] = useState<Appearance | null>(bot.appearance ?? null);
  const [everyBot, setEveryBot] = useState(false);
  const registry = useThemeRegistry();
  const appMode = useAppMode();
  const glass = useGlass();
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setAppearanceDraft(bot.id, appearance); }, [bot.id, appearance]);
  useEffect(() => () => setAppearanceDraft(bot.id, null, false), [bot.id]);
  useEffect(() => { setPresenceDraft(bot.id, presence); }, [bot.id, presence]);
  useEffect(() => () => setPresenceDraft(bot.id, null), [bot.id]);
  useEffect(() => {
    // An open popover takes Esc first (Radix marks it handled); Esc here closes the panel.
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); onClose(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const save = async () => {
    const nextName = name.trim();
    if (!nextName) return;
    setBusy(true);
    setError(null);
    try {
      const nextRole = shownRole.trim();
      const roleChanged = role !== null && nextRole !== storedRole.trim();
      if (nextName !== bot.name || roleChanged) {
        await call("bot_set", {
          botId: bot.id,
          ...(nextName !== bot.name ? { name: nextName } : {}),
          ...(roleChanged ? { role: nextRole } : {}),
        });
      }
      if (!samePresence(presence, saved)) { await call("bot_set_presence", { botId: bot.id, presence }); markPresenceSaved(bot.id, presence); }
      await saveAppearance(call, bot.id, bot.appearance ?? null, appearance, everyBot ? bots ?? [bot] : null);
      const storedBot = stored.data?.bot ?? null;
      if (model && defaultChanged(storedBot, model)) await saveDefault(call, bot.id, model);
      const workerModeChanged = workerMode !== null && workerMode !== storedWorkerMode;
      const workerModelChanged = effectiveWorkerMode === "custom" && effectiveWorkerModel !== null && (
        !storedWorkerModel
        || storedWorkerModel.providerId !== effectiveWorkerModel.providerId
        || storedWorkerModel.model !== effectiveWorkerModel.model
        || storedWorkerModel.reasoningLevel !== effectiveWorkerModel.reasoningLevel
      );
      if (workerModeChanged || workerModelChanged) {
        if (effectiveWorkerMode === "custom") {
          if (!effectiveWorkerModel?.providerId || !effectiveWorkerModel?.model) {
            throw new Error("Choose a model for the custom worker model.");
          }
          const storedReasoningWasNull = stored.data?.bot?.workerModel?.reasoningLevel == null;
          const nextReasoning = storedReasoningWasNull && effectiveWorkerModel.reasoningLevel === "medium"
            ? undefined
            : effectiveWorkerModel.reasoningLevel;
          await call("bot_set_worker_model", {
            botId: bot.id,
            mode: "custom",
            providerId: effectiveWorkerModel.providerId,
            model: effectiveWorkerModel.model,
            ...(nextReasoning !== undefined ? { reasoning: nextReasoning } : {}),
          });
        } else {
          await call("bot_set_worker_model", { botId: bot.id, mode: effectiveWorkerMode });
        }
      }
      onClose();
    } catch (cause) {
      setError(errorMessage(cause) || "Couldn't save the space.");
    } finally {
      setBusy(false);
    }
  };

  const archiveBot = async () => {
    setBusy(true);
    setError(null);
    try {
      await call("bot_archive", { botId: bot.id });
      (onRemoved ?? onClose)();
    } catch (cause) {
      setError(errorMessage(cause) || `Couldn't archive ${bot.name}.`);
    } finally {
      setBusy(false);
    }
  };

  const deleteBot = async () => {
    setBusy(true);
    setError(null);
    try {
      await call("bot_remove", { botId: bot.id });
      setConfirmDelete(false);
      (onRemoved ?? onClose)();
    } catch (cause) {
      setError(errorMessage(cause) || `Couldn't delete ${bot.name}.`);
    } finally {
      setBusy(false);
    }
  };

  const dangerZone = !bot.primary ? (
    <div data-testid="edit-space-danger" className="mt-4 flex flex-col gap-3 border-t border-border pt-4">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="text-sm font-medium text-foreground">Archive {bot.name}</div>
          <p className="text-xs text-muted-foreground">Stops this Bot and hides it from the sidebar. You can restore it anytime.</p>
        </div>
        <Button type="button" variant="outline" size="sm" data-testid="edit-space-archive" disabled={busy} onClick={() => void archiveBot()}>Archive</Button>
      </div>
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="text-sm font-medium text-destructive">Delete {bot.name}</div>
          <p className="text-xs text-muted-foreground">Permanently removes this Bot and archives its conversations. Library items stay.</p>
        </div>
        <Button type="button" variant="destructive" size="sm" data-testid="edit-space-delete" disabled={busy} onClick={() => setConfirmDelete(true)}>Delete…</Button>
      </div>
      <Dialog open={confirmDelete} onOpenChange={(open) => { if (!open && !busy) setConfirmDelete(false); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete {bot.name}?</DialogTitle>
            <DialogDescription>This permanently removes {bot.name} and archives its conversations. Pages, files, and Library items stay.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setConfirmDelete(false)}>Cancel</Button>
            <Button type="button" variant="destructive" size="sm" data-testid="edit-space-delete-confirm" disabled={busy} onClick={() => void deleteBot()}>Delete {bot.name}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  ) : null;

  const actions = (
    <>
      <Button type="button" variant="outline" size="sm" onClick={onClose}>Cancel</Button>
      <Button type="button" size="sm" data-testid="edit-space-save" disabled={busy || !name.trim()} onClick={() => void save()}>Save</Button>
    </>
  );
  const nameField = (
    <SettingsWithControl label="Name" controlPlacement="below">
      <div className="flex items-center gap-2">
        <BotPresence bot={bot} size={28} />
        <Input aria-label="Name" value={name} maxLength={60} onChange={(event) => setName(event.target.value)} />
      </div>
    </SettingsWithControl>
  );
  const descriptionField = (
    <SettingsWithControl label="Description" controlPlacement="below">
      <Textarea
        aria-label="Description"
        rows={2}
        maxLength={400}
        placeholder="Brief description of what this Bot handles"
        value={shownRole}
        onChange={(event) => setRole(event.target.value)}
      />
    </SettingsWithControl>
  );
  const presenceField = (
    <SettingsWithControl label="Presence" controlPlacement="below">
      <PresenceSection bot={{ ...bot, name: name.trim() || bot.name }} value={presence} onChange={setPresence} stageSize={stage || page ? 160 : 120}
        onAsk={async (prompt) => { const answer = await call("presence_ask", { botId: bot.id, prompt }); if (!answer.sent) throw new Error(`${bot.name} has no chat yet.`); }} />
    </SettingsWithControl>
  );
  const modelField = (
    <div data-testid="edit-space-model" className="flex flex-col gap-4 border-t border-border pt-4">
      <SettingsWithControl label="Default model" controlPlacement="below">
        {stored.data ? <DefaultModelPicker value={model ?? startingDefault(stored.data.bot)} disabled={busy} onChange={setModel} /> : null}
      </SettingsWithControl>
      <SettingsWithControl
        label="Worker model"
        description="Model for bounded subtasks delegated with worker_spawn."
        controlPlacement="below"
      >
        {stored.data ? (
          <div data-testid="edit-space-worker-model" className="flex flex-col gap-2">
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              value={effectiveWorkerMode}
              onValueChange={(next) => {
                if (next === "inherit" || next === "orchestrator" || next === "custom") {
                  setWorkerMode(next);
                }
              }}
              aria-label="Worker model mode"
            >
              <ToggleGroupItem value="inherit" data-testid="edit-space-worker-inherit" disabled={busy}>Inherit Studio</ToggleGroupItem>
              <ToggleGroupItem value="orchestrator" data-testid="edit-space-worker-orchestrator" disabled={busy}>Use orchestrator</ToggleGroupItem>
              <ToggleGroupItem value="custom" data-testid="edit-space-worker-custom" disabled={busy}>Choose model</ToggleGroupItem>
            </ToggleGroup>
            {effectiveWorkerMode === "custom" ? (
              <DefaultModelPicker value={effectiveWorkerModel} disabled={busy} onChange={setWorkerModel} />
            ) : null}
          </div>
        ) : null}
      </SettingsWithControl>
    </div>
  );
  const errorLine = error ? <p role="alert" className="px-1 text-xs text-destructive">{error}</p> : null;
  const picker = (
    <ThemePicker registry={registry} mode={appMode} value={appearance} onChange={setAppearance} everyBot={everyBot} onEveryBot={setEveryBot}
      after={<>{modelField}{dangerZone}{errorLine}</>} actions={actions} actionsClassName={stage ? STAGE_ACTIONS : page ? "sticky bottom-0 z-20 -mx-1 flex justify-end gap-2 border-t border-border bg-[var(--canvas,var(--background))] py-3" : SIDEBAR_ACTIONS} />
  );
  const shownTheme = resolveTheme(registry, appearance).theme;
  const title = `Edit ${bot.name}`;
  const titleRow = (className: string) => (
    <header data-testid="edit-space-title-row" className={className}>
      <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</h2>
      <Button type="button" variant="ghost" size="icon" aria-label="Close" data-testid="edit-space-close" className="-mr-1.5 size-7" onClick={onClose}><Icon name="X" className="size-4" /></Button>
    </header>
  );
  if (page) {
    return (
      <section aria-label={title} data-testid="edit-space" className="mx-auto flex w-full max-w-[900px] flex-col gap-4 py-6">
        <header data-testid="edit-space-title-row" className="flex items-center gap-2 border-b border-border pb-3">
          <Button type="button" variant="ghost" size="icon" aria-label="Back" data-testid="edit-space-close" className="-ml-1.5 size-7" onClick={onClose}><Icon name="ArrowLeft" className="size-4" /></Button>
          <h1 className="min-w-0 flex-1 truncate text-base font-semibold">{title}</h1>
        </header>
        <div data-testid="edit-space-profile" className="flex flex-col gap-4 border-b border-border pb-4">
          <div className="flex w-full max-w-sm flex-col gap-3">{nameField}{descriptionField}</div>
          {presenceField}
        </div>
        {picker}
      </section>
    );
  }
  if (stage) {
    return (
      <EditSpaceStage rect={stage} scene={shownTheme?.kind === "scene"}>
        <section aria-label={title} data-testid="edit-space" className="flex min-h-0 flex-1 flex-col">
          <div data-testid="edit-space-scroll" className={glass ? STAGE_FRAME_BARE : STAGE_FRAME}>
            {glass ? titleRow(STAGE_BARE_TITLE_ROW) : null}
            <div data-testid="edit-space-pane" className={glass ? STAGE_PANE_BARE : STAGE_PANE}>
              {glass ? null : titleRow(STAGE_TITLE_ROW)}
              <div data-testid="edit-space-profile" className="flex flex-col gap-4 border-b border-border pb-4"><div className="flex w-full max-w-sm flex-col gap-3">{nameField}{descriptionField}</div>{presenceField}</div>
              {picker}
            </div>
          </div>
        </section>
      </EditSpaceStage>
    );
  }
  return (
    <section aria-label={title} data-testid="edit-space" data-studio-no-drag="all" className="flex flex-col gap-3 px-1 pt-3">
      <h2 className="px-2 text-sm font-semibold">{title}</h2>
      <div data-testid="edit-space-profile" className="flex flex-col gap-5 px-2">{nameField}{descriptionField}{presenceField}</div>
      <div className="px-2">{picker}</div>
    </section>
  );
}
