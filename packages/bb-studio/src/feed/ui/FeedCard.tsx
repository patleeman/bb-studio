// One feed item in Studio's frame (a card, or Home's reading pane): the source line (publisher · reason), the
// kind's body, then the action bar (src/feed/ui/actions.tsx: the first
// actions, then More with Snooze and Won't do), the item's link and 👍/👎.
// An action that asks (Won't do's reason, Forward's recipients, a confirm)
// opens its step below the bar. A 👎 asks what was off in one step, then
// the card folds to a line with Undo.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "../../kit/ui/icon";
import type { FeedActionInput, FeedItem, FeedItemAction } from "../contract";
import { actionForKey, FEED_BTN as BTN, FEED_PRIMARY as PRIMARY, FeedActionBar, FeedAskPanel, useFeedActions } from "./actions";
import { FeedBody, type Edits } from "./renderers";
import { defaultEdits, primaryBlocked } from "../validate";

export const KIND_ICONS: Record<FeedItem["kind"], string> = {
  email: "Mail", event: "Calendar", invite: "CalendarCheckOut02", task: "CircleCheck", waiting: "Clock", digest: "ListTodo",
  github_pr: "GitPullRequest", diff: "FileDiff", suggested_schedule: "TimeSchedule", decision: "MessageQuestion", text: "FileText", brief: "News01", custom: "PackageReceive",
};

const DOWN_REASONS = [
  { id: "kind", label: "Don't propose this kind" },
  { id: "draft", label: "Wrong draft" },
  { id: "time", label: "Wrong time" },
  { id: "often", label: "Too often" },
] as const;
export type DownReason = (typeof DOWN_REASONS)[number]["id"] | "other";

const ICON_BTN = "inline-flex size-[30px] items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none aria-pressed:bg-state-active aria-pressed:text-foreground";
const EDIT_SAVE_MS = 800;

export interface FeedCardProps {
  item: FeedItem;
  /** The focused card answers the keyboard; `snoozeOpen` is its S key. */
  snoozeOpen?: boolean;
  onSnoozeOpenChange?(open: boolean): void;
  /** Runs an action on the server, with the card's edits and what the action asked for. */
  onAct(action: FeedItemAction, edits: Edits, input: FeedActionInput | null): void;
  onEdit(edits: Edits): void;
  onSnooze(until: number): void;
  onPickTime(): void;
  onFeedback(value: "up" | "down" | null, reason?: DownReason, note?: string): void;
  onOpen(href: string, title: string): void;
  /** The page's keys: ⌘↵ runs the primary as its button does; a letter runs its action (E the finish, W Won't do) with its steps. */
  controlRef?: { current: FeedCardControl | null };
  now?: number;
  /** Home's reading pane: no frame, a larger title, the keys on the buttons, and `below` (Ask) under a scrolling body. */
  variant?: "card" | "pane";
  /** Draws the middle instead of the kind's renderer (a meeting's afternoon strip on Home). */
  body?: ReactNode;
  /** Fields an agent just changed (path → the text before), shown marked. */
  highlight?: Record<string, string> | undefined;
  /** The "." key: More's menu. */
  moreOpen?: boolean;
  onMoreOpenChange?(open: boolean): void;
  /** Optional close handler for Home's detail pane. */
  onClose?(): void;
  below?: ReactNode;
}

export interface FeedCardControl {
  primary(): void;
  /** Runs the action a letter names on this card; false when none does. */
  key(letter: string): boolean;
}

export function FeedCard({ item, snoozeOpen, onSnoozeOpenChange, onAct, onEdit, onSnooze, onPickTime, onFeedback, onOpen, controlRef, now = Date.now(), variant = "card", body, highlight, moreOpen, onMoreOpenChange, onClose, below }: FeedCardProps) {
  const pane = variant === "pane";
  const [edits, setEdits] = useState<Edits>(item.edits);
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState<DownReason | null>(null);
  const [note, setNote] = useState("");
  // The failed outcome the user has since changed the answer for: its note is stale until the server drops it.
  const [movedPast, setMovedPast] = useState<number | null>(null);
  const pending = useRef<Edits>({});
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Another device's edits arrive with the item; the user's own stay ahead of them.
  useEffect(() => { setEdits({ ...item.edits, ...pending.current }); }, [item.edits]);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const flush = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (Object.keys(pending.current).length) { onEdit(pending.current); pending.current = {}; }
  };
  const setEdit = (path: string, value: unknown) => {
    if (item.outcome && !item.outcome.ok) setMovedPast(item.outcome.at);
    setEdits((current) => ({ ...current, [path]: value }));
    pending.current = { ...pending.current, [path]: value };
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(flush, EDIT_SAVE_MS);
  };
  const primary = item.actions[0];
  const send = (action: FeedItemAction, input: FeedActionInput | null, extra: Edits = {}) => {
    pending.current = {};
    if (timer.current) clearTimeout(timer.current);
    // The primary sends what the card shows chosen (a decision's recommended option), not only what was clicked.
    onAct(action, { ...(action.id === primary?.id ? defaultEdits(item) : {}), ...edits, ...extra }, input);
  };
  const steps = useFeedActions(item, { onAct: (action, input) => send(action, input), onOpen, onSnoozeMenu: () => onSnoozeOpenChange?.(true) });
  // A renderer's own button (a digest's Undo on one entry) runs its action with the extra edits it carries.
  const actFromBody = (actionId: string, extra: Edits) => {
    const action = item.actions.find((each) => each.id === actionId);
    if (action) send(action, null, extra);
  };

  const busy = !!item.working;
  const failed = item.outcome && !item.outcome.ok && item.outcome.at !== movedPast ? item.outcome.note ?? "It didn't work." : null;
  const blocked = primaryBlocked(item, { ...defaultEdits(item), ...edits });
  const runnable = (action: FeedItemAction) => (action.type !== "agent" && action.type !== "script") || (!busy && (action !== primary || !blocked));
  if (controlRef) {
    controlRef.current = {
      primary: () => { if (primary && runnable(primary)) steps.run(primary); },
      key: (letter) => {
        const action = actionForKey(item, letter);
        if (!action) return false;
        if (runnable(action)) steps.run(action);
        return true;
      },
    };
  }

  if (item.feedback === "down" && !asking) {
    return (
      <article data-testid="feed-card" data-item={item.id} data-folded="" className={`flex items-start gap-2.5 px-4 py-3.5 text-[13px] ${pane ? "" : "rounded-lg border border-border bg-card"}`}>
        <Icon name="Check" className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        <p className="min-w-0 flex-1">Marked not useful.</p>
        <button type="button" className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground" onClick={() => onFeedback(null)}>Undo</button>
      </article>
    );
  }

  const x = pane ? "px-5" : "px-[18px]";
  const content = (
    <>
      <header className={`flex items-center gap-2 ${x} pt-3.5 text-xs text-muted-foreground`}>
        <span aria-hidden className="grid size-[18px] shrink-0 place-items-center rounded-[5px] bg-muted"><Icon name={KIND_ICONS[item.kind]} className="size-[11px]" /></span>
        <span className="min-w-0 truncate" data-testid="feed-source">{item.publisher.title}{item.reason ? ` · ${item.reason}` : ""}</span>
        {onClose ? (
          <button type="button" aria-label="Close detail" data-testid="home-pane-close" onClick={onClose}
            className="ml-auto inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground">
            <Icon name="X" className="size-3.5" />
          </button>
        ) : null}
      </header>
      <div className={`${x} pt-2.5`}>
        {pane
          ? <h1 className="text-lg font-semibold leading-snug" data-testid="feed-title">{item.title}</h1>
          : <h2 className="text-[15.5px] font-semibold leading-snug" data-testid="feed-title">{item.title}</h2>}
      </div>
      <div className={`${x} pt-3 pb-0.5`} onBlur={flush}>
        {body ?? <FeedBody item={item} edits={edits} setEdit={setEdit} act={actFromBody} open={onOpen} busy={busy} highlight={highlight} />}
      </div>
      {failed ? <p role="alert" className={`${pane ? "mx-5" : "mx-[18px]"} mt-3 rounded-md bg-destructive/10 px-3 py-2 text-[12.5px] text-destructive`} data-testid="feed-failed">{failed}</p> : null}
      <footer className={`flex flex-wrap items-center gap-0.5 px-3.5 py-3.5 ${pane ? "pl-5" : "pl-[18px]"}`}>
        <FeedActionBar item={item} run={steps.run} busy={busy} failed={!!failed} blocked={blocked} now={now} hints={pane}
          snoozeOpen={snoozeOpen} onSnoozeOpenChange={onSnoozeOpenChange} onSnooze={onSnooze} onPickTime={onPickTime}
          moreOpen={moreOpen} onMoreOpenChange={onMoreOpenChange} />
        {item.link ? <button type="button" className={BTN} data-testid="feed-link" onClick={() => onOpen(item.link!.href, item.link!.label)}>{item.link.label}</button> : null}
        <span className="flex-1" />
        <button type="button" className={ICON_BTN} aria-label="Useful" aria-pressed={item.feedback === "up"} onClick={() => onFeedback(item.feedback === "up" ? null : "up")}><Icon name="studio/thumb" className="size-3.5" /></button>
        <button type="button" className={ICON_BTN} aria-label="Not useful" aria-pressed={asking || item.feedback === "down"} data-testid="feed-down" onClick={() => setAsking((open) => !open)}><Icon name="studio/thumb" className="size-3.5 rotate-180" /></button>
      </footer>
      {steps.ask ? <FeedAskPanel item={item} ask={steps.ask} onReason={steps.reason} onRecipients={steps.recipients} onConfirm={steps.confirm} onCancel={steps.cancel} /> : null}
      {asking ? (
        <form className="mx-3.5 mb-3.5 rounded-md border border-border bg-muted/40 px-3.5 py-3" data-testid="feed-down-form"
          onSubmit={(event) => { event.preventDefault(); setAsking(false); onFeedback("down", reason ?? (note.trim() ? "other" : undefined), note.trim() || undefined); }}>
          <p className="mb-2.5 text-[13px]">What was off?</p>
          <div className="flex flex-wrap gap-1.5">
            {DOWN_REASONS.map((entry) => (
              <button key={entry.id} type="button" aria-pressed={reason === entry.id} onClick={() => setReason(reason === entry.id ? null : entry.id)}
                className="h-7 rounded-full border border-border px-3 text-[12.5px] text-muted-foreground aria-pressed:border-primary/60 aria-pressed:bg-primary/10 aria-pressed:text-foreground">{entry.label}</button>
            ))}
          </div>
          <div className="mt-2.5 flex gap-2">
            <input value={note} onChange={(event) => setNote(event.target.value)} placeholder="Anything else? (optional)" aria-label="Anything else"
              className="h-8 min-w-0 flex-1 rounded-md border border-border bg-transparent px-2.5 text-[12.5px] outline-none focus-visible:ring-2 focus-visible:ring-ring" />
            <button type="submit" className={PRIMARY} data-testid="feed-down-send">Send</button>
          </div>
        </form>
      ) : null}
    </>
  );
  if (pane) {
    return (
      <article data-testid="feed-card" data-item={item.id} data-kind={item.kind} className="flex min-h-0 flex-1 flex-col text-card-foreground">
        <div className="min-h-0 flex-1 overflow-y-auto">{content}</div>
        {below}
      </article>
    );
  }
  return <article data-testid="feed-card" data-item={item.id} data-kind={item.kind} className="rounded-lg border border-border bg-card text-card-foreground">{content}{below}</article>;
}
