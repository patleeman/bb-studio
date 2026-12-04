import {
  getThread,
  getThreadPluginMetadata,
  type DbQueryConnection,
} from "@bb/db";

export const FOREIGN_TOOL_ALLOWLIST_KEY = "experimental_foreignToolAllowlist";

export interface ForeignToolScope {
  originPluginId: string;
  allowed: ReadonlySet<string>;
}

export function forkForeignToolScope(
  db: DbQueryConnection,
  threadId: string,
): ForeignToolScope | null {
  const originPluginId = getThread(db, threadId)?.originPluginId ?? null;
  if (originPluginId === null) return null;
  const metadata = getThreadPluginMetadata(
    db,
    threadId,
    originPluginId,
  ).metadata;
  if (!Object.hasOwn(metadata, FOREIGN_TOOL_ALLOWLIST_KEY)) return null;
  const listed = metadata[FOREIGN_TOOL_ALLOWLIST_KEY];
  const allowed = Array.isArray(listed)
    ? listed.filter((name): name is string => typeof name === "string")
    : [];
  return { originPluginId, allowed: new Set(allowed) };
}

export function forkToolInScope(
  scope: ForeignToolScope | null,
  tool: { name: string; pluginId: string | null },
): boolean {
  if (scope === null) return true;
  if (tool.pluginId === scope.originPluginId) return true;
  return scope.allowed.has(tool.name);
}

export function forkScopeThreadTools<
  T extends { tool: { name: string }; pluginId: string | null },
>(db: DbQueryConnection, threadId: string, tools: T[]): T[] {
  const scope = forkForeignToolScope(db, threadId);
  if (scope === null) return tools;
  return tools.filter((each) =>
    forkToolInScope(scope, { name: each.tool.name, pluginId: each.pluginId }),
  );
}

export function forkScopeAgentConfiguration<
  C extends { tools: Array<{ tool: { name: string }; pluginId: string }> },
>(db: DbQueryConnection, threadId: string, configuration: C): C {
  return {
    ...configuration,
    tools: forkScopeThreadTools(db, threadId, configuration.tools),
  };
}

export function forkToolCallOutOfScope(
  db: DbQueryConnection,
  threadId: string,
  tool: { name: string; pluginId: string | null },
): boolean {
  return !forkToolInScope(forkForeignToolScope(db, threadId), tool);
}
