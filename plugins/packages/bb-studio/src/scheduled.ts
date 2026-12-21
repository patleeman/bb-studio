import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { MAINTENANCE_ID, type AutomationTableRow } from "./automation-table-contract";
import type { BotAutomationView } from "./contract";

export const scheduledItem = z.object({
  key: z.string(),
  source: z.enum(["todo", "automation"]),
  id: z.string(),
  botId: z.string().nullable(),
  botName: z.string().nullable(),
  kind: z.enum(["todo", "checkin", "reminder", "watcher", "runner", "schedule", "bb"]),
  title: z.string(),
  nextAt: z.number().nullable(),
  state: z.enum(["active", "paused"]),
  scheduleText: z.string(),
  threadId: z.string().nullable(),
  link: z.string(),
});
export type ScheduledItem = z.infer<typeof scheduledItem>;

export const scheduledContract = defineRpcContract({
  "loops.scheduled": {
    input: z.object({ threadId: z.string().min(1).max(200).optional() }),
    output: z.object({ items: z.array(scheduledItem) }),
  },
});

export interface ScheduledBot {
  id: string;
  name: string;
  threadId: string | null;
  primary: boolean;
  automations: readonly BotAutomationView[];
  table?: readonly AutomationTableRow[];
}

export function scheduledItems(input: { bots: readonly ScheduledBot[]; threadId?: string | null }): ScheduledItem[] {
  const items: ScheduledItem[] = [];
  for (const bot of input.bots) {
    for (const view of bot.automations) {
      if (view.id === MAINTENANCE_ID || (view.state !== "active" && view.state !== "paused")) continue;
      items.push({
        key: `automation:${bot.id}:${view.id}`, source: "automation", id: view.id, botId: bot.id, botName: bot.name, kind: view.kind,
        title: view.name, nextAt: view.state === "active" ? view.nextRunAt : null, state: view.state, scheduleText: view.scheduleText,
        threadId: view.threadId ?? (view.target === "main" ? bot.threadId : null), link: `bb://automation/${encodeURIComponent(`${bot.id}:${view.id}`)}`,
      });
    }
    const listed = new Set(bot.automations.map((view) => view.id));
    for (const row of bot.table ?? []) {
      if (row.id === MAINTENANCE_ID || listed.has(row.id) || row.status === "off") continue;
      items.push({
        key: `automation:${bot.id}:${row.id}`, source: "automation", id: row.id, botId: bot.id, botName: bot.name, kind: row.kind,
        title: row.name, nextAt: null, state: row.status, scheduleText: row.when, threadId: row.threadId, link: `bb://automation/${encodeURIComponent(`${bot.id}:${row.id}`)}`,
      });
    }
  }
  const shown = input.threadId ? items.filter((item) => item.threadId === input.threadId) : items;
  return shown.sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity) || a.title.localeCompare(b.title));
}
