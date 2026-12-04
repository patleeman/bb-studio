import {
  getThread,
  getThreadPluginMetadata,
  type DbQueryConnection,
} from "@bb/db";
import type { ForkProviderOptionsContext } from "@get-bb/plugin-sdk";

export function forkProviderOptionsContext(
  deps: {
    db: DbQueryConnection;
    providerRegistry: {
      get(providerId: string): { pluginId: string } | null;
    };
  },
  providerId: string,
  threadId: string,
): ForkProviderOptionsContext {
  const pluginId = deps.providerRegistry.get(providerId)?.pluginId;
  if (pluginId === undefined) return {};
  const originPluginId = getThread(deps.db, threadId)?.originPluginId ?? null;
  return {
    experimental_pluginMetadata: getThreadPluginMetadata(
      deps.db,
      threadId,
      pluginId,
    ).metadata,
    experimental_originPluginMetadata:
      originPluginId === null
        ? {}
        : getThreadPluginMetadata(deps.db, threadId, originPluginId).metadata,
  };
}
