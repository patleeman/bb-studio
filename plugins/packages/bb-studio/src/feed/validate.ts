// Publish-time checks. The feed takes only items the user can act on:
// a typed payload the kind can draw and a primary action the publisher will
// perform. "Look at this" items (flag-only) are refused with a reason the
// publisher can fix.
import { z } from "zod";
import { feedPayloadSchemas, feedPublishSpec, type FeedItem, type FeedPublishSpec } from "./contract";

/** Frame actions every item has; a publisher's action can't reuse their ids. */
const RESERVED_IDS = new Set(["snooze", "done", "dismiss", "feedback", "reopen", "edit"]);
/** A primary action that only points at the item doesn't prepare anything. */
const FLAG_ONLY = /^(open|view|see|look|read|check|review|ok|okay|got it|acknowledge|ack|noted|fyi|done|dismiss|close)( it| this| more)?[.!]?$/i;
/** An http(s) URL or an app path (not protocol-relative). */
export const SAFE_HREF = /^(https?:\/\/|\/(?![/\\]))/i;
/**
 * The one link primary: an event's https call link ("Join"). The client opens it on the device
 * showing the card and marks the item done; it never goes to the publisher.
 */
export const linkPrimaryAllowed = (spec: { kind: string; primary: { href?: string } }) =>
  spec.kind === "event" && /^https:\/\/\S+$/i.test(spec.primary.href ?? "");
/** Actions that send a prepared reply need the draft they send. */
const SENDS = new Set(["send", "reply", "nudge", "respond"]);

export class FeedValidationError extends Error {
  constructor(readonly problems: string[]) {
    super(`The feed refused this item: ${problems.join(" ")}`);
    this.name = "FeedValidationError";
  }
}

const zodProblems = (error: z.ZodError, prefix: string) => error.issues.map((issue) => {
  const path = [prefix, ...issue.path.map(String)].filter(Boolean).join(".");
  return `${path ? `${path}: ` : ""}${issue.message}.`;
});

/** Checks a publish spec; answers it with the payload as its kind parsed it, or throws FeedValidationError. */
export function validatePublish(input: unknown, now: number): FeedPublishSpec {
  const parsed = feedPublishSpec.safeParse(input);
  if (!parsed.success) throw new FeedValidationError(zodProblems(parsed.error, ""));
  const spec = parsed.data;
  const problems: string[] = [];

  const payload = feedPayloadSchemas[spec.kind].safeParse(spec.payload);
  if (!payload.success) problems.push(...zodProblems(payload.error, "payload"));

  const actions = [spec.primary, ...(spec.secondary ?? [])];
  const ids = actions.map((action) => action.id);
  if (new Set(ids).size !== ids.length) problems.push("Each action needs its own id.");
  for (const id of ids) if (RESERVED_IDS.has(id)) problems.push(`"${id}" is a frame action; Studio draws it. Pick another id.`);
  if (spec.primary.href && !linkPrimaryAllowed(spec)) {
    problems.push("The primary action must be something you do for the user, not a link (only an event's https call link may be). Put links in secondary or link.");
  }
  if (FLAG_ONLY.test(spec.primary.label) || FLAG_ONLY.test(spec.primary.id)) {
    problems.push(`A primary action like "${spec.primary.label}" only flags the item. Prepare the work (a draft, an answer, a change) and make the primary action do it.`);
  }
  for (const action of actions) {
    if (action.href && !SAFE_HREF.test(action.href)) problems.push(`${action.id}: href must be an http(s) URL or an app path.`);
  }
  if (spec.secondary?.some((action) => action.finishes)) problems.push("finishes is for the primary action only.");
  if (spec.primary.finishes && spec.primary.href) problems.push("A primary that finishes the item can't be a link.");
  if (spec.link && !SAFE_HREF.test(spec.link.href)) problems.push("link.href must be an http(s) URL or an app path.");
  if (spec.expiresAt !== undefined && spec.expiresAt <= now) problems.push("expiresAt is in the past.");

  if (payload.success) problems.push(...kindProblems(spec, payload.data as Record<string, unknown>));
  if (problems.length) throw new FeedValidationError(problems);
  return { ...spec, payload: payload.data as Record<string, unknown> };
}

function kindProblems(spec: FeedPublishSpec, payload: Record<string, unknown>): string[] {
  const problems: string[] = [];
  const sends = SENDS.has(spec.primary.id);
  const draftBody = (payload.draft as { body?: string } | undefined)?.body?.trim();
  if ((spec.kind === "email" || spec.kind === "waiting" || spec.kind === "github_pr") && sends && !draftBody) {
    problems.push(`A "${spec.primary.id}" action needs payload.draft.body: write the draft the user sends.`);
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
