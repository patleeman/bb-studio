import { useMemo } from "react";
import { createOptimisticOverrideStore, SAVED_HOLD_MS } from "../../kit/ui/optimistic-override-store";
import { useLive } from "../../ui/live";
import { sameAppearance, type Appearance } from "../appearance";
import { createThemeRegistry, type ThemeRegistry } from "../registry";

export { SAVED_HOLD_MS };
export interface AppearanceDraft { botId: string; appearance: Appearance | null }
export interface AppearanceOverrides { draft: AppearanceDraft | null; saved: ReadonlyMap<string, Appearance | null> }

const store = createOptimisticOverrideStore<Appearance | null>(SAVED_HOLD_MS);

function toOverrides(snap: ReturnType<typeof store.snapshot>): AppearanceOverrides {
  return {
    draft: snap.draft ? { botId: snap.draft.id, appearance: snap.draft.value } : null,
    saved: snap.saved,
  };
}

export function setAppearanceDraft(botId: string, appearance: Appearance | null, editing = true): void {
  if (editing) store.setDraft(botId, appearance);
  else store.clearDraft(botId);
}

export function appearanceDraft(): AppearanceDraft | null {
  const draft = store.draft();
  return draft ? { botId: draft.id, appearance: draft.value } : null;
}

export function markAppearanceSaved(botIds: readonly string[], appearance: Appearance | null): void {
  store.markSaved(botIds, appearance);
}

export function forgetSavedAppearance(botIds: readonly string[]): void {
  store.forgetSaved(botIds);
}

export function settleSavedAppearances(bots: readonly { id: string; appearance?: Appearance | null }[]): void {
  forgetSavedAppearance(bots.filter((bot) => store.hasSaved(bot.id) && sameAppearance(store.getSaved(bot.id) ?? null, bot.appearance ?? null)).map((bot) => bot.id));
}

export function appearanceOverrides(): AppearanceOverrides {
  return toOverrides(store.snapshot());
}

export function useAppearanceDraft(): AppearanceOverrides {
  const snap = store.useSnapshot();
  return useMemo(() => toOverrides(snap), [snap]);
}

export function shownAppearance(bot: { id: string; appearance?: Appearance | null } | null | undefined, overrides: AppearanceOverrides): Appearance | null {
  if (!bot) return null;
  if (overrides.draft && overrides.draft.botId === bot.id) return overrides.draft.appearance;
  if (overrides.saved.has(bot.id)) return overrides.saved.get(bot.id) ?? null;
  return bot.appearance ?? null;
}

export function useThemeList() {
  return useLive("themes_list", {}, { pollMs: 0 });
}

export function useThemeRegistry(): ThemeRegistry {
  const list = useThemeList();
  const themes = list.data?.themes;
  // Ready once stored themes are read, or their read failed (then the default stands in for a missing one).
  const ready = !!themes || !!list.error;
  return useMemo(() => createThemeRegistry((themes ?? []).filter((entry) => entry.source === "stored").map((entry) => entry.theme), { ready }), [themes, ready]);
}

