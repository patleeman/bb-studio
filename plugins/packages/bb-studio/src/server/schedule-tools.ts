import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { Automations } from "../automations";
import { alertBot } from "../bot/alert";
import type { Bots } from "../bot/bot";
import { errorText } from "../hub";
import { callText, clipLine, nextLine, pageItems, staleCursor } from "../paging";
import { parseDuration, type Schedule } from "../schedule";

const hhmm = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const toolSchedule = z.object({
  times: z.array(hhmm).max(24).optional().describe('HH:MM times, e.g. ["08:00"]'),
  every: z.string().regex(/^\d+\s*(m|min|minutes?|h|hours?)$/).optional().describe("Interval, e.g. 15m or 2h"),
  from: hhmm.optional(),
  to: hhmm.optional(),
  days: z.array(z.number().int().min(0).max(6)).optional().describe("0=Sun..6=Sat"),
  quiet: z.object({ from: hhmm, to: hhmm }).optional(),
  until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  cron: z.string().max(100).optional(),
  timezone: z.string().max(100).optional(),
  at: z.string().max(60).optional().describe("ISO date-time"),
  in: z.string().max(20).optional().describe("Delay, e.g. 30m, 2h"),
});

function toSchedule(input: z.infer<typeof toolSchedule>): Schedule {
  if (input.at || input.in) {
    const at = input.at ? Date.parse(input.at) : Date.now() + parseDuration(input.in!);
    if (!Number.isFinite(at)) throw new Error(`"${input.at}" isn't a date-time.`);
    return { type: "once", at };
  }
  const common = { ...(input.timezone ? { timezone: input.timezone } : {}), ...(input.quiet ? { quiet: input.quiet } : {}), ...(input.until ? { until: input.until } : {}) };
  const days = (input.days ?? [0, 1, 2, 3, 4, 5, 6]) as (0 | 1 | 2 | 3 | 4 | 5 | 6)[];
  if (input.cron) return { type: "cron", cron: input.cron, ...common };
  if (input.every) {
    const [, n, unit] = /^(\d+)\s*(\w+)$/.exec(input.every)!;
    return { type: "interval", every: Number(n), unit: unit!.startsWith("h") ? "hours" : "minutes", days, ...(input.from ? { from: input.from } : {}), ...(input.to ? { to: input.to } : {}), ...common };
  }
  if (!input.times?.length) throw new Error("Give times, every, cron, at or in.");
  return { type: "times", days, times: input.times, ...common };
}

const automationFields = {
  instruction: z.string().trim().max(2000).optional(),
  schedule: toolSchedule.optional(),
  model: z.string().max(200).optional(),
  reasoning: z.string().max(40).optional(),
  script: z.string().max(262_144).optional().describe("Watcher script (stdout wakes you)"),
  interpreter: z.enum(["bash", "sh", "node", "python3"]).optional(),
  target: z.string().max(200).optional().describe('"main" or a conversation thread id/title (check-ins/reminders)'),
  studioProjectId: z.string().max(120).nullable().optional().describe("Optional Studio Project id (sproj_…) that owns this scheduled item"),
};

type AutomationToolInput = {
  name?: string;
  instruction?: string;
  schedule?: z.infer<typeof toolSchedule>;
  model?: string;
  reasoning?: string;
  script?: string;
  interpreter?: "bash" | "sh" | "node" | "python3";
  target?: string;
  studioProjectId?: string | null;
};

const automationChanges = (input: AutomationToolInput) => ({
  ...(input.name ? { name: input.name } : {}),
  ...(input.instruction !== undefined ? { instruction: input.instruction } : {}),
  ...(input.schedule ? { schedule: toSchedule(input.schedule) } : {}),
  ...(input.model || input.reasoning ? { model: { model: input.model ?? null, reasoning: input.reasoning ?? null } } : {}),
  ...(input.script ? { script: { body: input.script, interpreter: input.interpreter ?? "bash" } } : {}),
  ...(input.target !== undefined ? { target: input.target } : {}),
  ...(input.studioProjectId !== undefined ? { studioProjectId: input.studioProjectId } : {}),
});

/** Schedule changes made in a conversation other than Main are noted in Main, quietly. */
const SCHEDULE_CHANGES = new Set(["automation_create", "automation_update", "automation_pause", "automation_resume", "automation_delete"]);

export interface ScheduleToolsDeps {
  bb: BbPluginApi;
  bots: Bots;
  automations: Automations;
  getThreadRecord: (threadId: string) => { kind?: string; title?: string | null } | null;
  ownBot: (threadId: string | undefined) => string;
}

/** Registers the Bot's automation and history-search tools. */
export function registerScheduleTools({ bb, bots, automations, getThreadRecord, ownBot }: ScheduleToolsDeps): void {
  const targetSuffix = (each: Awaited<ReturnType<typeof automations.list>>[number], includeId = false) => {
    if (each.kind === "watcher") return ` → wakes ${each.targetName}`;
    if ((each.kind === "checkin" || each.kind === "reminder") && each.target !== "main") {
      const label = each.targetName && each.targetName !== each.target
        ? (includeId ? `${each.targetName} (${each.target})` : each.targetName)
        : each.target;
      return ` → ${label}`;
    }
    return "";
  };

  const describeAutomation = (each: Awaited<ReturnType<typeof automations.list>>[number]) =>
    `- ${each.name} (${each.kind}, ${each.id}, ${each.state}): ${each.scheduleText}${each.nextRunAt ? `, next ${new Date(each.nextRunAt).toLocaleString()}` : ""}${targetSuffix(each, true)}${each.studioProjectId ? ` [project: ${each.studioProjectId}]` : ""}. ${each.kind === "watcher" ? `Script (${each.script?.interpreter})` : each.instruction}${each.model?.model ? ` [${each.model.model}${each.model.reasoning ? `/${each.model.reasoning}` : ""}]` : ""}${each.lastOutcome ? `\n  Last: ${each.lastOutcome}` : ""}`;

  const noteScheduleChange = async (name: string, threadId: string | undefined, botId: string, result: string) => {
    const main = bots.stored(botId)?.threadId;
    const rec = threadId ? getThreadRecord(threadId) : null;
    if (!main || !threadId || threadId === main || rec?.kind !== "conversation") return;
    const title = (rec.title ?? (await bb.sdk.threads.get({ threadId }).then((thread) => (thread as { title?: string | null }).title ?? null, () => null)) ?? "another conversation").replace(/[[\]]/g, "");
    const first = result.split("\n").find((line) => line.trim() && !/^Made/.test(line)) ?? result;
    await alertBot(bb.sdk, {
      botThreadId: main,
      line: `🗓 ${name.replace(/_/g, " ")} from [${title}](/threads/${threadId}): ${first.replace(/^- /, "").slice(0, 300)}`,
      note: "A schedule change you made in another conversation, noted here so Main has every schedule change. Don't reply or act on it; reply exactly [PASS].",
    }).catch((error) => bb.log.warn(`Noting a schedule change in Main failed: ${errorText(error)}`));
  };

  const scheduleTool = (name: string, description: string, parameters: z.ZodObject, execute: (input: never, botId: string, threadId?: string) => Promise<string>) =>
    bb.agents.registerTool({
      name,
      description,
      parameters,
      execute: async (input, ctx) => {
        const botId = ownBot(ctx.threadId);
        const result = await execute(input as never, botId, ctx.threadId);
        if (SCHEDULE_CHANGES.has(name) && !result.startsWith("{")) void noteScheduleChange(name, ctx.threadId, botId, result);
        return result;
      },
    });

  scheduleTool(
    "automation_list",
    "List what you have scheduled: check-ins, reminders and watchers, one short line each with schedule, state and next run; give id for one item in full (instruction or script, last outcome). The user sees them on the Scheduled page; call them scheduled items, never automations.",
    z.object({ id: z.string().min(1).max(200).optional().describe("One item in full"), after: z.string().min(1).max(512).optional().describe("The cursor the last part's Next names") }),
    async ({ id, after }: { id?: string; after?: string }, botId) => {
      const items = await automations.list(botId);
      if (id) {
        const one = items.find((each) => each.id === id || each.name === id);
        return one ? describeAutomation(one) : `No scheduled item ${id}. List them with ${callText("automation_list", {})}.`;
      }
      if (!items.length) return "Nothing scheduled yet.";
      // One short line each (src/paging.ts); the full item with id.
      const rows = items.map((each) => ({ id: each.id, line: `- ${each.name} (${each.kind}, ${each.id}, ${each.state}): ${each.scheduleText}${each.nextRunAt ? `, next ${new Date(each.nextRunAt).toLocaleString()}` : ""}${each.kind !== "watcher" ? targetSuffix(each) : ""}${each.lastOutcome ? ` · last: ${clipLine(each.lastOutcome, 100)}` : ""}` }));
      const part = pageItems(rows, (each) => each.id, (each) => each.line.length, { after });
      if (part.missing) return staleCursor(`Scheduled item ${after}`, callText("automation_list", {}));
      const next = nextLine(part, (last) => callText("automation_list", { after: last }), "scheduled items");
      return [`${items.length} scheduled item${items.length === 1 ? "" : "s"}. Full details: ${callText("automation_list", { id: "<id>" })}.`, ...(next ? [next] : []), ...part.items.map((each) => each.line)].join("\n");
    },
  );

  scheduleTool(
    "automation_create",
    "Create a scheduled item (checkin, reminder, or watcher). Watchers run a script and wake only on stdout (trailing JSON line supports each/key/severity/clear). Call them scheduled items to the user.",
    z.object({ kind: z.enum(["checkin", "reminder", "watcher"]), name: z.string().trim().min(1).max(60), ...automationFields, schedule: toolSchedule }),
    async (input: AutomationToolInput & { kind: "checkin" | "reminder" | "watcher"; name: string }, botId, threadId) => {
      const schedule = toSchedule(input.schedule!);
      return `Made:\n${describeAutomation(await automations.create({ kind: input.kind, name: input.name, schedule, ...automationChanges(input) } as never, botId, threadId))}`;
    },
  );

  scheduleTool(
    "automation_update",
    "Update a scheduled item's name, instruction, schedule, target, model, studioProjectId or watcher script.",
    z.object({ id: z.string().min(1).describe("Automation id or name"), name: z.string().trim().min(1).max(60).optional(), ...automationFields }),
    async (input: AutomationToolInput & { id: string }, botId) => describeAutomation(await automations.update({ id: input.id, ...automationChanges(input) } as never, botId)),
  );

  scheduleTool("automation_pause", "Pause an automation.", z.object({ id: z.string().min(1) }), async ({ id }: { id: string }, botId) => describeAutomation(await automations.setState(id, "paused", botId)));
  scheduleTool("automation_resume", "Resume a paused automation.", z.object({ id: z.string().min(1) }), async ({ id }: { id: string }, botId) => describeAutomation(await automations.setState(id, "active", botId)));
  scheduleTool("automation_run_now", "Run an automation now, outside its schedule.", z.object({ id: z.string().min(1) }), async ({ id }: { id: string }, botId) => describeAutomation(await automations.runNow(id, botId)));
  scheduleTool("automation_delete", "Delete an automation. Only when the user asks or it's no longer needed.", z.object({ id: z.string().min(1) }), async ({ id }: { id: string }, botId) => { await automations.delete(id, botId); return "Deleted."; });

  bb.agents.registerTool({
    name: "bot_history_search",
    description: "Search your own past threads (your earlier threads and the threads you started) for words.",
    parameters: z.object({ query: z.string().trim().min(1).max(200) }),
    execute: async ({ query }, ctx) => {
      const hits = await bots.historySearch(query, 10, ownBot(ctx.threadId));
      return hits.length ? hits.map((hit) => `- [${hit.title}](/threads/${hit.threadId}): ${clipLine(hit.text.replace(/\s+/g, " "), 240)}`).join("\n") : "No matches in your threads.";
    },
  });
}
