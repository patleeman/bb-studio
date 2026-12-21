import type Database from "better-sqlite3";
import { randomBytes } from "node:crypto";
import type {
  StudioProjectDetail,
  StudioProjectItemView,
  StudioProjectNoteView,
  StudioProjectRef,
  StudioProjectRepoView,
  StudioProjectSummary,
  StudioProjectThreadView,
  StudioProjectWorklogView,
} from "./contract";

export interface ProjectRow {
  id: string;
  slug: string;
  name: string;
  icon: string | null;
  color: string | null;
  status_summary: string;
  brief: string;
  brief_page_id: string | null;
  default_bot_id: string | null;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface LiveThreadFact {
  threadId: string;
  title: string;
  botId: string | null;
  botName: string | null;
  status: "running" | "needs-you" | "failed" | "idle";
  archived?: boolean;
  unread: boolean;
  updatedAt: number;
  latest: string | null;
}

export interface LiveItemFact {
  itemKey: string;
  pluginId: string;
  itemId: string;
  title: string;
  kind: string;
  updatedAt: number | null;
}

export interface ProjectStoreDeps {
  db: Database.Database;
  now?: () => number;
  changed?: () => void;
  resolveThreads?: (threadIds: readonly string[]) => Promise<Map<string, LiveThreadFact>> | Map<string, LiveThreadFact>;
  resolveItem?: (itemKey: string) => LiveItemFact | null;
  botName?: (botId: string | null) => string | null;
}

function makeId(prefix: string): string {
  return `${prefix}_${randomBytes(5).toString("hex")}`;
}

export function slugifyProject(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || "project";
}

export class StudioProjectStore {
  private readonly db: Database.Database;
  private readonly now: () => number;
  private readonly changed: () => void;
  private readonly deps: ProjectStoreDeps;

  constructor(deps: ProjectStoreDeps) {
    this.db = deps.db;
    this.now = deps.now ?? (() => Date.now());
    this.changed = deps.changed ?? (() => {});
    this.deps = deps;
  }

  private uniqueSlug(name: string, excludeId?: string): string {
    const base = slugifyProject(name);
    let candidate = base;
    for (let i = 2; i < 1000; i++) {
      const existing = this.db
        .prepare("SELECT id FROM studio_projects WHERE slug = ? COLLATE NOCASE")
        .get(candidate) as { id: string } | undefined;
      if (!existing || existing.id === excludeId) return candidate;
      candidate = `${base}-${i}`;
    }
    return `${base}-${randomBytes(2).toString("hex")}`;
  }

  getRow(idOrSlug: string): ProjectRow | null {
    const row = this.db
      .prepare("SELECT * FROM studio_projects WHERE id = ? OR slug = ? COLLATE NOCASE")
      .get(idOrSlug, idOrSlug) as ProjectRow | undefined;
    return row ?? null;
  }

  listRows(includeArchived = false): ProjectRow[] {
    const sql = includeArchived
      ? "SELECT * FROM studio_projects ORDER BY updated_at DESC, name COLLATE NOCASE ASC"
      : "SELECT * FROM studio_projects WHERE archived_at IS NULL ORDER BY updated_at DESC, name COLLATE NOCASE ASC";
    return this.db.prepare(sql).all() as ProjectRow[];
  }

  create(input: {
    name: string;
    icon?: string | null;
    color?: string | null;
    brief?: string;
    statusSummary?: string;
    defaultBotId?: string | null;
  }): ProjectRow {
    const id = makeId("sproj");
    const slug = this.uniqueSlug(input.name);
    const ts = this.now();
    this.db
      .prepare(
        `INSERT INTO studio_projects (id, slug, name, icon, color, status_summary, brief, brief_page_id, default_bot_id, archived_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?)`,
      )
      .run(
        id,
        slug,
        input.name.trim(),
        input.icon?.trim() || null,
        input.color?.trim() || null,
        (input.statusSummary ?? "").trim(),
        input.brief ?? "",
        input.defaultBotId ?? null,
        ts,
        ts,
      );
    this.changed();
    return this.getRow(id)!;
  }

  update(
    projectId: string,
    patch: {
      name?: string;
      icon?: string | null;
      color?: string | null;
      statusSummary?: string;
      brief?: string;
      briefPageId?: string | null;
      defaultBotId?: string | null;
    },
  ): ProjectRow {
    const cur = this.getRow(projectId);
    if (!cur) throw new Error(`Project not found: ${projectId}`);
    const nextName = patch.name !== undefined ? patch.name.trim() : cur.name;
    const nextSlug = patch.name !== undefined && nextName !== cur.name ? this.uniqueSlug(nextName, cur.id) : cur.slug;
    const ts = this.now();
    const nextDefaultBot = patch.defaultBotId !== undefined ? patch.defaultBotId : cur.default_bot_id;
    this.db
      .prepare(
        `UPDATE studio_projects
         SET slug = ?, name = ?, icon = ?, color = ?, status_summary = ?, brief = ?, brief_page_id = ?, default_bot_id = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextSlug,
        nextName,
        patch.icon !== undefined ? (patch.icon?.trim() || null) : cur.icon,
        patch.color !== undefined ? (patch.color?.trim() || null) : cur.color,
        patch.statusSummary !== undefined ? patch.statusSummary.trim() : cur.status_summary,
        patch.brief !== undefined ? patch.brief : cur.brief,
        patch.briefPageId !== undefined ? patch.briefPageId : cur.brief_page_id,
        nextDefaultBot,
        ts,
        cur.id,
      );
    // Reassigning a Project's Bot proxies all Project-owned automations & output to the new Bot.
    if (nextDefaultBot && nextDefaultBot !== cur.default_bot_id) {
      try {
        const nextBotRow = this.db.prepare("SELECT thread_id FROM bots WHERE id = ?").get(nextDefaultBot) as { thread_id: string | null } | undefined;
        const prevBotRow = cur.default_bot_id
          ? (this.db.prepare("SELECT thread_id FROM bots WHERE id = ?").get(cur.default_bot_id) as { thread_id: string | null } | undefined)
          : undefined;
        this.db
          .prepare("UPDATE bot_automations SET bot_id = ?, updated_at = ? WHERE studio_project_id = ?")
          .run(nextDefaultBot, ts, cur.id);
        if (nextBotRow?.thread_id) {
          if (prevBotRow?.thread_id) {
            this.db
              .prepare(
                "UPDATE bot_automations SET target_thread_id = ?, updated_at = ? WHERE studio_project_id = ? AND (target = 'main' OR target_thread_id = ?)",
              )
              .run(nextBotRow.thread_id, ts, cur.id, prevBotRow.thread_id);
          } else {
            this.db
              .prepare("UPDATE bot_automations SET target_thread_id = ?, updated_at = ? WHERE studio_project_id = ? AND target = 'main'")
              .run(nextBotRow.thread_id, ts, cur.id);
          }
        }
      } catch (err) {
        console.warn(`[studio] Failed to proxy project ${cur.id} automations to bot ${nextDefaultBot}:`, err);
      }
    }
    this.changed();
    return this.getRow(cur.id)!;
  }

  /** Updates only `status_summary` without bumping `updated_at` (used by background status refresh). */
  updateStatusSummary(projectId: string, statusSummary: string): void {
    const cur = this.getRow(projectId);
    if (!cur) throw new Error(`Project not found: ${projectId}`);
    this.db
      .prepare("UPDATE studio_projects SET status_summary = ? WHERE id = ?")
      .run(statusSummary.trim(), cur.id);
    this.changed();
  }

  setArchived(projectId: string, archived: boolean): void {
    const cur = this.getRow(projectId);
    if (!cur) throw new Error(`Project not found: ${projectId}`);
    const ts = this.now();
    this.db
      .prepare("UPDATE studio_projects SET archived_at = ?, updated_at = ? WHERE id = ?")
      .run(archived ? ts : null, ts, cur.id);
    this.changed();
  }

  delete(projectId: string): void {
    const cur = this.getRow(projectId);
    if (!cur) throw new Error(`Project not found: ${projectId}`);
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM studio_project_threads WHERE project_id = ?").run(cur.id);
      this.db.prepare("DELETE FROM studio_project_items WHERE project_id = ?").run(cur.id);
      this.db.prepare("DELETE FROM studio_project_repos WHERE project_id = ?").run(cur.id);
      this.db.prepare("DELETE FROM studio_project_worklog WHERE project_id = ?").run(cur.id);
      this.db.prepare("DELETE FROM studio_project_notes WHERE project_id = ?").run(cur.id);
      this.db.prepare("UPDATE bot_automations SET studio_project_id = NULL WHERE studio_project_id = ?").run(cur.id);
      this.db.prepare("DELETE FROM studio_projects WHERE id = ?").run(cur.id);
    })();
    this.changed();
  }

  attachThread(projectId: string, threadId: string): void {
    const cur = this.getRow(projectId);
    if (!cur) throw new Error(`Project not found: ${projectId}`);
    const ts = this.now();
    this.db
      .prepare("INSERT OR IGNORE INTO studio_project_threads (project_id, thread_id, attached_at) VALUES (?, ?, ?)")
      .run(cur.id, threadId, ts);
    this.db.prepare("UPDATE studio_projects SET updated_at = ? WHERE id = ?").run(ts, cur.id);
    this.changed();
  }

  detachThread(projectId: string, threadId: string): void {
    const cur = this.getRow(projectId);
    if (!cur) return;
    this.db
      .prepare("DELETE FROM studio_project_threads WHERE project_id = ? AND thread_id = ?")
      .run(cur.id, threadId);
    this.changed();
  }

  projectsForThread(threadId: string): StudioProjectRef[] {
    const rows = this.db
      .prepare(
        `SELECT p.id, p.slug, p.name, p.icon, p.color
         FROM studio_project_threads pt
         JOIN studio_projects p ON p.id = pt.project_id
         WHERE pt.thread_id = ? AND p.archived_at IS NULL
         ORDER BY p.name COLLATE NOCASE ASC`,
      )
      .all(threadId) as Array<{ id: string; slug: string; name: string; icon: string | null; color: string | null }>;
    return rows;
  }

  threadIdsForProject(projectId: string): Array<{ threadId: string; attachedAt: number }> {
    return this.db
      .prepare("SELECT thread_id AS threadId, attached_at AS attachedAt FROM studio_project_threads WHERE project_id = ? ORDER BY attached_at DESC")
      .all(projectId) as Array<{ threadId: string; attachedAt: number }>;
  }

  attachItem(projectId: string, itemKey: string): void {
    const cur = this.getRow(projectId);
    if (!cur) throw new Error(`Project not found: ${projectId}`);
    const ts = this.now();
    this.db
      .prepare("INSERT OR IGNORE INTO studio_project_items (project_id, item_key, attached_at) VALUES (?, ?, ?)")
      .run(cur.id, itemKey, ts);
    this.db.prepare("UPDATE studio_projects SET updated_at = ? WHERE id = ?").run(ts, cur.id);
    this.changed();
  }

  /** Auto-attaches a newly created Studio item (e.g. `pages:pg_123`) to every active Project linked to `threadId`. */
  autoAttachItemFromThread(threadId: string | null | undefined, itemKey: string): number {
    if (!threadId) return 0;
    const projects = this.projectsForThread(threadId);
    if (projects.length === 0) return 0;
    const ts = this.now();
    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO studio_project_items (project_id, item_key, attached_at) VALUES (?, ?, ?)",
    );
    const touch = this.db.prepare("UPDATE studio_projects SET updated_at = ? WHERE id = ?");
    let count = 0;
    for (const p of projects) {
      const info = insert.run(p.id, itemKey, ts);
      if (info.changes > 0) {
        touch.run(ts, p.id);
        count++;
      }
    }
    if (count > 0) this.changed();
    return count;
  }

  detachItem(projectId: string, itemKey: string): void {
    const cur = this.getRow(projectId);
    if (!cur) return;
    this.db
      .prepare("DELETE FROM studio_project_items WHERE project_id = ? AND item_key = ?")
      .run(cur.id, itemKey);
    this.changed();
  }

  attachRepo(projectId: string, bbProjectId: string, repoName: string, repoPath?: string | null): void {
    const cur = this.getRow(projectId);
    if (!cur) throw new Error(`Project not found: ${projectId}`);
    const ts = this.now();
    this.db
      .prepare(
        `INSERT INTO studio_project_repos (project_id, bb_project_id, repo_name, repo_path, attached_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (project_id, bb_project_id) DO UPDATE SET repo_name = excluded.repo_name, repo_path = excluded.repo_path`,
      )
      .run(cur.id, bbProjectId, repoName.trim(), repoPath ?? null, ts);
    this.db.prepare("UPDATE studio_projects SET updated_at = ? WHERE id = ?").run(ts, cur.id);
    this.changed();
  }

  detachRepo(projectId: string, bbProjectId: string): void {
    const cur = this.getRow(projectId);
    if (!cur) return;
    this.db
      .prepare("DELETE FROM studio_project_repos WHERE project_id = ? AND bb_project_id = ?")
      .run(cur.id, bbProjectId);
    this.changed();
  }

  reposForProject(projectId: string): StudioProjectRepoView[] {
    return this.db
      .prepare(
        `SELECT bb_project_id AS bbProjectId, repo_name AS repoName, repo_path AS repoPath, attached_at AS attachedAt
         FROM studio_project_repos WHERE project_id = ? ORDER BY repo_name COLLATE NOCASE ASC`,
      )
      .all(projectId) as StudioProjectRepoView[];
  }

  logWork(input: {
    projectId: string;
    summary: string;
    threadId?: string | null;
    botId?: string | null;
    statusSummary?: string;
  }): StudioProjectWorklogView {
    const cur = this.getRow(input.projectId);
    if (!cur) throw new Error(`Project not found: ${input.projectId}`);
    const id = makeId("pwl");
    const ts = this.now();
    this.db
      .prepare(
        `INSERT INTO studio_project_worklog (id, project_id, thread_id, bot_id, summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, cur.id, input.threadId ?? null, input.botId ?? null, input.summary.trim(), ts);
    if (input.statusSummary !== undefined) {
      this.db
        .prepare("UPDATE studio_projects SET status_summary = ?, updated_at = ? WHERE id = ?")
        .run(input.statusSummary.trim(), ts, cur.id);
    } else {
      this.db.prepare("UPDATE studio_projects SET updated_at = ? WHERE id = ?").run(ts, cur.id);
    }
    this.changed();
    return {
      id,
      projectId: cur.id,
      threadId: input.threadId ?? null,
      botId: input.botId ?? null,
      botName: this.deps.botName?.(input.botId ?? null) ?? null,
      summary: input.summary.trim(),
      createdAt: ts,
    };
  }

  worklogForProject(projectId: string, limit = 25): StudioProjectWorklogView[] {
    const rows = this.db
      .prepare(
        `SELECT id, project_id AS projectId, thread_id AS threadId, bot_id AS botId, summary, created_at AS createdAt
         FROM studio_project_worklog WHERE project_id = ? ORDER BY created_at DESC LIMIT ?`,
      )
      .all(projectId, limit) as Array<{
      id: string;
      projectId: string;
      threadId: string | null;
      botId: string | null;
      summary: string;
      createdAt: number;
    }>;
    return rows.map((row) => ({
      ...row,
      botName: this.deps.botName?.(row.botId) ?? null,
    }));
  }

  worklogForThread(projectId: string, threadId: string, limit = 10): StudioProjectWorklogView[] {
    const rows = this.db
      .prepare(
        `SELECT id, project_id AS projectId, thread_id AS threadId, bot_id AS botId, summary, created_at AS createdAt
         FROM studio_project_worklog WHERE project_id = ? AND thread_id = ? ORDER BY created_at DESC LIMIT ?`,
      )
      .all(projectId, threadId, limit) as Array<{
      id: string;
      projectId: string;
      threadId: string | null;
      botId: string | null;
      summary: string;
      createdAt: number;
    }>;
    return rows.map((row) => ({
      ...row,
      botName: this.deps.botName?.(row.botId) ?? null,
    }));
  }

  listNotes(projectId: string): StudioProjectNoteView[] {
    const rows = this.db
      .prepare(
        `SELECT id, project_id, title, body, is_task, done, pinned, linked_thread_id, created_at, updated_at
         FROM studio_project_notes
         WHERE project_id = ?
         ORDER BY pinned DESC, done ASC, updated_at DESC`,
      )
      .all(projectId) as Array<{
      id: string;
      project_id: string;
      title: string;
      body: string;
      is_task: number;
      done: number;
      pinned: number;
      linked_thread_id: string | null;
      created_at: number;
      updated_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      title: r.title,
      body: r.body,
      isTask: Boolean(r.is_task),
      done: Boolean(r.done),
      pinned: Boolean(r.pinned),
      linkedThreadId: r.linked_thread_id,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  createNote(input: {
    projectId: string;
    title: string;
    body?: string;
    isTask?: boolean;
    pinned?: boolean;
    linkedThreadId?: string | null;
  }): StudioProjectNoteView {
    const cur = this.getRow(input.projectId);
    if (!cur) throw new Error(`Project not found: ${input.projectId}`);
    const id = makeId("pnote");
    const ts = this.now();
    this.db
      .prepare(
        `INSERT INTO studio_project_notes (id, project_id, title, body, is_task, done, pinned, linked_thread_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
      )
      .run(
        id,
        cur.id,
        input.title.trim(),
        input.body ?? "",
        input.isTask ? 1 : 0,
        input.pinned ? 1 : 0,
        input.linkedThreadId ?? null,
        ts,
        ts,
      );
    this.db.prepare("UPDATE studio_projects SET updated_at = ? WHERE id = ?").run(ts, cur.id);
    this.changed();
    return {
      id,
      projectId: cur.id,
      title: input.title.trim(),
      body: input.body ?? "",
      isTask: Boolean(input.isTask),
      done: false,
      pinned: Boolean(input.pinned),
      linkedThreadId: input.linkedThreadId ?? null,
      createdAt: ts,
      updatedAt: ts,
    };
  }

  updateNote(
    noteId: string,
    patch: {
      title?: string;
      body?: string;
      isTask?: boolean;
      done?: boolean;
      pinned?: boolean;
      linkedThreadId?: string | null;
    },
  ): StudioProjectNoteView {
    const cur = this.db
      .prepare(
        `SELECT id, project_id, title, body, is_task, done, pinned, linked_thread_id, created_at, updated_at
         FROM studio_project_notes WHERE id = ?`,
      )
      .get(noteId) as
      | {
          id: string;
          project_id: string;
          title: string;
          body: string;
          is_task: number;
          done: number;
          pinned: number;
          linked_thread_id: string | null;
          created_at: number;
          updated_at: number;
        }
      | undefined;
    if (!cur) throw new Error(`Project note not found: ${noteId}`);
    const nextIsTask = patch.isTask !== undefined ? patch.isTask : Boolean(cur.is_task);
    const nextDone = nextIsTask ? (patch.done !== undefined ? patch.done : Boolean(cur.done)) : false;
    const nextPinned = patch.pinned !== undefined ? patch.pinned : Boolean(cur.pinned);
    const nextTitle = patch.title !== undefined ? patch.title.trim() : cur.title;
    const nextBody = patch.body !== undefined ? patch.body : cur.body;
    const nextLinked = patch.linkedThreadId !== undefined ? patch.linkedThreadId : cur.linked_thread_id;
    const ts = this.now();
    this.db
      .prepare(
        `UPDATE studio_project_notes
         SET title = ?, body = ?, is_task = ?, done = ?, pinned = ?, linked_thread_id = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(nextTitle, nextBody, nextIsTask ? 1 : 0, nextDone ? 1 : 0, nextPinned ? 1 : 0, nextLinked, ts, cur.id);
    this.changed();
    return {
      id: cur.id,
      projectId: cur.project_id,
      title: nextTitle,
      body: nextBody,
      isTask: nextIsTask,
      done: nextDone,
      pinned: nextPinned,
      linkedThreadId: nextLinked,
      createdAt: cur.created_at,
      updatedAt: ts,
    };
  }

  deleteNote(noteId: string): void {
    this.db.prepare("DELETE FROM studio_project_notes WHERE id = ?").run(noteId);
    this.changed();
  }

  private buildSummary(
    row: ProjectRow,
    threadFacts: Map<string, LiveThreadFact>,
    preloaded?: {
      threadLinks?: Array<{ threadId: string; attachedAt: number }>;
      itemCount?: number;
      repoCount?: number;
      groupIds?: string[];
    },
  ): StudioProjectSummary {
    const threadLinks = preloaded?.threadLinks ?? this.threadIdsForProject(row.id);
    const threads: StudioProjectThreadView[] = threadLinks
      .map((link) => {
        const fact = threadFacts.get(link.threadId);
        return {
          threadId: link.threadId,
          title: fact?.title ?? link.threadId,
          botId: fact?.botId ?? null,
          botName: fact?.botName ?? null,
          status: fact?.status ?? "idle",
          archived: Boolean(fact?.archived),
          unread: fact?.unread ?? false,
          updatedAt: fact?.updatedAt ?? link.attachedAt,
          latest: fact?.latest ?? null,
          attachedAt: link.attachedAt,
        };
      })
      .sort((a, b) => {
        if (a.archived !== b.archived) return Number(a.archived) - Number(b.archived);
        const rank = (s: StudioProjectThreadView["status"]) =>
          s === "needs-you" ? 0 : s === "running" ? 1 : s === "failed" ? 2 : 3;
        return rank(a.status) - rank(b.status) || b.updatedAt - a.updatedAt;
      });
    const activeThreads = threads.filter((t) => !t.archived);
    const itemCount =
      preloaded?.itemCount ??
      (this.db.prepare("SELECT COUNT(*) AS c FROM studio_project_items WHERE project_id = ?").get(row.id) as { c: number }).c;
    const repoCount =
      preloaded?.repoCount ??
      (this.db.prepare("SELECT COUNT(*) AS c FROM studio_project_repos WHERE project_id = ?").get(row.id) as { c: number }).c;
    const groupIds =
      preloaded?.groupIds ??
      (
        this.db
          .prepare("SELECT item_key FROM studio_project_items WHERE project_id = ? AND item_key LIKE 'councils:%' ORDER BY attached_at DESC")
          .all(row.id) as Array<{ item_key: string }>
      ).map((r) => r.item_key.slice("councils:".length));

    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      icon: row.icon,
      color: row.color,
      statusSummary: row.status_summary,
      briefPageId: row.brief_page_id,
      defaultBotId: row.default_bot_id ?? null,
      archivedAt: row.archived_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      runningCount: activeThreads.filter((t) => t.status === "running").length,
      needsYouCount: activeThreads.filter((t) => t.status === "needs-you").length,
      failedCount: activeThreads.filter((t) => t.status === "failed").length,
      unreadCount: activeThreads.filter((t) => t.unread).length,
      threadCount: activeThreads.length,
      itemCount,
      repoCount,
      threads,
      groupIds,
    };
  }

  async listViews(includeArchived = false): Promise<{ projects: StudioProjectSummary[] }> {
    const rows = this.listRows(includeArchived);
    if (rows.length === 0) return { projects: [] };

    // Batch-load threads, item counts, group IDs, and repo counts across all projects in O(1) SQL queries.
    const threadsByProject = new Map<string, Array<{ threadId: string; attachedAt: number }>>();
    const allThreadIds = new Set<string>();
    const projectIds = new Set(rows.map((r) => r.id));
    const allThreadRows = this.db
      .prepare("SELECT project_id, thread_id AS threadId, attached_at AS attachedAt FROM studio_project_threads ORDER BY attached_at DESC")
      .all() as Array<{ project_id: string; threadId: string; attachedAt: number }>;
    for (const r of allThreadRows) {
      if (!projectIds.has(r.project_id)) continue;
      let list = threadsByProject.get(r.project_id);
      if (!list) {
        list = [];
        threadsByProject.set(r.project_id, list);
      }
      list.push({ threadId: r.threadId, attachedAt: r.attachedAt });
      allThreadIds.add(r.threadId);
    }

    const itemCounts = new Map<string, number>();
    for (const r of this.db
      .prepare("SELECT project_id, COUNT(*) AS c FROM studio_project_items GROUP BY project_id")
      .all() as Array<{ project_id: string; c: number }>) {
      itemCounts.set(r.project_id, r.c);
    }

    const groupIdsByProject = new Map<string, string[]>();
    for (const r of this.db
      .prepare("SELECT project_id, item_key FROM studio_project_items WHERE item_key LIKE 'councils:%' ORDER BY attached_at DESC")
      .all() as Array<{ project_id: string; item_key: string }>) {
      if (!projectIds.has(r.project_id)) continue;
      let list = groupIdsByProject.get(r.project_id);
      if (!list) {
        list = [];
        groupIdsByProject.set(r.project_id, list);
      }
      list.push(r.item_key.slice("councils:".length));
    }

    const repoCounts = new Map<string, number>();
    for (const r of this.db
      .prepare("SELECT project_id, COUNT(*) AS c FROM studio_project_repos GROUP BY project_id")
      .all() as Array<{ project_id: string; c: number }>) {
      repoCounts.set(r.project_id, r.c);
    }

    const threadFacts =
      allThreadIds.size > 0 && this.deps.resolveThreads
        ? await this.deps.resolveThreads([...allThreadIds])
        : new Map<string, LiveThreadFact>();

    const projects = rows.map((row) =>
      this.buildSummary(row, threadFacts, {
        threadLinks: threadsByProject.get(row.id) ?? [],
        itemCount: itemCounts.get(row.id) ?? 0,
        repoCount: repoCounts.get(row.id) ?? 0,
        groupIds: groupIdsByProject.get(row.id) ?? [],
      }),
    );
    projects.sort(
      (a, b) =>
        Number(b.needsYouCount > 0) - Number(a.needsYouCount > 0) ||
        Number(b.runningCount > 0) - Number(a.runningCount > 0) ||
        b.updatedAt - a.updatedAt,
    );
    return { projects };
  }

  async detailView(idOrSlug: string): Promise<StudioProjectDetail | null> {
    const row = this.getRow(idOrSlug);
    if (!row) return null;
    const threadLinks = this.threadIdsForProject(row.id);
    const threadFacts =
      threadLinks.length > 0 && this.deps.resolveThreads
        ? await this.deps.resolveThreads(threadLinks.map((t) => t.threadId))
        : new Map<string, LiveThreadFact>();
    const summary = this.buildSummary(row, threadFacts, { threadLinks });
    const itemLinks = this.db
      .prepare("SELECT item_key AS itemKey, attached_at AS attachedAt FROM studio_project_items WHERE project_id = ? ORDER BY attached_at DESC")
      .all(row.id) as Array<{ itemKey: string; attachedAt: number }>;
    const items: StudioProjectItemView[] = itemLinks.map((link) => {
      const resolved = this.deps.resolveItem?.(link.itemKey);
      const colon = link.itemKey.indexOf(":");
      const pluginId = resolved?.pluginId ?? (colon >= 0 ? link.itemKey.slice(0, colon) : "studio");
      const itemId = resolved?.itemId ?? (colon >= 0 ? link.itemKey.slice(colon + 1) : link.itemKey);
      return {
        itemKey: link.itemKey,
        pluginId,
        itemId,
        title: resolved?.title ?? itemId,
        kind: resolved?.kind ?? pluginId,
        updatedAt: resolved?.updatedAt ?? null,
        attachedAt: link.attachedAt,
      };
    });
    return {
      ...summary,
      brief: row.brief,
      items,
      repos: this.reposForProject(row.id),
      worklog: this.worklogForProject(row.id, 30),
      notes: this.listNotes(row.id),
    };
  }

  /**
   * Compact trailing `experimental_turnContext` block for any thread attached to
   * one or more Studio Projects. Never injected into the system prompt so
   * attaching/switching Projects mid-thread stays 100% KV prefix-cache safe.
   */
  turnContextForThread(threadId: string): string | null {
    const refs = this.projectsForThread(threadId);
    if (refs.length === 0) return null;
    const blocks: string[] = [];
    for (const ref of refs) {
      const row = this.getRow(ref.id);
      if (!row) continue;
      const lines = [`Project ${JSON.stringify(row.name)} (${row.id}):`];
      if (row.status_summary) lines.push(`  Status: ${row.status_summary}`);
      const repos = this.reposForProject(row.id);
      if (repos.length > 0) {
        lines.push(
          `  Repos: ${repos.map((r) => `${r.repoName} (${r.bbProjectId}${r.repoPath ? ` @ ${r.repoPath}` : ""})`).join(", ")}`,
        );
      }
      if (row.brief_page_id) lines.push(`  Brief page: @page:${row.brief_page_id}`);
      const openTasks = this.listNotes(row.id)
        .filter((n) => (n.isTask && !n.done) || n.pinned)
        .slice(0, 5);
      if (openTasks.length > 0) {
        lines.push(`  Notes/Tasks: ${openTasks.map((n) => `${n.isTask ? "[ ] " : ""}${n.title}`).join(" | ")}`);
      }
      const recent = this.worklogForProject(row.id, 3);
      if (recent.length > 0) {
        lines.push(`  Recent work: ${recent.map((w) => w.summary).join(" | ")}`);
      }
      blocks.push(lines.join("\n"));
    }
    if (blocks.length === 0) return null;
    return [
      "Attached Studio Project context (full brief/docs/worklog via studio_project { op: \"get\", projectId }):",
      ...blocks,
    ].join("\n");
  }
}
