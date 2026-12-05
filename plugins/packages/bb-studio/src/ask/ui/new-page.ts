// The New page's window state, outside React (design 7a): which profile ⌘J
// or the New row asked for, the profile the page shows (the composer's
// profile picker reads it: it is a composer action, mounted inside BB's
// composer), and the composer's draft (the Instant chats under it filter by
// it, as the old field's search did).
import { useSyncExternalStore } from "react";
import type { Profile } from "../profiles";

type Listener = () => void;

function store<T>(initial: T) {
  let value = initial;
  const listeners = new Set<Listener>();
  return {
    get: () => value,
    set(next: T) { if (Object.is(next, value)) return; value = next; for (const listener of listeners) listener(); },
    subscribe(listener: Listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

/** A request to show New with a profile (null: the default for New); `n` counts requests, so the same one twice still lands. */
export interface NewRequest { profileId: string | null; n: number }
const request = store<NewRequest>({ profileId: null, n: 0 });

/** ⌘J, the New row: New opens (again) with this profile, or the default. */
export function requestNew(profileId: string | null = null): void { request.set({ profileId, n: request.get().n + 1 }); }
export function newRequest(): NewRequest { return request.get(); }
export function useNewRequest(): NewRequest { return useSyncExternalStore(request.subscribe, request.get, request.get); }

/** What the open New page offers the composer's picker; null while no New page is open. */
export interface NewPagePicker { profiles: readonly Profile[]; current: Profile; pick(profileId: string): void }
const picker = store<NewPagePicker | null>(null);
export function setNewPagePicker(next: NewPagePicker | null): void { picker.set(next); }
export function useNewPagePicker(): NewPagePicker | null { return useSyncExternalStore(picker.subscribe, picker.get, picker.get); }

const draft = store("");
/** The New page composer's text, for the search over Instant chats. */
export function setNewPageDraft(text: string): void { draft.set(text); }
export function useNewPageDraft(): string { return useSyncExternalStore(draft.subscribe, draft.get, draft.get); }

/** For tests. */
export function resetNewPage(): void { request.set({ profileId: null, n: 0 }); picker.set(null); draft.set(""); }
