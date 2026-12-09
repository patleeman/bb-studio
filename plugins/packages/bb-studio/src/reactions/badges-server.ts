// Server wiring for persistent emoji reactions on thread messages:
// - Studio RPCs (`reactions.list`, `reactions.toggle`)
// - Realtime event publishing (`message-reactions`)
// - Agent tool (`message_react`)
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { z } from "zod";
import { DEFAULT_BOT_REACTION_ACTOR, MessageReactionStore, USER_REACTION_ACTOR } from "./badges-store";
import { MESSAGE_REACTIONS_CHANNEL, reactionsRpcContract } from "./contract";

export const MESSAGE_REACTION_TOOLS = ["message_react"] as const;

interface TimelineRowLike {
  id?: string;
  kind?: string;
  role?: string;
  initiator?: string | null;
  senderThreadId?: string | null;
  text?: string | null;
  children?: readonly TimelineRowLike[] | null;
}

const NON_USER_HEADER = /^\[bb (?:system|studio|signals|feed\b|automation due:|message from )/i;

function isRealUserMessage(row: TimelineRowLike): boolean {
  if (row.kind !== undefined && row.kind !== "conversation") return false;
  if (row.role !== "user") return false;
  if (row.initiator != null && row.initiator !== "user") return false;
  if (typeof row.senderThreadId === "string" && row.senderThreadId.trim().length > 0) return false;
  if (typeof row.text === "string" && NON_USER_HEADER.test(row.text.trimStart())) return false;
  return typeof row.id === "string" && row.id.trim().length > 0;
}

/** Find the newest real user message ID in a timeline response (flattening nested turn rows). */
export function latestUserMessageId(rows: readonly TimelineRowLike[] | undefined | null): string | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const flat: TimelineRowLike[] = [];
  const walk = (list: readonly TimelineRowLike[]) => {
    for (const row of list) {
      if (!row || typeof row !== "object") continue;
      flat.push(row);
      if (Array.isArray(row.children) && row.children.length > 0) walk(row.children);
    }
  };
  walk(rows);
  for (let i = flat.length - 1; i >= 0; i--) {
    const row = flat[i]!;
    if (isRealUserMessage(row)) {
      return row.id!.trim();
    }
  }
  return null;
}

export interface MessageReactionsWiringDeps {
  bb: BbPluginApi;
  db: Database.Database;
  /** Optional actor identifier for agent reactions in a thread (defaults to `"bot"`). */
  resolveActor?: (threadId: string) => string | null | undefined;
  now?: () => number;
}

export function setupMessageReactions({ bb, db, resolveActor, now }: MessageReactionsWiringDeps) {
  const store = new MessageReactionStore(db, now);
  const publish = (threadId: string, messageId: string) => {
    bb.realtime.publish(MESSAGE_REACTIONS_CHANNEL, { threadId, messageId });
  };

  bb.rpc.register(reactionsRpcContract, {
    "reactions.list": async ({ threadId }) => ({
      reactions: store.listForThread(threadId),
    }),
    "reactions.toggle": async ({ threadId, messageId, emoji }) => {
      const result = store.toggle({
        threadId,
        messageId,
        actor: USER_REACTION_ACTOR,
        emoji,
      });
      publish(threadId, messageId);
      return {
        messageId,
        added: result.added,
        reactions: result.reactions,
      };
    },
  });

  bb.agents.registerTool({
    name: "message_react",
    description:
      "React to a message with an emoji badge (like 🐸 or 👍) without sending a reply. Useful when a lightweight reaction says enough (pair with [PASS] if no text reply is needed).",
    parameters: z.object({
      messageId: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .describe("ID of the message to react to. Omit to react to the latest user message in this thread."),
      emoji: z
        .string()
        .trim()
        .min(1)
        .max(32)
        .describe("Emoji to react with (for example 🐸, 👍, 🩷, ✅)."),
      remove: z
        .boolean()
        .optional()
        .describe("Set true to remove your reaction instead of adding it."),
    }),
    execute: async ({ messageId, emoji, remove }, ctx) => {
      const threadId = ctx.threadId;
      if (!threadId) return "Cannot react without an active thread.";

      let targetMessageId = messageId?.trim() || null;
      if (!targetMessageId) {
        const page = (await bb.sdk.threads
          .timeline({ threadId, segmentLimit: "2" } as never)
          .catch(() => null)) as { rows?: readonly TimelineRowLike[] } | null;
        targetMessageId = latestUserMessageId(page?.rows);
        if (!targetMessageId) {
          return "Couldn't find a user message to react to in this thread.";
        }
      }

      const actor = resolveActor?.(threadId)?.trim() || DEFAULT_BOT_REACTION_ACTOR;
      const result = store.set({
        threadId,
        messageId: targetMessageId,
        actor,
        emoji,
        remove,
      });
      if (result.changed) {
        publish(threadId, targetMessageId);
      }

      if (remove) {
        return result.changed
          ? `Removed ${emoji} reaction from message ${targetMessageId}.`
          : `No ${emoji} reaction to remove on message ${targetMessageId}.`;
      }
      return `Reacted with ${emoji} on message ${targetMessageId}.`;
    },
  });

  return { store };
}
