// The agent tools a thread publishes with: feed_publish, feed_update and
// feed_resolve. The studio skill's "Publishing to the feed" section is the
// guide; the tool descriptions stay short.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { FEED_PUBLISHER_CAP, feedAction, feedPublishSpec, type FeedItem } from "./contract";
import { FEED_ACTION_MARKER, FeedError, type FeedService } from "./service";
import { FeedValidationError } from "./validate";

const ref = {
  id: z.string().min(1).max(200).optional().describe("The item id feed_publish answered"),
  key: z.string().min(1).max(200).optional().describe("Or your key for it"),
};

const line = (item: FeedItem) => `${item.id} (key ${item.key}, ${item.kind}, ${item.state}${item.working ? ", working" : ""}): ${item.title}`;

const failure = (error: unknown) => {
  if (error instanceof FeedValidationError) return `Not published. ${error.problems.join(" ")}`;
  if (error instanceof FeedError) return error.message;
  throw error;
};

export function registerFeedTools(bb: Pick<BbPluginApi, "agents">, feed: () => FeedService) {
  bb.agents.registerTool({
    name: "feed_publish",
    description: `Put a prepared item in the user's feed (Home), or update yours with the same key. Only items the user can act on in one tap: a typed payload with the work done (a draft, an answer, a change) and a primary action you will perform when they tap it. You get "${FEED_ACTION_MARKER}" in this thread then (a runner or scheduled automation: in its current run); do it and call feed_resolve. Payload shape per kind, examples and rules: studio skill, "Publishing to the feed". At most ${FEED_PUBLISHER_CAP} open items per thread. Don't repeat feed items in chat.`,
    parameters: feedPublishSpec.extend({ payload: z.record(z.string(), z.unknown()).describe("The kind's payload (see the studio skill)") }),
    execute: async (input, ctx) => {
      try {
        const result = await feed().publishFromThread(ctx.threadId, input);
        if (result.status === "capped") return `Not published: you have ${result.open} open items in the feed (the limit is ${FEED_PUBLISHER_CAP}). Resolve or update one first.\n${(await feed().openOfThread(ctx.threadId)).map(line).join("\n")}`;
        if (result.status === "closed") {
          return result.item.state === "wont_do"
            ? `Not published: the user marked ${result.item.id} Won't do. Don't raise it again under any key; only a genuinely new occurrence gets a new key.`
            : `Not published: the user already closed ${result.item.id} (${result.item.state}). Use a new key for a new occurrence.`;
        }
        return `${result.status === "created" ? "Published" : result.status === "reopened" ? "Published again" : "Updated"}: ${line(result.item)}`;
      } catch (error) { return failure(error); }
    },
  });

  bb.agents.registerTool({
    name: "feed_update",
    description: "Change one of your feed items (by id or key): only the fields you give change. Use it when the facts change (a new reply, a moved meeting) instead of publishing a second item.",
    parameters: z.object({
      ...ref,
      title: z.string().max(300).optional(),
      summary: z.string().max(1000).optional(),
      reason: z.string().max(300).optional(),
      payload: z.record(z.string(), z.unknown()).optional().describe("The whole new payload"),
      primary: feedAction.optional(),
      secondary: z.array(feedAction).max(2).optional(),
      priority: z.enum(["high", "normal", "low"]).optional(),
      expiresAt: z.number().int().optional(),
    }),
    execute: async ({ id, key, ...changes }, ctx) => {
      if (!id && !key) return "Give id or key.";
      try { return `Updated: ${line(await feed().updateFromThread(ctx.threadId, { id, key }, changes))}`; } catch (error) { return failure(error); }
    },
  });

  bb.agents.registerTool({
    name: "feed_resolve",
    description: "Finish one of your feed items after you did what the user chose (or it no longer matters): ok true removes it; ok false keeps it open with your note so the user can try again.",
    parameters: z.object({ ...ref, ok: z.boolean(), note: z.string().max(1000).optional().describe("What happened; required when ok is false") }),
    execute: async ({ id, key, ok, note }, ctx) => {
      if (!id && !key) return "Give id or key.";
      if (!ok && !note?.trim()) return "Say what went wrong in note.";
      try {
        const item = await feed().resolveFromThread(ctx.threadId, { id, key }, ok, note?.trim() || null);
        return ok ? `Resolved ${item.id}.` : `Marked ${item.id} failed; it stays in the feed with your note.`;
      } catch (error) { return failure(error); }
    },
  });
}
