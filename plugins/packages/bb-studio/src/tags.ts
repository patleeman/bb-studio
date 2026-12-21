// Legacy tags were replaced by Studio Projects (src/projects/).
// This lightweight compatibility shim keeps older RPC/contract callers returning empty
// results without touching the dropped `tags` and `item_tags` SQLite tables.
import type Database from "better-sqlite3";

export const TAG_COLORS = ["#3b82f6", "#22c55e", "#f59e0b", "#ec4899", "#8b5cf6", "#14b8a6", "#ef4444", "#64748b"];
export const MAX_TAG_NAME = 40;

export interface Tag {
  id: string;
  name: string;
  color: string;
}

export interface ItemRef {
  pluginId: string;
  id: string;
}

export function tagName(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().replace(/^#+\s*/, "");
}

export class TagStore {
  constructor(_db: Database.Database) {}
  list(): Tag[] { return []; }
  get(_id: string): Tag | null { return null; }
  byName(_name: string): Tag | null { return null; }
  ensure(_raw: string): Tag { throw new Error("Tags have been replaced by Studio Projects."); }
  rename(_id: string, _raw: string): Tag { throw new Error("Tags have been replaced by Studio Projects."); }
  remove(_id: string): void {}
  assignments(): Map<string, string[]> { return new Map(); }
  apply(_items: readonly ItemRef[], _add: readonly string[], _remove: readonly string[]): void {}
  set(_item: ItemRef, _tagIds: readonly string[]): void {}
  forItem(_item: ItemRef): string[] { return []; }
  forget(_pluginId: string, _ids: readonly string[]): void {}
  prune(_pluginId: string, _live: ReadonlySet<string>): void {}
  itemsWith(_tagId: string): ItemRef[] { return []; }
}
