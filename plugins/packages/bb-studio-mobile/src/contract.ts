import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { botIdSchema, deviceIdSchema, liveActivityPushSchema, tokenKindSchema, activityTokenSchema } from "./live-activities.js";

export const messageSchema = z.object({ to: z.string().min(1), body: z.string().optional(), data: z.record(z.string(), z.unknown()).optional() }).passthrough();
export const batchSchema = z.union([z.array(messageSchema).max(100), messageSchema.transform((message) => [message])]);

export type LastDelivery = { at: string; apns: number; expo: number; failed?: number; errors: string[]; categories?: string[] };
export const LAST_DELIVERY_KEY = "last-delivery";
/** Thread ids whose notifications BB Studio shouldn't get. */
export const MUTED_KEY = "muted-threads";
/** APNs recipients seen on the relay, with when each was last seen. */
export const DEVICES_KEY = "devices";
/** The "Hold phone notifications while I'm at my Mac" switch (desk.ts); on unless set false. */
export const DESK_HOLD_KEY = "desk-hold";

export const deskOutput = z.object({ enabled: z.boolean(), atDesk: z.boolean().nullable(), held: z.number().int().min(0) });
const threadRef = z.string().min(1).max(200);

export const notifyInput = z.object({
  title: z.string().max(200),
  body: z.string().max(4000),
  kind: z.enum(["turn-finished", "thread-error", "pending-interaction", "needs-you"]),
  threadId: z.string().min(1).nullable(),
  projectId: z.string().min(1),
  path: z.string().max(500).optional(),
  category: z.literal('BB_LOOP').optional(),
  loopId: z.string().min(1).optional(),
  actions: z.array(z.enum(['done','snooze','got_it','drop','choose','hand_off','nudge'])).optional(),
  loopKind: z.enum(['do','decide','read','waiting']).optional(),
  options: z.array(z.string().max(120)).max(4).optional(),
  coalesceKey: z.string().max(300).optional(),
  botId: botIdSchema.optional(),
  conversationId: threadRef.optional(),
  workerId: threadRef.optional(),
  interactionId: threadRef.optional(),
  /** A needs-you push that says what the reply of the turn running now would: that reply stays quiet for a few minutes (needs-you-quiet.ts). */
  quietsReply: z.boolean().optional(),
  /** A needs-you push's ask (Studio's askRef), in the push's data: the lock screen's Handled sends it back to needsYou.handled. */
  askRef: z.string().min(1).max(100).optional(),
  /** The app's badge once this push arrives: Studio's needs-you push sends how many conversations need the user. */
  badge: z.number().int().min(0).max(9_999).optional(),
}).superRefine((input, context) => {
  if ((input.conversationId || input.workerId) && !input.botId) context.addIssue({ code: "custom", path: ["botId"], message: "A conversation or worker needs its Bot." });
  if (input.workerId && !input.conversationId) context.addIssue({ code: "custom", path: ["conversationId"], message: "A worker needs the conversation it reports to." });
  if (input.kind === "needs-you" && (!input.botId || !input.conversationId || input.threadId !== input.conversationId)) {
    context.addIssue({ code: "custom", path: ["kind"], message: "needs-you needs botId and conversationId, with threadId set to the conversation." });
  }
});

export const mobileContract = defineRpcContract({
  mute_list: {
    experimental_description: "Threads muted in BB Studio.",
    input: z.object({}).optional(),
    output: z.object({ threadIds: z.array(z.string()) }),
  },
  notify: {
    experimental_description: "Another plugin sends a notification to the phones BB Studio has delivered to.",
    input: notifyInput,
    output: z.object({ ok: z.literal(true), sent: z.number() }),
  },
  live_activity_register: {
    experimental_description: "The app registers a Live Activity push token for one Bot on one device: its push-to-start token, or the update token of the Bot's running activity.",
    input: z.strictObject({ deviceId: deviceIdSchema, botId: botIdSchema, kind: tokenKindSchema, token: activityTokenSchema }),
    output: z.object({ ok: z.literal(true) }),
  },
  live_activity_unregister: {
    experimental_description: "The app forgets a device's Live Activity tokens: one Bot's or all, one kind or both.",
    input: z.strictObject({ deviceId: deviceIdSchema, botId: botIdSchema.optional(), kind: tokenKindSchema.optional() }),
    output: z.object({ removed: z.number().int().min(0) }),
  },
  live_activity_push: {
    experimental_description: "Starts, updates or ends a Bot's Live Activity on every device that registered a token for it. Tokens Apple rejects for good are forgotten; an ended activity's update tokens too.",
    input: liveActivityPushSchema,
    output: z.object({ sent: z.number().int().min(0), removed: z.number().int().min(0) }),
  },
  push_status: {
    experimental_description: "Whether pushes can go out, to how many phones, and the last delivery. Studio shows it in its Phone notifications settings.",
    input: z.null().optional(),
    output: z.object({
      ready: z.boolean(),
      problem: z.string().nullable(),
      devices: z.number().int().min(0),
      lastDelivery: z.object({ at: z.number(), sent: z.number().int().min(0) }).nullable(),
      deskHold: deskOutput.optional(),
    }),
  },
  desk_beat: {
    experimental_description: "A client says whether the user is at the desk: \"active\" every 30 to 60 seconds while they are, \"away\" when the Mac goes idle or locks. While any client is active, phone pushes about threads wait.",
    input: z.strictObject({ clientId: z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/), state: z.enum(["active", "away"]), source: z.enum(["system", "window"]) }),
    output: deskOutput,
  },
  desk_hold_set: {
    experimental_description: "Turns \"Hold phone notifications while I'm at my Mac\" on or off. Off sends what is waiting now.",
    input: z.strictObject({ enabled: z.boolean() }),
    output: deskOutput,
  },
  push_test: {
    experimental_description: "Send a test push to every phone the relay has delivered to.",
    input: z.null().optional(),
    output: z.object({ ok: z.boolean(), sent: z.number().int().min(0), message: z.string() }),
  },
  mute_set: {
    experimental_description: "BB Studio mutes or unmutes a thread's notifications on this phone.",
    input: z.object({ threadId: z.string().regex(/^thr_[A-Za-z0-9]+$/), muted: z.boolean() }),
    output: z.object({ threadIds: z.array(z.string()) }),
  },
});
