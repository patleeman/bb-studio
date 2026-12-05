// BB's "New conversation" shortcut (thread.new, ⌘N by default) as BB shows
// it, for the hints that name it: the sidebar's New row and Settings ›
// Profiles. Studio has no shortcut of its own for New: BB's Mod+N lands on
// Studio's New page (startNewConversation in tab-kind-tabs.tsx).
import { useHostAppCommands, type HostAppCommand } from "../kit/app/host-sdk";

/** BB's command id for New conversation, as its palette lists it. */
export const NEW_CONVERSATION_COMMAND = "app:thread.new";

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
/** BB's default, for a BB that doesn't list its commands. */
const DEFAULT_KEY = isMac ? "⌘N" : "Ctrl+N";

/** The shortcut as BB shows it ("⌘N"); null once the user unbinds it. */
export function newConversationKey(commands: readonly HostAppCommand[] | null): string | null {
  const command = commands?.find((each) => each.id === NEW_CONVERSATION_COMMAND);
  if (!command) return DEFAULT_KEY;
  return command.shortcut || null;
}

const noCommands = (): null => null;
const useCommands: () => readonly HostAppCommand[] | null = useHostAppCommands ?? noCommands;

export function useNewConversationKey(): string | null {
  return newConversationKey(useCommands());
}
