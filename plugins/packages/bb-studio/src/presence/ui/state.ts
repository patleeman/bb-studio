import { useMemo } from "react";
import { createOptimisticOverrideStore, SAVED_HOLD_MS } from "../../kit/ui/optimistic-override-store";
import { useLive } from "../../ui/live";
import type { PresenceEntryView } from "../contract";
import { defaultPresence, type Presence } from "../schema";

export { SAVED_HOLD_MS };
export interface PresenceDraft { botId: string; presence: Presence }

const store = createOptimisticOverrideStore<Presence>(SAVED_HOLD_MS);
const failed = new Map<string, string>();

export function setPresenceDraft(botId: string, presence: Presence | null): void {
  if (presence) store.setDraft(botId, presence);
  else store.clearDraft(botId);
}

export function markPresenceSaved(botId: string, presence: Presence): void {
  store.markSaved(botId, presence);
}

export function presenceDraft(): PresenceDraft | null {
  const draft = store.draft();
  return draft ? { botId: draft.id, presence: draft.value } : null;
}

export function failureKey(entry: Pick<PresenceEntryView, "id" | "updatedAt">): string {
  return `${entry.id}@${entry.updatedAt}`;
}

export function markPresenceFailed(key: string, reason: string): void {
  if (failed.get(key) === reason) return;
  failed.set(key, reason);
  store.emit();
}

export function presenceFailure(key: string): string | null {
  return failed.get(key) ?? null;
}

export function resetPresenceState(): void {
  failed.clear();
  store.reset();
}

export function usePresenceVersion(): number {
  return store.useVersion();
}

export function shownPresence(bot: { id: string; primary?: boolean; presence?: Presence }): Presence {
  const draft = store.draft();
  if (draft && draft.id === bot.id) return draft.value;
  const held = store.getSaved(bot.id);
  if (held) return held;
  return bot.presence ?? defaultPresence(bot.id, !!bot.primary);
}

export function usePresenceList(enabled = true) {
  return useLive("presences_list", {}, { pollMs: 0, enabled });
}

export function useCustomPresences(enabled = true): ReadonlyMap<string, PresenceEntryView> {
  const presences = usePresenceList(enabled).data?.presences;
  return useMemo(() => new Map((presences ?? []).filter((entry) => entry.source === "stored" && entry.code).map((entry) => [entry.id, entry])), [presences]);
}
