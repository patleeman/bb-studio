// One ready item per kind, for tests and the staged demo. Made-up people and data only.
import { legacyFields, resolveActions, swipeOf } from "../actions";
import type { FeedItem, FeedKind, FeedPublishSpec } from "../contract";
import { anchorOf } from "../home";

const T = Date.UTC(2026, 11, 1, 17, 0);
const HOUR = 3_600_000;

export const EXAMPLES: Record<FeedKind, Omit<FeedPublishSpec, "key">> = {
  email: {
    kind: "email", title: "Ines asked 3 questions about the renewal", summary: "Pricing, seat moves and the export API; a reply is drafted.", reason: "She needs pricing before Friday",
    payload: { from: { name: "Ines Varga", address: "ines@example.com" }, subject: "Renewal questions for next year", received: T - HOUR, threadSize: 3, body: "Could you confirm three things before Friday?", draft: { body: "Hi Ines, yes to all three." } },
    primary: { id: "send", label: "Send" }, secondary: [{ id: "archive", label: "Archive" }], link: { label: "Open thread", href: "https://mail.example.com/t/1" },
  },
  event: { kind: "event", title: "1:1 with Mara tomorrow at 10:00", summary: "Prep notes are ready.", payload: { title: "1:1 with Mara", start: T + 17 * HOUR, end: T + 17.5 * HOUR, notes: "Ask about the Q1 plan", conflict: { title: "Dentist", start: T + 17 * HOUR, end: T + 18 * HOUR } }, primary: { id: "send-prep", label: "Send prep", confirm: "Send the prep notes to Mara?" } },
  invite: { kind: "invite", title: "Design sync clashes with the dentist", summary: "Decline with a note, or move the dentist.", payload: { title: "Design sync", start: T + 48 * HOUR, end: T + 49 * HOUR, organizer: { name: "Theo Lind" } }, primary: { id: "accept", label: "Accept" }, doneLabel: "Decline" },
  task: { kind: "task", title: "Renew the staging certificate", summary: "It expires Friday.", payload: { text: "Renew the staging certificate", due: T + 72 * HOUR, checklist: [{ text: "Order", done: true }, { text: "Install", done: false }] }, primary: { id: "renew", label: "Renew now" }, doneLabel: "Complete" },
  waiting: { kind: "waiting", title: "Ari hasn't sent the signed lease", summary: "A nudge is drafted.", payload: { who: { name: "Ari Moss" }, what: "The signed lease", since: T - 96 * HOUR, draft: { body: "Any news on the lease?" } }, primary: { id: "nudge", label: "Send nudge" } },
  digest: { kind: "digest", title: "Handled for you today", summary: "3 things were handled.", payload: { entries: [{ id: "e1", text: "Archived 12 newsletters", undoable: true }, { id: "e2", text: "Paid the water bill" }] }, primary: { id: "keep", label: "Keep all" }, secondary: [{ id: "undo", label: "Undo all" }] },
  github_pr: { kind: "github_pr", title: "Theo asked why the cache moved, on PR #482", summary: "A reply is drafted.", payload: { repo: "acme/app", number: 482, title: "Move the cache", comment: { author: "theo", body: "Why move it?", path: "src/cache.ts", line: 12 }, draft: { body: "To share it between workers." } }, primary: { id: "reply", label: "Reply" } },
  diff: { kind: "diff", title: "Close ticket 12 as done", summary: "Status and owner change.", payload: { target: { label: "Ticket 12" }, changes: [{ field: "Status", before: "Open", after: "Done" }] }, primary: { id: "apply", label: "Apply" } },
  suggested_schedule: { kind: "suggested_schedule", title: "You asked for the Friday metrics 4 times", summary: "Run it every Friday?", payload: { pattern: "You asked for the metrics recap on the last 4 Fridays.", schedule: "Fridays at 9:00", prompt: "Post the weekly metrics recap" }, primary: { id: "schedule", label: "Schedule it" } },
  decision: { kind: "decision", title: "Changelog writer needs a format choice", summary: "Bullets or prose?", payload: { question: "Which changelog format?", options: [{ id: "bullets", label: "Bullets" }, { id: "prose", label: "Prose" }], recommended: "bullets", allowOther: true }, primary: { id: "answer", label: "Answer" } },
  text: { kind: "text", title: "Approve the refund", summary: "A $40 refund for order 1182.", payload: { markdown: "Approve the refund of **$40** for order 1182?" }, primary: { id: "approve", label: "Approve" } },
  brief: {
    kind: "brief", title: "Morning brief · Thu Dec 3", summary: "Two model launches and a policy change.", reason: "Your daily brief",
    payload: {
      lead: "An open coding model tops the leaderboard.",
      sections: [
        { label: "AI labs", accent: "violet", items: [
          { title: "Northwind releases an open 70B model", summary: "It beats last month's leader on **three of four** suites.", source: "Northwind blog", links: [{ label: "Announcement", url: "https://example.com/northwind" }] },
          { title: "Lumen Labs cuts API prices", summary: "Batch calls drop *another* 50%.", source: "Lumen" },
        ] },
        { label: "Policy", accent: "amber", items: [{ title: "Export rules take effect Dec 10", summary: "Licensing for cloud access is new.", links: [{ label: "Rule", url: "https://example.com/rule" }] }] },
      ],
    },
    primary: { id: "save_page", label: "Save as page" },
  },
  custom: { kind: "custom", title: "Package arrives Thu", summary: "Signature needed, 10 AM – 2 PM", payload: { card: { type: "html", html: "<b>Arrives Thu</b>" }, data: { eta: "Thu" } }, primary: { id: "redirect", label: "Leave with a neighbor" } },
};

/** A FeedItem as the overview answers it; `spec` replaces the example's fields (actions instead of primary, say). */
export function feedItem(kind: FeedKind, overrides: Partial<FeedItem> = {}, spec: Omit<FeedPublishSpec, "key"> = EXAMPLES[kind]): FeedItem {
  const { actions, finish } = resolveActions({ kind, payload: spec.payload, actions: spec.actions, finish: spec.finish, primary: spec.primary, secondary: spec.secondary, doneLabel: spec.doneLabel });
  const legacy = spec.primary ? { primary: spec.primary, secondary: spec.secondary ?? [], doneLabel: spec.doneLabel ?? null } : legacyFields(actions, finish);
  return {
    id: `fd_${kind}`, botId: "bot_main", publisher: { type: "thread", id: "thr_sweep", title: "Inbox sweep" }, key: `${kind}:1`,
    kind, title: spec.title, summary: spec.summary, reason: spec.reason ?? null, payload: spec.payload,
    actions, finish, swipe: swipeOf(kind, spec.payload, actions, finish), ...legacy, link: spec.link ?? null,
    priority: "normal", state: "new", snoozeUntil: null, expiresAt: null, createdAt: T, updatedAt: T,
    feedback: null, edits: {}, working: null, outcome: null, closeReason: null, closedAs: null,
    anchor: anchorOf({ kind, payload: spec.payload }, spec.anchor), tags: spec.tags ?? [], filters: spec.filters ?? [], unread: true, surfacedAt: T, ...overrides,
  };
}
