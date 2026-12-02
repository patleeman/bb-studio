// Moves a Bot's Main (and, if asked, some of its conversations) to another
// machine: bot_main_migrate, `bb studio main-migrate`. Made for moving a BB
// Studio server (an imported copy keeps every thread's environment on the
// old machine), the way bot_runner_migrate moves a runner.
//
// One thread at a time:
//  1. Refuses while the thread is working (a turn is starting, running or
//     stopping), and does nothing when it is already on the target machine.
//  2. Starts a new thread in a fresh environment on the target: the personal
//     workspace on that host (runnerEnvironment), the server's own personal
//     workspace (project-default, machine null) or an environment given by id.
//     Its first message carries the handoff: a one-line "moved" note and the
//     history from BB's log (src/provider-move/handoff.ts: an outline of the
//     older turns, the newest word for word, and a transcript file to grep).
//     The old thread stays in BB, archived, readable with `bb thread show`.
//  3. Main: the new thread becomes the Bot's Main through Bots.pointMain (the
//     pointer or the personal project's lead, the heartbeat, check-ins and
//     reminders, the conversation records), and a project_thread_handoffs row
//     links it to the old one, so the Bot's chain and its search keep the old
//     transcript. A conversation is recorded as the Bot's conversation.
//  4. Re-points what names the old thread by id: BB automations whose target
//     is it, Studio check-in rows, tasks owned by it, feed items, publishers
//     and routes, Signals sources' owner and queued wakes, its push level.
//  5. Archives the old thread (never deletes it). Main moves before the
//     archive, so the heal on archive (src/server/bot-threads-wiring.ts) sees
//     a thread that is no longer Main and starts nothing.
//
// Each move is a record in Studio's KV (MOVES_KEY). A run that stopped part
// way resumes from it (the new thread is reused, never spawned twice); a
// thread already moved returns its record. rollback() undoes a move: the old
// thread is unarchived and made Main again, everything re-pointed back, the
// new thread archived.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { errorMessage } from "../kit/format";
import { withStudioCli } from "../cli-name";
import { PUSH_PLUGIN_ID, pushLevels } from "../push-levels";
import { resolveRunnerMachine, runnerEnvironment } from "../runner-machines";
import { readSources, sourcesDir } from "../signals/config";
import { PERSONAL_PROJECT_ID } from "../project-lead";

type Sdk = BbPluginApi["sdk"];

export const MOVES_KEY = "studio.mainMoves";
/** History given word for word in the new thread's first message (≈ 48k characters); the rest is in the transcript. */
export const MOVE_HISTORY_TOKENS = 12_000;
const RUNNING = new Set(["starting", "active", "stopping"]);

export type MoveKind = "main" | "conversation";
export type MoveState = "started" | "moved" | "rolled-back";
export interface MoveRecord {
  id: string;
  botId: string;
  kind: MoveKind;
  oldThreadId: string;
  newThreadId: string | null;
  /** The target host, null for the server's own (project-default) until the new thread's environment says. */
  hostId: string | null;
  hostName: string | null;
  /** The target as asked: `server`, `host:<id>` or `env:<id>`. */
  target: string;
  fromHostId: string | null;
  state: MoveState;
  /** What re-pointing found and changed, for the report. */
  repointed: Repointed | null;
  warnings: string[];
  createdAt: number;
  updatedAt: number;
}
export interface Repointed { automations: number; checkins: number; tasks: number; feed: number; signals: number; pushLevel: boolean }

export interface MoveResult {
  botId: string;
  results: { kind: MoveKind; oldThreadId: string; newThreadId: string | null; status: "moved" | "already-moved" | "already-there"; record: MoveRecord | null }[];
}

export interface MainMoveInput {
  botId?: string;
  /** Host id or name; null or "server" for the server's own personal workspace. */
  machine?: string | null;
  /** An existing environment to put the new threads in (its host is the target). */
  environmentId?: string;
  includeConversations?: string[];
}

export interface MainMoveDeps {
  db: Database.Database;
  sdk: Sdk;
  kv: { get<T>(key: string): Promise<T | undefined>; set(key: string, value: unknown): Promise<void> };
  bot(botId?: string): { id: string; name: string; threadId: string | null; primary?: boolean } | null;
  /** Bots.pointMain: the Bot's Main is this thread now (heartbeat, check-ins, records). */
  pointMain(botId: string, threadId: string, previous: string | null): Promise<void>;
  /** A thread's Bot conversation record. */
  conversation(threadId: string): { botId: string; kind: "conversation" | "worker"; isMain?: boolean } | null;
  recordConversation(threadId: string, botId: string): void;
  /** The handoff text (history from BB's log) for a thread moving to `to`. */
  history(threadId: string, input: { providerId: string; model: string | null; title: string; detail: string }): Promise<string | null>;
  /** Studio's Signals folder, null when Signals has none. */
  signalsRoot(): string | null;
  /** BB's automations plugin is off: no BB automations to re-point. */
  automationsOff(): Promise<boolean>;
  changed(): void;
  now?(): number;
}

/** `key` names the target the same way every run (an environment, a host or the server), for idempotency. */
type Target = { key: string; environment: Record<string, unknown>; hostId: string | null; hostName: string | null; environmentId: string | null };
type ThreadFacts = { id: string; status?: string; projectId?: string | null; title?: string | null; titleFallback?: string | null; providerId?: string | null; environmentId?: string | null; archivedAt?: number | null; deletedAt?: number | null };

const automationRow = z.object({ id: z.string(), execution: z.object({ targetThreadId: z.string().nullish(), environment: z.unknown().optional() }).passthrough() }).passthrough();

export class MainMoves {
  private busy = new Set<string>();
  constructor(private readonly deps: MainMoveDeps) {}

  private now() { return (this.deps.now ?? Date.now)(); }

  async records(botId?: string): Promise<MoveRecord[]> {
    const all = (await this.deps.kv.get<MoveRecord[]>(MOVES_KEY)) ?? [];
    return botId ? all.filter((each) => each.botId === botId) : all;
  }

  private async save(record: MoveRecord): Promise<void> {
    const all = await this.records();
    const next = all.filter((each) => each.id !== record.id);
    next.push({ ...record, updatedAt: this.now() });
    await this.deps.kv.set(MOVES_KEY, next);
  }

  private async target(input: MainMoveInput): Promise<Target> {
    if (input.environmentId) {
      const environment = await this.deps.sdk.environments.get({ environmentId: input.environmentId });
      const hosts = await this.deps.sdk.hosts.list();
      return { key: `env:${environment.id}`, environment: { type: "reuse", environmentId: environment.id }, hostId: environment.hostId, hostName: hosts.find((host) => host.id === environment.hostId)?.name ?? null, environmentId: environment.id };
    }
    const machine = input.machine?.trim();
    if (!machine || machine.toLowerCase() === "server") return { key: "server", environment: { type: "project-default" }, hostId: null, hostName: "the server", environmentId: null };
    const host = await resolveRunnerMachine(this.deps.sdk, machine);
    if (!host) throw new Error(`No machine "${machine}".`);
    if (host.status !== "connected") throw new Error(`Machine offline: ${host.name}.`);
    return { key: `host:${host.id}`, environment: await runnerEnvironment(this.deps.sdk, host.id) as Record<string, unknown>, hostId: host.id, hostName: host.name, environmentId: null };
  }

  private async thread(threadId: string): Promise<ThreadFacts> {
    return await this.deps.sdk.threads.get({ threadId }) as unknown as ThreadFacts;
  }

  private async hostOf(environmentId: string | null | undefined): Promise<string | null> {
    if (!environmentId) return null;
    return (await this.deps.sdk.environments.get({ environmentId }).catch(() => null))?.hostId ?? null;
  }

  /** Moves the Bot's Main, then each conversation asked for. Each thread is its own step; the first failure stops the rest. */
  async migrate(input: MainMoveInput): Promise<MoveResult> {
    const bot = this.deps.bot(input.botId);
    if (!bot) throw new Error(input.botId ? `No Bot "${input.botId}".` : "No Bot.");
    if (this.busy.has(bot.id)) throw new Error(`${bot.name} is already moving.`);
    this.busy.add(bot.id);
    try {
      const target = await this.target(input);
      const results: MoveResult["results"] = [];
      const main = bot.threadId;
      if (!main) throw new Error(`${bot.name} has no Main to move.`);
      results.push(await this.moveOne(bot, "main", main, target));
      for (const threadId of input.includeConversations ?? []) {
        const rec = this.deps.conversation(threadId);
        if (!rec || rec.botId !== bot.id || rec.kind !== "conversation") throw new Error(`${threadId} isn't one of ${bot.name}'s conversations.`);
        if (rec.isMain) continue;
        results.push(await this.moveOne(bot, "conversation", threadId, target));
      }
      this.deps.changed();
      return { botId: bot.id, results };
    } finally {
      this.busy.delete(bot.id);
    }
  }

  private async moveOne(bot: { id: string; name: string; threadId: string | null }, kind: MoveKind, oldThreadId: string, target: Target): Promise<MoveResult["results"][number]> {
    const records = await this.records(bot.id);
    const done = records.find((each) => each.oldThreadId === oldThreadId && each.state === "moved");
    if (done) return { kind, oldThreadId, newThreadId: done.newThreadId, status: "already-moved", record: done };
    let record = records.find((each) => each.oldThreadId === oldThreadId && each.state === "started") ?? null;
    const old = await this.thread(oldThreadId);
    if (old.deletedAt != null) throw new Error(`${oldThreadId} was deleted.`);
    const fromHostId = await this.hostOf(old.environmentId);
    if (!record) {
      if (old.archivedAt != null) throw new Error(`${oldThreadId} is archived. Unarchive it first.`);
      const madeHere = records.some((each) => each.state === "moved" && each.newThreadId === oldThreadId && each.target === target.key);
      const sameHost = madeHere || (target.environmentId ? target.environmentId === old.environmentId : target.hostId !== null && target.hostId === fromHostId);
      if (sameHost) return { kind, oldThreadId, newThreadId: null, status: "already-there", record: null };
      if (RUNNING.has(old.status ?? "")) throw new Error(`${kind === "main" ? `${bot.name}'s Main` : `Conversation ${oldThreadId}`} is working. Wait for it to finish, then move it.`);
      record = { id: `mmv_${oldThreadId}_${this.now().toString(36)}`, botId: bot.id, kind, oldThreadId, newThreadId: null, hostId: target.hostId, hostName: target.hostName, target: target.key, fromHostId, state: "started", repointed: null, warnings: [], createdAt: this.now(), updatedAt: this.now() };
      await this.save(record);
    }
    if (!record.newThreadId) {
      const newThreadId = await this.spawn(bot, kind, old, target);
      record = { ...record, newThreadId, hostId: record.hostId ?? await this.hostOf((await this.thread(newThreadId).catch(() => null))?.environmentId) };
      await this.save(record);
    }
    const newThreadId = record.newThreadId!;
    if (kind === "main") {
      this.link(oldThreadId, newThreadId, bot);
      if (this.deps.bot(bot.id)?.threadId !== newThreadId) await this.deps.pointMain(bot.id, newThreadId, oldThreadId);
    } else {
      this.deps.recordConversation(newThreadId, bot.id);
    }
    const warnings: string[] = [];
    const repointed = await this.repoint(oldThreadId, newThreadId, warnings);
    const now = await this.thread(oldThreadId).catch(() => null);
    if (now && now.archivedAt == null) {
      await this.deps.sdk.threads.archive({ threadId: oldThreadId }).catch((error) => warnings.push(`Couldn't archive the old thread ${oldThreadId}: ${errorMessage(error)}`));
    }
    this.deps.db.prepare("UPDATE project_thread_handoffs SET archived = 1 WHERE old_thread_id = ? AND new_thread_id = ?").run(oldThreadId, newThreadId);
    record = { ...record, state: "moved", repointed, warnings: [...record.warnings, ...warnings] };
    await this.save(record);
    return { kind, oldThreadId, newThreadId, status: "moved", record };
  }

  private async spawn(bot: { id: string; name: string }, kind: MoveKind, old: ThreadFacts, target: Target): Promise<string> {
    const options = await this.deps.sdk.threads.defaultExecutionOptions({ threadId: old.id }).catch(() => null);
    const providerId = old.providerId ?? undefined;
    const title = old.title ?? old.titleFallback ?? (kind === "main" ? bot.name : "Conversation");
    const where = target.hostName ?? "another machine";
    const history = providerId ? await this.deps.history(old.id, {
      providerId, model: options?.model ?? null,
      title: kind === "main" ? `${bot.name}'s Main moved to ${where}` : `This conversation moved to ${where}`,
      detail: `It continues /threads/${encodeURIComponent(old.id)}, which stays in BB, archived (read it with \`bb thread show ${old.id}\`). This thread runs in a new environment on ${where}: paths from the old machine may not exist here.`,
    }).catch(() => null) : null;
    const note = kind === "main"
      ? `You are ${bot.name} and this is your Main, moved to ${where}. Check-ins, runners and automations report here now. Read your memory for context and don't redo finished work. Reply with one short line that you're here.`
      : `This conversation moved to ${where}. Reply with one short line that you're here and what's next.`;
    const fallback = `Continue from /threads/${encodeURIComponent(old.id)} (${title}); it stays in BB, archived. Read it with \`bb thread show ${old.id}\` when you need context.`;
    const made = await this.deps.sdk.threads.spawn({
      projectId: kind === "main" ? PERSONAL_PROJECT_ID : old.projectId ?? PERSONAL_PROJECT_ID,
      title, visibility: "visible", environment: target.environment,
      ...(providerId ? { providerId } : {}),
      ...(options?.model ? { model: options.model } : {}),
      ...(options?.reasoningLevel ? { reasoningLevel: options.reasoningLevel } : {}),
      ...(options?.permissionMode ? { permissionMode: options.permissionMode } : {}),
      executionInputSources: { ...(providerId ? { providerId: "explicit" } : {}), ...(options?.model ? { model: "explicit" } : {}), ...(options?.reasoningLevel ? { reasoningLevel: "explicit" } : {}), ...(options?.permissionMode ? { permissionMode: "explicit" } : {}) },
      pluginMetadata: kind === "main" ? { bot: bot.id, handoffFrom: old.id, movedFrom: old.id } : { botConversation: bot.id, continuedFrom: { threadId: old.id, messageSeq: null }, movedFrom: old.id },
      input: [
        { type: "text", text: history ?? fallback, mentions: [], visibility: "agent-only" },
        { type: "text", text: note, mentions: [], visibility: "agent-only" },
      ],
    } as never) as { id: string };
    return made.id;
  }

  /** The Bot's chain goes through the new thread: the old one stays in its history and search. */
  private link(oldThreadId: string, newThreadId: string, bot: { id: string; primary?: boolean }): void {
    const lead = this.deps.bot(bot.id)?.primary ? 1 : 0;
    this.deps.db.prepare("INSERT OR IGNORE INTO project_thread_handoffs (old_thread_id, new_thread_id, project_id, lead, archived) VALUES (?, ?, ?, ?, 0)")
      .run(oldThreadId, newThreadId, lead ? PERSONAL_PROJECT_ID : null, lead);
  }

  /** Everything that names `from` by thread id names `to` after. Each part is best effort; what failed is a warning. */
  async repoint(from: string, to: string, warnings: string[]): Promise<Repointed> {
    const out: Repointed = { automations: 0, checkins: 0, tasks: 0, feed: 0, signals: 0, pushLevel: false };
    const step = async (what: string, fn: () => unknown) => { try { await fn(); } catch (error) { warnings.push(`${what}: ${errorMessage(error)}`); } };
    await step("BB automations", async () => {
      if (await this.deps.automationsOff()) return;
      const [projects, fromEnv, toEnv] = await Promise.all([
        this.deps.sdk.projects.list({ includePersonal: true }) as Promise<{ id: string }[]>,
        this.thread(from).then((t) => t.environmentId ?? null).catch(() => null),
        this.thread(to).then((t) => t.environmentId ?? null).catch(() => null),
      ]);
      for (const project of projects) {
        const listed = z.array(automationRow).parse(await this.rpc("automations", "automations_list", { projectId: project.id }));
        for (const automation of listed) {
          if (automation.execution.targetThreadId !== from) continue;
          const environment = automation.execution.environment as { type?: string; environmentId?: string } | undefined;
          const execution = { ...automation.execution, targetThreadId: to, ...(environment?.type === "reuse" && environment.environmentId === fromEnv && toEnv ? { environment: { type: "reuse", environmentId: toEnv } } : {}) };
          await this.rpc("automations", "automations_update", { projectId: project.id, automationId: automation.id, execution });
          out.automations++;
        }
      }
    });
    await step("Check-ins", () => { out.checkins = this.run("UPDATE bot_automations SET target_thread_id = ? WHERE target_thread_id = ?", to, from); });
    await step("Tasks", () => { out.tasks = this.run("UPDATE tasks SET owner = ? WHERE owner = ?", `thread:${to}`, `thread:${from}`); });
    await step("Feed", () => {
      this.deps.db.transaction(() => {
        out.feed += this.run("UPDATE feed_items SET publisher_id = ? WHERE publisher_type = 'thread' AND publisher_id = ?", to, from);
        out.feed += this.run("UPDATE feed_items SET thread_id = ? WHERE thread_id = ?", to, from);
        out.feed += this.run("UPDATE OR IGNORE feed_publishers SET publisher_id = ? WHERE publisher_type = 'thread' AND publisher_id = ?", to, from);
        this.run("DELETE FROM feed_publishers WHERE publisher_type = 'thread' AND publisher_id = ?", from);
        out.feed += this.run("UPDATE OR IGNORE feed_route_threads SET thread_id = ? WHERE thread_id = ?", to, from);
        out.feed += this.run("UPDATE OR IGNORE feed_route_threads SET publisher_id = ? WHERE publisher_type = 'thread' AND publisher_id = ?", to, from);
        out.feed += this.run("UPDATE feed_pending SET publisher_id = ? WHERE publisher_type = 'thread' AND publisher_id = ?", to, from);
      })();
    });
    await step("Signals", () => {
      out.signals += this.run("UPDATE signals_events SET owner = ? WHERE owner = ? AND status IN ('pending', 'queued', 'held')", to, from);
      const root = this.deps.signalsRoot();
      if (!root) return;
      for (const source of readSources(root)) {
        if (source.config?.owner !== from) continue;
        const path = join(sourcesDir(root), source.id, "source.json");
        if (!existsSync(path)) continue;
        const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
        if (raw.owner !== from) continue;
        writeFileSync(`${path}.part`, `${JSON.stringify({ ...raw, owner: to }, null, 2)}\n`, { mode: 0o600 });
        renameSync(`${path}.part`, path);
        out.signals++;
      }
    });
    await step("Push level", async () => {
      const levels = await pushLevels((call) => this.deps.sdk.plugins.callRpc(call as never), [from, to]);
      const own = levels?.get(from)?.own;
      if (!own || own === "inherit" || levels?.get(to)?.own === own) return;
      await this.rpc(PUSH_PLUGIN_ID, "threadNotifications.set", { threadId: to, level: own });
      out.pushLevel = true;
    });
    return out;
  }

  private run(sql: string, ...args: unknown[]): number {
    try { return this.deps.db.prepare(sql).run(...args).changes; } catch (error) {
      // An older database without the table has nothing to re-point.
      if (/no such table/i.test(errorMessage(error))) return 0;
      throw error;
    }
  }

  private rpc(pluginId: string, method: string, input: unknown): Promise<unknown> {
    return this.deps.sdk.plugins.callRpc({ pluginId, method, input: input as never, outputSchema: z.unknown() });
  }

  /**
   * Undoes the newest move of the Bot's Main (or of `threadId`, old or new):
   * the old thread is unarchived and is Main again, what was re-pointed goes
   * back, the new thread is archived (kept, not deleted).
   */
  async rollback(input: { botId?: string; threadId?: string }): Promise<MoveRecord> {
    const bot = this.deps.bot(input.botId);
    if (!bot) throw new Error("No Bot.");
    const moved = (await this.records(bot.id)).filter((each) => each.state === "moved" && each.newThreadId && (input.threadId ? each.oldThreadId === input.threadId || each.newThreadId === input.threadId : each.kind === "main"));
    const record = moved.sort((a, b) => a.updatedAt - b.updatedAt).at(-1);
    if (!record) throw new Error(`No move of ${input.threadId ?? `${bot.name}'s Main`} to roll back.`);
    const newThreadId = record.newThreadId!;
    if (RUNNING.has((await this.thread(newThreadId).catch(() => null))?.status ?? "")) throw new Error("The new thread is working. Wait for it to finish, then roll back.");
    const old = await this.thread(record.oldThreadId);
    if (old.archivedAt != null) await this.deps.sdk.threads.unarchive({ threadId: record.oldThreadId });
    if (record.kind === "main") {
      this.deps.db.prepare("DELETE FROM project_thread_handoffs WHERE old_thread_id = ? AND new_thread_id = ?").run(record.oldThreadId, newThreadId);
      if (this.deps.bot(bot.id)?.threadId === newThreadId) await this.deps.pointMain(bot.id, record.oldThreadId, newThreadId);
    }
    const warnings: string[] = [];
    await this.repoint(newThreadId, record.oldThreadId, warnings);
    await this.deps.sdk.threads.archive({ threadId: newThreadId }).catch((error) => warnings.push(`Couldn't archive ${newThreadId}: ${errorMessage(error)}`));
    const next = { ...record, state: "rolled-back" as const, warnings: [...record.warnings, ...warnings] };
    await this.save(next);
    this.deps.changed();
    return next;
  }
}

/** The CLI's report of a move. */
export function formatMove(result: MoveResult): string {
  return withStudioCli(result.results.map((each) => {
    const r = each.record;
    const what = each.kind === "main" ? "Main" : "Conversation";
    if (each.status === "already-there") return `${what} ${each.oldThreadId}: already on that machine; nothing to do.`;
    const lines = [`${what} ${each.oldThreadId} → ${each.newThreadId} (${each.status === "already-moved" ? "moved before" : "moved"}${r?.hostName ? `, on ${r.hostName}` : ""}). The old thread is archived; roll back with: bb studio main-migrate rollback ${each.oldThreadId}`];
    if (r?.repointed) lines.push(`  re-pointed: ${r.repointed.automations} BB automations, ${r.repointed.checkins} check-in rows, ${r.repointed.tasks} tasks, ${r.repointed.feed} feed rows, ${r.repointed.signals} Signals owners/wakes${r.repointed.pushLevel ? ", push level" : ""}`);
    for (const warning of r?.warnings ?? []) lines.push(`  warning: ${warning}`);
    return lines.join("\n");
  }).join("\n"));
}

export const MAIN_MIGRATE_USAGE = `bb studio main-migrate <machine|server> [--bot <id|name>] [--environment <env id>] [--conversation <thread id>]… [--json]
bb studio main-migrate rollback [<thread id>] [--bot <id|name>]
bb studio main-migrate status [--bot <id|name>] [--json]`;

/** `bb studio main-migrate …`. */
export async function mainMigrateCli(argv: readonly string[], moves: Pick<MainMoves, "migrate" | "rollback" | "records">): Promise<{ exitCode: number; stdout?: string; stderr?: string }> {
  const positional: string[] = [];
  const conversations: string[] = [];
  let bot: string | undefined;
  let environmentId: string | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = () => { const next = argv[++i]; if (!next || next.startsWith("--")) throw new Error(`${arg} needs a value.`); return next; };
    try {
      if (arg === "--bot") bot = value();
      else if (arg === "--environment") environmentId = value();
      else if (arg === "--conversation") conversations.push(value());
      else if (arg === "--json") json = true;
      else if (arg === "--help" || arg === "-h") return { exitCode: 0, stdout: `${MAIN_MIGRATE_USAGE}\n` };
      else if (arg.startsWith("--")) return { exitCode: 2, stderr: `Unknown option ${arg}.\n${MAIN_MIGRATE_USAGE}\n` };
      else positional.push(arg);
    } catch (error) {
      return { exitCode: 2, stderr: `${errorMessage(error)}\n${MAIN_MIGRATE_USAGE}\n` };
    }
  }
  const out = (value: unknown, text: string) => ({ exitCode: 0, stdout: `${json ? JSON.stringify(value, null, 2) : text}\n` });
  try {
    if (positional[0] === "status") {
      const records = await moves.records(bot);
      return out(records, records.map((r) => `${r.state}\t${r.kind}\t${r.oldThreadId} → ${r.newThreadId ?? "-"}\t${r.hostName ?? r.hostId ?? "server"}\t${new Date(r.updatedAt).toISOString()}`).join("\n") || "No moves yet.");
    }
    if (positional[0] === "rollback") {
      const record = await moves.rollback({ ...(bot ? { botId: bot } : {}), ...(positional[1] ? { threadId: positional[1] } : {}) });
      return out(record, `Rolled back: ${record.oldThreadId} is back${record.kind === "main" ? " as Main" : ""}; ${record.newThreadId} is archived.${record.warnings.length ? `\n${record.warnings.map((w) => `warning: ${w}`).join("\n")}` : ""}`);
    }
    if (positional.length !== 1 && !environmentId) return { exitCode: 2, stderr: `${MAIN_MIGRATE_USAGE}\n` };
    const result = await moves.migrate({ ...(bot ? { botId: bot } : {}), machine: positional[0] ?? null, ...(environmentId ? { environmentId } : {}), ...(conversations.length ? { includeConversations: conversations } : {}) });
    const warned = result.results.some((each) => each.record?.warnings.length);
    return { ...out(result, formatMove(result)), exitCode: warned ? 3 : 0 };
  } catch (error) {
    return { exitCode: 1, stderr: `${errorMessage(error)}\n` };
  }
}
