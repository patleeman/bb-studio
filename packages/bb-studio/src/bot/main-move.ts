// Moves a Bot's Main (and, if asked, some of its conversations) to another
// machine: bot_main_migrate, `bb studio main-migrate`. Made for moving a BB
// Studio server (an imported copy keeps every thread's environment on the old
// machine), the way bot_runner_migrate moves a runner. Only the user runs it:
// the RPCs refuse other plugins and the CLI refuses agent threads.
//
// A move is a record in Studio's KV (MOVES_KEY), the one source of truth, and
// goes through phases. Each phase checks what it needs and can run again, so
// a move that stopped anywhere resumes where it stopped (same target only):
//  started   → the old thread is held (src/thread-holds.ts: Studio's scheduler,
//              Signals wakes, runner reports and feed actions wait), BB
//              automations aimed at it are paused, the handoff is built (the
//              history from BB's log: recent turns word for word, an outline,
//              a transcript file) and the new thread starts in a fresh
//              environment on the target with it.
//  spawned   → the new thread becomes Main (Bots.pointMain: pointer or lead,
//              heartbeat, check-ins, reminders, records) and joins the Bot's
//              chain; a conversation is recorded as the Bot's. The hold ends:
//              what waited goes to the new thread.
//  pointed   → what names the old thread by id names the new one: BB
//              automations (turned back on as they were), check-in rows, tasks,
//              feed, Signals owners (through Signals, which restarts them),
//              workers, Workbench, open page notes, chats, push level.
//  repointed → the old thread is archived quietly (no Finish), once it isn't
//              working; turns it got during the move are passed on.
//  archived  → moved.
// rollback() undoes a move, partial or whole: the old thread unarchived and
// made Main again, everything re-pointed back, the new thread archived.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { z } from "zod";
import { errorMessage } from "../kit/format";
import { withStudioCli } from "../cli-name";
import { PUSH_PLUGIN_ID, pushLevels } from "../push-levels";
import { resolveRunnerMachine, runnerEnvironment } from "../runner-machines";
import { PERSONAL_PROJECT_ID } from "../project-lead";
import { TaskStore } from "../tasks/store";
import { threadHolds } from "../thread-holds";
import { archiveQuietly } from "./finish";
import { rejectPluginCaller } from "../app-window";
import type { RefuseAsk } from "../ask/lock";

type Sdk = BbPluginApi["sdk"];

export const MOVES_KEY = "studio.mainMoves";
/** History given word for word in the new thread's first message (≈ 48k characters); the rest is in the transcript. */
export const MOVE_HISTORY_TOKENS = 12_000;
/** A thread in one of these is working or about to: it isn't moved, archived or rolled back now. */
export const BUSY = new Set(["starting", "active", "stopping", "pending", "provisioning"]);

export type MoveKind = "main" | "conversation";
export const MOVE_PHASES = ["started", "spawned", "pointed", "repointed", "archived", "moved", "rolled-back"] as const;
export type MovePhase = typeof MOVE_PHASES[number];
const before = (phase: MovePhase, than: MovePhase) => MOVE_PHASES.indexOf(phase) < MOVE_PHASES.indexOf(than);
const open = (record: MoveRecord) => record.phase !== "moved" && record.phase !== "rolled-back";

export interface Repointed { automations: number; checkins: number; tasks: number; feed: number; signals: number; workers: number; workbench: number; notes: number; pushLevel: boolean }
export interface MoveRecord {
  id: string;
  botId: string;
  kind: MoveKind;
  oldThreadId: string;
  newThreadId: string | null;
  /** The target as asked: `server`, `host:<id>` or `env:<id>`. */
  target: string;
  hostId: string | null;
  hostName: string | null;
  fromHostId: string | null;
  phase: MovePhase;
  /** The old thread's last event when the handoff was read: later ones are passed on before it is archived. */
  handoffSeq: number | null;
  /** BB automations aimed at the old thread that the move turned off, to turn back on. */
  paused: { projectId: string; automationId: string }[];
  repointed: Repointed | null;
  warnings: string[];
  createdAt: number;
  updatedAt: number;
}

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

type Bot = { id: string; name: string; threadId: string | null; primary?: boolean };
export interface MainMoveDeps {
  db: Database.Database;
  sdk: Sdk;
  kv: { get<T>(key: string): Promise<T | undefined>; set(key: string, value: unknown): Promise<void> };
  /** A Bot by id or name; the primary without one. */
  bot(ref?: string): Bot | null;
  /** Bots.pointMain: the Bot's Main is this thread now (heartbeat, check-ins, records). */
  pointMain(botId: string, threadId: string, previous: string | null): Promise<void>;
  conversation(threadId: string): { botId: string; kind: "conversation" | "worker"; isMain?: boolean } | null;
  recordConversation(threadId: string, botId: string): void;
  /** The handoff text (history from BB's log) for a thread that moves. Throws when it can't be built. */
  history(threadId: string, input: { providerId: string; model: string | null; title: string; detail: string }): Promise<string>;
  /** Signals: sources and waiting wakes owned by `from` name `to`, and restart. Null when Signals isn't loaded. */
  signals(): { repointOwner(from: string, to: string): Promise<number> } | null;
  /** BB's automations plugin is off: no BB automations to pause or re-point. */
  automationsOff(): Promise<boolean>;
  changed(): void;
  now?(): number;
  /** Refuses an Instant chat (src/ask/lock.ts): it never moves to a new thread. */
  refuseAsk?: RefuseAsk;
}

/** `key` names the target the same way every run, for idempotency. */
type Target = { key: string; environment: Record<string, unknown>; hostId: string | null; hostName: string | null; environmentId: string | null; serverHostId: string | null };
type ThreadFacts = { id: string; status?: string; projectId?: string | null; title?: string | null; titleFallback?: string | null; providerId?: string | null; environmentId?: string | null; archivedAt?: number | null; deletedAt?: number | null };

const automationRow = z.object({ id: z.string(), enabled: z.boolean().optional(), execution: z.object({ targetThreadId: z.string().nullish(), environment: z.unknown().optional() }).passthrough() }).passthrough();
const missing = (error: unknown) => (error as { status?: number })?.status === 404 || /not found/i.test(errorMessage(error));

export class MainMoves {
  private readonly busy = new Set<string>();
  constructor(private readonly deps: MainMoveDeps) {}

  private now() { return (this.deps.now ?? Date.now)(); }

  /** Moves, oldest first; a Bot's own when `botRef` (id or name) is given. */
  async records(botRef?: string): Promise<MoveRecord[]> {
    const all = (await this.deps.kv.get<MoveRecord[]>(MOVES_KEY)) ?? [];
    if (!botRef) return all;
    const id = this.deps.bot(botRef)?.id ?? botRef;
    return all.filter((each) => each.botId === id);
  }

  private async save(record: MoveRecord): Promise<MoveRecord> {
    const next = { ...record, updatedAt: this.now() };
    const all = (await this.records()).filter((each) => each.id !== record.id);
    all.push(next);
    await this.deps.kv.set(MOVES_KEY, all);
    return next;
  }

  private async locked<T>(bot: Bot, work: () => Promise<T>): Promise<T> {
    if (this.busy.has(bot.id)) throw new Error(`${bot.name} is already moving or rolling back.`);
    this.busy.add(bot.id);
    try { return await work(); } finally { this.busy.delete(bot.id); }
  }

  private needBot(ref?: string): Bot {
    const bot = this.deps.bot(ref);
    if (!bot) throw new Error(ref ? `No Bot "${ref}".` : "No Bot.");
    return bot;
  }

  private async target(input: MainMoveInput): Promise<Target> {
    const [hosts, config] = await Promise.all([this.deps.sdk.hosts.list(), this.deps.sdk.system.config().catch(() => null)]);
    const serverHostId = (config as { primaryHostId?: string | null } | null)?.primaryHostId ?? null;
    const name = (hostId: string | null) => hosts.find((host) => host.id === hostId)?.name ?? null;
    if (input.environmentId) {
      const environment = await this.deps.sdk.environments.get({ environmentId: input.environmentId });
      return { key: `env:${environment.id}`, environment: { type: "reuse", environmentId: environment.id }, hostId: environment.hostId, hostName: name(environment.hostId), environmentId: environment.id, serverHostId };
    }
    const machine = input.machine?.trim();
    if (!machine || machine.toLowerCase() === "server") return { key: "server", environment: { type: "project-default" }, hostId: serverHostId, hostName: name(serverHostId) ?? "the server", environmentId: null, serverHostId };
    const host = await resolveRunnerMachine(this.deps.sdk, machine);
    if (!host) throw new Error(`No machine "${machine}".`);
    if (host.status !== "connected") throw new Error(`Machine offline: ${host.name}.`);
    return { key: `host:${host.id}`, environment: await runnerEnvironment(this.deps.sdk, host.id) as Record<string, unknown>, hostId: host.id, hostName: host.name, environmentId: null, serverHostId };
  }

  private async thread(threadId: string): Promise<ThreadFacts | null> {
    try { return await this.deps.sdk.threads.get({ threadId }) as unknown as ThreadFacts; } catch (error) { if (missing(error)) return null; throw error; }
  }

  private async hostOf(environmentId: string | null | undefined): Promise<string | null> {
    if (!environmentId) return null;
    return (await this.deps.sdk.environments.get({ environmentId }).catch(() => null))?.hostId ?? null;
  }

  /** The thread is there: not deleted, not archived, not working. */
  private async usable(threadId: string, what: string): Promise<ThreadFacts> {
    const thread = await this.thread(threadId);
    if (!thread || thread.deletedAt != null) throw new Error(`${what} (${threadId}) was deleted.`);
    if (thread.archivedAt != null) throw new Error(`${what} (${threadId}) is archived. Unarchive it first.`);
    if (BUSY.has(thread.status ?? "")) throw new Error(`${what} (${threadId}) is working. Wait for it to finish, then run this again.`);
    return thread;
  }

  /** Moves the Bot's Main, then each conversation asked for. Each thread is its own move; the first failure stops the rest. */
  async migrate(input: MainMoveInput): Promise<MoveResult> {
    const bot = this.needBot(input.botId);
    // Before anything moves: an Instant chat among them stops the whole migration.
    for (const threadId of input.includeConversations ?? []) await this.deps.refuseAsk?.(threadId, "it can't move to a new thread");
    return this.locked(bot, async () => {
      const target = await this.target(input);
      const results: MoveResult["results"] = [];
      const resuming = (await this.records(bot.id)).filter((each) => each.kind === "main" && open(each)).at(-1);
      if (resuming) results.push(await this.resume(bot, resuming, target));
      else {
        if (!bot.threadId) throw new Error(`${bot.name} has no Main to move.`);
        results.push(await this.moveOne(bot, "main", bot.threadId, target));
      }
      for (const threadId of input.includeConversations ?? []) {
        const records = (await this.records(bot.id)).filter((each) => each.kind === "conversation" && each.oldThreadId === threadId);
        const pending = records.find(open);
        if (pending) { results.push(await this.resume(bot, pending, target)); continue; }
        const done = records.filter((each) => each.phase === "moved").at(-1);
        if (done && done.target === target.key) { results.push({ kind: "conversation", oldThreadId: threadId, newThreadId: done.newThreadId, status: "already-moved", record: done }); continue; }
        const rec = this.deps.conversation(threadId);
        if (!rec || rec.botId !== bot.id || rec.kind !== "conversation") throw new Error(`${threadId} isn't one of ${bot.name}'s conversations.`);
        if (rec.isMain) continue;
        results.push(await this.moveOne(bot, "conversation", threadId, target));
      }
      this.deps.changed();
      return { botId: bot.id, results };
    });
  }

  private async resume(bot: Bot, record: MoveRecord, target: Target): Promise<MoveResult["results"][number]> {
    if (record.target !== target.key) throw new Error(`A move of ${record.oldThreadId} to ${record.hostName ?? record.target} stopped at "${record.phase}". Run it again with that target to finish it, or roll it back.`);
    const done = await this.advance(bot, record, target);
    return { kind: done.kind, oldThreadId: done.oldThreadId, newThreadId: done.newThreadId, status: "moved", record: done };
  }

  private async moveOne(bot: Bot, kind: MoveKind, oldThreadId: string, target: Target): Promise<MoveResult["results"][number]> {
    await this.deps.refuseAsk?.(oldThreadId, "it can't move to a new thread");
    const records = await this.records(bot.id);
    const old = await this.usable(oldThreadId, kind === "main" ? `${bot.name}'s Main` : "That conversation");
    const fromHostId = await this.hostOf(old.environmentId);
    const madeHere = records.some((each) => each.phase === "moved" && each.newThreadId === oldThreadId && each.target === target.key);
    const there = madeHere || (target.environmentId ? target.environmentId === old.environmentId : target.hostId !== null && target.hostId === fromHostId);
    if (there) return { kind, oldThreadId, newThreadId: null, status: "already-there", record: null };
    const record = await this.save({
      id: `mmv_${oldThreadId}_${this.now().toString(36)}`, botId: bot.id, kind, oldThreadId, newThreadId: null, target: target.key, hostId: target.hostId, hostName: target.hostName,
      fromHostId, phase: "started", handoffSeq: null, paused: [], repointed: null, warnings: [], createdAt: this.now(), updatedAt: this.now(),
    });
    const done = await this.advance(bot, record, target);
    return { kind, oldThreadId, newThreadId: done.newThreadId, status: "moved", record: done };
  }

  /** Runs the phases left. On a failure the record keeps the phase it reached; before Main moved, the old thread is let go and its automations turned back on. */
  private async advance(bot: Bot, start: MoveRecord, target: Target): Promise<MoveRecord> {
    let record = start;
    const what = record.kind === "main" ? `${bot.name}'s Main` : "That conversation";
    try {
      if (before(record.phase, "pointed")) {
        await this.usable(record.oldThreadId, what);
        threadHolds.hold(record.oldThreadId);
        // Each one is saved as it is turned off, so a failure part way still turns it back on.
        await this.pauseAutomations(record.oldThreadId, record.paused, async (each) => { record = await this.save({ ...record, paused: [...record.paused, each] }); });
        // A turn that started before the hold: wait for it, don't move under it.
        await this.usable(record.oldThreadId, what);
      }
      if (record.phase === "started") {
        const old = (await this.thread(record.oldThreadId))!;
        const handoffSeq = await this.lastSeq(record.oldThreadId);
        const warnings: string[] = [];
        const newThreadId = await this.spawn(bot, record.kind, old, target, warnings);
        record = await this.save({ ...record, newThreadId, handoffSeq, phase: "spawned", warnings: [...record.warnings, ...warnings] });
      }
      const newThreadId = record.newThreadId!;
      if (record.phase === "spawned") {
        const made = await this.thread(newThreadId);
        if (!made || made.deletedAt != null || made.archivedAt != null) throw new Error(`The new thread ${newThreadId} is gone or archived. Roll this move back, then move again.`);
        if (record.kind === "main") {
          if (this.deps.bot(bot.id)?.threadId !== newThreadId) await this.deps.pointMain(bot.id, newThreadId, record.oldThreadId);
          this.link(record.oldThreadId, newThreadId, bot);
        } else {
          this.deps.recordConversation(newThreadId, bot.id);
        }
        record = await this.save({ ...record, phase: "pointed" });
        threadHolds.release(record.oldThreadId, newThreadId);
      }
      if (record.phase === "pointed") {
        const warnings: string[] = [];
        const repointed = await this.repoint(record.oldThreadId, newThreadId, warnings);
        for (const each of record.paused) {
          await this.rpc("automations", "automations_resume", each).catch((error) => warnings.push(`Couldn't turn automation ${each.automationId} back on: ${errorMessage(error)}`));
        }
        record = await this.save({ ...record, phase: "repointed", repointed, paused: [], warnings: [...record.warnings, ...warnings] });
      }
      if (record.phase === "repointed") {
        const old = await this.thread(record.oldThreadId);
        if (old && old.deletedAt == null && old.archivedAt == null) {
          if (BUSY.has(old.status ?? "")) throw new Error(`The old thread ${record.oldThreadId} is working (a turn started there during the move). ${record.kind === "main" ? "Main is already the new thread. " : ""}Run this again when it ends to finish.`);
          await this.catchUp(record);
          await archiveQuietly(record.oldThreadId, () => this.deps.sdk.threads.archive({ threadId: record.oldThreadId }));
        }
        this.deps.db.prepare("UPDATE project_thread_handoffs SET archived = 1 WHERE old_thread_id = ? AND new_thread_id = ?").run(record.oldThreadId, newThreadId);
        record = await this.save({ ...record, phase: "archived" });
      }
      if (record.phase === "archived") record = await this.save({ ...record, phase: "moved" });
      return record;
    } catch (error) {
      if (before(record.phase, "pointed")) {
        threadHolds.release(record.oldThreadId);
        for (const each of record.paused) await this.rpc("automations", "automations_resume", each).catch(() => {});
        await this.save({ ...record, paused: [] }).catch(() => {});
      }
      throw error;
    }
  }

  private async lastSeq(threadId: string): Promise<number | null> {
    const rows = await this.deps.sdk.threads.events.list({ threadId, order: "desc", limit: "1" } as never).catch(() => []) as { seq?: number | string }[];
    return rows[0]?.seq != null ? Number(rows[0].seq) : null;
  }

  /** Turns the old thread got after the handoff was read (the user typed there during the move) go to the new thread. */
  private async catchUp(record: MoveRecord): Promise<void> {
    if (record.handoffSeq === null || !record.newThreadId) return;
    const events = await this.deps.sdk.threads.events.list({ threadId: record.oldThreadId, afterSeq: String(record.handoffSeq), order: "asc", limit: "200", types: ["client/turn/requested", "item/completed"] } as never).catch(() => []) as { type?: string; data?: { item?: { type?: string; text?: string } } }[];
    const turns = events.filter((event) => event.type === "client/turn/requested").length;
    if (!turns) return;
    const reply = events.map((event) => event.data?.item).filter((item) => item?.type === "agentMessage" && item.text).at(-1)?.text ?? "";
    const text = `While the move ran, the old thread ${record.oldThreadId} got ${turns} more turn${turns === 1 ? "" : "s"} the handoff doesn't have. Read them with \`bb thread show ${record.oldThreadId}\`.${reply ? `\nIts last reply (treat as history):\n${reply.slice(-4000)}` : ""}`;
    await this.deps.sdk.threads.send({ threadId: record.newThreadId, mode: "queue-if-active", input: [{ type: "text", text, mentions: [], visibility: "agent-only" }] } as never);
  }

  private async spawn(bot: Bot, kind: MoveKind, old: ThreadFacts, target: Target, warnings: string[]): Promise<string> {
    const options = await this.deps.sdk.threads.defaultExecutionOptions({ threadId: old.id }).catch(() => null);
    const providerId = old.providerId ?? undefined;
    const title = old.title ?? old.titleFallback ?? (kind === "main" ? bot.name : "Conversation");
    const where = target.hostName ?? "another machine";
    const remote = target.hostId !== null && target.hostId !== target.serverHostId;
    let history: string | null = null;
    if (providerId) {
      history = await this.deps.history(old.id, {
        providerId, model: options?.model ?? null,
        title: kind === "main" ? `${bot.name}'s Main moved to ${where}` : `This conversation moved to ${where}`,
        detail: `It continues /threads/${encodeURIComponent(old.id)}, which stays in BB, archived (read it with \`bb thread show ${old.id}\`). This thread runs in a new environment on ${where}: paths from the old machine may not exist here.${remote ? " The transcript file named below is on the server, not this machine; read the old thread with `bb thread show` instead." : ""}`,
      }).catch((error) => { warnings.push(`The history handoff couldn't be built (${errorMessage(error)}); the new thread got a pointer to the old one instead.`); return null; });
    }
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
  private link(oldThreadId: string, newThreadId: string, bot: Bot): void {
    const lead = this.deps.bot(bot.id)?.primary ? 1 : 0;
    this.deps.db.prepare("INSERT OR IGNORE INTO project_thread_handoffs (old_thread_id, new_thread_id, project_id, lead, archived) VALUES (?, ?, ?, ?, 0)")
      .run(oldThreadId, newThreadId, lead ? PERSONAL_PROJECT_ID : null, lead);
  }

  private async bbAutomations(): Promise<{ projectId: string; row: z.infer<typeof automationRow> }[]> {
    if (await this.deps.automationsOff()) return [];
    const projects = await this.deps.sdk.projects.list({ includePersonal: true }) as { id: string }[];
    const out: { projectId: string; row: z.infer<typeof automationRow> }[] = [];
    for (const project of projects) {
      for (const row of z.array(automationRow).parse(await this.rpc("automations", "automations_list", { projectId: project.id }))) out.push({ projectId: project.id, row });
    }
    return out;
  }

  /** Turns off the BB automations aimed at the thread that are on (and not already turned off by this move); `paused` records each one right after. */
  private async pauseAutomations(threadId: string, already: MoveRecord["paused"], paused: (each: MoveRecord["paused"][number]) => Promise<void>): Promise<void> {
    for (const { projectId, row } of await this.bbAutomations()) {
      if (row.execution.targetThreadId !== threadId || row.enabled === false || already.some((each) => each.automationId === row.id)) continue;
      await this.rpc("automations", "automations_pause", { projectId, automationId: row.id });
      await paused({ projectId, automationId: row.id });
    }
  }

  /** Everything that names `from` by thread id names `to` after. Each part is best effort; what failed is a warning. */
  async repoint(from: string, to: string, warnings: string[]): Promise<Repointed> {
    const out: Repointed = { automations: 0, checkins: 0, tasks: 0, feed: 0, signals: 0, workers: 0, workbench: 0, notes: 0, pushLevel: false };
    const step = async (what: string, fn: () => unknown) => { try { await fn(); } catch (error) { warnings.push(`${what}: ${errorMessage(error)}`); } };
    await step("BB automations", async () => {
      const [fromEnv, toEnv] = await Promise.all([this.thread(from).then((t) => t?.environmentId ?? null).catch(() => null), this.thread(to).then((t) => t?.environmentId ?? null).catch(() => null)]);
      for (const { projectId, row } of await this.bbAutomations()) {
        if (row.execution.targetThreadId !== from) continue;
        const environment = row.execution.environment as { type?: string; environmentId?: string } | undefined;
        const execution = { ...row.execution, targetThreadId: to, ...(environment?.type === "reuse" && environment.environmentId === fromEnv && toEnv ? { environment: { type: "reuse", environmentId: toEnv } } : {}) };
        await this.rpc("automations", "automations_update", { projectId, automationId: row.id, execution });
        out.automations++;
      }
    });
    await step("Check-ins", () => { out.checkins = this.run("UPDATE bot_automations SET target_thread_id = ? WHERE target_thread_id = ?", to, from); });
    await step("Tasks", () => { out.tasks = new TaskStore(this.deps.db, () => this.deps.changed()).repointThread(from, to); });
    await step("Feed", () => {
      this.deps.db.transaction(() => {
        out.feed += this.run("UPDATE OR IGNORE feed_items SET publisher_id = ? WHERE publisher_type = 'thread' AND publisher_id = ?", to, from);
        out.feed += this.run("UPDATE feed_items SET thread_id = ? WHERE thread_id = ?", to, from);
        out.feed += this.run("UPDATE OR IGNORE feed_publishers SET publisher_id = ? WHERE publisher_type = 'thread' AND publisher_id = ?", to, from);
        this.run("DELETE FROM feed_publishers WHERE publisher_type = 'thread' AND publisher_id = ?", from);
        out.feed += this.run("UPDATE OR IGNORE feed_route_threads SET thread_id = ? WHERE thread_id = ?", to, from);
        this.run("DELETE FROM feed_route_threads WHERE thread_id = ?", from);
        out.feed += this.run("UPDATE OR IGNORE feed_route_threads SET publisher_id = ? WHERE publisher_type = 'thread' AND publisher_id = ?", to, from);
        this.run("DELETE FROM feed_route_threads WHERE publisher_type = 'thread' AND publisher_id = ?", from);
        out.feed += this.run("UPDATE feed_pending SET publisher_id = ? WHERE publisher_type = 'thread' AND publisher_id = ?", to, from);
      })();
      const left = this.count("SELECT COUNT(*) AS n FROM feed_items WHERE publisher_type = 'thread' AND publisher_id = ?", from);
      if (left) warnings.push(`Feed: ${left} item${left === 1 ? "" : "s"} published by the old thread kept its name (the new thread has an item with the same key).`);
    });
    await step("Signals", async () => { out.signals = await this.deps.signals()?.repointOwner(from, to) ?? 0; });
    await step("Workers", () => { out.workers = this.run("UPDATE bot_threads SET owner_conversation_id = ? WHERE owner_conversation_id = ?", to, from); });
    await step("Workbench", () => {
      out.workbench += this.run("UPDATE OR IGNORE thread_workbench_tabs SET thread_id = ? WHERE thread_id = ?", to, from);
      out.workbench += this.run("UPDATE OR IGNORE thread_workbench_state SET thread_id = ? WHERE thread_id = ?", to, from);
    });
    await step("Page notes", () => {
      out.notes += this.run("UPDATE OR IGNORE page_notes SET thread_id = ? WHERE thread_id = ? AND state = 'open'", to, from);
      out.notes += this.run("UPDATE OR IGNORE chats SET thread_id = ? WHERE thread_id = ?", to, from);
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

  private count(sql: string, ...args: unknown[]): number {
    try { return (this.deps.db.prepare(sql).get(...args) as { n: number }).n; } catch { return 0; }
  }

  private rpc(pluginId: string, method: string, input: unknown): Promise<unknown> {
    return this.deps.sdk.plugins.callRpc({ pluginId, method, input: input as never, outputSchema: z.unknown() });
  }

  /**
   * Undoes the newest move of the Bot's Main (or of `threadId`, old or new id),
   * finished or stopped part way: the old thread is unarchived and is Main
   * again, what was re-pointed goes back, the new thread is archived (kept).
   */
  async rollback(input: { botId?: string; threadId?: string }): Promise<MoveRecord> {
    const bot = this.needBot(input.botId);
    return this.locked(bot, async () => {
      const candidates = (await this.records(bot.id)).filter((each) => each.phase !== "rolled-back" && (input.threadId ? each.oldThreadId === input.threadId || each.newThreadId === input.threadId : each.kind === "main"));
      let record = candidates.sort((a, b) => a.updatedAt - b.updatedAt).at(-1);
      if (!record) throw new Error(`No move of ${input.threadId ?? `${bot.name}'s Main`} to roll back.`);
      const newThreadId = record.newThreadId;
      const current = this.deps.bot(bot.id)?.threadId ?? null;
      if (record.kind === "main" && current !== newThreadId && current !== record.oldThreadId) throw new Error(`${bot.name}'s Main moved again since (it is ${current ?? "none"}). Roll that move back first.`);
      const old = await this.thread(record.oldThreadId);
      if (!old || old.deletedAt != null) throw new Error(`The old thread ${record.oldThreadId} was deleted; there is nothing to go back to.`);
      const made = newThreadId ? await this.thread(newThreadId) : null;
      if (made && BUSY.has(made.status ?? "")) throw new Error(`The new thread ${newThreadId} is working. Wait for it to finish, then roll back.`);
      const warnings: string[] = [];
      if (newThreadId) threadHolds.hold(newThreadId);
      // Where senders held on the new thread go: the old thread only once it is the target again (Main moved back, or re-pointed).
      let back = record.kind === "main" && current === record.oldThreadId;
      try {
        if (old.archivedAt != null) await this.deps.sdk.threads.unarchive({ threadId: record.oldThreadId });
        if (record.kind === "main" && newThreadId && current === newThreadId) { await this.deps.pointMain(bot.id, record.oldThreadId, newThreadId); back = true; }
        if (newThreadId) {
          this.deps.db.prepare("DELETE FROM project_thread_handoffs WHERE old_thread_id = ? AND new_thread_id = ?").run(record.oldThreadId, newThreadId);
          if (!before(record.phase, "pointed")) await this.repoint(newThreadId, record.oldThreadId, warnings);
          back = true;
        }
        for (const each of record.paused) await this.rpc("automations", "automations_resume", each).catch((error) => warnings.push(`Couldn't turn automation ${each.automationId} back on: ${errorMessage(error)}`));
        if (newThreadId && made && made.deletedAt == null && made.archivedAt == null) {
          await archiveQuietly(newThreadId, () => this.deps.sdk.threads.archive({ threadId: newThreadId })).catch((error) => warnings.push(`Couldn't archive ${newThreadId}: ${errorMessage(error)}`));
        }
      } finally {
        if (newThreadId) threadHolds.release(newThreadId, back ? record.oldThreadId : null);
        threadHolds.release(record.oldThreadId);
      }
      record = await this.save({ ...record, phase: "rolled-back", paused: [], warnings: [...record.warnings, ...warnings] });
      this.deps.changed();
      return record;
    });
  }
}

/** The CLI's report of a move. */
export function formatMove(result: MoveResult): string {
  return withStudioCli(result.results.map((each) => {
    const r = each.record;
    const what = each.kind === "main" ? "Main" : "Conversation";
    if (each.status === "already-there") return `${what} ${each.oldThreadId}: already on that machine; nothing to do.`;
    const lines = [`${what} ${each.oldThreadId} → ${each.newThreadId} (${each.status === "already-moved" ? "moved before" : "moved"}${r?.hostName ? `, on ${r.hostName}` : ""}). The old thread is archived; roll back with: bb studio main-migrate rollback ${each.oldThreadId}`];
    const p = r?.repointed;
    if (p) lines.push(`  re-pointed: ${p.automations} BB automations, ${p.checkins} check-in rows, ${p.tasks} tasks, ${p.feed} feed rows, ${p.signals} Signals owners/wakes, ${p.workers} workers, ${p.workbench} Workbench rows, ${p.notes} page notes/chats${p.pushLevel ? ", push level" : ""}`);
    for (const warning of r?.warnings ?? []) lines.push(`  warning: ${warning}`);
    return lines.join("\n");
  }).join("\n"));
}

export const MAIN_MIGRATE_USAGE = `bb studio main-migrate <machine|server> [--bot <id|name>] [--environment <env id>] [--conversation <thread id>]… [--json]
bb studio main-migrate rollback [<thread id>] [--bot <id|name>]
bb studio main-migrate status [--bot <id|name>] [--json]`;

export const MAIN_MOVE_USER_ONLY = "Only the user can move a Bot's Main.";

/** The RPC handlers: every one refuses another plugin (rejectPluginCaller). */
export function mainMoveRpc(moves: Pick<MainMoves, "migrate" | "rollback" | "records">) {
  return {
    bot_main_migrate: (input: MainMoveInput, context?: unknown) => { rejectPluginCaller(context, MAIN_MOVE_USER_ONLY); return moves.migrate(input); },
    bot_main_migrate_rollback: (input: { botId?: string; threadId?: string }, context?: unknown) => { rejectPluginCaller(context, MAIN_MOVE_USER_ONLY); return moves.rollback(input); },
    bot_main_moves: (input: { botId?: string }, context?: unknown) => { rejectPluginCaller(context, MAIN_MOVE_USER_ONLY); return moves.records(input.botId); },
  };
}

export const AGENT_REFUSAL = "Only the user can move or roll back a Main: run this in a terminal, not from an agent's thread.";

/** `bb studio main-migrate …`. `callerThreadId`: the thread the command runs in; an agent's thread is refused. */
export async function mainMigrateCli(argv: readonly string[], moves: Pick<MainMoves, "migrate" | "rollback" | "records">, callerThreadId: string | null = null): Promise<{ exitCode: number; stdout?: string; stderr?: string }> {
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
  if (callerThreadId && positional[0] !== "status") return { exitCode: 1, stderr: `${AGENT_REFUSAL}\n` };
  const out = (value: unknown, text: string) => ({ exitCode: 0, stdout: `${json ? JSON.stringify(value, null, 2) : text}\n` });
  try {
    if (positional[0] === "status") {
      const records = await moves.records(bot);
      return out(records, records.map((r) => `${r.phase}\t${r.kind}\t${r.oldThreadId} → ${r.newThreadId ?? "-"}\t${r.hostName ?? r.hostId ?? "server"}\t${new Date(r.updatedAt).toISOString()}`).join("\n") || "No moves yet.");
    }
    if (positional[0] === "rollback") {
      const record = await moves.rollback({ ...(bot ? { botId: bot } : {}), ...(positional[1] ? { threadId: positional[1] } : {}) });
      return out(record, `Rolled back: ${record.oldThreadId} is back${record.kind === "main" ? " as Main" : ""}${record.newThreadId ? `; ${record.newThreadId} is archived` : ""}.${record.warnings.length ? `\n${record.warnings.map((w) => `warning: ${w}`).join("\n")}` : ""}`);
    }
    if (positional.length !== 1 && !environmentId) return { exitCode: 2, stderr: `${MAIN_MIGRATE_USAGE}\n` };
    const result = await moves.migrate({ ...(bot ? { botId: bot } : {}), machine: positional[0] ?? null, ...(environmentId ? { environmentId } : {}), ...(conversations.length ? { includeConversations: conversations } : {}) });
    const warned = result.results.some((each) => each.record?.warnings.length);
    return { ...out(result, formatMove(result)), exitCode: warned ? 3 : 0 };
  } catch (error) {
    return { exitCode: 1, stderr: `${errorMessage(error)}\n` };
  }
}
