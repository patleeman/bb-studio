// SQLite persistence for Model Router overrides (role order, provider/model toggles)
// and the bounded routing log.
import type Database from "better-sqlite3";
import { isRouterRole, ROUTER_ROLES, type ModelFamily, type RouterRole } from "./shared";

const MAX_LOG_ENTRIES = 200;

export interface RoutingLogEntry {
  id: number;
  createdAt: number;
  caller: string;
  role: RouterRole;
  providerId: string | null;
  model: string | null;
  family: ModelFamily | null;
  reason: string;
  detail: Record<string, unknown> | null;
}

export interface AppendLogInput {
  createdAt?: number;
  caller: string;
  role: RouterRole;
  providerId: string | null;
  model: string | null;
  family: ModelFamily | null;
  reason: string;
  detail?: Record<string, unknown> | null;
}

interface LogRow {
  id: number;
  created_at: number;
  caller: string;
  role: string;
  provider_id: string | null;
  model: string | null;
  family: string | null;
  reason: string;
  detail_json: string | null;
}

export class RouterStore {
  constructor(private readonly db: Database.Database, private readonly now: () => number = Date.now) {}

  getRoleOrder(role: RouterRole): string[] | null {
    const row = this.db.prepare("SELECT candidates_json FROM router_role_order WHERE role = ?").get(role) as { candidates_json: string } | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.candidates_json);
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) return parsed;
    } catch {
      // Ignore corrupt override and fall back to built-in default.
    }
    return null;
  }

  getAllRoleOrders(): Partial<Record<RouterRole, string[]>> {
    const out: Partial<Record<RouterRole, string[]>> = {};
    for (const role of ROUTER_ROLES) {
      const custom = this.getRoleOrder(role);
      if (custom) out[role] = custom;
    }
    return out;
  }

  setRoleOrder(role: RouterRole, candidates: readonly string[]): string[] {
    const cleaned = [...new Set(candidates.map((item) => item.trim()).filter(Boolean))];
    if (!cleaned.length) {
      this.db.prepare("DELETE FROM router_role_order WHERE role = ?").run(role);
      return [];
    }
    this.db
      .prepare(
        "INSERT INTO router_role_order (role, candidates_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(role) DO UPDATE SET candidates_json = excluded.candidates_json, updated_at = excluded.updated_at",
      )
      .run(role, JSON.stringify(cleaned), this.now());
    return cleaned;
  }

  listDisabledTargets(): string[] {
    const rows = this.db.prepare("SELECT target FROM router_toggles WHERE enabled = 0 ORDER BY target").all() as { target: string }[];
    return rows.map((row) => row.target);
  }

  isEnabled(target: string): boolean {
    const row = this.db.prepare("SELECT enabled FROM router_toggles WHERE target = ?").get(target) as { enabled: number } | undefined;
    return row ? row.enabled !== 0 : true;
  }

  setEnabled(target: string, enabled: boolean): void {
    const cleaned = target.trim();
    if (!cleaned) return;
    if (enabled) {
      this.db.prepare("DELETE FROM router_toggles WHERE target = ?").run(cleaned);
    } else {
      this.db
        .prepare("INSERT INTO router_toggles (target, enabled, updated_at) VALUES (?, 0, ?) ON CONFLICT(target) DO UPDATE SET enabled = 0, updated_at = excluded.updated_at")
        .run(cleaned, this.now());
    }
  }

  appendLog(entry: AppendLogInput): RoutingLogEntry {
    const createdAt = entry.createdAt ?? this.now();
    const detailJson = entry.detail ? JSON.stringify(entry.detail) : null;
    const result = this.db
      .prepare(
        "INSERT INTO router_log (created_at, caller, role, provider_id, model, family, reason, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(createdAt, entry.caller, entry.role, entry.providerId, entry.model, entry.family, entry.reason, detailJson);
    const id = Number(result.lastInsertRowid);
    // Keep log bounded to MAX_LOG_ENTRIES most recent rows.
    this.db
      .prepare("DELETE FROM router_log WHERE id NOT IN (SELECT id FROM router_log ORDER BY id DESC LIMIT ?)")
      .run(MAX_LOG_ENTRIES);
    return {
      id,
      createdAt,
      caller: entry.caller,
      role: entry.role,
      providerId: entry.providerId,
      model: entry.model,
      family: entry.family,
      reason: entry.reason,
      detail: entry.detail ?? null,
    };
  }

  listLog(options: { limit?: number; role?: RouterRole } = {}): RoutingLogEntry[] {
    const limit = Math.max(1, Math.min(MAX_LOG_ENTRIES, options.limit ?? 50));
    const rows = options.role
      ? (this.db.prepare("SELECT * FROM router_log WHERE role = ? ORDER BY id DESC LIMIT ?").all(options.role, limit) as LogRow[])
      : (this.db.prepare("SELECT * FROM router_log ORDER BY id DESC LIMIT ?").all(limit) as LogRow[]);
    return rows.map((row) => {
      let detail: Record<string, unknown> | null = null;
      if (row.detail_json) {
        try {
          const parsed = JSON.parse(row.detail_json);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) detail = parsed as Record<string, unknown>;
        } catch {
          detail = null;
        }
      }
      return {
        id: row.id,
        createdAt: row.created_at,
        caller: row.caller,
        role: isRouterRole(row.role) ? row.role : "primary",
        providerId: row.provider_id,
        model: row.model,
        family: (row.family as ModelFamily | null) ?? null,
        reason: row.reason,
        detail,
      };
    });
  }
}
