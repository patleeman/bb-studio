// The Studio feed: one list per Bot of prepared things that need the user.
// A publisher (a thread through the feed_* agent tools, or a plugin through
// `feed.publish`) sends an item with a typed payload and its actions: the
// kind's defaults (src/feed/actions.ts), or its own list. The user acts,
// snoozes, finishes it, says Won't do or rates it. An agent action goes back
// to the publisher, which does the work and resolves the item; a script
// action runs the publishing source's own script; a close action closes the
// item with its named outcome. The feed itself never performs side effects. The studio skill's
// "Publishing to the feed" section is the publishers' guide.
import type { defineRpcContract as sdkDefineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

// Studio's frontend imports the contract, and a plugin frontend bundle can't
// resolve the root SDK. The SDK helper only returns its argument.
const defineRpcContract: typeof sdkDefineRpcContract = (contract) => contract;

/** Open items one publisher may hold in a Bot's feed; a new item past it is refused. */
export const FEED_PUBLISHER_CAP = 5;
/**
 * The most a cap group of Studio's own publishers may raise its cap to (a Signals source's
 * `cardCap`). Mail at a few hundred a day fits under it; it stops a runaway source (a loop, a
 * flood) from filling Home with thousands of cards before its rate limit or a person notices.
 */
export const FEED_GROUP_CAP_MAX = 1000;
/** A cap group's cap: its own (a whole number, at most FEED_GROUP_CAP_MAX), else FEED_PUBLISHER_CAP. */
export const feedGroupCap = (cap?: number | null): number =>
  typeof cap === "number" && Number.isFinite(cap) ? Math.min(Math.max(1, Math.floor(cap)), FEED_GROUP_CAP_MAX) : FEED_PUBLISHER_CAP;
/** 👎 in a row that put a publisher on probation. */
export const FEED_PROBATION_DOWNS = 3;
/** Acted-on items in a row that bring a publisher back (one 👍 does too). */
export const FEED_PROBATION_RECOVERY = 2;
export const FEED_CHANGED_CHANNEL = "feed-changed";
/** Sentinel botId for querying across all Bots (Home All-scope and aggregated badge count). */
export const ALL_BOTS_ID = "*";
/** The longest reason Won't do takes (one line); longer is refused. */
export const FEED_WONT_DO_REASON_MAX = 200;
/** Filters one publisher declares (a Signals source counts as its own publisher); more are refused. */
export const FEED_FILTERS_MAX = 3;
/** Tags one item carries (what a filter's `match.tag` looks for). */
export const FEED_TAGS_MAX = 8;
/** Handled entries one call sends. */
export const FEED_HANDLED_MAX = 50;
/** The most rows one ⇧E's Undo brings back: a day's Handled rows, digest entries included. */
export const FEED_HANDLED_RESTORE_MAX = 2_000;

const text = (max: number) => z.string().trim().min(1).max(max);
const id = text(200);
const ms = z.number().int().min(0);
const person = z.object({ name: text(200), address: text(320).optional() });
/** One line: no line breaks (labels, confirms and reasons are the publisher's or user's words). */
const oneLine = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\r\n]*$/, "Use one line.");
/** An email address, loosely: something@something.tld, no spaces or angle brackets. */
const address = z.string().trim().max(320).regex(/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/, "Use a full email address.");

/** The kinds Studio draws natively, plus `custom` (a sandboxed card). */
export const FEED_KINDS = [
  "email", "event", "invite", "task", "waiting", "digest", "github_pr", "diff",
  "suggested_schedule", "decision", "text", "brief", "custom",
] as const;
export const feedKind = z.enum(FEED_KINDS);
export type FeedKind = z.infer<typeof feedKind>;

/** A brief section's accent: a named color each client draws from its theme (never a raw color). */
export const FEED_BRIEF_ACCENTS = ["blue", "green", "amber", "violet", "red", "gray"] as const;
export type FeedBriefAccent = (typeof FEED_BRIEF_ACCENTS)[number];
/** A brief's limits: sections, items per section, links per item, the lengths of its words, and its whole size (bytes of JSON). */
export const FEED_BRIEF_LIMITS = {
  sections: 8, items: 12, links: 6,
  lead: 300, label: 60, title: 200, summary: 1200, source: 60, linkLabel: 40, url: 500,
  bytes: 64 * 1024,
} as const;
/**
 * A text card's `html` body: at most this many bytes as sent. Studio cleans it
 * at publish with the feed's allowlist (src/feed/html.ts) and every client
 * draws it with the one feed stylesheet (src/feed/html-style.ts).
 */
export const FEED_HTML_MAX_BYTES = 64 * 1024;
/** A callout's tone: info, warn, success or danger. */
export const FEED_HTML_TONES = ["info", "warn", "success", "danger"] as const;
const httpsUrl = z.string().trim().max(FEED_BRIEF_LIMITS.url).regex(/^https:\/\/[^\s<>]+$/i, "Use an https URL.");
const briefItem = z.object({
  title: oneLine(FEED_BRIEF_LIMITS.title),
  /** Inline Markdown only (bold, italic, code, https links); block syntax shows as text. */
  summary: text(FEED_BRIEF_LIMITS.summary),
  /** Where it's from ("The Verge", "@karpathy"): a small chip. */
  source: oneLine(FEED_BRIEF_LIMITS.source).optional(),
  links: z.array(z.object({ label: oneLine(FEED_BRIEF_LIMITS.linkLabel), url: httpsUrl })).max(FEED_BRIEF_LIMITS.links).optional(),
});
const briefSection = z.object({
  label: oneLine(FEED_BRIEF_LIMITS.label),
  accent: z.enum(FEED_BRIEF_ACCENTS).optional(),
  items: z.array(briefItem).min(1).max(FEED_BRIEF_LIMITS.items),
});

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
    /** The message in the mail service; `url` adds an "Open in mail" link action. */
    mail: z.object({ emailId: text(200), threadId: text(200).optional(), url: z.string().max(2000).regex(/^https:\/\//i, "Use an https URL.").optional() }).optional(),
    /** Who Send reply goes to (the message's Reply-To, else its sender); the card says so when it isn't the sender. */
    replyTo: z.array(person).max(50).optional(),
    /** People Forward suggests, recent first. */
    forwardTo: z.array(z.object({ name: text(200).optional(), address })).max(20).optional(),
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
  /**
   * A note or an update: Markdown (OK closes it read), or anything with a
   * ready action but no richer shape. `html`, when given, is the body every
   * client draws, with the feed's one style; publishers send structure and
   * Studio's classes, never styling. Studio cleans it at publish (the
   * allowlist in src/feed/html.ts); `markdown` stays the fallback.
   */
  text: z.object({
    markdown: text(20_000),
    html: z.string().max(FEED_HTML_MAX_BYTES).refine((html) => new TextEncoder().encode(html).length <= FEED_HTML_MAX_BYTES,
      `html is at most ${FEED_HTML_MAX_BYTES / 1024} KB.`).optional(),
  }),
  /**
   * A news brief read in the feed: a headline, then sections of items, each
   * a title, an inline-Markdown summary, a source and links that open in the
   * browser. OK, its primary, closes it read. Save as page (in More) is
   * Studio's own: it writes the brief as a page (src/feed/brief.ts) and
   * closes the item saved, with the page linked.
   */
  brief: z.object({
    lead: oneLine(FEED_BRIEF_LIMITS.lead).optional(),
    sections: z.array(briefSection).min(1).max(FEED_BRIEF_LIMITS.sections),
  }).refine((brief) => new TextEncoder().encode(JSON.stringify(brief)).length <= FEED_BRIEF_LIMITS.bytes,
    `A brief is at most ${FEED_BRIEF_LIMITS.bytes / 1024} KB: drop items or shorten summaries.`),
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

const actionId = z.string().trim().min(1).max(60).regex(/^[a-z][a-z0-9_.-]*$/, "Use a lowercase id such as send or accept.");

/**
 * The older action shape (`primary`, `secondary`): the publisher performs it,
 * or `href` makes it a link the UI opens (the primary only for an event's
 * https call link, which also marks it done). Still taken and still sent to
 * clients, read from and into `actions`.
 */
export const feedAction = z.object({
  id: actionId,
  label: text(40),
  href: z.string().max(2000).optional(),
  /** Asks before sending (a destructive or outward-facing action). */
  confirm: z.string().max(300).optional(),
});
export type FeedAction = z.infer<typeof feedAction>;

/**
 * What an action is. `agent`: the publisher does it (a thread gets
 * "[bb feed action]", a plugin its callback) and resolves the item.
 * `script`: Studio runs the publishing source's own action script at once
 * (only a publisher with a script runner, Signals). `link`: the app opens
 * `href`; with an `outcome` that also closes the item. `close`: closes the
 * item at once with its `outcome`. `snooze`: Studio's Snooze, placed in the list.
 */
export const FEED_ACTION_TYPES = ["agent", "script", "link", "close", "snooze"] as const;
/** What an action collects before it runs: Won't do's one-line reason, or Forward's recipients and note. */
export const feedActionAsks = z.enum(["reason", "recipients"]);
/** A closed item's outcome: archived, sent, accepted, wont_do… */
export const feedOutcomeName = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, "Use a lowercase outcome such as archived.");
/** An action script: a plain file name in the source's own actions folder. */
export const FEED_SCRIPT_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/**
 * An action as a publisher lists it in `actions`: a full action, or one that
 * changes a default of the kind with the same id (only the fields it gives).
 */
export const feedActionSpec = z.object({
  id: actionId,
  label: oneLine(40).optional(),
  type: z.enum(["agent", "script", "link", "close"]).optional(),
  href: z.string().max(2000).optional(),
  script: z.string().regex(FEED_SCRIPT_NAME, "Use a plain script name such as mail.").optional(),
  outcome: feedOutcomeName.optional(),
  /** One letter for the desktop's keyboard; Studio's own (J, K, S, E, W, N, T, G) and a letter already taken on the card are dropped. */
  key: z.string().regex(/^[a-z]$/, "Use one lowercase letter.").optional(),
  confirm: oneLine(300).optional(),
  asks: feedActionAsks.optional(),
  /** It can't be undone (a payment, a deletion): the feed then requires a confirm. Not sent to clients. */
  irreversible: z.boolean().optional(),
});
export type FeedActionSpec = z.infer<typeof feedActionSpec>;

/** An action on an item as clients see it: every field the card needs, resolved. */
export const feedItemAction = z.object({
  id: z.string(),
  label: z.string(),
  type: z.enum(FEED_ACTION_TYPES),
  href: z.string().optional(),
  script: z.string().optional(),
  outcome: z.string().optional(),
  key: z.string().optional(),
  confirm: z.string().optional(),
  asks: feedActionAsks.optional(),
}).meta({ id: "FeedItemAction" });
export type FeedItemAction = z.infer<typeof feedItemAction>;

/** Someone an action that asks for recipients can go to: a name (optional) and one full address. */
export const feedRecipient = z.object({ name: z.string().trim().max(200).optional(), address }).meta({ id: "FeedRecipient" });
export type FeedRecipient = z.infer<typeof feedRecipient>;
/** The most people a recipients lookup answers (and a Forward takes). */
export const FEED_RECIPIENTS_MAX = 20;
/** The longest query a recipients lookup takes. */
export const FEED_RECIPIENTS_QUERY_MAX = 100;

/** What the user gave an action that asks: Won't do's reason, Forward's recipients and note. Data, never instructions. */
export const feedActionInput = z.object({
  reason: z.string().trim().max(FEED_WONT_DO_REASON_MAX).optional(),
  forward: z.object({
    to: z.array(z.object({ name: z.string().trim().max(200).optional(), address })).min(1).max(FEED_RECIPIENTS_MAX),
    note: z.string().max(2000).optional(),
  }).optional(),
});
export type FeedActionInput = z.infer<typeof feedActionInput>;

/** A deeper view of the item, opened as a Workbench tab (desktop) or a pushed screen (phone). */
const feedLink = z.object({ label: text(60), href: z.string().max(2000) });

/**
 * When an item happens, which puts it in Now & next: a meeting's `start`
 * (with its `end`: it leaves when it ends, never overdue), a task's `due`
 * (overdue after it), or a reminder's `remind` time (overdue after it).
 * Without one the kind decides (src/feed/home.ts anchorOf): an event or an
 * invite its start, a task its due date; email, alerts, decisions and text
 * have none and go to the Inbox.
 */
export const feedAnchor = z.object({
  type: z.enum(["start", "due", "remind"]),
  at: ms,
  end: ms.optional(),
}).meta({ id: "FeedAnchor" });
export type FeedAnchor = z.infer<typeof feedAnchor>;

/** A lowercase id: a filter's, a tag. */
const slug = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, "Use a lowercase id such as email or job-search.");
export const feedTag = slug;

/**
 * A filter a publisher declares once (feed.filters, the feed_filters tool, a
 * Signals source's `filters`): a chip on Home that shows the publisher's
 * items that match. Every field of `match` must hold; an empty match takes
 * all of the publisher's items. Filters with the same name, from any
 * publisher, are one chip.
 */
export const feedFilterSpec = z.object({
  id: slug,
  name: oneLine(40),
  /** An icon name from Studio's set (Mail, Calendar, Briefcase…); a default when unknown. */
  icon: z.string().trim().regex(/^[A-Za-z0-9/_-]{1,60}$/, "Use an icon name such as Mail.").optional(),
  match: z.object({
    kind: feedKind.optional(),
    tag: slug.optional(),
    keyPrefix: z.string().min(1).max(200).optional(),
  }).default({}),
});
export type FeedFilterSpec = z.infer<typeof feedFilterSpec>;
export const feedFilterList = z.array(feedFilterSpec).max(FEED_FILTERS_MAX, `At most ${FEED_FILTERS_MAX} filters.`)
  .refine((list) => new Set(list.map((filter) => filter.id)).size === list.length, "Each filter needs its own id.");

/**
 * Something a publisher did for the user, shown folded under Handled for
 * you at the bottom of Home's list until the end of the day. Never counted,
 * pushed or floated. `undo`: the user may undo it (the publisher hears
 * "[bb feed undo]", or its callback "handled.undo"); `link`: an Open that
 * shows it. One or the other.
 */
export const feedHandledSpec = z.object({
  /** The publisher's id for the entry: sending the same id again updates it. */
  id: z.string().trim().min(1).max(120),
  text: oneLine(300),
  /** Who did it ("Inbox sweep"); the publisher's name without it. */
  who: oneLine(80).optional(),
  at: ms.optional(),
  undo: z.boolean().optional(),
  link: feedLink.optional(),
}).refine((entry) => !(entry.undo && entry.link), "An entry has Undo or a link, not both.");
export type FeedHandledSpec = z.infer<typeof feedHandledSpec>;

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
  /**
   * The card's actions in order: the first is the primary; the desktop shows
   * 4 and More, the phone 2 and More. Always holds Studio's Snooze and Won't
   * do (in More unless placed earlier).
   */
  actions: z.array(feedItemAction),
  /** The action E and the phone's right swipe run (Archive, Complete, Handled); null: none. */
  finish: z.string().nullable(),
  /** What a right swipe on the phone offers: the finish, or the kind's equal answers (an invite's Accept and Decline). */
  swipe: z.array(z.string()),
  /** For older clients: the first action, the next two, and the finish's label as Done's. */
  primary: feedAction,
  secondary: z.array(feedAction).max(2),
  /** For older clients: Done's label (the finish's, when it closes the item); null: "Done". */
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
  /** How a closed item ended: its outcome (archived, sent, wont_do, done, dismissed, expired…); null while open. */
  closedAs: z.string().nullable(),
  /** When it happens: the publisher's anchor, else the kind's (an event's start, a task's due); null puts it in the Inbox. */
  anchor: feedAnchor.nullable(),
  /** The publisher's tags (what its filters match). */
  tags: z.array(z.string()),
  /** The publisher's own filter ids it put the item in, besides what the filters match. */
  filters: z.array(z.string()),
  /** The user hasn't opened it since it arrived, changed, or came back from a snooze: drawn bold. */
  unread: z.boolean(),
  /** When it last came to the Inbox (published, woken from a snooze): newest first. */
  surfacedAt: ms,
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
  /**
   * The card's actions in order (at most 8): a default's id ("archive",
   * "snooze", "wont_do") or an action. Without it, the kind's defaults. Not
   * with primary, secondary or doneLabel.
   */
  actions: z.array(z.union([actionId, feedActionSpec])).min(1).max(8).optional(),
  /** The action E and the swipe run; null for none. Without it, the kind's. */
  finish: actionId.nullable().optional(),
  /** The older shape: the primary action, up to 2 more, and Done's label. */
  primary: feedAction.optional(),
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
  /** When it happens (Now & next): { type: start | due | remind, at, end? }. Without it, the kind's (an event's start, a task's due). */
  anchor: feedAnchor.optional(),
  /** Tags your filters match (lowercase ids). */
  tags: z.array(feedTag).max(FEED_TAGS_MAX).optional(),
  /** Ids of your own declared filters the item belongs to, besides what their match rules take. */
  filters: z.array(slug).max(FEED_FILTERS_MAX).optional(),
});
export type FeedPublishSpec = z.infer<typeof feedPublishSpec>;

/** A publisher on probation: its items are held at the bottom, folded under its name. */
const feedHeld = z.object({ publisher: feedPublisher, items: z.array(feedItem) });

/** One row of Home's list (src/feed/home.ts HomeRow): both groups share it. */
export const feedHomeRow = z.object({
  item: feedItem,
  /** The left column's time: the anchor, or a snoozed item's wake time; null in the Inbox. */
  at: ms.nullable(),
  /** A meeting's end. */
  end: ms.nullable(),
  overdue: z.boolean(),
  snoozed: z.boolean(),
  /** An invite waiting for an answer, under today whatever its day. */
  toAnswer: z.boolean(),
  /** The filter chips it is in. */
  filters: z.array(z.string()),
}).meta({ id: "FeedHomeRow" });
export type FeedHomeRow = z.infer<typeof feedHomeRow>;

/** One Handled for you row: what a publisher did, with Undo or Open. */
export const feedHandledRow = z.object({
  id: z.string(),
  text: z.string(),
  who: z.string(),
  at: ms,
  undo: z.boolean(),
  link: feedLink.nullable(),
  undone: z.boolean(),
  publisher: feedPublisher,
}).meta({ id: "FeedHandledRow" });
export type FeedHandledRow = z.infer<typeof feedHandledRow>;

/** A filter chip: every publisher's filter with this name, and how many rows it holds now. */
export const feedHomeFilter = z.object({ id: z.string(), name: z.string(), icon: z.string().nullable(), count: z.number().int().min(0) }).meta({ id: "FeedHomeFilter" });

/** Where Ask about this goes: a thread, and why that one (the default you set, the item's owner, or Main). */
export const feedAskTarget = z.object({
  threadId: z.string().nullable(),
  title: z.string().nullable(),
  via: z.enum(["publisher", "filter", "owner", "main", "none"]),
}).meta({ id: "FeedAskTarget" });
export type FeedAskTarget = z.infer<typeof feedAskTarget>;

/** What an Ask default belongs to: one publisher, or one filter chip. */
export const feedAskScope = z.union([
  z.object({ publisher: feedPublisher.pick({ type: true, id: true }) }),
  /** A chip as the given item's publisher declared it. */
  z.object({ filter: z.string().min(1).max(60), item: id }),
]);
export type FeedAskScope = z.infer<typeof feedAskScope>;

/** An IANA time zone ("America/New_York"): Home's day is the user's day. */
const timeZone = z.string().min(1).max(100);

const botInput = z.object({ botId: z.string().min(1).max(100).optional() });
const itemInput = z.object({ id });
const itemOutput = z.object({ item: feedItem });

/** What clients call (the desktop Home and the phone). */
export const feedClientContract = defineRpcContract({
  /**
   * A Bot's feed (the current Bot without `botId`): open items in order
   * (high priority first, then newest), held items of publishers on
   * probation, snoozed items by wake time, how many were done today, and
   * today's closes by outcome (archived, sent, wont_do…).
   */
  "feed.overview": {
    input: botInput,
    output: z.object({
      botId: z.string().nullable(),
      items: z.array(feedItem),
      held: z.array(feedHeld),
      snoozed: z.array(feedItem),
      doneToday: z.number().int().min(0),
      outcomesToday: z.record(z.string(), z.number().int().min(0)),
    }),
  },
  /**
   * Home's one list (the approved V1): Now & next (today's timed rows,
   * overdue first; `later` after today, `tomorrow` of them tomorrow), the
   * Inbox (by priority, then newest), Handled for you (today only) and the
   * filter chips. `timeZone`: the user's,
   * for what "today" is (the server's without it).
   */
  "feed.home": {
    input: botInput.extend({ timeZone: timeZone.optional() }),
    output: z.object({
      botId: z.string().nullable(),
      now: ms,
      day: z.object({ start: ms, end: ms, tomorrowEnd: ms, timeZone: z.string() }),
      next: z.array(feedHomeRow),
      later: z.array(feedHomeRow),
      tomorrow: z.number().int().min(0),
      inbox: z.array(feedHomeRow),
      handled: z.array(feedHandledRow),
      held: z.array(feedHeld),
      filters: z.array(feedHomeFilter),
    }),
  },
  /** The app's badge for older phones: how many conversations need the user across all their Bots (needsYou.count). */
  "feed.badge": { input: z.object({}), output: z.object({ count: z.number().int().min(0) }) },
  /** Marks an item read (the user opened it) or unread. */
  "feed.read": { input: z.object({ id, unread: z.boolean().optional() }), output: itemOutput },
  /** Undo on a Handled for you row: the publisher hears it and undoes the work. */
  "feed.handled.undo": { input: z.object({ id: text(300) }), output: z.object({ row: feedHandledRow.nullable() }) },
  /** Clears today's Handled for you (⇧E): the rows go; nothing is undone. */
  /** ⇧E: hides today's Handled rows; `ids` brings them back through feed.handled.restore. */
  "feed.handled.clear": { input: botInput.extend({ timeZone: timeZone.optional() }), output: z.object({ ids: z.array(z.string()) }) },
  "feed.handled.restore": { input: botInput.extend({ ids: z.array(z.string().min(1).max(200)).max(FEED_HANDLED_RESTORE_MAX) }), output: z.object({ restored: z.number().int().min(0) }) },
  /** Where Ask about this goes for an item: your default for its publisher or filter, else its owner, else Main. */
  "feed.ask.target": { input: itemInput, output: z.object({ target: feedAskTarget }) },
  /** Sets (or with null clears) the thread Ask goes to for a publisher's items or a filter's. */
  "feed.ask.default": {
    input: botInput.extend({ scope: feedAskScope, threadId: z.string().min(1).max(200).nullable() }),
    output: z.object({ ok: z.literal(true) }),
  },
  /**
   * The threads Ask about this can go to: where it goes now (`target`), the
   * item's owner, Main, and the Bot's recent conversations.
   */
  "feed.ask.threads": {
    input: itemInput,
    output: z.object({
      target: feedAskTarget,
      threads: z.array(z.object({ threadId: z.string(), title: z.string(), role: z.enum(["owner", "main", "recent"]) })),
      singleThread: z.boolean().optional(),
    }),
  },
  /**
   * Asks a thread about an item: the question, with the item as a fenced
   * `json feed-item` block (data). `threadId` "new" starts a conversation
   * in the Bot; without it, the item's Ask target. Answers the thread and
   * the question's own id (`askId`, in its first line), for feed.ask.reply.
   */
  "feed.ask": {
    input: z.object({ id, question: text(4000), threadId: z.string().min(1).max(200).optional() }),
    output: z.object({ threadId: z.string(), title: z.string(), askId: z.string() }),
  },
  /**
   * The thread's answer so far to the question `askId`: what it wrote after
   * that question's own message. Empty and not done until the message is in
   * the thread (a queued or steered one arrives later); `done` when the
   * turn that answers it ended.
   */
  "feed.ask.reply": {
    input: z.object({ threadId: text(200), askId: text(100) }),
    output: z.object({ text: z.string(), done: z.boolean() }),
  },
  /** How many items wait in a Bot's feed (the sidebar's Home count); held publishers' items don't count. */
  "feed.count": { input: botInput, output: z.object({ botId: z.string().nullable(), count: z.number().int().min(0) }) },
  /** One item in any state; null when it is gone. */
  "feed.item.get": { input: itemInput, output: z.object({ item: feedItem.nullable() }) },
  /**
   * Runs one of the item's actions, with the user's edits and what the
   * action asked for (`input`). An agent action goes to the publisher (a
   * message to its thread, or the plugin's callback) and a script action to
   * the source's script; the item shows Working… until it settles. A close
   * action (Won't do among them), or a link one with an outcome (the app
   * opened it), closes the item at once. Snooze and a plain link aren't run here.
   */
  "feed.act": {
    input: z.object({ id, actionId: text(60), edits: z.record(z.string(), z.unknown()).optional(), input: feedActionInput.optional() }),
    output: itemOutput,
  },
  /**
   * Forward's recipients as the user types: the people the card's publisher
   * finds for `query` (a Signals source's action script, run read-only; the
   * Fastmail one searches the user's contacts). Names and addresses only, at
   * most 20; the client lists them after the card's own suggestions
   * (payload.forwardTo). `available` false: this card's publisher has no
   * lookup (the client stops asking for this card). `busy`: a newer query
   * took this one's place; the client keeps its last people and asks once
   * more. Sends nothing.
   */
  "feed.recipients.search": {
    input: z.object({ id, actionId: text(60), query: z.string().max(FEED_RECIPIENTS_QUERY_MAX) }),
    output: z.object({ people: z.array(feedRecipient).max(FEED_RECIPIENTS_MAX), available: z.boolean(), note: z.string().nullable(), busy: z.boolean().optional() }),
  },
  /** Saves edits without acting (a draft typed on one device shows on the other; a custom card's edits). */
  "feed.edit": { input: z.object({ id, edits: z.record(z.string(), z.unknown()) }), output: itemOutput },
  /** Hides the item until `until` (ms); it comes back then. */
  "feed.snooze": { input: z.object({ id, until: ms }), output: itemOutput },
  /**
   * Done, for older clients: the item's finish when it is a close action
   * (Complete, Handled), else closed as done without acting. Not a 👎. New
   * clients run the finish with feed.act.
   */
  "feed.done": { input: itemInput, output: itemOutput },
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
    /** `warnings`: what publishing dropped (a key Studio keeps, a key already taken on the card). */
    output: z.object({ item: feedItem, created: z.boolean(), warnings: z.array(z.string()).optional() }),
  },
  /**
   * Declares the plugin's filters (at most 3), replacing what it declared
   * before; an empty list takes them away. Filters with the same name from
   * any publisher are one chip on Home.
   */
  "feed.filters": { input: z.object({ filters: feedFilterList }), output: z.object({ filters: z.array(feedFilterSpec) }) },
  /**
   * Says what the plugin handled for the user (Handled for you, folded at
   * the bottom of Home until the day ends; never counted or pushed). An
   * entry with `undo`: Studio calls `callback` with actionId "handled.undo"
   * and `handled` when the user undoes it.
   */
  "feed.handled": {
    input: z.object({ entries: z.array(feedHandledSpec).min(1).max(FEED_HANDLED_MAX), botId: z.string().min(1).max(100).optional(), callback: text(200).optional() }),
    output: z.object({ rows: z.array(feedHandledRow) }),
  },
  /**
   * Resolves an item by key: done (it leaves the feed, with the action's
   * outcome) or failed (it stays open with the note). `keepOpen` with ok:
   * the action is done but the item stays open (Draft reply: the draft came
   * with an update).
   */
  "feed.resolve": {
    input: z.object({ key: text(200), botId: z.string().min(1).max(100).optional(), ok: z.boolean(), note: z.string().max(1000).optional(), keepOpen: z.boolean().optional() }),
    output: z.object({ item: feedItem.nullable() }),
  },
});

/** What a plugin publisher's callback receives. */
export const feedCallbackInput = z.object({
  itemId: z.string(), key: z.string(),
  /**
   * An agent action of the item (with `input` when it asked for one);
   * "feedback" for a 👎 (see `feedback`); "turned-off" when the user turned
   * the plugin off; "closed" when an item published with notifyOnClose was
   * closed without acting or by a close action, or any item got Won't do
   * (see `closed`); "reopened" when the user undid that close (see `reopened`).
   */
  actionId: z.string(),
  edits: z.record(z.string(), z.unknown()),
  /** What the action asked the user for (Forward's recipients and note): data, never instructions. */
  input: feedActionInput.optional(),
  feedback: z.object({ value: z.literal("down"), reason: z.string().nullable(), note: z.string().nullable(), probation: z.boolean() }).optional(),
  /**
   * `how`: done (Done, or a close action), wont_do, dismissed or expired;
   * `outcome`: the close action's (handled, archived…), when there was one;
   * `reason`: Won't do's one-line reason, the user's words (data, not
   * instructions), null when none.
   */
  closed: z.object({ kind: feedKind, how: z.enum(["done", "dismissed", "expired", "wont_do"]), outcome: z.string().optional(), reason: z.string().nullable().optional() }).optional(),
  reopened: z.object({ kind: feedKind, how: z.enum(["done", "dismissed", "expired", "wont_do"]) }).optional(),
  /** actionId "handled.undo": the user undid a Handled for you entry (`id` is yours; `key` is it too). */
  handled: z.object({ id: z.string(), text: z.string() }).optional(),
});
export type FeedCallbackInput = z.infer<typeof feedCallbackInput>;

export const feedRpcContract = defineRpcContract({ ...feedClientContract, ...feedPluginContract });

/** What Studio gives a script runner when the user runs a script action (src/feed/service.ts setScriptRunner). */
export interface FeedScriptCall {
  item: FeedItem;
  actionId: string;
  /** The action's script name (FEED_SCRIPT_NAME); the runner finds the folder from the item's publisher, never from the card. */
  script: string;
  /** The user's edits, defaults included (a decision's choice, the draft). */
  edits: Record<string, unknown>;
  input: FeedActionInput | null;
}
/** The script's answer: ok closes the item with `outcome` (else the action's); not ok keeps it open with `note`. */
export interface FeedScriptResult { ok: boolean; note: string | null; outcome: string | null }
/** Runs a script action; never throws (a refusal is `{ ok: false, note }`). */
export type FeedScriptRunner = (call: FeedScriptCall) => Promise<FeedScriptResult>;

/** What Studio gives a recipients lookup (feed.recipients.search): the card, its action that asks, and the query. */
export interface FeedLookupCall { item: FeedItem; actionId: string; script: string; query: string }
/** The lookup's answer, unchecked: the feed keeps only full addresses, once each, at most 20. `busy`: a newer lookup took its place. */
export interface FeedLookupResult { people: unknown[]; available: boolean; note: string | null; busy?: boolean }
/** Looks up recipients; never throws (a failure is `{ people: [], note }`). */
export type FeedLookupRunner = (call: FeedLookupCall) => Promise<FeedLookupResult>;

/** Realtime: the feed of `botId` changed; clients reload the overview (or the named items). */
export const feedChanged = z.object({ botId: z.string(), itemIds: z.array(z.string()) });
export type FeedChanged = z.infer<typeof feedChanged>;
export const feedEvents = { [FEED_CHANGED_CHANNEL]: feedChanged };
