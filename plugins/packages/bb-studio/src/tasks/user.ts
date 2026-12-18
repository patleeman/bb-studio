import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import type { z } from "zod";
import { STUDIO_REALTIME_CHANNEL } from "../kit/contract";
import type { hold, ownerInfo } from "./loop-compat";
import { threadOwner } from "./loop-compat";
import { isClosed, USER_OWNER, type Task, type TaskEvent } from "./contract";
import { tasksContract, type TaskView } from "./rpc-contract";
import { checkTasks, legacyCardsWithoutTask } from "./check";
import { ThreadDirectory, type ThreadFact } from "./links";
import { dayStart, type RowContext } from "./rows";
import { guardTasks, TaskStore } from "./store";
import { inLoopView } from "./views";

type ThreadInfo = z.infer<typeof ownerInfo>;
type ThreadLike = Parameters<typeof threadOwner>[1];

export type UserTaskDeps = {
  thread(threadId: string): Promise<ThreadLike | null>;
  held(): z.infer<typeof hold>[];
  zone?(): string;
  dir?: ThreadDirectory;
  facts?(): Promise<ThreadFact[]>;
};

const DONE_LIST_MS = 8 * 86_400_000;

const THREAD_CACHE_MS = 10_000;

export class UserTasks {
  constructor(readonly store: TaskStore, readonly deps: UserTaskDeps) {}

  private cache = new Map<string, { at: number; value: Promise<ThreadLike | null> }>();
  reads = 0;

  lookup(id: string): Promise<ThreadLike | null> {
    const now = Date.now();
    const hit = this.cache.get(id);
    if (hit && now - hit.at < THREAD_CACHE_MS) return hit.value;
    if (this.cache.size > 500) for (const [key, entry] of this.cache) if (now - entry.at >= THREAD_CACHE_MS) this.cache.delete(key);
    this.reads += 1;
    const value = this.deps.thread(id).catch(() => null);
    this.cache.set(id, { at: now, value });
    return value;
  }

  async names(tasks: readonly Task[], history: readonly TaskEvent[] = []): Promise<ThreadInfo[]> {
    const ids = new Set<string>();
    for (const event of history) {
      try {
        const d = JSON.parse(event.data || "{}") as Record<string, unknown>;
        for (const key of ["owner", "from", "by"]) { const v = d[key]; if (typeof v === "string" && v.startsWith("thread:")) ids.add(v.slice(7)); }
      } catch { continue; }
    }
    for (const t of tasks) {
      if (t.owner.startsWith("thread:")) ids.add(t.owner.slice(7));
      for (const w of t.workers) ids.add(w);
      if (t.conversation) ids.add(t.conversation);
    }
    return Promise.all([...ids].map(async (id) => threadOwner(`thread:${id}`, await this.lookup(id))));
  }

  async view(id: string): Promise<TaskView> {
    const task = this.store.get(id);
    const history = this.store.history(id);
    const runs = task.automation?.role === "schedule" ? this.store.rows("SELECT record FROM tasks WHERE parent_id = ? ORDER BY created_at DESC, id LIMIT 10", id) : null;
    return { task, history, todo: inLoopView(task), threads: await this.names([task, ...(runs ?? [])], history), ...(runs ? { runs } : {}) };
  }

  /** Several task cards' views in one call; a task that is gone reads null. */
  async views(ids: readonly string[]): Promise<{ views: { id: string; view: TaskView | null }[] }> {
    const uniqueIds = [...new Set(ids)];
    if (!uniqueIds.length) return { views: [] };
    const placeholders = uniqueIds.map(() => "?").join(", ");
    const foundTasks = this.store.rows(`SELECT record FROM tasks WHERE id IN (${placeholders})`, ...uniqueIds);
    const taskById = new Map(foundTasks.map((t) => [t.id, t]));
    const foundIds = [...taskById.keys()];

    const historyById = new Map<string, TaskEvent[]>();
    if (foundIds.length) {
      const eventPlaceholders = foundIds.map(() => "?").join(", ");
      const eventRows = this.store.db
        .prepare(`SELECT task_id, type, at, data FROM task_events WHERE task_id IN (${eventPlaceholders}) ORDER BY seq`)
        .all(...foundIds) as ({ task_id: string } & TaskEvent)[];
      for (const row of eventRows) {
        let list = historyById.get(row.task_id);
        if (!list) {
          list = [];
          historyById.set(row.task_id, list);
        }
        list.push({ type: row.type, at: row.at, data: row.data });
      }
    }

    const scheduleIds = foundTasks.filter((t) => t.automation?.role === "schedule").map((t) => t.id);
    const runsById = new Map<string, Task[]>();
    if (scheduleIds.length) {
      const schedulePlaceholders = scheduleIds.map(() => "?").join(", ");
      const runRows = this.store.rows(
        `SELECT record FROM (SELECT record, parent_id, ROW_NUMBER() OVER (PARTITION BY parent_id ORDER BY created_at DESC, id) AS rn FROM tasks WHERE parent_id IN (${schedulePlaceholders})) WHERE rn <= 10 ORDER BY parent_id, rn`,
        ...scheduleIds,
      );
      for (const run of runRows) {
        if (!run.parentId) continue;
        let list = runsById.get(run.parentId);
        if (!list) {
          list = [];
          runsById.set(run.parentId, list);
        }
        list.push(run);
      }
    }

    const views = await Promise.all(uniqueIds.map(async (id) => {
      const task = taskById.get(id);
      if (!task) return { id, view: null };
      const history = historyById.get(id) ?? [];
      const runs = task.automation?.role === "schedule" ? (runsById.get(id) ?? []) : null;
      const view: TaskView = {
        task,
        history,
        todo: inLoopView(task),
        threads: await this.names([task, ...(runs ?? [])], history),
        ...(runs ? { runs } : {}),
      };
      return { id, view };
    }));
    return { views };
  }

  async list() {
    const since = this.store.now() - DONE_LIST_MS;
    const tasks = this.store
      .rows("SELECT record FROM tasks WHERE state != 'dropped' AND (closed_at IS NULL OR closed_at > ?) ORDER BY rowid", since)
      .filter((t) => (!isClosed(t) || (t.closedAt ?? 0) > since) && !(t.automation?.role === "run" && t.owner !== USER_OWNER));
    return { tasks, threads: await this.names(tasks), held: this.deps.held() };
  }

  today(): number {
    return dayStart(this.store.now(), this.deps.zone?.() ?? "UTC");
  }

  context(): RowContext {
    return { since: this.today(), dir: this.deps.dir ?? new ThreadDirectory(this.store.db) };
  }

  async check() {
    const facts = this.deps.facts ? await this.deps.facts() : [];
    return { problems: checkTasks(this.store.all(), facts, this.context(), legacyCardsWithoutTask(this.store.db)) };
  }
}

export function registerUserTasks(bb: BbPluginApi, db: Database.Database, deps: UserTaskDeps) {
  const store = new TaskStore(db, () => { void bb.realtime.publish(STUDIO_REALTIME_CHANNEL, { pluginId: "studio", topics: ["tasks"] } as never); });
  const tasks = new UserTasks(store, deps);
  bb.rpc.register(tasksContract, guardTasks(db, {
    "tasks.get": ({ id }: { id: string }) => tasks.view(id),
    "tasks.getMany": ({ ids }: { ids: string[] }) => tasks.views(ids),
    "tasks.list": () => tasks.list(),
  }, false, (message) => bb.log.warn(message)) as never);
  return tasks;
}
