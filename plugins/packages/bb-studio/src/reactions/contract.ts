// RPC contract and realtime channel for persistent emoji reactions on thread messages.
import type { defineRpcContract as sdkDefineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

// The frontend imports this contract, and a plugin frontend bundle can't
// resolve the root SDK. The SDK helper only returns its argument.
const defineRpcContract: typeof sdkDefineRpcContract = (contract) => contract;

/** Studio publishes `{ threadId, messageId }` here whenever a message reaction changes. */
export const MESSAGE_REACTIONS_CHANNEL = "message-reactions";

/** HTTP route path registered via `bb.http.route` for cached Bufo pack images. */
export const BUFO_IMAGE_HTTP_ROUTE = "/emoji-packs/bufo";

/** Public Studio HTTP URL for a cached Bufo image by manifest ID. */
export function bufoImageUrl(id: string): string {
  return `/api/v1/plugins/studio/http${BUFO_IMAGE_HTTP_ROUTE}?id=${encodeURIComponent(id)}`;
}

const BUFO_SHORTCODE_RE = /^:([^:\s]{1,126}):$/;

/** Extract the Bufo ID from a `:id:` shortcode, or null if not a shortcode. */
export function parseBufoShortcode(raw: string): string | null {
  const match = BUFO_SHORTCODE_RE.exec(raw.trim());
  return match ? match[1]! : null;
}

const id = z.string().trim().min(1).max(200);
const emoji = z.string().trim().min(1).max(128);

export const reactionPackId = z.enum(["bufo", "emoji"]);
export type ReactionPackId = z.infer<typeof reactionPackId>;

export const bufoPackEntry = z.object({
  id: z.string(),
  shortcode: z.string(),
  tags: z.array(z.string()),
  imageUrl: z.string(),
});
export type BufoPackEntry = z.infer<typeof bufoPackEntry>;

export const reactionPack = z.object({
  id: reactionPackId,
  label: z.string(),
  entries: z.array(bufoPackEntry).optional(),
});
export type ReactionPack = z.infer<typeof reactionPack>;

export const reactionPacksResponse = z.object({
  defaultPack: reactionPackId,
  packs: z.array(reactionPack),
});
export type ReactionPacksResponse = z.infer<typeof reactionPacksResponse>;

export const messageReactionBadge = z.object({
  emoji,
  count: z.number().int().min(1),
  actors: z.array(z.string().min(1).max(120)),
  userReacted: z.boolean(),
});
export type MessageReactionBadge = z.infer<typeof messageReactionBadge>;

export const messageReactionsChangedEvent = z.object({
  threadId: z.string(),
  messageId: z.string(),
});
export type MessageReactionsChangedEvent = z.infer<typeof messageReactionsChangedEvent>;

export const messageReactionsEvents = {
  [MESSAGE_REACTIONS_CHANNEL]: messageReactionsChangedEvent,
};

export const reactionsRpcContract = defineRpcContract({
  "reactions.list": {
    input: z.object({ threadId: id }),
    output: z.object({
      reactions: z.record(z.string(), z.array(messageReactionBadge)),
    }),
  },
  "reactions.toggle": {
    input: z.object({
      threadId: id,
      messageId: id,
      emoji,
    }),
    output: z.object({
      messageId: z.string(),
      added: z.boolean(),
      reactions: z.array(messageReactionBadge),
    }),
  },
  reaction_packs: {
    input: z.object({}),
    output: reactionPacksResponse,
  },
});
