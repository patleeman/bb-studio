// The feed's keyboard: J/K (and the arrows) move, ⌘↵ (Ctrl+↵) is the
// primary action, S snoozes; any other letter goes to the card (E runs its
// finish, W is Won't do, and a letter an action claimed runs that action:
// src/feed/ui/actions.tsx). Single keys never fire while the user types;
// ⌘↵ does, since edits travel with the primary action.
import { isTypingTarget } from "../../ui/typing-target";

export type FeedKey = "next" | "previous" | "primary" | "snooze" | { letter: string };

/** Home's keys besides the card's: Enter opens, N the next that needs you, T asks, . More, / search, ? the key sheet, ⇧E clears Handled, Esc leaves. */
export type HomeKey = Exclude<FeedKey, { letter: string }> | "open" | "needsYou" | "ask" | "more" | "search" | "help" | "clearHandled" | "escape" | { letter: string };

export function homeKey(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "target" | "isComposing" | "defaultPrevented">): HomeKey | null {
  if (event.defaultPrevented || event.isComposing) return null;
  if (event.key === "Escape") return "escape";
  const base = feedKey(event);
  if (base === "primary" || event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event as KeyboardEvent)) return base;
  switch (event.key) {
    case "Enter": return "open";
    case "E": return event.shiftKey ? "clearHandled" : base;
    case "n": case "N": return "needsYou";
    case "t": case "T": return "ask";
    case ".": return "more";
    case "/": return "search";
    case "?": return "help";
    default: return base;
  }
}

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

/**
 * Where focus goes once `leaving` has left the list, whatever took it away:
 * the first row after it in the list as it was (`before`) that is still
 * there (`after`), else the nearest one before it; null when none is.
 */
export function neighbourStaying(before: readonly string[], leaving: string, after: readonly string[]): string | null {
  const index = before.indexOf(leaving);
  if (index < 0) return null;
  const staying = new Set(after);
  for (let at = index + 1; at < before.length; at += 1) if (staying.has(before[at]!)) return before[at]!;
  for (let at = index - 1; at >= 0; at -= 1) if (staying.has(before[at]!)) return before[at]!;
  return null;
}
