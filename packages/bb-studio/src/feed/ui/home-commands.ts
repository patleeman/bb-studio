// Home's ⌘K entries ("Filter: Email", "Next that needs you"…): the open Home
// page sets them and the command palette lists them while it is open. One
// Home at a time sets them; leaving the page clears its own.

export interface HomeCommand {
  key: string;
  title: string;
  icon: string;
  keywords?: readonly string[];
  shortcut?: string;
  run(): void;
}

let current: readonly HomeCommand[] = [];

/** Sets Home's entries; the returned function clears them unless another Home has since set its own. */
export function setHomeCommands(commands: readonly HomeCommand[]): () => void {
  current = commands;
  return () => { if (current === commands) current = []; };
}

export const homeCommands = (): readonly HomeCommand[] => current;
