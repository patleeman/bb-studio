// Legacy tag nudges were retired when Studio Projects replaced tags.
// Kept as a no-op pass-through so create tools carry zero tag prompt bloat.

export const CREATE_TOOLS: ReadonlySet<string> = new Set(["pages_create", "design_create", "whiteboard_create"]);
export const TAG_DESCRIPTION = "";

export function tagHint(_names: readonly string[]): string | null {
  return null;
}

type Tool = { name: string; description: string; execute: (input: never, ctx: never) => unknown };

export function withTagHint<T extends Tool>(tool: T, _tagNames: () => readonly string[]): T {
  return tool;
}
