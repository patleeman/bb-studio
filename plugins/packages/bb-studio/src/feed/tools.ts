// The agent tools a thread publishes with: feed_publish, feed_update and
// feed_resolve. The studio skill's "Publishing to the feed" section is the
// guide; the tool descriptions stay short.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { FEED_BRIEF_LIMITS, FEED_HTML_MAX_BYTES, FEED_FILTERS_MAX, FEED_HANDLED_MAX, FEED_PUBLISHER_CAP, feedAction, feedActionSpec, feedAnchor, feedFilterSpec, feedHandledSpec, feedPublishSpec, feedTag, type FeedItem } from "./contract";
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
    description: `Put information in the user's feed (Home), or update yours with the same key: a brief, news, an email with a draft, an outage, a reminder. The feed is for information only: approvals, decisions and questions stay in your conversation (ask there, and call bot_needs_you if the user isn't watching); kind "decision" is refused. Give a typed payload with the work done and, when there is one, a first action you will perform when they tap it. Leave out actions for the kind's defaults (email: Archive, Draft reply, Forward…; Send reply first once it has a draft), or list them: a default's id ("archive", "snooze", "wont_do") or { id, label, type, outcome?, key?, confirm?, irreversible? }; an action that sends, forwards, merges or is irreversible needs a confirm, unless it sends the draft the card shows. When the user taps an agent action you get "${FEED_ACTION_MARKER}" in this thread (a runner or scheduled automation: in its current run); do it and call feed_resolve. Won't do always comes back as "[bb feed closed]" with how "wont_do". A daily brief or news is kind "brief": payload { lead?, sections: [{ label, accent?: blue|green|amber|violet|red|gray, items: [{ title, summary (inline Markdown: bold, italic, code, https links), source?, links?: [{ label, url (https) }] }] }] }, at most ${FEED_BRIEF_LIMITS.sections} sections, ${FEED_BRIEF_LIMITS.items} items each, ${FEED_BRIEF_LIMITS.links} links per item, ${FEED_BRIEF_LIMITS.bytes / 1024} KB in all; for example { "lead": "An open model tops the coding board.", "sections": [{ "label": "AI labs", "accent": "violet", "items": [{ "title": "Northwind ships a 70B model", "summary": "Beats the leader on **3 of 4** suites.", "source": "Northwind blog", "links": [{ "label": "Post", "url": "https://example.com/post" }] }] }] }. Its defaults are OK (the primary; it closes the brief read) and, in More, Save as page (Studio makes the page itself and closes the item; you do nothing). A kind "text" note with no actions gets OK too. A status update or report is kind "text" with payload { markdown (the plain fallback), html }: structure only, never styling (no style, no <style>, no classes of your own). Allowed: h2-h4, p, br, hr, ul, ol, li, strong, em, b, i, code, pre, blockquote, a (https), table parts, figure, figcaption, img (https; off until the user loads them, so say what they show), and span/div with Studio's classes: callout (+ info|warn|success|danger), badge (+ blue|green|amber|violet|red|gray), stats > stat > label + value, kv, cols, muted; Studio removes anything else and says so; at most ${FEED_HTML_MAX_BYTES / 1024} KB once cleaned; keep summary one short line. Kinds, actions, outcomes and rules: studio skill, "Publishing to the feed". Rules: timed items (due tasks, reminders) go to Now & next and untimed ones (email, one daily brief a day, one item per outage) to the Inbox; meetings come from the calendar source, not you; what you did goes only to feed_handled; never progress or repeats; feed items never push. At most ${FEED_PUBLISHER_CAP} open items per thread. Don't repeat feed items in chat.`,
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
      anchor: feedAnchor.optional(),
      tags: z.array(feedTag).max(8).optional(),
      filters: z.array(z.string()).max(FEED_FILTERS_MAX).optional(),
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

  bb.agents.registerTool({
    name: "feed_filters",
    description: `Declare your filters: chips on the user's Home that show your items that match (at most ${FEED_FILTERS_MAX}). Each is { id, name, icon?, match: { kind?, tag?, keyPrefix? } }; an empty match takes all your items, and an item you publish with filters: [id] is in that one too. Filters with the same name from any publisher are one chip. This replaces what you declared before; [] takes them away. A runner or automation declares once for all its runs.`,
    parameters: z.object({ filters: z.array(feedFilterSpec).max(FEED_FILTERS_MAX) }),
    execute: async ({ filters }, ctx) => {
      try {
        const declared = await feed().filtersFromThread(ctx.threadId, filters);
        return declared.length ? `Declared: ${declared.map((filter) => `${filter.id} (${filter.name})`).join(", ")}.` : "Your filters are gone.";
      } catch (error) { return failure(error); }
    },
  });

  bb.agents.registerTool({
    name: "feed_handled",
    description: `Tell the user what you did for them, without asking: rows under "Handled for you" at the bottom of Home, for today only (never counted or pushed). Each entry is { id, text, who?, at?, undo? | link? }; sending an id again updates it. With undo: true the user may undo it, and you get "[bb feed undo]" with the id: undo the work then. Use it instead of a feed item for things that are done.`,
    parameters: z.object({ entries: z.array(feedHandledSpec).min(1).max(FEED_HANDLED_MAX) }),
    execute: async ({ entries }, ctx) => {
      try {
        const rows = await feed().handledFromThread(ctx.threadId, entries);
        return `Handled: ${rows.length === 1 ? "1 entry" : `${rows.length} entries`} on Home.`;
      } catch (error) { return failure(error); }
    },
  });
}
