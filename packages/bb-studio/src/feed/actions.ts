// A feed card's actions: each kind's defaults, how a publisher's list (or the
// older primary / secondary / doneLabel) becomes the card's actions, and the
// older fields made back from them for clients that only know those. Pure:
// the server (src/feed/store.ts, validate.ts) and the clients share it.
//
// A publisher lists actions by a default's id ("archive", "snooze",
// "wont_do") or as an action; an action with a default's id changes only the
// fields it gives. Studio's Snooze and Won't do are on every card, in More
// unless placed earlier; a publisher can place them, not change them. Each
// action may claim one letter; Studio's own letters and a letter already
// taken on the card are dropped with a warning.
import type { FeedAction, FeedActionSpec, FeedItemAction, FeedKind } from "./contract";
import { BRIEF_SAVE_PAGE } from "./brief";

/** An http(s) URL or an app path (not protocol-relative). */
export const SAFE_HREF = /^(https?:\/\/|\/(?![/\\]))/i;
/** Letters Home keeps: J/K move, S snoozes, E runs the finish, W is Won't do, N goes to Now & next, T asks, G leads Go-to keys. */
export const STUDIO_KEYS: ReadonlySet<string> = new Set(["j", "k", "s", "e", "w", "n", "t", "g"]);
/** Studio's actions on every card. */
export const SNOOZE_ID = "snooze";
export const WONT_DO_ID = "wont_do";
/** The older Done, as an action of an item published with primary / secondary / doneLabel. */
export const LEGACY_DONE_ID = "done";
/** Most actions a publisher lists; Studio's two may come on top. */
export const FEED_ACTIONS_MAX = 8;

export const isStudioAction = (id: string) => id === SNOOZE_ID || id === WONT_DO_ID;
/** An information card's primary (brief, text): it closes the card read. */
export const OK_ID = "read";
export const OK_LABEL = "OK";

/**
 * The primary only acknowledges: a close action that closes the card read
 * (OK, or a digest's OK that keeps all). Then the bar shows it alone, with
 * the rest in More, so OK and a second close button never sit side by side.
 */
export const isOkPrimary = (action: FeedItemAction | undefined) =>
  !!action && action.type === "close" && (action.outcome === "read" || action.outcome === "kept");

const SNOOZE: FeedItemAction = { id: SNOOZE_ID, label: "Snooze", type: "snooze", key: "s" };
const wontDo = (label = "Won't do"): FeedItemAction => ({ id: WONT_DO_ID, label, type: "close", outcome: "wont_do", key: "w", asks: "reason" });
const agent = (id: string, label: string, extra: Partial<FeedItemAction> = {}): FeedItemAction => ({ id, label, type: "agent", ...extra });
const close = (id: string, label: string, outcome: string): FeedItemAction => ({ id, label, type: "close", outcome });
const link = (id: string, label: string, href: string, extra: Partial<FeedItemAction> = {}): FeedItemAction => ({ id, label, type: "link", href, ...extra });
/** An information card's OK: it closes the card read. */
const ok = (): FeedItemAction => close(OK_ID, OK_LABEL, "read");

/** A kind's defaults for one payload: the actions a publisher may name, the default list, the finish and the right swipe. */
interface KindDefaults { known: FeedItemAction[]; list: string[]; finish: string | null; swipe?: string[] }

type Payload = Record<string, unknown>;
const draftBody = (payload: Payload) => {
  const body = (payload.draft as { body?: unknown } | undefined)?.body;
  return typeof body === "string" && body.trim() !== "";
};
const httpsUrl = (value: unknown) => (typeof value === "string" && /^https:\/\/\S+$/i.test(value) ? value : null);

/** Each kind's actions. The work defaults are agent actions; a publisher with a script runner makes them scripts. */
export function kindDefaults(kind: FeedKind, payload: Payload): KindDefaults {
  switch (kind) {
    case "email": {
      const url = httpsUrl((payload.mail as { url?: unknown } | undefined)?.url);
      const known = [
        agent("send", "Send reply", { outcome: "sent" }),
        agent("draft", "Draft reply"),
        agent("archive", "Archive", { outcome: "archived", key: "a" }),
        agent("forward", "Forward", { outcome: "forwarded", key: "f", asks: "recipients" }),
        agent("read", "Mark read", { outcome: "read", key: "m" }),
        wontDo("Won't reply"),
        ...(url ? [link("open", "Open in mail", url, { key: "o" })] : []),
      ];
      // Archive leads; with a draft on the card, Send reply does (the editing bar's ⌘↵ and the phone's "goes out with" run the first action).
      const reply = draftBody(payload) ? ["send", "archive"] : ["archive", "draft"];
      return { known, list: [...reply, "forward", SNOOZE_ID, "read", WONT_DO_ID, ...(url ? ["open"] : [])], finish: "archive" };
    }
    case "event":
      return { known: [wontDo("Won't go")], list: [SNOOZE_ID, WONT_DO_ID], finish: null };
    case "invite":
      return {
        known: [agent("accept", "Accept", { outcome: "accepted" }), agent("decline", "Decline", { outcome: "declined", key: "d" }), agent("maybe", "Maybe", { outcome: "tentative", key: "m" }), wontDo()],
        list: ["accept", "decline", "maybe", SNOOZE_ID, WONT_DO_ID], finish: null, swipe: ["accept", "decline"],
      };
    case "task":
      return { known: [close("complete", "Complete", "done"), wontDo()], list: ["complete", SNOOZE_ID, WONT_DO_ID], finish: "complete" };
    case "waiting":
      return { known: [agent("nudge", "Send nudge", { outcome: "sent" }), wontDo()], list: [...(draftBody(payload) ? ["nudge"] : []), SNOOZE_ID, WONT_DO_ID], finish: null };
    case "digest":
      // OK keeps them all (it closes the digest, read); Undo all goes to More.
      return { known: [close("keep", OK_LABEL, "kept"), agent("undo", "Undo all"), wontDo()], list: ["keep", "undo"], finish: "keep" };
    case "github_pr": {
      const url = httpsUrl(payload.url);
      const known = [agent("reply", "Reply", { outcome: "sent" }), agent("merge", "Merge", { outcome: "merged", confirm: "Merge this pull request?" }), ...(url ? [link("open", "Open", url, { key: "o" })] : []), wontDo()];
      return { known, list: [...(draftBody(payload) ? ["reply"] : []), ...(url ? ["open"] : []), SNOOZE_ID, WONT_DO_ID], finish: null };
    }
    case "diff":
      return { known: [agent("apply", "Apply", { outcome: "applied" }), wontDo("Reject")], list: ["apply", WONT_DO_ID, SNOOZE_ID], finish: null };
    case "suggested_schedule":
      return { known: [agent("schedule", "Schedule it", { outcome: "scheduled" }), wontDo("Not now")], list: ["schedule", WONT_DO_ID, SNOOZE_ID], finish: null };
    case "decision":
      return { known: [agent("answer", "Answer"), wontDo()], list: ["answer", SNOOZE_ID, WONT_DO_ID], finish: null };
    case "brief":
      // Information: OK closes it read. Save as page is Studio's own (it writes the page; src/feed/service.ts saveAsPage), in More.
      return { known: [ok(), agent(BRIEF_SAVE_PAGE, "Save as page", { outcome: "saved", key: "p" }), wontDo()], list: [OK_ID, BRIEF_SAVE_PAGE, SNOOZE_ID, WONT_DO_ID], finish: OK_ID };
    case "text": {
      // Information unless the publisher lists its own actions: OK closes it read. An HTML update
      // can be kept: Save as page (Studio's own, as a brief's; src/feed/service.ts saveAsPage), in More.
      const html = typeof payload.html === "string" && !!payload.html.trim();
      const save = agent(BRIEF_SAVE_PAGE, "Save as page", { outcome: "saved", key: "p" });
      return { known: [ok(), ...(html ? [save] : []), wontDo()], list: [OK_ID, ...(html ? [BRIEF_SAVE_PAGE] : []), SNOOZE_ID, WONT_DO_ID], finish: OK_ID };
    }
    default:
      return { known: [wontDo()], list: [SNOOZE_ID, WONT_DO_ID], finish: null };
  }
}

/** What an item's actions come from: a publisher's list, the older fields, or neither (the kind's defaults). */
export interface ActionSource {
  kind: FeedKind;
  payload: Payload;
  actions?: (string | FeedActionSpec)[] | undefined;
  finish?: string | null | undefined;
  primary?: FeedAction | undefined;
  secondary?: FeedAction[] | undefined;
  doneLabel?: string | null | undefined;
  /** Reading an item saved before actions: its publisher's older agent action that now closes it (Needs you's Handled). */
  legacyClose?: LegacyClose | undefined;
}

/** A publisher's older agent action (`action`) read as a close with `outcome`, made the finish in place of Done. */
export interface LegacyClose { action: string; outcome: string }

export interface ResolvedActions {
  actions: FeedItemAction[];
  finish: string | null;
  /** What makes the list unusable (publish refuses it). */
  problems: string[];
  /** What was dropped (a key Studio keeps, a key already taken). */
  warnings: string[];
}

/** An older action. The primary may be an event's call link, which marks the item done when it opens. */
const fromLegacy = (action: FeedAction, kind: FeedKind, primary: boolean): FeedItemAction => ({
  id: action.id, label: action.label,
  ...(action.href ? { type: "link" as const, href: action.href } : { type: "agent" as const }),
  ...(action.href && primary && kind === "event" ? { outcome: "done" } : {}),
  ...(action.confirm ? { confirm: action.confirm } : {}),
});

/** An item published with primary / secondary / doneLabel: those, then Done (its finish), Snooze and Won't do. */
const legacyActions = (kind: FeedKind, primary: FeedAction, secondary: FeedAction[], doneLabel: string | null | undefined): FeedItemAction[] => [
  fromLegacy(primary, kind, true),
  ...secondary.map((action) => fromLegacy(action, kind, false)),
  close(LEGACY_DONE_ID, doneLabel ?? "Done", "done"),
  SNOOZE,
  wontDo(),
];

/** One listed action: a default by id, or the publisher's (changing the default with its id, if any). */
function oneAction(entry: string | FeedActionSpec, known: Map<string, FeedItemAction>, problems: string[]): FeedItemAction | null {
  if (typeof entry === "string") {
    const found = entry === SNOOZE_ID ? SNOOZE : known.get(entry);
    if (!found) problems.push(`"${entry}" isn't a default action of this kind; give it as an action.`);
    return found ?? null;
  }
  if (isStudioAction(entry.id)) { problems.push(`"${entry.id}" is Studio's: list it by its id only.`); return null; }
  const base = known.get(entry.id);
  const { irreversible: _irreversible, ...fields } = entry;
  const given = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Omit<FeedActionSpec, "irreversible">;
  const merged = { ...base, ...given } as Partial<FeedItemAction> & { id: string };
  const type = merged.type ?? (merged.href ? "link" : "agent");
  const action = { ...merged, type } as FeedItemAction;
  const name = `${action.id}:`;
  if (!action.label) problems.push(`${name} needs a label.`);
  if (type === "link") {
    if (!action.href) problems.push(`${name} a link needs href.`);
    else if (!SAFE_HREF.test(action.href)) problems.push(`${name} href must be an http(s) URL or an app path.`);
  } else if (action.href) problems.push(`${name} href is for link actions.`);
  if (type === "script" ? !action.script : action.script) problems.push(type === "script" ? `${name} a script action needs script.` : `${name} script is for script actions.`);
  if (type === "close" && !action.outcome) problems.push(`${name} a close action needs outcome.`);
  if (action.outcome === "wont_do") problems.push(`${name} "wont_do" is Studio's Won't do: list "wont_do" instead.`);
  return action;
}

/** Drops a key Studio keeps, or one already taken on the card, with a warning. */
function claimKeys(actions: FeedItemAction[], warnings: string[]): FeedItemAction[] {
  const taken = new Set<string>();
  return actions.map((action) => {
    if (!action.key) return action;
    const own = (action.id === SNOOZE_ID && action.key === "s") || (action.id === WONT_DO_ID && action.key === "w");
    const clash = (!own && STUDIO_KEYS.has(action.key)) || taken.has(action.key);
    if (!clash) { taken.add(action.key); return action; }
    warnings.push(`${action.id}: the key ${action.key.toUpperCase()} is ${STUDIO_KEYS.has(action.key) ? "Studio's" : "already taken on this card"}; it has no key.`);
    const { key: _key, ...rest } = action;
    return rest;
  });
}

/** An action the finish and the swipe can run without asking anything first. */
const runsAtOnce = (action: FeedItemAction) => !action.asks && !action.confirm && action.type !== "snooze" && (action.type !== "link" || !!action.outcome);

/** The card's actions and finish from what the publisher gave. */
export function resolveActions(source: ActionSource): ResolvedActions {
  const problems: string[] = [];
  const warnings: string[] = [];
  if ((source.actions || source.finish !== undefined) && (source.primary || source.secondary || source.doneLabel)) {
    return { actions: [], finish: null, problems: ["Give actions, or primary / secondary / doneLabel, not both."], warnings };
  }
  if (source.primary && source.legacyClose?.action === source.primary.id) {
    const { primary, legacyClose } = source;
    const actions = [close(primary.id, primary.label, legacyClose.outcome), ...(source.secondary ?? []).map((action) => fromLegacy(action, source.kind, false)), SNOOZE, wontDo()];
    return { actions, finish: primary.id, problems, warnings };
  }
  if (source.primary) return { actions: legacyActions(source.kind, source.primary, source.secondary ?? [], source.doneLabel), finish: LEGACY_DONE_ID, problems, warnings };
  if (!source.primary && (source.secondary || source.doneLabel)) problems.push("secondary and doneLabel go with primary.");

  const defaults = kindDefaults(source.kind, source.payload);
  const known = new Map(defaults.known.map((action) => [action.id, action]));
  if (!known.has(WONT_DO_ID)) known.set(WONT_DO_ID, wontDo());
  // An email's Send reply needs the draft it sends: until the publisher adds payload.draft, it is Draft reply (to the publisher, item kept open).
  const draftFirst = source.kind === "email" && !draftBody(source.payload);
  const given = (source.actions ?? defaults.list)
    .map((entry) => (draftFirst && (typeof entry === "string" ? entry : entry.id) === "send" ? "draft" : entry))
    .map((entry) => oneAction(entry, known, problems)).filter((action): action is FeedItemAction => !!action);
  // An email that shows its draft leads with Send reply, whatever order the publisher listed.
  const send = source.kind === "email" && !draftFirst ? given.find((action) => action.id === "send") : undefined;
  const listed = send ? [send, ...given.filter((action) => action !== send)] : given;
  const ids = listed.map((action) => action.id);
  if (new Set(ids).size !== ids.length) problems.push("Each action needs its own id.");
  const all = [...listed, ...(ids.includes(SNOOZE_ID) ? [] : [SNOOZE]), ...(ids.includes(WONT_DO_ID) ? [] : [known.get(WONT_DO_ID)!])];
  const actions = claimKeys(all, warnings);

  let finish: string | null;
  if (source.finish !== undefined) {
    finish = source.finish;
    const action = finish === null ? null : actions.find((each) => each.id === finish);
    if (finish !== null && !action) problems.push(`finish "${finish}" isn't one of the actions.`);
    else if (action && (isStudioAction(action.id) || !runsAtOnce(action))) problems.push(`finish "${finish}" must run at once: no Snooze, Won't do, asks, confirm or plain link.`);
  } else {
    // The kind's finish, if the publisher kept that action as it is.
    const action = defaults.finish ? actions.find((each) => each.id === defaults.finish) : undefined;
    finish = action && runsAtOnce(action) ? action.id : null;
  }
  return { actions, finish, problems, warnings };
}

/** What a right swipe on the phone offers: the finish, or the kind's equal answers that run at once. */
export function swipeOf(kind: FeedKind, payload: Payload, actions: FeedItemAction[], finish: string | null): string[] {
  if (finish) return [finish];
  const byId = new Map(actions.map((action) => [action.id, action]));
  return (kindDefaults(kind, payload).swipe ?? []).filter((id) => { const action = byId.get(id); return !!action && runsAtOnce(action); });
}

const toLegacy = (action: FeedItemAction): FeedAction => ({ id: action.id, label: action.label, ...(action.href ? { href: action.href } : {}), ...(action.confirm ? { confirm: action.confirm } : {}) });

/**
 * The older fields for clients that only know those: the first action that
 * does the work (an agent, script or close action, else a link), the next
 * two, and Done's label (the finish's, when it is a close action). An
 * action that asks for input is left out: those clients can't ask.
 */
export function legacyFields(actions: FeedItemAction[], finish: string | null): { primary: FeedAction; secondary: FeedAction[]; doneLabel: string | null } {
  const work = actions.filter((action) => !isStudioAction(action.id) && action.type !== "snooze" && !action.asks);
  const primary = work.find((action) => action.type !== "link") ?? work[0] ?? actions[0]!;
  const secondary = work.filter((action) => action !== primary && action.id !== finish && action.type !== "close").slice(0, 2);
  const done = actions.find((action) => action.id === finish);
  // An older client's Done runs the finish (FeedService.done), so it takes the finish's name.
  return { primary: toLegacy(primary), secondary: secondary.map(toLegacy), doneLabel: done?.label ?? null };
}

/** A closed item's outcome in words, for a toast or the day's tally ("archived" → "Archived"). */
export function outcomeWords(outcome: string): string {
  const words: Record<string, string> = { wont_do: "Won't do", read: "Marked read", tentative: "Maybe", done: "Done" };
  return words[outcome] ?? (outcome.charAt(0).toUpperCase() + outcome.slice(1)).replaceAll("_", " ");
}
