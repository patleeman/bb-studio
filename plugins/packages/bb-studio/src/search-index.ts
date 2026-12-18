import { readAvailable } from "./kit/server/read-available";
import type Database from "better-sqlite3";
import { STUDIO_PLUGIN_ID } from "./kit/contract";
import type { HubItem, StudioHub } from "./hub";
import type { SearchStatus } from "./contract";
import { highlightRanges } from "./kit/search-match";

export interface SearchRange { start: number; end: number }
export interface SearchSnippet { text: string; ranges: SearchRange[] }
export interface SearchHit {
  ref: { pluginId: string; id: string };
  kind: string;
  title: string;
  snippet: SearchSnippet;
  href: string;
  projectId: string | null;
  updatedAt: number;
  score: number;
}

export function tokens(query: string): string[] {
  return [...query.normalize("NFKC").matchAll(/[\p{L}\p{N}]+/gu)].map((match) => match[0]!.toLocaleLowerCase()).slice(0, 12);
}

/**
 * About 160 characters of `text` around the first query word, with what the
 * query matches marked by Studio's one rule (kit/search-match): the whole
 * query, or a query word where a word starts. `query` defaults to the words.
 */
export function excerpt(text: string, words: readonly string[], query = words.join(" ")): SearchSnippet {
  const lower = text.toLocaleLowerCase();
  const first = words.reduce((best, word) => {
    const at = lower.indexOf(word);
    return at < 0 ? best : Math.min(best, at);
  }, Infinity);
  if (!Number.isFinite(first)) return { text: text.slice(0, 160), ranges: [] };
  const start = Math.max(0, first - 55);
  const end = Math.min(text.length, first + 105);
  const shown = `${start ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
  return { text: shown, ranges: highlightRanges(shown, query) };
}

type Row = { plugin_id: string; item_id: string; kind: string; project_id: string | null; href: string; updated_at: number; title: string; body: string; rank: number };
type RecentRow = Omit<Row, "body" | "rank">;
type IndexedMeta = { rowid: number; pluginId: string; itemId: string; updatedAt: number; title: string; staleBody?: boolean };

export class SearchIndex {
  private ready = false;
  private started = false;
  private initializing: Promise<void> | null = null;
  private syncing: Promise<void> = Promise.resolve();
  private indexedMeta: Map<string, IndexedMeta> | null = null;
  /** Providers whose last snapshot or content read was incomplete. */
  private readonly pending = new Set<string>();
  private discoveryIncomplete = false;
  private readonly unavailable = new Set<string>();
  private queued = 0;
  private revision = 0;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private recovering = false;
  private disposed = false;
  private inventoryCheck: Promise<void> | null = null;
  private inventoryCheckedAt = 0;

  constructor(private readonly db: Database.Database, private readonly hub: StudioHub, private readonly recovered: () => void = () => {}) {}

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = null;
    await this.inventoryCheck;
    await this.syncing.catch(() => {});
  }

  status(): SearchStatus {
    this.checkInventory();
    return {
      state: !this.ready ? "initializing" : this.recovering || this.queued > 0 ? "recovering" : this.pending.size || this.discoveryIncomplete ? "stale" : "current",
      pendingProviders: [...this.pending].sort(), unavailableProviders: [...this.unavailable].sort(),
      discoveryIncomplete: this.discoveryIncomplete, revision: this.revision,
    };
  }

  /** Coalesced while search is in use; never blocks an interactive query. */
  private checkInventory(): void {
    if (!this.ready || this.disposed || this.inventoryCheck || Date.now() - this.inventoryCheckedAt < 3_000) return;
    this.inventoryCheckedAt = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Plugin inventory timed out")), 2_500); });
    this.inventoryCheck = Promise.race([this.hub.inventoryChanges(), timeout]).then(async changed => {
      if (this.disposed || !changed.size) return;
      for (const id of changed) this.pending.add(id);
      await this.queue(() => this.reconcile(changed).then(() => {}));
      if (!this.disposed) this.recovered();
    }).catch(() => {
      if (this.disposed) return;
      this.discoveryIncomplete = true;
      this.scheduleRecovery();
      this.recovered();
    }).finally(() => { clearTimeout(timer); this.inventoryCheck = null; });
  }

  retry(): SearchStatus {
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = null;
    this.scheduleRecovery(0);
    return this.status();
  }

  private scheduleRecovery(delay = 5_000): void {
    if (this.disposed || this.recovering || this.recoveryTimer || (!this.discoveryIncomplete && !this.pending.size)) return;
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      this.recovering = true;
      void this.queue(async () => {
        if (!this.disposed) await this.reconcile(this.discoveryIncomplete ? undefined : new Set(this.pending));
      }).catch(() => { this.discoveryIncomplete = true; }).finally(() => {
        this.recovering = false;
        if (!this.disposed) this.recovered();
        this.scheduleRecovery();
      });
    }, delay);
    this.recoveryTimer.unref?.();
  }

  private key(pluginId: string, itemId: string): string {
    return `${pluginId}:${itemId}`;
  }

  private ensureMeta(): Map<string, IndexedMeta> {
    if (this.indexedMeta) return this.indexedMeta;
    const map = new Map<string, IndexedMeta>();
    const rows = this.db.prepare("SELECT rowid, plugin_id, item_id, updated_at, title FROM studio_search_fts").all() as {
      rowid: number | bigint;
      plugin_id: string;
      item_id: string;
      updated_at: number;
      title: string;
    }[];
    for (const row of rows) {
      map.set(this.key(row.plugin_id, row.item_id), {
        rowid: Number(row.rowid),
        pluginId: row.plugin_id,
        itemId: row.item_id,
        updatedAt: row.updated_at,
        title: row.title,
      });
    }
    this.indexedMeta = map;
    return map;
  }

  private remove(pluginId: string, itemId: string): void {
    const meta = this.ensureMeta();
    const k = this.key(pluginId, itemId);
    const existing = meta.get(k);
    if (!existing) return;
    this.db.prepare("DELETE FROM studio_search_fts WHERE rowid = ?").run(existing.rowid);
    meta.delete(k);
  }

  private put(item: HubItem, body: string, staleBody = false): void {
    const meta = this.ensureMeta();
    this.remove(item.pluginId, item.id);
    if (!item.archived) {
      const info = this.db.prepare("INSERT INTO studio_search_fts (plugin_id,item_id,kind,project_id,href,updated_at,title,body) VALUES (?,?,?,?,?,?,?,?)")
        .run(item.pluginId, item.id, item.kind, item.projectId, item.href, item.updatedAt, item.title, body);
      meta.set(this.key(item.pluginId, item.id), {
        rowid: Number(info.lastInsertRowid),
        pluginId: item.pluginId,
        itemId: item.id,
        updatedAt: item.updatedAt,
        title: item.title,
        ...(staleBody ? { staleBody: true } : {}),
      });
    }
  }

  private async content(item: HubItem): Promise<string | null> {
    if (item.archived || item.pluginId === STUDIO_PLUGIN_ID) return "";
    try {
      return (await this.hub.call(item.pluginId, "studio_read", { id: item.id, format: "text" })).content ?? "";
    } catch {
      this.pending.add(item.pluginId);
      return null;
    }
  }

  private async add(items: HubItem[]): Promise<void> {
    if (!items.length) return;
    const meta = this.ensureMeta();
    for (let at = 0; at < items.length; at += 8) {
      const batch = items.slice(at, at + 8);
      const bodies = await Promise.all(batch.map((item) => this.content(item)));
      if (this.disposed) return;
      this.db.transaction(() => batch.forEach((item, i) => {
        // Keep the last searchable body through a temporary read failure.
        const existing = meta.get(this.key(item.pluginId, item.id));
        const previous = bodies[i] === null && existing
          ? this.db.prepare("SELECT body FROM studio_search_fts WHERE rowid = ?").get(existing.rowid) as { body: string } | undefined
          : undefined;
        this.put(item, bodies[i] ?? previous?.body ?? "", bodies[i] === null);
      }))();
    }
  }

  async rebuild(): Promise<number> {
    this.started = true;
    let count = 0;
    await this.queue(async () => { count = await this.reconcile(); });
    return count;
  }

  private async reconcile(only?: ReadonlySet<string>): Promise<number> {
    const read = await readAvailable(() => this.hub.overview(only));
    if (this.disposed) return 0;
    // An overview endpoint disappearing is not evidence its items were deleted.
    if (read.status !== "ok") throw read.status === "unavailable" ? read.error : new Error("Search overview not found");
    const result = read.value;
    const discoveryComplete = result.discoveryComplete !== false;
    this.discoveryIncomplete = !discoveryComplete;
    const installed = new Set(result.providers.map((provider) => provider.pluginId));
    const meta = this.ensureMeta();
    if (discoveryComplete) {
      const uninstalledKeys: string[] = [];
      for (const [k, entry] of meta) {
        if ((!only || only.has(entry.pluginId)) && !installed.has(entry.pluginId)) uninstalledKeys.push(k);
      }
      if (uninstalledKeys.length) {
        const del = this.db.prepare("DELETE FROM studio_search_fts WHERE rowid = ?");
        this.db.transaction(() => {
          for (const k of uninstalledKeys) {
            const entry = meta.get(k);
            if (entry) { del.run(entry.rowid); meta.delete(k); }
          }
        })();
      }
      for (const pluginId of this.pending) if ((!only || only.has(pluginId)) && !installed.has(pluginId)) { this.pending.delete(pluginId); this.unavailable.delete(pluginId); }
    }
    for (const provider of result.providers) {
      const pluginId = provider.pluginId;
      if (only && !only.has(pluginId)) continue;
      if (provider.state !== "ready") { this.pending.add(pluginId); this.unavailable.add(pluginId); continue; }
      this.pending.delete(pluginId);
      this.unavailable.delete(pluginId);
      const items = result.items.filter((item) => item.pluginId === pluginId);
      if (result.truncated.has(pluginId)) this.pending.add(pluginId);
      else {
        const live = new Set(items.map((item) => item.id));
        const staleKeys: string[] = [];
        for (const [k, entry] of meta) {
          if (entry.pluginId === pluginId && !live.has(entry.itemId)) staleKeys.push(k);
        }
        if (staleKeys.length) {
          const del = this.db.prepare("DELETE FROM studio_search_fts WHERE rowid = ?");
          this.db.transaction(() => {
            for (const k of staleKeys) {
              const entry = meta.get(k);
              if (entry) { del.run(entry.rowid); meta.delete(k); }
            }
          })();
        }
      }
      const changed = items.filter((item) => {
        const existing = meta.get(this.key(item.pluginId, item.id));
        if (item.archived) return existing !== undefined;
        return !existing || existing.staleBody || existing.updatedAt !== item.updatedAt || existing.title !== item.title;
      });
      await this.add(changed);
    }
    this.ready = true;
    return result.items.length;
  }

  async ensure(): Promise<void> {
    if (!this.ready) {
      if (this.ensureMeta().size > 0) {
        // Stale-while-revalidate: serve persisted FTS rows immediately and reconcile in the background.
        this.ready = true;
        this.started = true;
        this.inventoryCheckedAt = Date.now();
        if (!this.initializing) {
          this.initializing = this.queue(async () => { await this.reconcile(); })
            .then(() => { if (!this.disposed) this.recovered(); })
            .catch(() => {})
            .finally(() => { this.initializing = null; });
        }
        return;
      }
      await (this.initializing ??= this.rebuild().then(() => {}).finally(() => { this.initializing = null; }));
      // Replay events received during initialization before serving its first search.
      await this.syncing;
    }
    // Once initialized, serve the saved snapshot while recovery runs in the background.
    this.scheduleRecovery();
    this.checkInventory();
  }

  private queue(work: () => Promise<void>, pluginId?: string): Promise<void> {
    this.queued += 1;
    this.syncing = this.syncing.catch(() => {}).then(() => this.disposed ? undefined : work()).catch((error) => {
      if (pluginId) this.pending.add(pluginId);
      else this.discoveryIncomplete = true;
      console.warn(`[studio] Search reconciliation unavailable${pluginId ? ` for ${pluginId}` : ""}`, error);
      throw error;
    }).finally(() => {
      this.queued -= 1;
      this.revision += 1;
      this.scheduleRecovery();
    });
    return this.syncing;
  }

  changed(pluginId: string, ids?: string[], removed?: string[]): Promise<void> {
    if (!this.started) return Promise.resolve();
    return this.queue(async () => {
      if (!ids && !removed) { await this.reconcile(new Set([pluginId])); return; }
      for (const id of removed ?? []) this.remove(pluginId, id);
      if (ids?.length) {
        const result = await this.hub.itemsResult(pluginId, ids);
        if (result.status === "unavailable") { this.pending.add(pluginId); this.unavailable.add(pluginId); return; }
        this.unavailable.delete(pluginId);
        const found = result.status === "ready" ? result.items : [];
        const live = new Set(found.map((item) => item.id));
        if (result.status === "ready" && !result.complete) this.pending.add(pluginId);
        else for (const id of ids) if (!live.has(id)) this.remove(pluginId, id);
        await this.add(found);
      }
    }, pluginId);
  }

  search(raw: string, options: { kinds?: string[]; projectId?: string | null; limit?: number; keys?: readonly string[] } = {}): SearchHit[] {
    const words = tokens(raw);
    if (!words.length) return [];
    const match = words.map((word) => `"${word}"*`).join(" AND ");
    const clauses = ["studio_search_fts MATCH ?"];
    const args: unknown[] = [match];
    if (options.kinds?.length) { clauses.push(`kind IN (${options.kinds.map(() => "?").join(",")})`); args.push(...options.kinds); }
    if (options.projectId !== undefined) { clauses.push("project_id IS ?"); args.push(options.projectId); }
    if (options.keys) {
      if (!options.keys.length) return [];
      // A single JSON parameter avoids SQLite's bind-variable limit for large collections.
      clauses.push("plugin_id || ':' || item_id IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(options.keys));
    }
    args.push(Math.min(options.limit ?? 40, 100));
    const rows = this.db.prepare(`SELECT plugin_id,item_id,kind,project_id,href,updated_at,title,body,bm25(studio_search_fts,0,0,0,0,0,0,8,1) AS rank FROM studio_search_fts WHERE ${clauses.join(" AND ")} ORDER BY rank, updated_at DESC LIMIT ?`).all(...args) as Row[];
    return rows.map((row) => ({
      ref: { pluginId: row.plugin_id, id: row.item_id }, kind: row.kind, title: row.title,
      snippet: excerpt(row.body.toLocaleLowerCase().includes(words[0]!) ? row.body : row.title, words, raw),
      href: row.href, projectId: row.project_id, updatedAt: row.updated_at,
      score: (row.title.toLocaleLowerCase().includes(raw.trim().toLocaleLowerCase()) ? 10 : 1) - row.rank,
    }));
  }

  /** An indexed item's title by its id, or null when nothing has that id. */
  titleOf(id: string): string | null {
    const row = this.db.prepare("SELECT title FROM studio_search_fts WHERE item_id = ? LIMIT 1").get(id) as { title: string } | undefined;
    return row ? row.title : null;
  }

  /** The latest items; `skip` leaves out kinds, as `pluginId:kind`. */
  recent(limit = 12, options: { kinds?: string[]; projectId?: string | null; skip?: string[] } = {}): SearchHit[] {
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (options.skip?.length) { clauses.push(`plugin_id || ':' || kind NOT IN (${options.skip.map(() => "?").join(",")})`); args.push(...options.skip); }
    if (options.kinds?.length) { clauses.push(`kind IN (${options.kinds.map(() => "?").join(",")})`); args.push(...options.kinds); }
    if (options.projectId !== undefined) { clauses.push("project_id IS ?"); args.push(options.projectId); }
    const rows = this.db.prepare(`SELECT plugin_id,item_id,kind,project_id,href,updated_at,title FROM studio_search_fts ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY updated_at DESC LIMIT ?`).all(...args, limit) as RecentRow[];
    return rows.map((row) => ({ ref: { pluginId: row.plugin_id, id: row.item_id }, kind: row.kind, title: row.title, snippet: { text: "", ranges: [] }, href: row.href, projectId: row.project_id, updatedAt: row.updated_at, score: 0 }));
  }
}
