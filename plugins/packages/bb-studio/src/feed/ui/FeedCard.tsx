// One feed item in Studio's frame: the source line (publisher · reason), the
// kind's body, then the actions row: the primary action, up to 2
// secondaries, Snooze, Done (or the kind's name for it; none when the
// primary is the item's finish), Won't do and 👍/👎. Won't do asks for an
// optional one-line reason. A 👎 asks what was off in one step, then the
// card folds to a line with Undo.
import { useEffect, useRef, useState } from "react";
import { Icon } from "../../kit/ui/icon";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../../kit/ui/dropdown-menu";
import { FEED_WONT_DO_REASON_MAX, type FeedAction, type FeedItem } from "../contract";
import { FeedBody, type Edits } from "./renderers";
import { snoozeChoices } from "./snooze";
import { defaultEdits, primaryBlocked } from "../validate";

export const KIND_ICONS: Record<FeedItem["kind"], string> = {
  email: "Mail", event: "Calendar", invite: "CalendarCheckOut02", task: "CircleCheck", waiting: "Clock", digest: "ListTodo",
  github_pr: "GitPullRequest", diff: "FileDiff", suggested_schedule: "TimeSchedule", decision: "MessageQuestion", text: "FileText", custom: "PackageReceive",
};

const DOWN_REASONS = [
  { id: "kind", label: "Don't propose this kind" },
  { id: "draft", label: "Wrong draft" },
  { id: "time", label: "Wrong time" },
  { id: "often", label: "Too often" },
] as const;
export type DownReason = (typeof DOWN_REASONS)[number]["id"] | "other";

const BTN = "inline-flex h-[30px] items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-[12.5px] font-medium text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50";
const PRIMARY = "inline-flex h-[30px] items-center gap-1.5 whitespace-nowrap rounded-md bg-primary px-3.5 text-[12.5px] font-semibold text-primary-foreground hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-60";
const ICON_BTN = "inline-flex size-[30px] items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none aria-pressed:bg-state-active aria-pressed:text-foreground";
const EDIT_SAVE_MS = 800;

export interface FeedCardProps {
  item: FeedItem;
  /** The focused card answers the keyboard; `snoozeOpen` is its S key. */
  snoozeOpen?: boolean;
  onSnoozeOpenChange?(open: boolean): void;
  onAct(actionId: string, edits: Edits): void;
  onEdit(edits: Edits): void;
  onSnooze(until: number): void;
  onPickTime(): void;
  onDone(): void;
  /** Won't do, with the user's optional one-line reason. */
  onWontDo(reason?: string): void;
  onFeedback(value: "up" | "down" | null, reason?: DownReason, note?: string): void;
  onOpen(href: string, title: string): void;
  /** The page's keys: ⌘↵ runs the primary as its button does (confirm, the edits, no trailing save); W asks Won't do's reason. */
  controlRef?: { current: FeedCardControl | null };
  now?: number;
}

export interface FeedCardControl { primary(): void; wontDo(): void }

export function FeedCard({ item, snoozeOpen, onSnoozeOpenChange, onAct, onEdit, onSnooze, onPickTime, onDone, onWontDo, onFeedback, onOpen, controlRef, now = Date.now() }: FeedCardProps) {
  const [edits, setEdits] = useState<Edits>(item.edits);
  const [asking, setAsking] = useState(false);
  const [declining, setDeclining] = useState(false);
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
  const act = (actionId: string, extra: Edits = {}) => {
    pending.current = {};
    if (timer.current) clearTimeout(timer.current);
    // The primary sends what the card shows chosen (a decision's recommended option), not only what was clicked.
    onAct(actionId, { ...(actionId === item.primary.id ? defaultEdits(item) : {}), ...edits, ...extra });
  };
  const runAction = (action: FeedAction) => {
    if (action.href) {
      onOpen(action.href, action.label);
      // A link primary (an event's call link): opening it is the action, so the item is done.
      if (action.id === item.primary.id) onDone();
      return;
    }
    if (action.confirm && !window.confirm(action.confirm)) return;
    act(action.id);
  };

  const busy = !!item.working;
  const failed = item.outcome && !item.outcome.ok && item.outcome.at !== movedPast ? item.outcome.note ?? "It didn't work." : null;
  const blocked = primaryBlocked(item, { ...defaultEdits(item), ...edits });
  if (controlRef) controlRef.current = { primary: () => { if (!busy && !blocked) runAction(item.primary); }, wontDo: () => setDeclining(true) };

  if (item.feedback === "down" && !asking) {
    return (
      <article data-testid="feed-card" data-item={item.id} data-folded="" className="flex items-start gap-2.5 rounded-lg border border-border bg-card px-4 py-3.5 text-[13px]">
        <Icon name="Check" className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        <p className="min-w-0 flex-1">Marked not useful.</p>
        <button type="button" className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground" onClick={() => onFeedback(null)}>Undo</button>
      </article>
    );
  }

  return (
    <article data-testid="feed-card" data-item={item.id} data-kind={item.kind} className="rounded-lg border border-border bg-card text-card-foreground">
      <header className="flex items-center gap-2 px-[18px] pt-3.5 text-xs text-muted-foreground">
        <span aria-hidden className="grid size-[18px] shrink-0 place-items-center rounded-[5px] bg-muted"><Icon name={KIND_ICONS[item.kind]} className="size-[11px]" /></span>
        <span className="min-w-0 truncate" data-testid="feed-source">{item.publisher.title}{item.reason ? ` · ${item.reason}` : ""}</span>
      </header>
      <div className="px-[18px] pt-2.5">
        <h2 className="text-[15.5px] font-semibold leading-snug" data-testid="feed-title">{item.title}</h2>
      </div>
      <div className="px-[18px] pt-3 pb-0.5" onBlur={flush}>
        <FeedBody item={item} edits={edits} setEdit={setEdit} act={(id, extra) => act(id, extra)} open={onOpen} busy={busy} />
      </div>
      {failed ? <p role="alert" className="mx-[18px] mt-3 rounded-md bg-destructive/10 px-3 py-2 text-[12.5px] text-destructive" data-testid="feed-failed">{failed}</p> : null}
      <footer className="flex flex-wrap items-center gap-0.5 px-3.5 py-3.5 pl-[18px]">
        <button type="button" data-testid="feed-primary" className={`${PRIMARY} mr-1.5`} disabled={busy || !!blocked} title={blocked ?? undefined} onClick={() => runAction(item.primary)}>
          {busy ? "Working…" : failed ? `Try again: ${item.primary.label}` : item.primary.label}
        </button>
        {item.secondary.map((action) => (
          <button key={action.id} type="button" className={BTN} disabled={busy && !action.href} onClick={() => runAction(action)}>{action.label}</button>
        ))}
        {item.link ? <button type="button" className={BTN} data-testid="feed-link" onClick={() => onOpen(item.link!.href, item.link!.label)}>{item.link.label}</button> : null}
        <DropdownMenu open={snoozeOpen} onOpenChange={onSnoozeOpenChange}>
          <DropdownMenuTrigger asChild>
            <button type="button" className={BTN} data-testid="feed-snooze">Snooze<Icon name="ChevronDown" className="size-3" /></button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {snoozeChoices(now).map((choice) => <DropdownMenuItem key={choice.id} data-testid={`feed-snooze-${choice.id}`} onSelect={() => onSnooze(choice.until)}>{choice.label}</DropdownMenuItem>)}
            <DropdownMenuSeparator />
            <DropdownMenuItem data-testid="feed-snooze-pick" onSelect={onPickTime}>Pick a time…</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {item.primary.finishes ? null : <button type="button" className={BTN} data-testid="feed-done" onClick={onDone}>{item.doneLabel ?? "Done"}</button>}
        <button type="button" className={BTN} data-testid="feed-wont-do" aria-expanded={declining} onClick={() => setDeclining((open) => !open)}>Won't do</button>
        <span className="flex-1" />
        <button type="button" className={ICON_BTN} aria-label="Useful" aria-pressed={item.feedback === "up"} onClick={() => onFeedback(item.feedback === "up" ? null : "up")}><Icon name="studio/thumb" className="size-3.5" /></button>
        <button type="button" className={ICON_BTN} aria-label="Not useful" aria-pressed={asking || item.feedback === "down"} data-testid="feed-down" onClick={() => setAsking((open) => !open)}><Icon name="studio/thumb" className="size-3.5 rotate-180" /></button>
      </footer>
      {declining ? <WontDoForm onCancel={() => setDeclining(false)} onSend={(reason) => { setDeclining(false); onWontDo(reason); }} /> : null}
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
    </article>
  );
}

/** Won't do's one step: an optional one-line reason, sent with Enter. Escape cancels. */
function WontDoForm({ onSend, onCancel }: { onSend(reason?: string): void; onCancel(): void }) {
  const [reason, setReason] = useState("");
  return (
    <form className="mx-3.5 mb-3.5 flex gap-2 rounded-md border border-border bg-muted/40 px-3.5 py-3" data-testid="feed-wont-do-form"
      onSubmit={(event) => { event.preventDefault(); onSend(reason.trim() || undefined); }}
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); onCancel(); } }}>
      <input value={reason} onChange={(event) => setReason(event.target.value)} autoFocus maxLength={FEED_WONT_DO_REASON_MAX}
        placeholder="Why not? (optional)" aria-label="Why you won't do it"
        className="h-8 min-w-0 flex-1 rounded-md border border-border bg-transparent px-2.5 text-[12.5px] outline-none focus-visible:ring-2 focus-visible:ring-ring" />
      <button type="button" className={BTN} onClick={onCancel}>Cancel</button>
      <button type="submit" className={PRIMARY} data-testid="feed-wont-do-send">Won't do</button>
    </form>
  );
}
