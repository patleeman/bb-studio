// Server wiring for persistent emoji reactions on thread messages:
// - Studio RPCs (`reactions.list`, `reactions.toggle`, `reaction_packs`)
// - Cached Bufo image proxy route (`GET /emoji-packs/bufo?id=<encoded-id>`)
// - Realtime event publishing (`message-reactions`)
// - Agent tool (`message_react`)
import { join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { z } from "zod";
import { STUDIO_PLUGIN_ID } from "../kit/contract";
import {
  DEFAULT_BOT_REACTION_ACTOR,
  MAX_REACTION_EMOJI_LENGTH,
  MessageReactionStore,
  USER_REACTION_ACTOR,
} from "./badges-store";
import { BufoPackService } from "./bufo-pack";
import {
  BUFO_IMAGE_HTTP_ROUTE,
  MESSAGE_REACTIONS_CHANNEL,
  reactionsRpcContract,
  type ReactionPackId,
} from "./contract";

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

const SINGLE_LINE_UNSAFE = /[\r\n\u2028\u2029\x00-\x1f\x7f]+/g;

function sanitizeSingleLine(value: string): string {
  return value.replace(SINGLE_LINE_UNSAFE, " ").trim();
}

/** Concise next-turn instruction block summarizing recent user reactions in a thread. */
export function recentReactionsContext(
  store: Pick<MessageReactionStore, "listRecentUserReactions">,
  threadId: string,
  limit = 8,
): string | null {
  const cleanThreadId = threadId?.trim();
  if (!cleanThreadId) return null;
  const recent = store.listRecentUserReactions(cleanThreadId, limit);
  if (recent.length === 0) return null;
  const lines = recent.map(
    (item) => `- ${sanitizeSingleLine(item.emoji)} on message ${sanitizeSingleLine(item.messageId)}`,
  );
  return `Recent user reactions in this thread:\n${lines.join("\n")}`;
}

export interface MessageReactionsWiringDeps {
  bb: BbPluginApi;
  db: Database.Database;
  /** Optional actor identifier for agent reactions in a thread (defaults to `"bot"`). */
  resolveActor?: (threadId: string) => string | null | undefined;
  /** Default pack returned by `reaction_packs` (defaults to `"bufo"`). */
  getDefaultPack?: () => ReactionPackId;
  /** Injectable Bufo pack service (tests can pass a custom instance). */
  bufoPack?: BufoPackService;
  now?: () => number;
}

export function setupMessageReactions({
  bb,
  db,
  resolveActor,
  getDefaultPack,
  bufoPack: injectedBufoPack,
  now,
}: MessageReactionsWiringDeps) {
  const store = new MessageReactionStore(db, now);
  const bufoPack =
    injectedBufoPack ??
    new BufoPackService({
      cacheDir: join(bb.server.experimental_dataDir, "plugins", STUDIO_PLUGIN_ID, "emoji-packs", "bufo"),
      now,
      log: bb.log,
    });
  const publish = (threadId: string, messageId: string) => {
    bb.realtime.publish(MESSAGE_REACTIONS_CHANNEL, { threadId, messageId });
  };

  bb.http.route("GET", BUFO_IMAGE_HTTP_ROUTE, async (context) => {
    const id = context.req.query("id") ?? "";
    const result = await bufoPack.getImage(id);
    if (!result.ok) {
      return context.text(result.reason, result.status);
    }
    return new Response(new Uint8Array(result.bytes), {
      status: 200,
      headers: {
        "content-type": result.contentType,
        "cache-control": "public, max-age=604800, immutable",
        "x-content-type-options": "nosniff",
      },
    });
  });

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
    reaction_packs: async () => {
      const entries = await bufoPack.listPackEntries();
      const defaultPack: ReactionPackId = getDefaultPack?.() === "emoji" ? "emoji" : "bufo";
      return {
        defaultPack,
        packs: [
          { id: "bufo" as const, label: "Bufos", entries },
          { id: "emoji" as const, label: "Emojis" },
        ],
      };
    },
  });

  bb.agents.registerTool({
    name: "message_react",
    description:
      "React to a message with an emoji badge (like 🐸, 👍, or a Bufo shortcode like :bufo-approve:) without sending a reply. Useful when a lightweight reaction says enough (pair with [PASS] if no text reply is needed).",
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
        .max(MAX_REACTION_EMOJI_LENGTH)
        .describe("Emoji or Bufo shortcode to react with (for example 🐸, 👍, :bufo-approve:)."),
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

  return {
    store,
    bufoPack,
    recentReactionsContext: (threadId: string) => recentReactionsContext(store, threadId),
  };
}
