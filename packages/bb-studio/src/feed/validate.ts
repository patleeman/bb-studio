// Publish-time checks. The feed takes only items the user can act on:
// a typed payload the kind can draw and a primary action the publisher will
// perform. "Look at this" items (flag-only) are refused with a reason the
// publisher can fix.
import { z } from "zod";
import { isOkPrimary, isStudioAction, LEGACY_DONE_ID, resolveActions, SAFE_HREF } from "./actions";
import { FEED_HTML_MAX_BYTES, feedPayloadSchemas, feedPublishSpec, type FeedItem, type FeedItemAction, type FeedPublishSpec } from "./contract";
import { sanitizeFeedHtml } from "./html";

export { SAFE_HREF } from "./actions";

/** Frame verbs and the older Done; a publisher's action can't take their ids. */
const RESERVED_IDS = new Set(["done", "dismiss", "feedback", "reopen", "edit"]);
/** A primary action that only points at the item doesn't prepare anything. */
const FLAG_ONLY = /^(open|view|see|look|read|check|review|ok|okay|got it|acknowledge|ack|noted|fyi|done|dismiss|close)( it| this| more)?[.!]?$/i;
/** The one link primary: an event's https call link ("Join"), opened on the device showing the card. */
const callLink = (kind: string, action: { href?: string | undefined }) => kind === "event" && /^https:\/\/\S+$/i.test(action.href ?? "");
/** Actions that send a prepared reply need the draft they send. */
const SENDS = new Set(["send", "reply", "nudge", "respond"]);
/** Kinds whose card shows the draft a send action sends. */
const DRAFT_KINDS = new Set(["email", "waiting", "github_pr"]);
/** Outcomes that reach someone or something outside Studio, and can't be taken back. */
const OUTWARD_OUTCOMES = new Set(["sent", "forwarded", "merged", "published", "posted", "paid", "deleted", "submitted", "deployed", "released"]);
/** An action whose id starts with one of these verbs does the same (send_wire, sendinvoice, paynow). */
const OUTWARD_VERBS = [...SENDS, "forward", "merge", "publish", "post", "pay", "delete", "submit", "deploy", "release", "transfer"];
/** The kinds' own sends of the draft the card shows (email's Send reply, waiting's Send nudge, a PR's Reply). */
const DRAFT_SENDS = new Set(["send", "nudge", "reply"]);
/** Whether an action reaches outside Studio: by its id's leading verb, or its outcome (already_sent counts as sent). */
const outward = (action: FeedItemAction) => {
  const id = action.id.toLowerCase();
  return OUTWARD_VERBS.some((verb) => id.startsWith(verb)) || OUTWARD_OUTCOMES.has((action.outcome ?? "").replace(/^already_/, ""));
};

/** A refusal a publisher can act on by code: the primary (`actionId`) only flags the item. */
export const FLAG_ONLY_PRIMARY = "flag_only_primary";
export interface FeedProblemCode { code: typeof FLAG_ONLY_PRIMARY; actionId: string }

export class FeedValidationError extends Error {
  /** `codes`: the problems a publisher may recognise (not every problem has one). */
  constructor(readonly problems: string[], readonly codes: readonly FeedProblemCode[] = []) {
    super(`The feed refused this item: ${problems.join(" ")}`);
    this.name = "FeedValidationError";
  }
}

/** The feed refused an item for one thing only: its primary `actionId` only flags the item. */
export const refusedOnlyAsFlag = (error: unknown, actionId: string): boolean =>
  error instanceof FeedValidationError && error.problems.length === 1 && error.codes.some((entry) => entry.code === FLAG_ONLY_PRIMARY && entry.actionId === actionId);

const zodProblems = (error: z.ZodError, prefix: string) => error.issues.map((issue) => {
  const path = [prefix, ...issue.path.map(String)].filter(Boolean).join(".");
  return `${path ? `${path}: ` : ""}${issue.message}.`;
});

/** A publish spec that passed: its payload as the kind parsed it, and the card's actions as resolved (src/feed/actions.ts). */
export type CheckedPublish = FeedPublishSpec & { resolved: { actions: FeedItemAction[]; finish: string | null; warnings: string[] } };

/**
 * What an update passes back unchanged. `storedHtml`: the item's stored
 * `html`, cleaned and sized at its publish. When the update's payload still
 * carries it as is, it is kept as stored: not cleaned or sized again (the
 * cleaned HTML may be longer than what the publisher sent).
 */
export type PublishChecks = { storedHtml?: string };

/** Checks a publish spec; answers it with its payload parsed and its actions resolved, or throws FeedValidationError. */
export function validatePublish(input: unknown, now: number, checks: PublishChecks = {}): CheckedPublish {
  const parsed = feedPublishSpec.safeParse(input);
  if (!parsed.success) throw new FeedValidationError(zodProblems(parsed.error, ""));
  const spec = parsed.data;
  const problems: string[] = [];
  const codes: FeedProblemCode[] = [];

  const keptHtml = keptHtmlOf(spec, checks.storedHtml);
  const given = keptHtml === undefined ? spec.payload : withoutHtml(spec.payload);
  const payload = feedPayloadSchemas[spec.kind].safeParse(given);
  if (!payload.success) problems.push(...zodProblems(payload.error, "payload"));
  const notes: string[] = [];
  const cleaned = cleanPayload(spec.kind, (payload.success ? payload.data : given) as Record<string, unknown>, notes, problems);
  const data = keptHtml === undefined ? cleaned : { ...cleaned, html: keptHtml };

  const listed = [...(spec.primary ? [spec.primary] : []), ...(spec.secondary ?? []), ...(spec.actions ?? []).map((entry) => (typeof entry === "string" ? { id: entry } : entry))];
  for (const id of new Set(listed.map((action) => action.id))) if (RESERVED_IDS.has(id)) problems.push(`"${id}" is a frame action; Studio draws it. Pick another id.`);
  if ((spec.primary || spec.secondary) && listed.some((action) => isStudioAction(action.id))) problems.push("snooze and wont_do are Studio's: list them in actions, not primary or secondary.");
  for (const action of [spec.primary, ...(spec.secondary ?? [])]) {
    if (action?.href && !SAFE_HREF.test(action.href)) problems.push(`${action.id}: href must be an http(s) URL or an app path.`);
  }
  const resolved = resolveActions({ kind: spec.kind, payload: data, actions: spec.actions, finish: spec.finish, primary: spec.primary, secondary: spec.secondary, doneLabel: spec.doneLabel });
  problems.push(...resolved.problems);
  if (!resolved.problems.length) problems.push(...primaryProblems(spec.kind, resolved.actions, codes));
  if (spec.link && !SAFE_HREF.test(spec.link.href)) problems.push("link.href must be an http(s) URL or an app path.");
  if (spec.expiresAt !== undefined && spec.expiresAt <= now) problems.push("expiresAt is in the past.");
  if (spec.anchor?.end !== undefined && spec.anchor.end < spec.anchor.at) problems.push("anchor.end is before anchor.at.");
  if (spec.anchor?.end !== undefined && spec.anchor.type !== "start") problems.push("Only a start anchor (a meeting) has an end.");

  if (payload.success) problems.push(...kindProblems(spec, data, resolved.actions));
  if (!resolved.problems.length) problems.push(...confirmProblems(spec, data, resolved.actions));
  if (problems.length) throw new FeedValidationError(problems, codes);
  return { ...spec, payload: data, resolved: { actions: resolved.actions, finish: resolved.finish, warnings: [...resolved.warnings, ...notes] } };
}

/** The stored `html` an update passes back unchanged, if it does (a text card's, the same string). */
function keptHtmlOf(spec: FeedPublishSpec, storedHtml: string | undefined): string | undefined {
  if (spec.kind !== "text" || storedHtml === undefined) return undefined;
  const html = (spec.payload as { html?: unknown } | null)?.html;
  return html === storedHtml ? storedHtml : undefined;
}

function withoutHtml(payload: unknown): unknown {
  if (!payload || typeof payload !== "object") return payload;
  const { html: _kept, ...rest } = payload as Record<string, unknown>;
  return rest;
}

const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

/**
 * A text card's `html`, cleaned with the feed's allowlist (src/feed/html.ts):
 * what Studio stores and every client draws. What was left out goes back to
 * the publisher as a note; HTML with nothing left to show is dropped, and
 * the card shows its Markdown. The cap holds for what is stored: cleaning
 * adds attributes to links and images and writes a bare & or < as an
 * entity, so HTML under the cap as sent can be over it once cleaned.
 */
function cleanPayload(kind: string, payload: Record<string, unknown>, notes: string[], problems: string[]): Record<string, unknown> {
  if (kind !== "text" || typeof payload.html !== "string") return payload;
  const { html, removed } = sanitizeFeedHtml(payload.html);
  if (removed.length) notes.push(`payload.html: removed ${removed.join(", ")}; use only the feed's elements and Studio's classes (studio skill, "HTML bodies").`);
  const bytes = utf8Bytes(html);
  if (bytes > FEED_HTML_MAX_BYTES) {
    problems.push(`payload.html is ${Math.ceil(bytes / 1024)} KB once cleaned (links and images gain attributes; a bare & or < becomes an entity); html is at most ${FEED_HTML_MAX_BYTES / 1024} KB. Send less, or write & as &amp;.`);
  }
  if (html) return { ...payload, html };
  if (payload.html.trim()) notes.push("payload.html had nothing left to show; the card shows payload.markdown.");
  const { html: _dropped, ...rest } = payload;
  return rest;
}

/**
 * The first action is the card's primary: something the publisher does for
 * the user. Not Studio's Snooze or Won't do, not a plain link (an event's
 * https call link aside, or a link a working action follows), and not a
 * label that only flags the item. An information card's OK (a close action
 * that closes it read: a brief's, a text's, a digest's) is the exception:
 * it is how the user says they've read it.
 */
function primaryProblems(kind: string, actions: FeedItemAction[], codes: FeedProblemCode[]): string[] {
  const primary = actions[0];
  if (!primary || isStudioAction(primary.id) || primary.type === "snooze") {
    return ["The card needs an action you perform for the user first (a send, an answer, a change); Snooze and Won't do can't be the only ones."];
  }
  const problems: string[] = [];
  // A link may lead (Answer: open the thread) only when a later action does the work (Handled).
  const works = actions.some((action) => !isStudioAction(action.id) && action.id !== LEGACY_DONE_ID && (action.type === "agent" || action.type === "script" || action.type === "close"));
  if (primary.type === "link" && !callLink(kind, primary) && !works) {
    problems.push("The primary action must be something you do for the user, not a link (only an event's https call link may be, or a link followed by an action that does the work). Put links later in the list, or in link.");
  }
  if (!isOkPrimary(primary) && (FLAG_ONLY.test(primary.label) || FLAG_ONLY.test(primary.id))) {
    problems.push(`A primary action like "${primary.label}" only flags the item. Prepare the work (a draft, an answer, a change) and make the primary action do it.`);
    codes.push({ code: FLAG_ONLY_PRIMARY, actionId: primary.id });
  }
  return problems;
}

/**
 * An outward action (it sends, forwards, merges, or the publisher marks it
 * irreversible) asks first: it needs a confirm. Forward confirms by itself,
 * naming its recipients, and the kind's own send on a card that shows its
 * draft (send, nudge, reply; outcome sent or none) has the draft as its
 * confirmation.
 */
function confirmProblems(spec: FeedPublishSpec, payload: Record<string, unknown>, actions: FeedItemAction[]): string[] {
  const irreversible = new Set((spec.actions ?? []).flatMap((entry) => (typeof entry === "object" && entry.irreversible ? [entry.id] : [])));
  const draftShown = DRAFT_KINDS.has(spec.kind) && !!(payload.draft as { body?: string } | undefined)?.body?.trim();
  const problems: string[] = [];
  for (const action of actions) {
    if (action.type === "snooze" || action.confirm || isStudioAction(action.id)) continue;
    if (irreversible.has(action.id)) { problems.push(`${action.id}: an irreversible action needs a confirm.`); continue; }
    if (!outward(action) || action.asks === "recipients") continue;
    if (draftShown && DRAFT_SENDS.has(action.id) && (!action.outcome || action.outcome === "sent")) continue;
    problems.push(`${action.id}: it reaches outside Studio, so it needs a confirm (only a send whose draft the card shows goes without one).`);
  }
  return problems;
}

function kindProblems(spec: FeedPublishSpec, payload: Record<string, unknown>, actions: FeedItemAction[]): string[] {
  const problems: string[] = [];
  const draftBody = (payload.draft as { body?: string } | undefined)?.body?.trim();
  if ((spec.kind === "email" || spec.kind === "waiting" || spec.kind === "github_pr") && !draftBody) {
    for (const action of actions) {
      if (SENDS.has(action.id) && (action.type === "agent" || action.type === "script")) problems.push(`A "${action.id}" action needs payload.draft.body: write the draft the user sends.`);
    }
  }
  if (spec.kind === "decision") {
    const options = (payload.options as { id: string }[]).map((option) => option.id);
    if (new Set(options).size !== options.length) problems.push("Each decision option needs its own id.");
    const recommended = payload.recommended as string | undefined;
    if (recommended && !options.includes(recommended)) problems.push("payload.recommended must be one of the option ids.");
  }
  if ((spec.kind === "event" || spec.kind === "invite") && (payload.end as number) < (payload.start as number)) {
    problems.push("payload.end is before payload.start.");
  }
  if (spec.kind === "digest") {
    const entries = (payload.entries as { id: string }[]).map((entry) => entry.id);
    if (new Set(entries).size !== entries.length) problems.push("Each digest entry needs its own id.");
  }
  return problems;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const text = (max: number) => (value: unknown) => typeof value === "string" && value.length <= max;
const DRAFT = { "draft.body": text(20_000), "draft.subject": text(500) };

/**
 * The fields the user may edit in place, per kind, with a check of each
 * value. Edits travel to the publisher as data, so nothing else gets through.
 */
export function editableFields(item: Pick<FeedItem, "kind" | "payload">): Record<string, (value: unknown) => boolean> | ((key: string) => ((value: unknown) => boolean) | null) {
  const payload = item.payload as Record<string, unknown>;
  switch (item.kind) {
    case "email": return DRAFT;
    case "waiting": return DRAFT;
    case "github_pr": return { "draft.body": text(20_000) };
    case "suggested_schedule": return { schedule: text(200), prompt: text(10_000) };
    case "decision": {
      const ids = new Set((payload.options as { id: string }[] | undefined ?? []).map((option) => option.id));
      if (payload.allowOther) ids.add("other");
      return { choice: (value) => typeof value === "string" && ids.has(value), note: text(2000) };
    }
    case "digest": {
      const ids = new Set((payload.entries as { id: string }[] | undefined ?? []).map((entry) => entry.id));
      return { entry: (value) => typeof value === "string" && ids.has(value) };
    }
    case "task": {
      const count = (payload.checklist as unknown[] | undefined)?.length ?? 0;
      return (key) => {
        const match = /^checklist\.(\d+)\.done$/.exec(key);
        return match && Number(match[1]) < count ? (value) => typeof value === "boolean" : null;
      };
    }
    default: return {};
  }
}

/** The editable fields the user types words into (a picked option, a ticked box or an undone entry isn't typing). */
const TYPED_FIELDS = ["draft.body", "draft.subject", "schedule", "prompt", "note"] as const;

/**
 * Whether the user typed words of their own into the item for this action:
 * a typed field that isn't empty and isn't what the publisher prepared.
 * Studio marks that action as the user's reply (src/feed/service.ts).
 */
export function typedByUser(item: Pick<FeedItem, "payload">, edits: Record<string, unknown>): boolean {
  const prepared = (path: string) => path.split(".").reduce<unknown>((value, key) => (value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined), item.payload);
  return TYPED_FIELDS.some((key) => typeof edits[key] === "string" && (edits[key] as string).trim() !== "" && (edits[key] as string).trim() !== String(prepared(key) ?? "").trim());
}

/** Checks edits against the item's editable fields; throws FeedValidationError naming what isn't allowed. */
export function validateEdits(item: Pick<FeedItem, "kind" | "payload">, edits: Record<string, unknown>): Record<string, unknown> {
  const fields = editableFields(item);
  const check = (key: string) => (typeof fields === "function" ? fields(key) : Object.hasOwn(fields, key) ? fields[key]! : null);
  const problems: string[] = [];
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(edits)) {
    const ok = !FORBIDDEN_KEYS.has(key) && check(key);
    if (!ok) { problems.push(`"${key.slice(0, 60)}" isn't an editable field of a ${item.kind} item.`); continue; }
    if (!ok(value)) { problems.push(`"${key}" has a value it can't take.`); continue; }
    clean[key] = value;
  }
  if (problems.length) throw new FeedValidationError(problems);
  return clean;
}

/**
 * What a card shows chosen before the user touches it, so it is what the
 * primary action sends: a decision's recommended option. Saved and typed
 * edits go on top.
 */
export function defaultEdits(item: Pick<FeedItem, "kind" | "payload">): Record<string, unknown> {
  if (item.kind !== "decision") return {};
  const recommended = (item.payload as { recommended?: unknown }).recommended;
  return typeof recommended === "string" && recommended ? { choice: recommended } : {};
}

/**
 * Why the primary action can't go yet with these edits (defaults included),
 * or null: a decision needs a choice, and "Something else" needs its words.
 */
export function primaryBlocked(item: Pick<FeedItem, "kind" | "payload">, edits: Record<string, unknown>): string | null {
  if (item.kind !== "decision") return null;
  const choice = edits.choice;
  if (typeof choice !== "string" || !choice) return "Pick an option first.";
  if (choice === "other" && !(typeof edits.note === "string" && edits.note.trim())) return "Write your answer first.";
  return null;
}
