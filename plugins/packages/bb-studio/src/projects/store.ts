import type Database from "better-sqlite3";
import { randomBytes } from "node:crypto";
import type {
  StudioProjectDetail,
  StudioProjectItemView,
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
  }): ProjectRow {
    const id = makeId("sproj");
    const slug = this.uniqueSlug(input.name);
    const ts = this.now();
    this.db
      .prepare(
        `INSERT INTO studio_projects (id, slug, name, icon, color, status_summary, brief, brief_page_id, archived_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      )
      .run(
        id,
        slug,
        input.name.trim(),
        input.icon?.trim() || null,
        input.color?.trim() || null,
        (input.statusSummary ?? "").trim(),
        input.brief ?? "",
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
    },
  ): ProjectRow {
    const cur = this.getRow(projectId);
    if (!cur) throw new Error(`Project not found: ${projectId}`);
    const nextName = patch.name !== undefined ? patch.name.trim() : cur.name;
    const nextSlug = patch.name !== undefined && nextName !== cur.name ? this.uniqueSlug(nextName, cur.id) : cur.slug;
    const ts = this.now();
    this.db
      .prepare(
        `UPDATE studio_projects
         SET slug = ?, name = ?, icon = ?, color = ?, status_summary = ?, brief = ?, brief_page_id = ?, updated_at = ?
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
        ts,
        cur.id,
      );
    this.changed();
    return this.getRow(cur.id)!;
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
    this.db.prepare("DELETE FROM studio_projects WHERE id = ?").run(cur.id);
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

  /** Counts legacy Studio tags that have tagged items and haven't been promoted to a Project yet. */
  importableTagCount(): number {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT t.name
         FROM tags t
         JOIN item_tags it ON it.tag_id = t.id`,
      )
      .all() as Array<{ name: string }>;
    let count = 0;
    for (const row of rows) {
      const slug = slugifyProject(row.name);
      if (!this.getRow(slug)) count++;
    }
    return count;
  }

  /** Promotes every legacy tag with items into a Studio Project and links its tagged items. */
  importFromTags(): { created: number; linkedItems: number } {
    const tagRows = this.db
      .prepare(
        `SELECT t.id, t.name, t.color, it.plugin_id AS pluginId, it.item_id AS itemId
         FROM tags t
         JOIN item_tags it ON it.tag_id = t.id
         ORDER BY t.name COLLATE NOCASE ASC`,
      )
      .all() as Array<{ id: string; name: string; color: string; pluginId: string; itemId: string }>;
    let created = 0;
    let linkedItems = 0;
    const byTag = new Map<string, { name: string; color: string; keys: string[] }>();
    for (const row of tagRows) {
      let bucket = byTag.get(row.id);
      if (!bucket) {
        bucket = { name: row.name, color: row.color, keys: [] };
        byTag.set(row.id, bucket);
      }
      bucket.keys.push(`${row.pluginId}:${row.itemId}`);
    }
    const ts = this.now();
    const insertItem = this.db.prepare(
      "INSERT OR IGNORE INTO studio_project_items (project_id, item_key, attached_at) VALUES (?, ?, ?)",
    );
    for (const bucket of byTag.values()) {
      const slug = slugifyProject(bucket.name);
      let project = this.getRow(slug);
      if (!project) {
        project = this.create({ name: bucket.name, color: bucket.color });
        created++;
      }
      for (const key of bucket.keys) {
        const res = insertItem.run(project.id, key, ts);
        if (res.changes > 0) linkedItems++;
      }
    }
    if (created > 0 || linkedItems > 0) this.changed();
    return { created, linkedItems };
  }

  private async buildSummary(row: ProjectRow, threadFacts: Map<string, LiveThreadFact>): Promise<StudioProjectSummary> {
    const threadLinks = this.threadIdsForProject(row.id);
    const threads: StudioProjectThreadView[] = threadLinks
      .map((link) => {
        const fact = threadFacts.get(link.threadId);
        return {
          threadId: link.threadId,
          title: fact?.title ?? link.threadId,
          botId: fact?.botId ?? null,
          botName: fact?.botName ?? null,
          status: fact?.status ?? "idle",
          unread: fact?.unread ?? false,
          updatedAt: fact?.updatedAt ?? link.attachedAt,
          latest: fact?.latest ?? null,
          attachedAt: link.attachedAt,
        };
      })
      .sort((a, b) => {
        const rank = (s: StudioProjectThreadView["status"]) =>
          s === "needs-you" ? 0 : s === "running" ? 1 : s === "failed" ? 2 : 3;
        return rank(a.status) - rank(b.status) || b.updatedAt - a.updatedAt;
      });
    const itemCount = (
      this.db.prepare("SELECT COUNT(*) AS c FROM studio_project_items WHERE project_id = ?").get(row.id) as { c: number }
    ).c;
    const repoCount = (
      this.db.prepare("SELECT COUNT(*) AS c FROM studio_project_repos WHERE project_id = ?").get(row.id) as { c: number }
    ).c;

    const groupIds = (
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
      archivedAt: row.archived_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      runningCount: threads.filter((t) => t.status === "running").length,
      needsYouCount: threads.filter((t) => t.status === "needs-you").length,
      failedCount: threads.filter((t) => t.status === "failed").length,
      unreadCount: threads.filter((t) => t.unread).length,
      threadCount: threads.length,
      itemCount,
      repoCount,
      threads,
      groupIds,
    };
  }

  async listViews(includeArchived = false): Promise<{ projects: StudioProjectSummary[]; importableTagCount: number }> {
    const rows = this.listRows(includeArchived);
    const allThreadIds = new Set<string>();
    for (const row of rows) {
      for (const link of this.threadIdsForProject(row.id)) allThreadIds.add(link.threadId);
    }
    const threadFacts = allThreadIds.size > 0 && this.deps.resolveThreads
      ? await this.deps.resolveThreads([...allThreadIds])
      : new Map<string, LiveThreadFact>();
    const projects = await Promise.all(rows.map((row) => this.buildSummary(row, threadFacts)));
    projects.sort(
      (a, b) =>
        Number(b.needsYouCount > 0) - Number(a.needsYouCount > 0) ||
        Number(b.runningCount > 0) - Number(a.runningCount > 0) ||
        b.updatedAt - a.updatedAt,
    );
    return { projects, importableTagCount: this.importableTagCount() };
  }

  async detailView(idOrSlug: string): Promise<StudioProjectDetail | null> {
    const row = this.getRow(idOrSlug);
    if (!row) return null;
    const threadLinks = this.threadIdsForProject(row.id);
    const threadFacts = threadLinks.length > 0 && this.deps.resolveThreads
      ? await this.deps.resolveThreads(threadLinks.map((t) => t.threadId))
      : new Map<string, LiveThreadFact>();
    const summary = await this.buildSummary(row, threadFacts);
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
