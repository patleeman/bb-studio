// SQLite persistence for Model Router overrides (role order, provider/model toggles),
// per-thread routing/migration state, and the bounded routing log.
import type Database from "better-sqlite3";
import type { RouterRequirements } from "./contract";
import { isRouterRole, MODEL_FAMILIES, PERMISSION_MODES, ROUTER_ROLES, type ModelFamily, type PermissionMode, type RouterRole } from "./shared";

const MAX_LOG_ENTRIES = 200;

export type PendingMigrationTrigger = "quota_proactive" | "quota_429" | "refusal" | "role_shift" | "self_swap";

export interface PendingMigration {
  trigger: PendingMigrationTrigger;
  role: RouterRole;
  targetProviderId?: string | null;
  targetModel?: string | null;
  excludeFamily?: ModelFamily | null;
  requires?: RouterRequirements | null;
  swapTurnKey?: string | null;
  replayText?: string | null;
  replayInput?: readonly Record<string, unknown>[] | null;
  replayTurnKey?: string | null;
  reason: string;
  queuedAt: number;
}

export interface ThreadRouterState {
  threadId: string;
  role: RouterRole;
  pinned: boolean;
  lastQuotaMigrationAt: number | null;
  lastSelfSwapAt: number | null;
  selfSwapTurnKey: string | null;
  refusalTurnKey: string | null;
  refusalRotations: number;
  refusalTriedFamilies: ModelFamily[];
  pendingMove: PendingMigration | null;
  updatedAt: number;
}

interface ThreadStateRow {
  thread_id: string;
  role: string;
  pinned: number;
  last_quota_migration_at: number | null;
  last_self_swap_at?: number | null;
  self_swap_turn_key?: string | null;
  refusal_turn_key: string | null;
  refusal_rotations: number;
  refusal_tried_families_json: string | null;
  pending_move_json: string | null;
  updated_at: number;
}

function parseFamilies(raw: string | null): ModelFamily[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is ModelFamily => typeof item === "string" && (MODEL_FAMILIES as readonly string[]).includes(item));
  } catch {
    return [];
  }
}

function parseRequirements(raw: unknown): RouterRequirements | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const out: RouterRequirements = {};
  if (typeof rec.permissionMode === "string" && (PERMISSION_MODES as readonly string[]).includes(rec.permissionMode)) {
    out.permissionMode = rec.permissionMode as PermissionMode;
  }
  if (typeof rec.fork === "boolean") out.fork = rec.fork;
  if (typeof rec.vision === "boolean") out.vision = rec.vision;
  if (typeof rec.web === "boolean") out.web = rec.web;
  if (typeof rec.tools === "boolean") out.tools = rec.tools;
  if (typeof rec.local === "boolean") out.local = rec.local;
  if (Array.isArray(rec.allowedProviders)) {
    const providers = rec.allowedProviders.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    if (providers.length > 0) out.allowedProviders = providers;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function parsePendingMove(raw: string | null): PendingMigration | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (
      rec.trigger !== "quota_proactive" &&
      rec.trigger !== "quota_429" &&
      rec.trigger !== "refusal" &&
      rec.trigger !== "role_shift" &&
      rec.trigger !== "self_swap"
    ) {
      return null;
    }
    if (typeof rec.role !== "string" || !isRouterRole(rec.role)) return null;
    if (typeof rec.reason !== "string" || typeof rec.queuedAt !== "number") return null;
    return {
      trigger: rec.trigger,
      role: rec.role,
      targetProviderId: typeof rec.targetProviderId === "string" ? rec.targetProviderId : null,
      targetModel: typeof rec.targetModel === "string" ? rec.targetModel : null,
      excludeFamily: typeof rec.excludeFamily === "string" && (MODEL_FAMILIES as readonly string[]).includes(rec.excludeFamily)
        ? (rec.excludeFamily as ModelFamily)
        : null,
      requires: parseRequirements(rec.requires),
      swapTurnKey: typeof rec.swapTurnKey === "string" ? rec.swapTurnKey : null,
      replayText: typeof rec.replayText === "string" ? rec.replayText : null,
      replayInput: Array.isArray(rec.replayInput)
        ? rec.replayInput.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item))
        : null,
      replayTurnKey: typeof rec.replayTurnKey === "string" ? rec.replayTurnKey : null,
      reason: rec.reason,
      queuedAt: rec.queuedAt,
    };
  } catch {
    return null;
  }
}

function rowToThreadState(row: ThreadStateRow): ThreadRouterState {
  return {
    threadId: row.thread_id,
    role: isRouterRole(row.role) ? row.role : "primary",
    pinned: row.pinned !== 0,
    lastQuotaMigrationAt: row.last_quota_migration_at ?? null,
    lastSelfSwapAt: row.last_self_swap_at ?? null,
    selfSwapTurnKey: row.self_swap_turn_key ?? null,
    refusalTurnKey: row.refusal_turn_key ?? null,
    refusalRotations: Math.max(0, Number(row.refusal_rotations) || 0),
    refusalTriedFamilies: parseFamilies(row.refusal_tried_families_json),
    pendingMove: parsePendingMove(row.pending_move_json),
    updatedAt: row.updated_at,
  };
}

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

  getThreadState(threadId: string): ThreadRouterState | null {
    const cleaned = threadId.trim();
    if (!cleaned) return null;
    const row = this.db
      .prepare("SELECT * FROM router_thread_state WHERE thread_id = ?")
      .get(cleaned) as ThreadStateRow | undefined;
    return row ? rowToThreadState(row) : null;
  }

  ensureThreadState(
    threadId: string,
    defaults: { role?: RouterRole; pinned?: boolean } = {},
  ): ThreadRouterState {
    const cleaned = threadId.trim();
    const existing = this.getThreadState(cleaned);
    if (existing) return existing;
    const now = this.now();
    const role: RouterRole = defaults.role ?? "primary";
    const pinned = defaults.pinned ? 1 : 0;
    this.db
      .prepare(
        "INSERT OR IGNORE INTO router_thread_state (thread_id, role, pinned, refusal_rotations, updated_at) VALUES (?, ?, ?, 0, ?)",
      )
      .run(cleaned, role, pinned, now);
    return this.getThreadState(cleaned) ?? {
      threadId: cleaned,
      role,
      pinned: Boolean(pinned),
      lastQuotaMigrationAt: null,
      lastSelfSwapAt: null,
      selfSwapTurnKey: null,
      refusalTurnKey: null,
      refusalRotations: 0,
      refusalTriedFamilies: [],
      pendingMove: null,
      updatedAt: now,
    };
  }

  setThreadRole(threadId: string, role: RouterRole): ThreadRouterState {
    const cleaned = threadId.trim();
    const now = this.now();
    this.ensureThreadState(cleaned, { role });
    this.db
      .prepare("UPDATE router_thread_state SET role = ?, updated_at = ? WHERE thread_id = ?")
      .run(role, now, cleaned);
    return this.getThreadState(cleaned)!;
  }

  setThreadPinned(threadId: string, pinned: boolean, role?: RouterRole): ThreadRouterState {
    const cleaned = threadId.trim();
    const now = this.now();
    this.ensureThreadState(cleaned, { role: role ?? "primary", pinned });
    if (role) {
      this.db
        .prepare("UPDATE router_thread_state SET pinned = ?, role = ?, pending_move_json = CASE WHEN ? = 1 THEN NULL ELSE pending_move_json END, updated_at = ? WHERE thread_id = ?")
        .run(pinned ? 1 : 0, role, pinned ? 1 : 0, now, cleaned);
    } else {
      this.db
        .prepare("UPDATE router_thread_state SET pinned = ?, pending_move_json = CASE WHEN ? = 1 THEN NULL ELSE pending_move_json END, updated_at = ? WHERE thread_id = ?")
        .run(pinned ? 1 : 0, pinned ? 1 : 0, now, cleaned);
    }
    return this.getThreadState(cleaned)!;
  }

  recordQuotaMigration(threadId: string, at?: number): ThreadRouterState {
    const cleaned = threadId.trim();
    const ts = at ?? this.now();
    this.ensureThreadState(cleaned);
    this.db
      .prepare("UPDATE router_thread_state SET last_quota_migration_at = ?, updated_at = ? WHERE thread_id = ?")
      .run(ts, ts, cleaned);
    return this.getThreadState(cleaned)!;
  }

  recordSelfSwap(threadId: string, turnKey: string, at?: number): ThreadRouterState {
    const cleaned = threadId.trim();
    const ts = at ?? this.now();
    this.ensureThreadState(cleaned);
    this.db
      .prepare("UPDATE router_thread_state SET last_self_swap_at = ?, self_swap_turn_key = ?, updated_at = ? WHERE thread_id = ?")
      .run(ts, turnKey, ts, cleaned);
    return this.getThreadState(cleaned)!;
  }

  markSelfSwapTurn(threadId: string, turnKey: string): ThreadRouterState {
    const cleaned = threadId.trim();
    const ts = this.now();
    this.ensureThreadState(cleaned);
    this.db
      .prepare("UPDATE router_thread_state SET self_swap_turn_key = ?, updated_at = ? WHERE thread_id = ?")
      .run(turnKey, ts, cleaned);
    return this.getThreadState(cleaned)!;
  }

  recordRefusalRotation(threadId: string, turnKey: string, refusedFamily: ModelFamily): ThreadRouterState {
    const cleaned = threadId.trim();
    const now = this.now();
    const existing = this.ensureThreadState(cleaned);
    const sameTurn = existing.refusalTurnKey === turnKey;
    const rotations = sameTurn ? existing.refusalRotations + 1 : 1;
    const tried = sameTurn
      ? [...new Set([...existing.refusalTriedFamilies, refusedFamily])]
      : [refusedFamily];
    this.db
      .prepare(
        "UPDATE router_thread_state SET refusal_turn_key = ?, refusal_rotations = ?, refusal_tried_families_json = ?, updated_at = ? WHERE thread_id = ?",
      )
      .run(turnKey, rotations, JSON.stringify(tried), now, cleaned);
    return this.getThreadState(cleaned)!;
  }

  resetRefusalRotations(threadId: string): void {
    const cleaned = threadId.trim();
    const existing = this.getThreadState(cleaned);
    if (!existing || (existing.refusalRotations === 0 && existing.refusalTurnKey === null && existing.refusalTriedFamilies.length === 0)) {
      return;
    }
    this.db
      .prepare(
        "UPDATE router_thread_state SET refusal_turn_key = NULL, refusal_rotations = 0, refusal_tried_families_json = NULL, updated_at = ? WHERE thread_id = ?",
      )
      .run(this.now(), cleaned);
  }

  setPendingMigration(threadId: string, pending: PendingMigration | null): ThreadRouterState {
    const cleaned = threadId.trim();
    const now = this.now();
    this.ensureThreadState(cleaned);
    this.db
      .prepare("UPDATE router_thread_state SET pending_move_json = ?, updated_at = ? WHERE thread_id = ?")
      .run(pending ? JSON.stringify(pending) : null, now, cleaned);
    return this.getThreadState(cleaned)!;
  }

  listPendingMigrations(): ThreadRouterState[] {
    const rows = this.db
      .prepare("SELECT * FROM router_thread_state WHERE pending_move_json IS NOT NULL ORDER BY updated_at ASC")
      .all() as ThreadStateRow[];
    return rows.map(rowToThreadState).filter((state) => state.pendingMove !== null);
  }

  deleteThreadState(threadId: string): void {
    const cleaned = threadId.trim();
    if (!cleaned) return;
    this.db.prepare("DELETE FROM router_thread_state WHERE thread_id = ?").run(cleaned);
  }
}
