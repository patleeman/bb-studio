import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { InstantChatLockedError, type RefuseAsk } from "../ask/lock";
import type { BotView } from "../contract";
import { errorMessage } from "../kit/format";
import type { Bots } from "./bot";

export const BOT_TELL_TOOLS = ["bots_list", "bot_tell"] as const;

const MAX_ROLE_CHARS = 160;

export const botTellParams = z.object({
  to: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe(
      "Target Bot ID (bot_…), Bot name (case-insensitive exact match), or thread ID (thr_… or @thread:thr_…).",
    ),
  message: z
    .string()
    .trim()
    .min(1)
    .max(20_000)
    .describe("The message to send to the target Bot or thread."),
});

type ListedBot = NonNullable<BotView["bot"]>;

export interface BotTellToolsDeps {
  bb: BbPluginApi;
  bots: Pick<Bots, "list">;
  /** Resolves the caller's own Bot ID (used to mark the caller in `bots_list`). */
  callerBotId: (threadId: string | undefined) => Promise<string | undefined> | string | undefined;
  /** Returns true when the caller thread is a read-only Ask/Instant chat. */
  isAskCaller: (threadId: string) => Promise<boolean> | boolean;
  /** Throws InstantChatLockedError when the target thread is a locked Instant chat. */
  refuseAsk: RefuseAsk;
}

function formatRole(role: string | null | undefined): string {
  const clean = (role ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > MAX_ROLE_CHARS ? `${clean.slice(0, MAX_ROLE_CHARS - 1)}…` : clean;
}

function formatBotLine(bot: ListedBot, isSelf: boolean): string {
  const parts = [
    `${bot.avatar} ${bot.name} (${bot.id})${isSelf ? " (you)" : ""}`,
    `state: ${bot.state}`,
    `kind: ${bot.kind === "external" ? "external" : "local"}`,
    bot.threadId ? `main: @thread:${bot.threadId}` : "main: none",
  ];
  const role = formatRole(bot.role);
  if (role) parts.push(`role: ${role}`);
  return `- ${parts.join(" | ")}`;
}

type TargetResolution =
  | { ok: true; threadId: string; bot: ListedBot | null }
  | { ok: false; error: string };

function resolveTarget(rawTo: string, bots: readonly ListedBot[]): TargetResolution {
  const target = rawTo.trim();
  if (!target) return { ok: false, error: "Specify a target Bot ID, Bot name, or thread ID." };

  if (target.startsWith("@thread:thr_") || target.startsWith("thr_")) {
    const threadId = target.startsWith("@thread:") ? target.slice("@thread:".length) : target;
    if (/\s/.test(threadId) || threadId.length <= 4) {
      return { ok: false, error: `Invalid thread ID "${rawTo}".` };
    }
    const bot = bots.find((each) => each.threadId === threadId) ?? null;
    return { ok: true, threadId, bot };
  }

  const byId = bots.find((each) => each.id === target);
  if (byId) {
    if (byId.archivedAt != null) {
      return { ok: false, error: `Can't message ${byId.name}: it is archived.` };
    }
    if (!byId.threadId) {
      return { ok: false, error: `Bot "${byId.name}" (${byId.id}) has no Main thread yet.` };
    }
    return { ok: true, threadId: byId.threadId, bot: byId };
  }

  const lower = target.toLowerCase();
  const byName = bots.filter((each) => each.archivedAt == null && each.name.trim().toLowerCase() === lower);
  if (byName.length > 1) {
    const ids = byName.map((each) => `${each.name} (${each.id})`).join(", ");
    return {
      ok: false,
      error: `Ambiguous Bot name "${target}" — matches ${ids}. Pass the Bot ID instead.`,
    };
  }
  if (byName.length === 1) {
    const bot = byName[0]!;
    if (!bot.threadId) {
      return { ok: false, error: `Bot "${bot.name}" (${bot.id}) has no Main thread yet.` };
    }
    return { ok: true, threadId: bot.threadId, bot };
  }
  const archivedByName = bots.filter((each) => each.archivedAt != null && each.name.trim().toLowerCase() === lower);
  if (archivedByName.length === 1) {
    return { ok: false, error: `Can't message ${archivedByName[0]!.name}: it is archived.` };
  }
  if (archivedByName.length > 1) {
    const ids = archivedByName.map((each) => `${each.name} (${each.id})`).join(", ");
    return {
      ok: false,
      error: `Ambiguous Bot name "${target}" — matches archived Bots ${ids}.`,
    };
  }

  return {
    ok: false,
    error: `No Bot found matching "${target}". Call bots_list to see available Bots.`,
  };
}

/** Registers the bot-to-bot discovery and messaging tools (`bots_list`, `bot_tell`). */
export function registerBotTellTools({
  bb,
  bots,
  callerBotId,
  isAskCaller,
  refuseAsk,
}: BotTellToolsDeps) {
  bb.agents.registerTool({
    name: "bots_list",
    description:
      "List all Bots in Studio with their ID, name, avatar, state, kind, Main thread ID, and role, marking which Bot is yours.",
    parameters: z.object({}),
    execute: async (_input, ctx) => {
      const list = bots.list();
      if (!list.length) return "No Bots are configured in Studio.";
      const selfId = await callerBotId(ctx.threadId);
      return list.map((bot) => formatBotLine(bot, bot.id === selfId)).join("\n");
    },
  });

  bb.agents.registerTool({
    name: "bot_tell",
    description:
      "Send a message to another Bot (by Bot ID or name) or thread ID. Refuses self-sends, locked Instant chats, and read-only Ask callers.",
    parameters: botTellParams,
    execute: async ({ to, message }, ctx) => {
      if (!ctx.threadId) {
        return "Refused: missing caller thread context.";
      }

      if (await isAskCaller(ctx.threadId)) {
        return "Refused: read-only Instant chats cannot send messages to other Bots.";
      }

      const resolved = resolveTarget(to, bots.list({ includeArchived: true }));
      if (!resolved.ok) return resolved.error;

      if (resolved.bot?.archivedAt != null) {
        return `Can't message ${resolved.bot.name}: it is archived.`;
      }

      if (resolved.bot && (resolved.bot.state === "paused" || resolved.bot.state === "stopped")) {
        return `Can't message ${resolved.bot.name}: it is ${resolved.bot.state}.`;
      }

      if (resolved.threadId === ctx.threadId) {
        return "Refused: cannot send a message to your own thread.";
      }

      try {
        await refuseAsk(resolved.threadId, "it cannot receive bot messages");
      } catch (error) {
        if (error instanceof InstantChatLockedError) return error.message;
        throw error;
      }

      try {
        await bb.sdk.threads.send({
          threadId: resolved.threadId,
          mode: "auto",
          senderThreadId: ctx.threadId,
          input: [{ type: "text", text: message, mentions: [] }],
        } as never);
      } catch (error) {
        const label = resolved.bot
          ? `${resolved.bot.name} (@thread:${resolved.threadId})`
          : `@thread:${resolved.threadId}`;
        return `Could not send message to ${label}: ${errorMessage(error)}`;
      }

      return resolved.bot
        ? `Sent message to ${resolved.bot.name} (@thread:${resolved.threadId}).`
        : `Sent message to @thread:${resolved.threadId}.`;
    },
  });
}
