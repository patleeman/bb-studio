import { sql } from "drizzle-orm";
import {
  prepareCachedQuery,
  rootConnectionOf,
  type DbConnection,
  type DbQueryConnection,
} from "../connection.js";
import { users } from "../schema.js";

const ownerUserIdByConnection = new WeakMap<DbConnection, string>();

const prepareGetOwnerUserId = (db: DbQueryConnection) =>
  db
    .select({ id: users.id })
    .from(users)
    .orderBy(sql`rowid`)
    .limit(1)
    .prepare();

export function getOwnerUserId(db: DbQueryConnection): string {
  const root = rootConnectionOf(db);
  const cached =
    root === undefined ? undefined : ownerUserIdByConnection.get(root);
  if (cached !== undefined) return cached;
  const owner = prepareCachedQuery(db, prepareGetOwnerUserId).get();
  if (owner === undefined) {
    throw new Error("This bb has no owner user; its database was not migrated");
  }
  if (root !== undefined) ownerUserIdByConnection.set(root, owner.id);
  return owner.id;
}
