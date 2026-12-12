// The New page's window state, outside React: which Bot's + button or Mod+N
// asked for New, and the composer's inline Bot picker while New is open.
import { useSyncExternalStore } from "react";
import type { BotSpace } from "../../bot/threads-contract";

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

/** A request to show New with an optional pre-selected botId; `n` counts requests, so the same one twice still lands. */
export interface NewRequest { botId: string | null; n: number }
const request = store<NewRequest>({ botId: null, n: 0 });

/** BB's Mod+N, the New row, or a bot's + button: New opens (again) with this bot, or plain Threads. */
export function requestNew(botId: string | null = null): void {
  request.set({ botId, n: request.get().n + 1 });
}
export function newRequest(): NewRequest { return request.get(); }
export function useNewRequest(): NewRequest { return useSyncExternalStore(request.subscribe, request.get, request.get); }

/** What the open New page offers the composer's inline bot picker; null while no New page is open. */
export type NewPageBotOption = Pick<BotSpace, "id" | "name" | "avatar" | "shape" | "color">;
export interface NewPageBotPicker {
  bots: readonly NewPageBotOption[];
  /** Selected bot id, or null for a plain thread (no bot). */
  botId: string | null;
  pick(botId: string | null): void;
}
const botPicker = store<NewPageBotPicker | null>(null);
export function setNewPageBotPicker(next: NewPageBotPicker | null): void { botPicker.set(next); }
export function useNewPageBotPicker(): NewPageBotPicker | null { return useSyncExternalStore(botPicker.subscribe, botPicker.get, botPicker.get); }

/** For tests. */
export function resetNewPage(): void { request.set({ botId: null, n: 0 }); botPicker.set(null); }
