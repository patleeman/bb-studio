import { useSyncExternalStore } from "react";

export const SAVED_HOLD_MS = 30_000;

export interface OptimisticDraft<T> {
  id: string;
  value: T;
}

export interface OptimisticOverridesSnapshot<T> {
  draft: OptimisticDraft<T> | null;
  saved: ReadonlyMap<string, T>;
}

/**
 * Shared client-side store for optimistic UI overrides: one active draft plus
 * per-id saved values held for `holdMs` (default 30s) until the live read catches up.
 */
export function createOptimisticOverrideStore<T>(holdMs = SAVED_HOLD_MS) {
  let currentDraft: OptimisticDraft<T> | null = null;
  let saved = new Map<string, { value: T; timer: ReturnType<typeof setTimeout> }>();
  let version = 0;
  let currentSnapshot: OptimisticOverridesSnapshot<T> = { draft: null, saved: new Map() };
  const listeners = new Set<() => void>();

  const emit = (): void => {
    version++;
    currentSnapshot = {
      draft: currentDraft,
      saved: new Map([...saved].map(([id, entry]) => [id, entry.value])),
    };
    for (const listener of listeners) listener();
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const forgetSaved = (ids: readonly string[]): void => {
    const gone = ids.filter((id) => saved.has(id));
    if (!gone.length) return;
    const next = new Map(saved);
    for (const id of gone) {
      clearTimeout(next.get(id)!.timer);
      next.delete(id);
    }
    saved = next;
    emit();
  };

  const markSaved = (ids: string | readonly string[], value: T): void => {
    const list = typeof ids === "string" ? [ids] : ids;
    if (!list.length) return;
    const next = new Map(saved);
    for (const id of list) {
      const old = next.get(id);
      if (old) clearTimeout(old.timer);
      next.set(id, { value, timer: setTimeout(() => forgetSaved([id]), holdMs) });
    }
    saved = next;
    emit();
  };

  return {
    setDraft(id: string, value: T): void {
      currentDraft = { id, value };
      emit();
    },
    clearDraft(id: string): void {
      if (currentDraft?.id !== id) return;
      currentDraft = null;
      emit();
    },
    draft(): OptimisticDraft<T> | null {
      return currentDraft;
    },
    markSaved,
    forgetSaved,
    hasSaved(id: string): boolean {
      return saved.has(id);
    },
    getSaved(id: string): T | undefined {
      return saved.get(id)?.value;
    },
    snapshot(): OptimisticOverridesSnapshot<T> {
      return currentSnapshot;
    },
    version(): number {
      return version;
    },
    emit,
    subscribe,
    reset(): void {
      currentDraft = null;
      for (const entry of saved.values()) clearTimeout(entry.timer);
      saved = new Map();
      emit();
    },
    useSnapshot(): OptimisticOverridesSnapshot<T> {
      return useSyncExternalStore(subscribe, () => currentSnapshot, () => currentSnapshot);
    },
    useVersion(): number {
      return useSyncExternalStore(subscribe, () => version, () => version);
    },
  };
}
