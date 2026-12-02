// The agent tools a thread publishes with: feed_publish, feed_update and
// feed_resolve. The studio skill's "Publishing to the feed" section is the
// guide; the tool descriptions stay short.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { FEED_PUBLISHER_CAP, feedAction, feedActionSpec, feedPublishSpec, type FeedItem } from "./contract";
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
    description: `Put a prepared item in the user's feed (Home), or update yours with the same key. Only items the user can act on in one tap: a typed payload with the work done (a draft, an answer, a change) and a first action you will perform when they tap it. Leave out actions for the kind's defaults (email: Send reply or Draft reply, Archive, Forward…), or list them: a default's id ("archive", "snooze", "wont_do") or { id, label, type, outcome?, key?, confirm?, irreversible? }; an action that sends, forwards, merges or is irreversible needs a confirm, unless it sends the draft the card shows. When the user taps an agent action you get "${FEED_ACTION_MARKER}" in this thread (a runner or scheduled automation: in its current run); do it and call feed_resolve. Won't do always comes back as "[bb feed closed]" with how "wont_do". Kinds, actions, outcomes and rules: studio skill, "Publishing to the feed". At most ${FEED_PUBLISHER_CAP} open items per thread. Don't repeat feed items in chat.`,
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
        const dropped = result.warnings.length ? `\nDropped: ${result.warnings.join(" ")}` : "";
        return `${result.status === "created" ? "Published" : result.status === "reopened" ? "Published again" : "Updated"}: ${line(result.item)}${dropped}`;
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
      actions: z.array(z.union([z.string(), feedActionSpec])).min(1).max(8).optional().describe("The whole new action list (ids of the kind's defaults, or actions)"),
      finish: z.string().nullable().optional().describe("The action E and the swipe run; null for none"),
      primary: feedAction.optional().describe("The older shape; prefer actions"),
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
    description: "Finish one of your feed items after you did what the user chose (or it no longer matters): ok true removes it (closed as the action's outcome); ok false keeps it open with your note so the user can try again. keepOpen with ok true: the action is done but the item stays (Draft reply: update the item with the draft first).",
    parameters: z.object({ ...ref, ok: z.boolean(), note: z.string().max(1000).optional().describe("What happened; required when ok is false"), keepOpen: z.boolean().optional().describe("Done, but keep the item open") }),
    execute: async ({ id, key, ok, note, keepOpen }, ctx) => {
      if (!id && !key) return "Give id or key.";
      if (!ok && !note?.trim()) return "Say what went wrong in note.";
      try {
        const item = await feed().resolveFromThread(ctx.threadId, { id, key }, ok, note?.trim() || null, keepOpen ?? false);
        return !ok ? `Marked ${item.id} failed; it stays in the feed with your note.` : keepOpen ? `Done; ${item.id} stays in the feed.` : `Resolved ${item.id}.`;
      } catch (error) { return failure(error); }
    },
  });
}
