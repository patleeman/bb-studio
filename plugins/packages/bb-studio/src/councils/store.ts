import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import type { CouncilMemberSpec, CouncilPreset, CouncilSynthesis } from "./contract";

export interface StoredCouncil {
  id: string;
  title: string;
  preset_id: string | null;
  project_id: string | null;
  bot_id: string | null;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface StoredCouncilMember {
  id: string;
  council_id: string;
  position: number;
  name: string;
  provider_id: string;
  model: string | null;
  reasoning_level: string | null;
  instructions: string | null;
  thread_id: string | null;
  created_at: number;
  updated_at: number;
}

interface StoredPreset {
  id: string;
  name: string;
  description: string;
  members_json: string;
  is_default: number;
  created_at: number;
  updated_at: number;
}

const makeId = (prefix: string) => `${prefix}_${randomBytes(5).toString("hex")}`;

export const DEFAULT_PRESET_MEMBERS: Array<CouncilMemberSpec & { id: string }> = [
  {
    id: "mem_astra",
    name: "Astra",
    providerId: "codex",
    model: "gpt-6.3-astra",
    reasoningLevel: null,
    instructions: "Focus on systems architecture, first principles, evidence, and edge cases. Investigate files or tools when relevant.",
  },
  {
    id: "mem_opus",
    name: "Opus",
    providerId: "antigravity",
    model: "claude-opus-5-5",
    reasoningLevel: null,
    instructions: "Focus on pragmatism, user experience, operational risk, maintainability, and second-order consequences.",
  },
  {
    id: "mem_neon",
    name: "Neon",
    providerId: "antigravity",
    model: "gemini-4-neon",
    reasoningLevel: null,
    instructions: "Focus on leverage, bold alternatives, challenging hidden assumptions, and cutting unnecessary complexity.",
  },
];

export class CouncilStore {
  constructor(private readonly db: Database.Database) {
    this.ensureSchema();
    this.seedDefaultPreset();
  }

  private ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS council_presets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        members_json TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS councils (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        preset_id TEXT,
        project_id TEXT,
        bot_id TEXT,
        archived_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS council_members (
        id TEXT PRIMARY KEY,
        council_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        name TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model TEXT,
        reasoning_level TEXT,
        instructions TEXT,
        thread_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS council_syntheses (
        id TEXT PRIMARY KEY,
        council_id TEXT NOT NULL,
        round_key TEXT NOT NULL,
        status TEXT NOT NULL,
        content TEXT,
        thread_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_council_members_council ON council_members(council_id, position);
      CREATE INDEX IF NOT EXISTS idx_council_members_thread ON council_members(thread_id);
      CREATE INDEX IF NOT EXISTS idx_council_syntheses_council ON council_syntheses(council_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_council_syntheses_thread ON council_syntheses(thread_id);
    `);
  }

  private seedDefaultPreset(): void {
    const existing = this.db.prepare("SELECT COUNT(*) as n FROM council_presets").get() as { n: number };
    if (existing.n > 0) return;
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO council_presets (id, name, description, members_json, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)",
      )
      .run(
        "cpre_default",
        "Default Council",
        "Astra (GPT-6.3-Astra), Opus (Claude Opus 5.5), and Neon (Gemini 4 Neon)",
        JSON.stringify(DEFAULT_PRESET_MEMBERS),
        now,
        now,
      );
  }

  listPresets(): CouncilPreset[] {
    const rows = this.db
      .prepare("SELECT * FROM council_presets ORDER BY is_default DESC, updated_at DESC")
      .all() as StoredPreset[];
    return rows.map((row) => this.decodePreset(row));
  }

  getPreset(id: string): CouncilPreset | null {
    const row = this.db.prepare("SELECT * FROM council_presets WHERE id = ?").get(id) as StoredPreset | undefined;
    return row ? this.decodePreset(row) : null;
  }

  findPresetByNameOrId(query: string): CouncilPreset | null {
    const byId = this.getPreset(query);
    if (byId) return byId;
    const lower = query.trim().toLowerCase();
    return this.listPresets().find((p) => p.name.toLowerCase() === lower) ?? null;
  }

  defaultPreset(): CouncilPreset | undefined {
    const all = this.listPresets();
    return all.find((p) => p.isDefault) ?? all[0];
  }

  savePreset(input: {
    id?: string;
    name: string;
    description?: string;
    isDefault?: boolean;
    members: CouncilMemberSpec[];
  }): CouncilPreset {
    const now = Date.now();
    const id = input.id?.trim() || makeId("cpre");
    const members = input.members.map((m) => ({
      id: m.id?.trim() || makeId("mem"),
      name: m.name.trim(),
      providerId: m.providerId.trim(),
      model: m.model?.trim() || null,
      reasoningLevel: m.reasoningLevel?.trim() || null,
      instructions: m.instructions?.trim() || null,
    }));
    if (input.isDefault) {
      this.db.prepare("UPDATE council_presets SET is_default = 0").run();
    }
    const existing = this.getPreset(id);
    if (existing) {
      this.db
        .prepare(
          "UPDATE council_presets SET name = ?, description = ?, members_json = ?, is_default = ?, updated_at = ? WHERE id = ?",
        )
        .run(
          input.name.trim(),
          (input.description ?? existing.description).trim(),
          JSON.stringify(members),
          input.isDefault !== undefined ? (input.isDefault ? 1 : 0) : existing.isDefault ? 1 : 0,
          now,
          id,
        );
    } else {
      this.db
        .prepare(
          "INSERT INTO council_presets (id, name, description, members_json, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(id, input.name.trim(), (input.description ?? "").trim(), JSON.stringify(members), input.isDefault ? 1 : 0, now, now);
    }
    return this.getPreset(id)!;
  }

  deletePreset(id: string): boolean {
    const info = this.db.prepare("DELETE FROM council_presets WHERE id = ?").run(id);
    return info.changes > 0;
  }

  listCouncils(archived = false): StoredCouncil[] {
    return this.db
      .prepare(
        archived
          ? "SELECT * FROM councils WHERE archived_at IS NOT NULL ORDER BY updated_at DESC LIMIT 100"
          : "SELECT * FROM councils WHERE archived_at IS NULL ORDER BY updated_at DESC LIMIT 100",
      )
      .all() as StoredCouncil[];
  }

  getCouncil(id: string): StoredCouncil | null {
    return (this.db.prepare("SELECT * FROM councils WHERE id = ?").get(id) as StoredCouncil | undefined) ?? null;
  }

  listMembers(councilId: string): StoredCouncilMember[] {
    return this.db
      .prepare("SELECT * FROM council_members WHERE council_id = ? ORDER BY position ASC, created_at ASC")
      .all(councilId) as StoredCouncilMember[];
  }

  createCouncil(input: {
    title: string;
    presetId: string | null;
    projectId: string | null;
    botId: string | null;
    members: Array<CouncilMemberSpec & { threadId?: string | null }>;
  }): { council: StoredCouncil; members: StoredCouncilMember[] } {
    const now = Date.now();
    const id = makeId("cnl");
    this.db
      .prepare(
        "INSERT INTO councils (id, title, preset_id, project_id, bot_id, archived_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)",
      )
      .run(id, input.title.trim(), input.presetId, input.projectId, input.botId, now, now);

    const insertMember = this.db.prepare(
      "INSERT INTO council_members (id, council_id, position, name, provider_id, model, reasoning_level, instructions, thread_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    input.members.forEach((m, index) => {
      insertMember.run(
        makeId("cm"),
        id,
        index,
        m.name.trim(),
        m.providerId.trim(),
        m.model?.trim() || null,
        m.reasoningLevel?.trim() || null,
        m.instructions?.trim() || null,
        m.threadId ?? null,
        now,
        now,
      );
    });
    return { council: this.getCouncil(id)!, members: this.listMembers(id) };
  }

  addMember(councilId: string, member: CouncilMemberSpec, threadId: string | null): StoredCouncilMember {
    const now = Date.now();
    const current = this.listMembers(councilId);
    const id = makeId("cm");
    this.db
      .prepare(
        "INSERT INTO council_members (id, council_id, position, name, provider_id, model, reasoning_level, instructions, thread_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        councilId,
        current.length,
        member.name.trim(),
        member.providerId.trim(),
        member.model?.trim() || null,
        member.reasoningLevel?.trim() || null,
        member.instructions?.trim() || null,
        threadId,
        now,
        now,
      );
    this.touchCouncil(councilId, now);
    return this.db.prepare("SELECT * FROM council_members WHERE id = ?").get(id) as StoredCouncilMember;
  }

  removeMember(councilId: string, memberId: string): StoredCouncilMember | null {
    const row = this.db
      .prepare("SELECT * FROM council_members WHERE council_id = ? AND id = ?")
      .get(councilId, memberId) as StoredCouncilMember | undefined;
    if (!row) return null;
    this.db.prepare("DELETE FROM council_members WHERE id = ?").run(memberId);
    this.touchCouncil(councilId);
    return row;
  }

  setMemberThread(memberId: string, threadId: string): void {
    this.db.prepare("UPDATE council_members SET thread_id = ?, updated_at = ? WHERE id = ?").run(threadId, Date.now(), memberId);
  }

  touchCouncil(councilId: string, at = Date.now()): void {
    this.db.prepare("UPDATE councils SET updated_at = ? WHERE id = ?").run(at, councilId);
  }

  setArchived(councilId: string, archived: boolean): boolean {
    const now = Date.now();
    const info = this.db
      .prepare("UPDATE councils SET archived_at = ?, updated_at = ? WHERE id = ?")
      .run(archived ? now : null, now, councilId);
    return info.changes > 0;
  }

  deleteCouncil(councilId: string): StoredCouncilMember[] {
    const members = this.listMembers(councilId);
    this.db.prepare("DELETE FROM council_syntheses WHERE council_id = ?").run(councilId);
    this.db.prepare("DELETE FROM council_members WHERE council_id = ?").run(councilId);
    this.db.prepare("DELETE FROM councils WHERE id = ?").run(councilId);
    return members;
  }

  councilIdForThread(threadId: string): string | null {
    const row = this.db
      .prepare("SELECT council_id FROM council_members WHERE thread_id = ? LIMIT 1")
      .get(threadId) as { council_id: string } | undefined;
    return row?.council_id ?? null;
  }

  isCouncilThread(threadId: string): boolean {
    if (this.councilIdForThread(threadId)) return true;
    const synth = this.db.prepare("SELECT 1 FROM council_syntheses WHERE thread_id = ? LIMIT 1").get(threadId);
    return !!synth;
  }

  listSyntheses(councilId: string): CouncilSynthesis[] {
    const rows = this.db
      .prepare("SELECT * FROM council_syntheses WHERE council_id = ? ORDER BY created_at ASC")
      .all(councilId) as Array<{
        id: string;
        council_id: string;
        round_key: string;
        status: string;
        content: string | null;
        thread_id: string | null;
        created_at: number;
        updated_at: number;
      }>;
    return rows.map((row) => ({
      id: row.id,
      councilId: row.council_id,
      roundKey: row.round_key,
      status: (row.status === "running" || row.status === "error" ? row.status : "ready") as CouncilSynthesis["status"],
      content: row.content,
      threadId: row.thread_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  findSynthesisByRoundKey(councilId: string, roundKey: string): CouncilSynthesis | null {
    const all = this.listSyntheses(councilId);
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i]!.roundKey === roundKey) return all[i]!;
    }
    return null;
  }

  failStaleRunningSyntheses(message = "Interrupted by server restart"): number {
    const now = Date.now();
    const info = this.db
      .prepare(
        "UPDATE council_syntheses SET status = 'error', content = ?, updated_at = ? WHERE status = 'running'",
      )
      .run(message, now);
    return info.changes;
  }

  failRunningSynthesesForCouncil(councilId: string, message = "Superseded by manual retry"): number {
    const now = Date.now();
    const info = this.db
      .prepare(
        "UPDATE council_syntheses SET status = 'error', content = ?, updated_at = ? WHERE council_id = ? AND status = 'running'",
      )
      .run(message, now, councilId);
    return info.changes;
  }

  findSynthesisByThread(threadId: string): CouncilSynthesis | null {
    const row = this.db
      .prepare("SELECT * FROM council_syntheses WHERE thread_id = ? LIMIT 1")
      .get(threadId) as
      | {
          id: string;
          council_id: string;
          round_key: string;
          status: string;
          content: string | null;
          thread_id: string | null;
          created_at: number;
          updated_at: number;
        }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      councilId: row.council_id,
      roundKey: row.round_key,
      status: (row.status === "running" || row.status === "error" ? row.status : "ready") as CouncilSynthesis["status"],
      content: row.content,
      threadId: row.thread_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  createSynthesis(input: { councilId: string; roundKey: string; threadId: string | null }): CouncilSynthesis {
    const now = Date.now();
    const id = makeId("csyn");
    this.db
      .prepare(
        "INSERT INTO council_syntheses (id, council_id, round_key, status, content, thread_id, created_at, updated_at) VALUES (?, ?, ?, 'running', NULL, ?, ?, ?)",
      )
      .run(id, input.councilId, input.roundKey, input.threadId, now, now);
    return this.listSyntheses(input.councilId).find((s) => s.id === id)!;
  }

  updateSynthesis(id: string, patch: { status?: CouncilSynthesis["status"]; content?: string | null; threadId?: string | null }): void {
    const now = Date.now();
    if (patch.status !== undefined) {
      this.db.prepare("UPDATE council_syntheses SET status = ?, updated_at = ? WHERE id = ?").run(patch.status, now, id);
    }
    if (patch.content !== undefined) {
      this.db.prepare("UPDATE council_syntheses SET content = ?, updated_at = ? WHERE id = ?").run(patch.content, now, id);
    }
    if (patch.threadId !== undefined) {
      this.db.prepare("UPDATE council_syntheses SET thread_id = ?, updated_at = ? WHERE id = ?").run(patch.threadId, now, id);
    }
  }

  private decodePreset(row: StoredPreset): CouncilPreset {
    let members: Array<CouncilMemberSpec & { id: string }> = [];
    try {
      const parsed = JSON.parse(row.members_json);
      if (Array.isArray(parsed)) members = parsed;
    } catch {
      members = [];
    }
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      members,
      isDefault: row.is_default === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
