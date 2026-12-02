// The feed's keyboard: J/K (and the arrows) move, ⌘↵ (Ctrl+↵) is the
// primary action, S snoozes; any other letter goes to the card (E runs its
// finish, W is Won't do, and a letter an action claimed runs that action:
// src/feed/ui/actions.tsx). Single keys never fire while the user types;
// ⌘↵ does, since edits travel with the primary action.
import { isTypingTarget } from "../../ui/typing-target";

export type FeedKey = "next" | "previous" | "primary" | "snooze" | { letter: string };

export function feedKey(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "target" | "isComposing" | "defaultPrevented">): FeedKey | null {
  if (event.defaultPrevented || event.isComposing) return null;
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) return "primary";
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  if (isTypingTarget(event as KeyboardEvent)) return null;
  switch (event.key) {
    case "j": case "J": case "ArrowDown": return "next";
    case "k": case "K": case "ArrowUp": return "previous";
    case "s": case "S": return "snooze";
    default: return /^[a-z]$/i.test(event.key) ? { letter: event.key.toLowerCase() } : null;
  }
}

/** The focus after a move, clamped to the list. */
export function moveFocus(ids: readonly string[], current: string | null, key: "next" | "previous"): string | null {
  if (!ids.length) return null;
  const index = current ? ids.indexOf(current) : -1;
  if (index < 0) return ids[0]!;
  return ids[Math.max(0, Math.min(ids.length - 1, index + (key === "next" ? 1 : -1)))]!;
}

/** Where focus goes when the focused item leaves the list: the next one, else the one before. */
export function focusAfterLeaving(ids: readonly string[], leaving: string): string | null {
  const index = ids.indexOf(leaving);
  if (index < 0) return ids[0] ?? null;
  return ids[index + 1] ?? ids[index - 1] ?? null;
}
