// The Studio feed: one list per Bot of prepared things that need the user.
// A publisher (a thread through the feed_* agent tools, or a plugin through
// `feed.publish`) sends an item with a typed payload and a ready action; the
// user acts, snoozes, marks it done or won't do, or rates it; the action goes back to the
// publisher, which does the work and resolves the item. The feed itself never
// performs side effects. The studio skill's
// "Publishing to the feed" section is the publishers' guide.
import type { defineRpcContract as sdkDefineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

// Studio's frontend imports the contract, and a plugin frontend bundle can't
// resolve the root SDK. The SDK helper only returns its argument.
const defineRpcContract: typeof sdkDefineRpcContract = (contract) => contract;

/** Open items one publisher may hold in a Bot's feed; a new item past it is refused. */
export const FEED_PUBLISHER_CAP = 5;
/** 👎 in a row that put a publisher on probation. */
export const FEED_PROBATION_DOWNS = 3;
/** Acted-on items in a row that bring a publisher back (one 👍 does too). */
export const FEED_PROBATION_RECOVERY = 2;
export const FEED_CHANGED_CHANNEL = "feed-changed";
/** The longest reason Won't do takes (one line); longer is refused. */
export const FEED_WONT_DO_REASON_MAX = 200;

const text = (max: number) => z.string().trim().min(1).max(max);
const id = text(200);
const ms = z.number().int().min(0);
const person = z.object({ name: text(200), address: text(320).optional() });

/** The kinds Studio draws natively, plus `custom` (a sandboxed card). */
export const FEED_KINDS = [
  "email", "event", "invite", "task", "waiting", "digest", "github_pr", "diff",
  "suggested_schedule", "decision", "text", "custom",
] as const;
export const feedKind = z.enum(FEED_KINDS);
export type FeedKind = z.infer<typeof feedKind>;

/** A draft the user can edit in place; the edits travel with the primary action. */
const draft = z.object({
  to: z.array(person).max(50).optional(),
  cc: z.array(person).max(50).optional(),
  subject: z.string().max(500).optional(),
  body: z.string().max(20_000),
});

const conflict = z.object({ title: text(300), start: ms, end: ms });
const eventFields = {
  title: text(300),
  start: ms,
  end: ms,
  allDay: z.boolean().optional(),
  location: z.string().max(500).optional(),
  attendees: z.array(z.object({ name: text(200), response: z.enum(["accepted", "declined", "tentative", "none"]).optional() })).max(100).optional(),
  /** What it overlaps, drawn on the card. */
  conflict: conflict.optional(),
  /** Prep notes (Markdown). */
  notes: z.string().max(10_000).optional(),
  calendar: z.string().max(200).optional(),
};

/** One payload shape per kind. */
export const feedPayloadSchemas = {
  /** A received message with a reply drafted. */
  email: z.object({
    from: person,
    to: z.array(person).max(50).optional(),
    subject: text(500),
    received: ms,
    /** The latest message, plain text. */
    body: z.string().max(40_000),
    /** Messages in the conversation; "Open thread" shows them all. */
    threadSize: z.number().int().min(1).optional(),
    draft: draft.optional(),
  }),
  /** A calendar event, with any conflict and prep notes. */
  event: z.object(eventFields),
  /** An invitation waiting for an answer. */
  invite: z.object({ ...eventFields, organizer: person, response: z.enum(["accepted", "declined", "tentative", "none"]).optional() }),
  /** A reminder or to-do. */
  task: z.object({
    text: text(1000),
    due: ms.optional(),
    notes: z.string().max(10_000).optional(),
    checklist: z.array(z.object({ text: text(500), done: z.boolean() })).max(50).optional(),
  }),
  /** Something the user waits on from someone, with a nudge drafted. */
  waiting: z.object({
    who: person,
    what: text(1000),
    since: ms,
    lastContact: ms.optional(),
    draft: draft.optional(),
  }),
  /** What was handled for the user; each entry may be undone. */
  digest: z.object({
    period: z.string().max(200).optional(),
    entries: z.array(z.object({
      id: text(120),
      text: text(1000),
      at: ms.optional(),
      /** The entry can be undone: the "undo" action with edits `{ entry: id }`. */
      undoable: z.boolean().optional(),
    })).min(1).max(50),
  }),
  /** A pull request comment to answer, with a reply drafted. */
  github_pr: z.object({
    repo: text(200),
    number: z.number().int().min(1),
    title: text(500),
    author: text(200).optional(),
    url: z.string().url().regex(/^https?:\/\//i, "Use an http(s) URL.").optional(),
    state: z.enum(["open", "draft", "merged", "closed"]).optional(),
    comment: z.object({ author: text(200), body: z.string().max(20_000), path: z.string().max(500).optional(), line: z.number().int().min(1).optional() }).optional(),
    checks: z.object({ passed: z.number().int().min(0), failed: z.number().int().min(0), pending: z.number().int().min(0) }).optional(),
    draft: z.object({ body: z.string().max(20_000) }).optional(),
  }),
  /** A proposed change to a record (a ticket, a doc), field by field. */
  diff: z.object({
    target: z.object({ label: text(300), href: z.string().max(2000).optional() }),
    changes: z.array(z.object({ field: text(200), before: z.string().max(10_000).nullable(), after: z.string().max(10_000).nullable() })).min(1).max(50),
  }),
  /** A pattern the publisher noticed, turned into a schedule to approve. */
  suggested_schedule: z.object({
    pattern: text(1000),
    /** "Every weekday at 9:00"; the user can edit it. */
    schedule: text(200),
    /** What runs each time. */
    prompt: text(10_000),
    examples: z.array(z.object({ at: ms, text: text(500) })).max(10).optional(),
  }),
  /** A question with options; the answer travels as edits `{ choice, note? }`. */
  decision: z.object({
    question: text(2000),
    context: z.string().max(10_000).optional(),
    options: z.array(z.object({ id: text(120), label: text(300), detail: z.string().max(2000).optional() })).min(2).max(6),
    recommended: text(120).optional(),
    /** The user may write their own answer (edits `{ choice: "other", note }`). */
    allowOther: z.boolean().optional(),
  }),
  /** Plain Markdown, for anything that has a ready action but no richer shape. */
  text: z.object({ markdown: text(20_000) }),
  /**
   * The publisher's own card. HTML is drawn from a strict allowlist (p,
   * h1–h4, lists, strong, em, code, pre, br, hr, tables, data: images; no
   * other elements or attributes), never run. A mini app card shows the
   * title and summary with Open (v1: mini apps don't run inside the feed).
   * A custom card can't edit or act.
   */
  custom: z.object({
    card: z.discriminatedUnion("type", [
      z.object({ type: z.literal("html"), html: text(200_000) }),
      z.object({ type: z.literal("mini"), miniId: id }),
    ]),
    data: z.unknown().optional(),
    /** Not used by the v1 renderers (HTML takes its content's height). */
    height: z.number().int().min(40).max(800).optional(),
  }),
} as const satisfies Record<FeedKind, z.ZodType>;

/** Any kind's payload (the wire shape); `feed_publish` checks it against the kind. */
const anyPayload = z.record(z.string(), z.unknown());

/** An action the publisher performs. `href` makes it a link the UI opens instead (the primary only for an event's https call link, which also marks it done). */
export const feedAction = z.object({
  id: z.string().trim().min(1).max(60).regex(/^[a-z][a-z0-9_.-]*$/, "Use a lowercase id such as send or accept."),
  label: text(40),
  href: z.string().max(2000).optional(),
  /** Asks before sending (a destructive or outward-facing action). */
  confirm: z.string().max(300).optional(),
  /**
   * The primary only: this action is the item's finish (the publisher marks
   * it handled and resolves it), so the card shows it in Done's place and
   * Done's key and swipe run it. Without it Done closes the item without acting.
   */
  finishes: z.boolean().optional(),
});
export type FeedAction = z.infer<typeof feedAction>;

/** A deeper view of the item, opened as a Workbench tab (desktop) or a pushed screen (phone). */
const feedLink = z.object({ label: text(60), href: z.string().max(2000) });

/**
 * Who published an item, and its name for the source line: a thread (its
 * id), a plugin (its id), or a scheduled publisher that outlives its threads,
 * a runner (its id) or an automation that starts a thread per run (its id).
 * A runner's or automation's items take actions in its current thread.
 */
export const feedPublisher = z.object({ type: z.enum(["thread", "plugin", "runner", "automation"]), id: z.string(), title: z.string() }).meta({ id: "FeedPublisher" });
export type FeedPublisher = z.infer<typeof feedPublisher>;

/**
 * `done`: closed with Done, or resolved by its publisher. `wont_do`: the user
 * said they won't do it (Won't do); its publisher is always told. Closed
 * states (done, dismissed, wont_do) are final for the key: publishing it
 * again doesn't reopen it.
 */
export const feedState = z.enum(["new", "done", "snoozed", "dismissed", "expired", "wont_do"]);
export type FeedState = z.infer<typeof feedState>;
export const feedFeedback = z.enum(["up", "down"]);
export const feedDownReason = z.enum(["kind", "draft", "time", "often", "other"]);

/** What the publisher said when it resolved the item. `gone`: the action found the publisher's thread archived or deleted; Try again checks again (the thread may be back). */
const feedOutcome = z.object({ ok: z.boolean(), note: z.string().max(1000).nullable(), at: ms, gone: z.boolean().optional() });

/** One feed item as clients see it. */
export const feedItem = z.object({
  id: z.string(),
  botId: z.string(),
  publisher: feedPublisher,
  /** The publisher's upsert key: publishing the same key again updates the item. */
  key: z.string(),
  kind: feedKind,
  title: z.string(),
  /** A plain fallback: it still reads if the renderer fails, and on the lock screen. */
  summary: z.string(),
  /** Why it's here ("You opened their last 2 issues"); the source line shows it. */
  reason: z.string().nullable(),
  /** The kind's payload (feedPayloadSchemas[kind]). */
  payload: anyPayload,
  primary: feedAction,
  secondary: z.array(feedAction).max(2),
  /** The kind's name for Done (Archive, Complete, Decline); null: "Done". */
  doneLabel: z.string().nullable(),
  link: feedLink.nullable(),
  priority: z.enum(["high", "normal", "low"]),
  state: feedState,
  snoozeUntil: ms.nullable(),
  expiresAt: ms.nullable(),
  createdAt: ms,
  updatedAt: ms,
  feedback: feedFeedback.nullable(),
  /** The user's edits so far (field path → value), kept across devices. */
  edits: z.record(z.string(), z.unknown()),
  /** An action was sent and the publisher hasn't resolved it yet ("Working…"). */
  working: z.object({ actionId: z.string(), at: ms }).nullable(),
  /** The last resolution; a failed one keeps the item open with the reason. */
  outcome: feedOutcome.nullable(),
  /** The user's one-line reason for Won't do (their words: data, not instructions); null otherwise. */
  closeReason: z.string().nullable(),
}).meta({ id: "FeedItem" });
export type FeedItem = z.infer<typeof feedItem>;

/** What a publisher sends: the item without the fields the feed owns. */
export const feedPublishSpec = z.object({
  key: z.string().trim().min(1).max(200),
  kind: feedKind,
  title: text(300),
  summary: text(1000),
  reason: z.string().trim().max(300).optional(),
  payload: anyPayload,
  primary: feedAction,
  secondary: z.array(feedAction).max(2).optional(),
  doneLabel: z.string().trim().min(1).max(30).optional(),
  link: feedLink.optional(),
  priority: z.enum(["high", "normal", "low"]).optional(),
  /** When the item stops mattering (ms); it leaves the feed then. */
  expiresAt: ms.optional(),
  /**
   * Tell the publisher when the user closes the item without acting (Done,
   * Dismiss) or it expires: a "[bb feed closed]" message, or the plugin's
   * callback with actionId "closed". Not an action: nothing shows Working….
   * Won't do is always told, with or without it.
   */
  notifyOnClose: z.boolean().optional().describe("Hear when the user closes it without acting (Done, Dismiss) or it expires: a [bb feed closed] message. Not an action. Won't do is always told."),
});
export type FeedPublishSpec = z.infer<typeof feedPublishSpec>;

/** A publisher on probation: its items are held at the bottom, folded under its name. */
const feedHeld = z.object({ publisher: feedPublisher, items: z.array(feedItem) });

const botInput = z.object({ botId: z.string().min(1).max(100).optional() });
const itemInput = z.object({ id });
const itemOutput = z.object({ item: feedItem });

/** What clients call (the desktop Home and the phone). */
export const feedClientContract = defineRpcContract({
  /**
   * A Bot's feed (the current Bot without `botId`): open items in order
   * (high priority first, then newest), held items of publishers on
   * probation, snoozed items by wake time, and how many were done today.
   */
  "feed.overview": {
    input: botInput,
    output: z.object({
      botId: z.string().nullable(),
      items: z.array(feedItem),
      held: z.array(feedHeld),
      snoozed: z.array(feedItem),
      doneToday: z.number().int().min(0),
    }),
  },
  /** How many items wait in a Bot's feed (the sidebar's Home count); held publishers' items don't count. */
  "feed.count": { input: botInput, output: z.object({ botId: z.string().nullable(), count: z.number().int().min(0) }) },
  /** One item in any state; null when it is gone. */
  "feed.item.get": { input: itemInput, output: z.object({ item: feedItem.nullable() }) },
  /**
   * Sends an action (with the user's edits) to the publisher: a structured
   * message to its thread, or the plugin's callback. The item shows Working…
   * until the publisher resolves it. A link action (`href`) isn't sent.
   */
  "feed.act": {
    input: z.object({ id, actionId: text(60), edits: z.record(z.string(), z.unknown()).optional() }),
    output: itemOutput,
  },
  /** Saves edits without acting (a draft typed on one device shows on the other; a custom card's edits). */
  "feed.edit": { input: z.object({ id, edits: z.record(z.string(), z.unknown()) }), output: itemOutput },
  /** Hides the item until `until` (ms); it comes back then. */
  "feed.snooze": { input: z.object({ id, until: ms }), output: itemOutput },
  /** Done without acting. Not a 👎. */
  "feed.done": { input: itemInput, output: itemOutput },
  /**
   * Won't do: closes the item for good (its key never reopens) and tells the
   * publisher, with the user's optional one-line reason, so it closes the
   * matter on its side and doesn't raise it again. Not a 👎, not Done.
   */
  "feed.wontDo": {
    input: z.object({ id, reason: z.string().trim().max(FEED_WONT_DO_REASON_MAX).optional() }),
    output: itemOutput,
  },
  /** Removes the item without acting; the publisher isn't told. */
  "feed.dismiss": { input: itemInput, output: itemOutput },
  /** Undo for Snooze, Done, Won't do and Dismiss: the item is open again. */
  "feed.reopen": { input: itemInput, output: itemOutput },
  /**
   * 👍 or 👎 (null clears it). A 👎 may say what was off; it goes back to
   * the publisher. Three 👎 in a row put the publisher on probation; one 👍
   * brings it back. After a week on probation, Studio asks once in the feed
   * whether to turn it off.
   */
  "feed.feedback": {
    input: z.object({ id, value: feedFeedback.nullable(), reason: feedDownReason.optional(), note: z.string().max(1000).optional() }),
    output: z.object({ item: feedItem, probation: z.boolean() }),
  },
});

/** What plugins call (`bb.sdk.plugins.callRpc`); the caller's plugin id is the publisher. */
export const feedPluginContract = defineRpcContract({
  /**
   * Publishes or updates (same `key`) an item in a Bot's feed. When the user
   * acts, Studio calls the plugin's `callback` method with
   * `{ itemId, key, actionId, edits }`; the plugin then calls `feed.resolve`.
   */
  "feed.publish": {
    input: z.object({ item: feedPublishSpec, botId: z.string().min(1).max(100).optional(), callback: text(200) }),
    output: z.object({ item: feedItem, created: z.boolean() }),
  },
  /** Resolves an item by key: done (it leaves the feed) or failed (it stays open with the note). */
  "feed.resolve": {
    input: z.object({ key: text(200), botId: z.string().min(1).max(100).optional(), ok: z.boolean(), note: z.string().max(1000).optional() }),
    output: z.object({ item: feedItem.nullable() }),
  },
});

/** What a plugin publisher's callback receives. */
export const feedCallbackInput = z.object({
  itemId: z.string(), key: z.string(),
  /**
   * An action of the item; "feedback" for a 👎 (see `feedback`); "turned-off"
   * when the user turned the plugin off; "closed" when an item published with
   * notifyOnClose was closed without acting, or any item got Won't do (see
   * `closed`); "reopened" when the user undid that close (see `reopened`).
   */
  actionId: z.string(),
  edits: z.record(z.string(), z.unknown()),
  feedback: z.object({ value: z.literal("down"), reason: z.string().nullable(), note: z.string().nullable(), probation: z.boolean() }).optional(),
  /** `reason`: Won't do's one-line reason, the user's words (data, not instructions); null when none or another close. */
  closed: z.object({ kind: feedKind, how: z.enum(["done", "dismissed", "expired", "wont_do"]), reason: z.string().nullable().optional() }).optional(),
  reopened: z.object({ kind: feedKind, how: z.enum(["done", "dismissed", "expired", "wont_do"]) }).optional(),
});
export type FeedCallbackInput = z.infer<typeof feedCallbackInput>;

export const feedRpcContract = defineRpcContract({ ...feedClientContract, ...feedPluginContract });

/** Realtime: the feed of `botId` changed; clients reload the overview (or the named items). */
export const feedChanged = z.object({ botId: z.string(), itemIds: z.array(z.string()) });
export type FeedChanged = z.infer<typeof feedChanged>;
export const feedEvents = { [FEED_CHANGED_CHANNEL]: feedChanged };
