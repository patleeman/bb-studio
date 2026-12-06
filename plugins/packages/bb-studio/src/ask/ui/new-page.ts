// The New page's window state, outside React (design 7a): which profile
// BB's Mod+N or the New row asked for, the profile the page shows (the
// composer's profile picker reads it: it is a composer action, mounted inside
// BB's composer) and Next profile, which switches it, and the composer's draft (the Instant chats under it filter by
// it).
import { useSyncExternalStore } from "react";
import type { BotSpace } from "../../bot/threads-contract";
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

/** A request to show New with a profile (null: the default for New) and optional pre-selected botId; `n` counts requests, so the same one twice still lands. */
export interface NewRequest { profileId: string | null; botId: string | null; n: number }
const request = store<NewRequest>({ profileId: null, botId: null, n: 0 });

/** BB's Mod+N, the New row, or a bot's + button: New opens (again) with this profile/bot, or the default. */
export function requestNew(profileId: string | null = null, botId: string | null = null): void {
  request.set({ profileId, botId, n: request.get().n + 1 });
}
export function newRequest(): NewRequest { return request.get(); }
export function useNewRequest(): NewRequest { return useSyncExternalStore(request.subscribe, request.get, request.get); }

/** What the open New page offers the composer's inline bot picker; null while no New page is open. */
export type NewPageBotOption = Pick<BotSpace, "id" | "name" | "avatar" | "shape" | "color">;
export interface NewPageBotPicker {
  bots: readonly NewPageBotOption[];
  /** Selected bot id, or null for a plain thread (no bot). */
  botId: string | null;
  /** True when the active profile is read-only (Instant), which is bot-neutral until a bot is chosen. */
  readOnly?: boolean;
  pick(botId: string | null): void;
}
const botPicker = store<NewPageBotPicker | null>(null);
export function setNewPageBotPicker(next: NewPageBotPicker | null): void { botPicker.set(next); }
export function useNewPageBotPicker(): NewPageBotPicker | null { return useSyncExternalStore(botPicker.subscribe, botPicker.get, botPicker.get); }

/** What the open New page offers the composer's picker; null while no New page is open. */
export interface NewPagePicker { profiles: readonly Profile[]; current: Profile; pick(profileId: string): void }
const picker = store<NewPagePicker | null>(null);
export function setNewPagePicker(next: NewPagePicker | null): void { picker.set(next); }
export function useNewPagePicker(): NewPagePicker | null { return useSyncExternalStore(picker.subscribe, picker.get, picker.get); }

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
/** Next profile: Shift+Tab in the New page's composer, built in (BB takes no Shift+Tab default from a plugin command). */
export const NEXT_PROFILE_KEY = isMac ? "⇧Tab" : "Shift+Tab";
/** Next profile's command (Studio: Next profile): rebindable, in the palette while New is open; Mod+Shift+. by default. */
export const NEXT_PROFILE_COMMAND = "next-profile";
export const NEXT_PROFILE_SHORTCUT = { key: ".", mod: true, shift: true } as const;
export const NEXT_PROFILE_COMMAND_KEY = isMac ? "⇧⌘." : "Ctrl+Shift+.";

/** The profile after `currentId`, wrapping (before it for step -1); null with fewer than two. */
export function nextProfileId(profiles: readonly Pick<Profile, "id">[], currentId: string, step: 1 | -1 = 1): string | null {
  if (profiles.length < 2) return null;
  const at = profiles.findIndex((each) => each.id === currentId);
  if (at < 0) return profiles[0]!.id;
  return profiles[(at + step + profiles.length) % profiles.length]!.id;
}
/** Whether a New page is open (Next profile has something to switch). */
export function newPageOpen(): boolean { return picker.get() !== null; }
/** Switches the open New page to its next profile; false with no New page open or only one profile. */
export function cycleNewPageProfile(step: 1 | -1 = 1): boolean {
  const open = picker.get();
  const next = open ? nextProfileId(open.profiles, open.current.id, step) : null;
  if (!open || !next) return false;
  open.pick(next);
  return true;
}

const draft = store("");
/** The New page composer's text, for the search over Instant chats. */
export function setNewPageDraft(text: string): void { draft.set(text); }
export function useNewPageDraft(): string { return useSyncExternalStore(draft.subscribe, draft.get, draft.get); }

/** For tests. */
export function resetNewPage(): void { request.set({ profileId: null, botId: null, n: 0 }); picker.set(null); botPicker.set(null); draft.set(""); }
