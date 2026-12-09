// RPC contract and realtime channel for persistent emoji reactions on thread messages.
import type { defineRpcContract as sdkDefineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

// The frontend imports this contract, and a plugin frontend bundle can't
// resolve the root SDK. The SDK helper only returns its argument.
const defineRpcContract: typeof sdkDefineRpcContract = (contract) => contract;

/** Studio publishes `{ threadId, messageId }` here whenever a message reaction changes. */
export const MESSAGE_REACTIONS_CHANNEL = "message-reactions";

const id = z.string().trim().min(1).max(200);
const emoji = z.string().trim().min(1).max(32);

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
});
