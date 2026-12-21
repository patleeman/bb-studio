import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import type { Bots } from "../bot/bot";
import type { registerBotThreads } from "../bot/threads-server";
import type { ItemIndex } from "../item-index";
import { STUDIO_REALTIME_CHANNEL } from "../kit/contract";
import { ProjectStatusUpdater } from "./status-updater";
import { StudioProjectStore, type LiveItemFact, type LiveThreadFact } from "./store";
import { registerProjectTools } from "./tools";

export interface SetupStudioProjectsDeps {
  bb: BbPluginApi;
  db: Database.Database;
  bots: Bots;
  botThreads: ReturnType<typeof registerBotThreads>;
  itemIndex: ItemIndex;
  conversationBot: (threadId: string | null | undefined) => string | null;
}

export function setupStudioProjects(deps: SetupStudioProjectsDeps) {
  const { bb, db, bots, botThreads, itemIndex, conversationBot } = deps;

  const changed = () => {
    bb.realtime.publish(STUDIO_REALTIME_CHANNEL, {
      pluginId: "studio",
      topics: ["threads", "bots", "items"],
    });
  };

  const botName = (botId: string | null): string | null => {
    if (!botId) return null;
    return bots.stored(botId)?.name ?? null;
  };

  const resolveItem = (itemKey: string): LiveItemFact | null => {
    const colon = itemKey.indexOf(":");
    if (colon <= 0) return null;
    const pluginId = itemKey.slice(0, colon);
    const itemId = itemKey.slice(colon + 1);
    if (pluginId === "councils") {
      const row = db
        .prepare("SELECT id, title, updated_at FROM councils WHERE id = ? AND archived_at IS NULL")
        .get(itemId) as { id: string; title: string; updated_at: number } | undefined;
      if (!row) return null;
      return {
        itemKey,
        pluginId: "councils",
        itemId: row.id,
        title: row.title || "Untitled Group",
        kind: "group",
        updatedAt: row.updated_at,
      };
    }
    const indexed = itemIndex.get(itemId, pluginId);
    if (!indexed) return null;
    return {
      itemKey,
      pluginId: indexed.pluginId,
      itemId: indexed.id,
      title: indexed.title || indexed.id,
      kind: indexed.type,
      updatedAt: indexed.updatedAt,
    };
  };

  const resolveThreads = async (threadIds: readonly string[]): Promise<Map<string, LiveThreadFact>> => {
    const out = new Map<string, LiveThreadFact>();
    if (threadIds.length === 0) return out;
    const wanted = new Set(threadIds);
    // Fast lookup from BB threads list
    let listed: Array<{ id: string; title?: string | null; status?: string | null; updatedAt?: number | null; lastMessagePreview?: string | null }> = [];
    try {
      const res = await bb.sdk.threads.list({ archived: false });
      listed = res as unknown as typeof listed;
    } catch {
      listed = [];
    }
    const byId = new Map(listed.map((t) => [t.id, t]));
    for (const threadId of wanted) {
      const rec = botThreads.store.get(threadId);
      const raw = byId.get(threadId);
      const botId = rec?.botId ?? bots.forThread(threadId)?.id ?? conversationBot(threadId);
      const rawStatus = raw?.status ?? "";
      let status: LiveThreadFact["status"] = "idle";
      if (rawStatus === "running" || rawStatus === "working" || rawStatus === "active") status = "running";
      else if (rawStatus === "failed" || rawStatus === "error") status = "failed";
      else if (rawStatus === "waiting_for_input" || rawStatus === "needs_attention") status = "needs-you";
      const updatedAt = raw?.updatedAt ?? rec?.updatedAt ?? Date.now();
      const title = raw?.title?.trim() || rec?.title?.trim() || threadId;
      out.set(threadId, {
        threadId,
        title,
        botId,
        botName: botName(botId),
        status,
        unread: false,
        updatedAt,
        latest: raw?.lastMessagePreview?.trim() || null,
      });
    }
    return out;
  };

  const store = new StudioProjectStore({
    db,
    changed,
    resolveThreads,
    resolveItem,
    botName,
  });

  const updater = new ProjectStatusUpdater({
    bb,
    store,
    resolveModel: async () => {
      try {
        const pick = (await bots.signedInModel()) as { providerId?: string; model?: string };
        const { primaryHostId } = await bb.sdk.system.config();
        if (!pick.providerId || !primaryHostId) return null;
        return { providerId: pick.providerId, hostId: primaryHostId, ...(pick.model ? { model: pick.model } : {}) };
      } catch {
        return null;
      }
    },
    log: (msg) => bb.log.warn(msg),
  });

  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
    const botId = bots.forThread(thread.id)?.id ?? conversationBot(thread.id);
    updater.onThreadIdle(thread.id, lastAssistantText, botId);
  });

  bb.onDispose(() => updater.dispose());

  const rpc = {
    studio_projects_list: async ({ includeArchived }: { includeArchived?: boolean }) =>
      store.listViews(Boolean(includeArchived)),
    studio_projects_get: async ({ projectId }: { projectId: string }) => ({
      project: await store.detailView(projectId),
    }),
    studio_projects_create: async (input: {
      name: string;
      icon?: string | null;
      color?: string | null;
      brief?: string;
      statusSummary?: string;
    }) => {
      const row = store.create(input);
      const detail = await store.detailView(row.id);
      if (!detail) throw new Error("Failed to load created project.");
      return { project: detail };
    },
    studio_projects_update: async (input: {
      projectId: string;
      name?: string;
      icon?: string | null;
      color?: string | null;
      statusSummary?: string;
      brief?: string;
      briefPageId?: string | null;
    }) => {
      const { projectId, ...patch } = input;
      const row = store.update(projectId, patch);
      const detail = await store.detailView(row.id);
      if (!detail) throw new Error("Failed to load updated project.");
      return { project: detail };
    },
    studio_projects_archive: ({ projectId, archived }: { projectId: string; archived: boolean }) => {
      store.setArchived(projectId, archived);
      return { ok: true as const };
    },
    studio_projects_delete: ({ projectId }: { projectId: string }) => {
      store.delete(projectId);
      return { ok: true as const };
    },
    studio_projects_attach_thread: ({ projectId, threadId }: { projectId: string; threadId: string }) => {
      store.attachThread(projectId, threadId);
      return { ok: true as const };
    },
    studio_projects_detach_thread: ({ projectId, threadId }: { projectId: string; threadId: string }) => {
      store.detachThread(projectId, threadId);
      return { ok: true as const };
    },
    studio_projects_for_thread: ({ threadId }: { threadId: string }) => ({
      projects: store.projectsForThread(threadId),
    }),
    studio_projects_attach_item: ({ projectId, itemKey }: { projectId: string; itemKey: string }) => {
      store.attachItem(projectId, itemKey);
      return { ok: true as const };
    },
    studio_projects_detach_item: ({ projectId, itemKey }: { projectId: string; itemKey: string }) => {
      store.detachItem(projectId, itemKey);
      return { ok: true as const };
    },
    studio_projects_attach_repo: ({
      projectId,
      bbProjectId,
      repoName,
      repoPath,
    }: {
      projectId: string;
      bbProjectId: string;
      repoName: string;
      repoPath?: string | null;
    }) => {
      store.attachRepo(projectId, bbProjectId, repoName, repoPath ?? null);
      return { ok: true as const };
    },
    studio_projects_detach_repo: ({ projectId, bbProjectId }: { projectId: string; bbProjectId: string }) => {
      store.detachRepo(projectId, bbProjectId);
      return { ok: true as const };
    },
    studio_projects_log_work: ({
      projectId,
      summary,
      threadId,
      botId,
      statusSummary,
    }: {
      projectId: string;
      summary: string;
      threadId?: string;
      botId?: string;
      statusSummary?: string;
    }) => ({
      entry: store.logWork({ projectId, summary, threadId: threadId ?? null, botId: botId ?? null, statusSummary }),
    }),
    studio_projects_refresh_status: async ({ projectId }: { projectId: string }) => ({
      statusSummary: await updater.refreshNow(projectId),
    }),
    studio_projects_reply_thread: async ({ threadId, text }: { threadId: string; text: string }) => {
      await bb.sdk.threads.send({
        threadId,
        mode: "auto",
        input: [{ type: "text", text, mentions: [] }],
      });
      changed();
      return { ok: true as const };
    },
  };

  const registerTool = () => {
    registerProjectTools(bb, {
      store,
      botForThread: (threadId) => (threadId ? bots.forThread(threadId)?.id ?? conversationBot(threadId) : null),
    });
  };

  return { store, updater, rpc, registerTool };
}
