// Wires ModelRouterService to BB's live provider catalog, AccountsService,
// SQLite persistence, realtime notifications, and Studio RPCs.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import type { AccountsService } from "../accounts/service";
import { STUDIO_REALTIME_CHANNEL } from "../kit/contract";
import { routerContract } from "./contract";
import { ROUTER_CHANGED_CHANNEL } from "./shared";
import { ModelRouterService, type LiveProviderInfo, type LiveProviderModel } from "./service";
import { RouterStore } from "./store";

const CATALOG_CACHE_MS = 30_000;

export interface RouterRuntime {
  service: ModelRouterService;
  store: RouterStore;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

export function registerRouter(bb: BbPluginApi, db: Database.Database, accounts: AccountsService): RouterRuntime {
  const store = new RouterStore(db);
  let cachedCatalog: { at: number; providers: LiveProviderInfo[] } | null = null;
  let loadingCatalog: Promise<LiveProviderInfo[]> | null = null;

  const loadProviders = async (refresh = false): Promise<LiveProviderInfo[]> => {
    if (!refresh && cachedCatalog && Date.now() - cachedCatalog.at < CATALOG_CACHE_MS) {
      return cachedCatalog.providers;
    }
    loadingCatalog ??= (async () => {
      const config = asRecord(await bb.sdk.system.config().catch(() => null));
      const hostId = typeof config.primaryHostId === "string" ? config.primaryHostId : undefined;
      let rawProviders: {
        id?: string;
        displayName?: string | null;
        available?: boolean;
        capabilities?: LiveProviderInfo["capabilities"];
      }[];
      try {
        const listed = await bb.sdk.providers.list(hostId ? { hostId } : undefined);
        rawProviders = Array.isArray(listed) ? (listed as typeof rawProviders) : [];
      } catch {
        // Do not cache failed provider fetches for 30s; return last known catalog or empty.
        return cachedCatalog?.providers ?? [];
      }
      const validProviders = rawProviders.filter((p): p is typeof p & { id: string } => typeof p?.id === "string" && p.id.length > 0);
      const out: LiveProviderInfo[] = await Promise.all(
        validProviders.map(async (provider) => {
          const rawModels = asRecord(
            await bb.sdk.providers.models({ providerId: provider.id }).catch(() => null),
          ).models;
          const models: LiveProviderModel[] = [];
          for (const each of Array.isArray(rawModels) ? (rawModels as { model?: string; id?: string; displayName?: string | null }[]) : []) {
            const model = each.model ?? each.id;
            if (!model) continue;
            models.push({ model, displayName: each.displayName ?? null });
          }
          return {
            id: provider.id,
            displayName: provider.displayName ?? null,
            available: provider.available,
            capabilities: provider.capabilities,
            models,
          };
        }),
      );
      cachedCatalog = { at: Date.now(), providers: out };
      return out;
    })().finally(() => {
      loadingCatalog = null;
    });
    return loadingCatalog;
  };

  const service = new ModelRouterService({
    store,
    providers: loadProviders,
    accounts: (refresh) => accounts.status(refresh),
    changed: () => {
      void bb.realtime.publish(ROUTER_CHANGED_CHANNEL, { ok: true });
      void bb.realtime.publish(STUDIO_REALTIME_CHANNEL, { pluginId: "studio" });
    },
  });

  bb.rpc.register(routerContract, {
    "router.resolve": (input) => service.resolve(input),
    "router.status": ({ refresh }) => service.status(refresh === true),
    "router.setRoleOrder": ({ role, candidates }) => service.setRoleOrder(role, candidates),
    "router.setProviderEnabled": ({ target, enabled }) => service.setProviderEnabled(target, enabled),
    "router.log": ({ limit, role }) => service.log({ limit, role }),
  });

  return { service, store };
}
