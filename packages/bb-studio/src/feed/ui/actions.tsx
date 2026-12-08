// A feed card's actions on the desktop, as parts any feed view can use: the
// action bar (the first actions, then More), what an action asks before it
// runs (Won't do's reason, Forward's recipients, a confirm that names who
// asks), and the keyboard's letters. The view says what running means
// (onAct, onOpen, the Snooze menu); these parts decide which step comes next.
import { useEffect, useRef, useState } from "react";
import { Icon } from "../../kit/ui/icon";
import { useCall } from "../../ui/live";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from "../../kit/ui/dropdown-menu";
import { FEED_RECIPIENTS_MAX, FEED_WONT_DO_REASON_MAX, type FeedActionInput, type FeedItem, type FeedItemAction, type FeedRecipient } from "../contract";
import { isOkPrimary, isStudioAction, WONT_DO_ID } from "../actions";
import { snoozeChoices } from "./snooze";

export const FEED_BTN = "inline-flex h-[30px] items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-[12.5px] font-medium text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50";
export const FEED_PRIMARY = "inline-flex h-[30px] items-center gap-1.5 whitespace-nowrap rounded-md bg-primary px-3.5 text-[12.5px] font-semibold text-primary-foreground hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-60";
const COMPACT_BTN = "inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-md border border-border bg-muted/40 px-2.5 text-[12px] font-medium text-foreground/85 hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50";
const COMPACT_PRIMARY = "inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-md bg-primary px-2.5 text-[12px] font-semibold text-primary-foreground hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-60";
const PANEL = "mx-3.5 mb-3.5 rounded-md border border-border bg-muted/40 px-3.5 py-3";
const FIELD = "h-8 min-w-0 flex-1 rounded-md border border-border bg-transparent px-2.5 text-[12.5px] outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** How many actions the desktop bar shows before More. */
export const DESKTOP_BAR = 4;

/** What an action waits on before it runs. */
export type FeedAsk =
  | { step: "reason"; action: FeedItemAction }
  | { step: "recipients"; action: FeedItemAction }
  | { step: "confirm"; action: FeedItemAction; text: string; from: string | null; input: FeedActionInput | null };

export interface FeedActionHandlers {
  /** Runs the action on the server (feed.act), with what it asked for. */
  onAct(action: FeedItemAction, input: FeedActionInput | null): void;
  onOpen(href: string, label: string): void;
  /** Snooze takes a time: the view opens its menu. */
  onSnoozeMenu(): void;
}

/** The action a letter runs on this card: E the finish, else the action that claimed the letter. */
export function actionForKey(item: FeedItem, letter: string): FeedItemAction | null {
  const key = letter.toLowerCase();
  if (key === "e") return item.actions.find((action) => action.id === item.finish) ?? null;
  return item.actions.find((action) => action.key === key) ?? null;
}

/** Recipients in words for a confirm: "Ines Varga and ines@example.com". */
export function recipientWords(to: { name?: string | undefined; address: string }[]): string {
  const names = to.map((each) => each.name?.trim() || each.address);
  return names.length <= 2 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * The steps an action takes: Snooze opens the menu, a link opens (and, with
 * an outcome, closes the item), Won't do asks its reason, Forward its
 * recipients then a confirm naming them, a publisher's confirm asks with the
 * publisher's name. Everything else runs at once.
 */
export function useFeedActions(item: FeedItem, handlers: FeedActionHandlers) {
  const [ask, setAsk] = useState<FeedAsk | null>(null);
  const confirmOr = (action: FeedItemAction, input: FeedActionInput | null) => {
    if (action.confirm) setAsk({ step: "confirm", action, text: action.confirm, from: item.publisher.title, input });
    else { setAsk(null); handlers.onAct(action, input); }
  };
  const run = (action: FeedItemAction) => {
    if (action.type === "snooze") { setAsk(null); handlers.onSnoozeMenu(); return; }
    if (action.type === "link") {
      setAsk(null);
      if (action.href) handlers.onOpen(action.href, action.label);
      if (action.outcome) handlers.onAct(action, null);
      return;
    }
    if (action.asks === "reason") { setAsk({ step: "reason", action }); return; }
    if (action.asks === "recipients") { setAsk({ step: "recipients", action }); return; }
    confirmOr(action, null);
  };
  const reason = (action: FeedItemAction, text: string) => confirmOr(action, text.trim() ? { reason: text.trim() } : null);
  const recipients = (action: FeedItemAction, input: NonNullable<FeedActionInput["forward"]>) => {
    // Sending to someone always confirms, naming them.
    setAsk({ step: "confirm", action, text: `${action.label} to ${recipientWords(input.to)}?`, from: null, input: { forward: input } });
  };
  const confirm = () => {
    if (ask?.step !== "confirm") return;
    setAsk(null);
    handlers.onAct(ask.action, ask.input);
  };
  return { ask, run, reason, recipients, confirm, cancel: () => setAsk(null) };
}

export interface FeedActionBarProps {
  item: FeedItem;
  run(action: FeedItemAction): void;
  /** An action is in flight: actions for the publisher wait (links, closes and Snooze don't). */
  busy: boolean;
  /** The last try failed: the primary says Try again. */
  failed: boolean;
  /** Why the primary can't go yet (a decision with no choice). */
  blocked: string | null;
  visible?: number;
  snoozeOpen?: boolean;
  onSnoozeOpenChange?(open: boolean): void;
  onSnooze(until: number): void;
  onPickTime(): void;
  now: number;
  /** Home's pane: each button shows its key (⌘↵, E, S, W, a claimed letter). */
  hints?: boolean;
  /** Home's "." key opens More. */
  moreOpen?: boolean;
  onMoreOpenChange?(open: boolean): void;
  /** Compact inline triage card bar: tighter buttons, inline Snooze, and a ⋯ menu for the rest. */
  compact?: boolean;
}

/** The key an action answers to on Home: S Snooze, ⌘↵ the primary, E the finish, W Won't do, else the letter it claimed. */
export function actionHint(item: FeedItem, action: FeedItemAction, index: number): string | null {
  if (action.type === "snooze") return "S";
  if (index === 0) return "⌘↵";
  if (action.id === item.finish) return "E";
  if (action.id === WONT_DO_ID) return "W";
  return action.key ? action.key.toUpperCase() : null;
}

const HINT = "rounded border border-current/30 px-1 font-sans text-[10.5px] font-medium leading-[15px] opacity-70";

/** How many actions show as buttons: just OK when the primary only acknowledges (isOkPrimary), else `visible`. */
const barButtons = (item: FeedItem, visible = DESKTOP_BAR) => (isOkPrimary(item.actions[0]) ? 1 : visible);

/** Splits actions for compact triage cards: primary, up to one non-snooze secondary (unless OK primary), Snooze inline, rest in ⋯. */
function compactSplit(actions: FeedItemAction[]): { shown: FeedItemAction[]; more: FeedItemAction[] } {
  if (!actions.length) return { shown: [], more: [] };
  const shown: FeedItemAction[] = [actions[0]!];
  const rest = actions.slice(1);
  if (!isOkPrimary(actions[0])) {
    const second = rest.find((action) => action.type !== "snooze" && action.id !== WONT_DO_ID);
    if (second) shown.push(second);
  }
  const snooze = rest.find((action) => action.type === "snooze");
  if (snooze) shown.push(snooze);
  const shownSet = new Set(shown);
  return { shown, more: actions.filter((action) => !shownSet.has(action)) };
}

/** Whether FeedActionBar will render a More / ⋯ menu for this item in the given layout mode. */
export function hasMoreMenu(item: FeedItem, compact = false, visible = DESKTOP_BAR): boolean {
  return compact ? compactSplit(item.actions).more.length > 0 : item.actions.length > barButtons(item, visible);
}

/** Whether this item has a Snooze action (inline or inside More). */
export function hasSnoozeAction(item: FeedItem): boolean {
  return item.actions.some((action) => action.type === "snooze");
}

/** The first actions as buttons (the first is the primary), the rest in More, Studio's own last under a line. An OK primary shows alone. */
export function FeedActionBar({ item, run, busy, failed, blocked, visible = DESKTOP_BAR, snoozeOpen, onSnoozeOpenChange, onSnooze, onPickTime, now, hints = false, moreOpen, onMoreOpenChange, compact = false }: FeedActionBarProps) {
  const { shown, more } = compact
    ? compactSplit(item.actions)
    : (() => {
      const count = barButtons(item, visible);
      return { shown: item.actions.slice(0, count), more: item.actions.slice(count) };
    })();
  const btnClass = compact ? COMPACT_BTN : FEED_BTN;
  const primaryClass = compact ? COMPACT_PRIMARY : `${FEED_PRIMARY} mr-1.5`;
  const publisherMore = more.filter((action) => !isStudioAction(action.id));
  const studioMore = more.filter((action) => isStudioAction(action.id));
  // While one action is in flight the others that need the publisher wait; links, closes and Snooze don't.
  const waits = (action: FeedItemAction) => busy && (action.type === "agent" || action.type === "script");
  const hint = (action: FeedItemAction, index: number) => {
    const key = hints ? actionHint(item, action, index) : null;
    return key ? <kbd className={HINT}>{key}</kbd> : null;
  };
  const snoozeInMore = more.some((action) => action.type === "snooze");
  const snoozeItems = (
    <>
      {snoozeChoices(now).map((choice) => <DropdownMenuItem key={choice.id} data-testid={`feed-snooze-${choice.id}`} onSelect={() => onSnooze(choice.until)}>{choice.label}</DropdownMenuItem>)}
      <DropdownMenuSeparator />
      <DropdownMenuItem data-testid="feed-snooze-pick" onSelect={onPickTime}>Pick a time…</DropdownMenuItem>
    </>
  );
  const menuItem = (action: FeedItemAction) => action.type === "snooze" ? (
    <DropdownMenuSub key={action.id}>
      <DropdownMenuSubTrigger data-testid="feed-more-snooze">{action.label}</DropdownMenuSubTrigger>
      <DropdownMenuSubContent>{snoozeItems}</DropdownMenuSubContent>
    </DropdownMenuSub>
  ) : (
    <DropdownMenuItem key={action.id} data-testid={`feed-action-${action.id}`} disabled={waits(action)} onSelect={() => run(action)}>
      <span className="flex-1">{action.label}</span>
      {action.key ? <kbd className="ml-4 font-sans text-[11px] text-muted-foreground">{action.key.toUpperCase()}</kbd> : null}
    </DropdownMenuItem>
  );

  return (
    <div className={`flex flex-wrap items-center ${compact ? "gap-1.5" : "gap-0.5"}`} data-testid="feed-actions">
      {shown.map((action, index) => {
        if (action.type === "snooze") {
          return (
            <DropdownMenu key={action.id} open={snoozeOpen} onOpenChange={onSnoozeOpenChange}>
              <DropdownMenuTrigger asChild>
                <button type="button" className={btnClass} data-testid="feed-snooze">{action.label}{hint(action, index) ?? (compact ? null : <Icon name="ChevronDown" className="size-3" />)}</button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">{snoozeItems}</DropdownMenuContent>
            </DropdownMenu>
          );
        }
        if (index === 0) {
          return (
            <button key={action.id} type="button" data-testid="feed-primary" data-action={action.id} className={primaryClass}
              disabled={waits(action) || !!blocked} title={blocked ?? undefined} onClick={() => run(action)}>
              {busy && waits(action) ? "Working…" : failed ? `Try again: ${action.label}` : action.label}{hint(action, index)}
            </button>
          );
        }
        return <button key={action.id} type="button" className={btnClass} data-testid={`feed-action-${action.id}`} disabled={waits(action)} onClick={() => run(action)}>{action.label}{hint(action, index)}</button>;
      })}
      {more.length ? (
        // Snooze in More still answers S: the view's menu state opens it here.
        <DropdownMenu open={moreOpen || (snoozeOpen && snoozeInMore) ? true : undefined}
          onOpenChange={(open) => { if (snoozeInMore) onSnoozeOpenChange?.(open); onMoreOpenChange?.(open); }}>
          <DropdownMenuTrigger asChild>
            <button type="button" className={btnClass} data-testid="feed-more" aria-label="More actions">
              {compact ? "⋯" : <>More<Icon name="ChevronDown" className="size-3" /></>}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {publisherMore.map(menuItem)}
            {publisherMore.length && studioMore.length ? <DropdownMenuSeparator /> : null}
            {studioMore.map(menuItem)}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  );
}

/** What the open ask shows: Won't do's reason, Forward's recipients, or a confirm. */
export function FeedAskPanel({ item, ask, onReason, onRecipients, onConfirm, onCancel }: {
  item: FeedItem; ask: FeedAsk;
  onReason(action: FeedItemAction, reason: string): void;
  onRecipients(action: FeedItemAction, input: NonNullable<FeedActionInput["forward"]>): void;
  onConfirm(): void; onCancel(): void;
}) {
  if (ask.step === "reason") return <ReasonPanel action={ask.action} onSend={(reason) => onReason(ask.action, reason)} onCancel={onCancel} />;
  if (ask.step === "recipients") return <RecipientsPanel item={item} action={ask.action} onNext={(input) => onRecipients(ask.action, input)} onCancel={onCancel} />;
  return (
    <div role="alertdialog" aria-label={ask.text} className={`${PANEL} flex items-center gap-2`} data-testid="feed-confirm"
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); onCancel(); } }}>
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-medium">{ask.text}</p>
        {ask.from ? <p className="text-[12px] text-muted-foreground">Asked by {ask.from}</p> : null}
      </div>
      <button type="button" className={FEED_BTN} onClick={onCancel}>Cancel</button>
      <button type="button" className={FEED_PRIMARY} data-testid="feed-confirm-yes" autoFocus onClick={onConfirm}>{ask.action.label}</button>
    </div>
  );
}

/** An optional one-line reason (Won't do), sent with Enter. Escape cancels. */
function ReasonPanel({ action, onSend, onCancel }: { action: FeedItemAction; onSend(reason: string): void; onCancel(): void }) {
  const [reason, setReason] = useState("");
  return (
    <form className={`${PANEL} flex gap-2`} data-testid={action.id === WONT_DO_ID ? "feed-wont-do-form" : "feed-reason-form"}
      onSubmit={(event) => { event.preventDefault(); onSend(reason); }}
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); onCancel(); } }}>
      <input value={reason} onChange={(event) => setReason(event.target.value)} autoFocus maxLength={FEED_WONT_DO_REASON_MAX}
        placeholder="Why not? (optional)" aria-label="Why you won't do it" className={FIELD} />
      <button type="button" className={FEED_BTN} onClick={onCancel}>Cancel</button>
      <button type="submit" className={FEED_PRIMARY} data-testid="feed-reason-send">{action.label}</button>
    </form>
  );
}

const ADDRESS = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
/** How long typing pauses before the contacts lookup runs, and the shortest text it looks up. */
export const LOOKUP_DEBOUNCE_MS = 250;
export const LOOKUP_MIN = 2;
/** The most people the list under the field shows: the publisher's suggestions first, then the lookup's. */
const SHOWN = 8;

/** After a busy answer (a newer lookup took its place on the server), the one more try's wait. */
export const LOOKUP_RETRY_MS = 300;

/**
 * The publisher's lookup for what's typed (feed.recipients.search: Fastmail
 * contacts), after a pause; an answer for older text is dropped. The last
 * people found stay listed until new ones come, so a busy answer (a newer
 * lookup took its place) keeps them and asks once more. Once the publisher
 * says it has no lookup, it isn't asked again for this panel.
 */
function useRecipientLookup(item: FeedItem, action: FeedItemAction, typed: string) {
  const call = useCall();
  const [people, setPeople] = useState<FeedRecipient[]>([]);
  const [off, setOff] = useState<string | null>(null);
  const asked = useRef(0);
  const query = typed.trim();
  const usable = action.type === "script" && off === null && query.length >= LOOKUP_MIN;
  useEffect(() => {
    if (!usable) return;
    const mine = ++asked.current;
    let timer: ReturnType<typeof setTimeout>;
    const ask = (retry: boolean) => {
      void call("feed.recipients.search", { id: item.id, actionId: action.id, query }).then((answer) => {
        if (mine !== asked.current) return;
        if (!answer.available) { setOff(answer.note ?? ""); return; }
        if (answer.busy) { if (retry) timer = setTimeout(() => ask(false), LOOKUP_RETRY_MS); return; }
        setPeople(answer.people);
      }, () => { /* the typed address still works */ });
    };
    timer = setTimeout(() => ask(true), LOOKUP_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [call, item.id, action.id, query, usable]);
  return { people: usable ? people : [], note: off || null };
}

/** Forward's recipients: the publisher's suggestions (payload.forwardTo), then its lookup's (contacts) as you type, or typed addresses; and an optional note. */
function RecipientsPanel({ item, action, onNext, onCancel }: { item: FeedItem; action: FeedItemAction; onNext(input: NonNullable<FeedActionInput["forward"]>): void; onCancel(): void }) {
  const suggested = Array.isArray(item.payload.forwardTo) ? (item.payload.forwardTo as { name?: string; address: string }[]).filter((each) => typeof each?.address === "string") : [];
  const [to, setTo] = useState<{ name?: string; address: string }[]>([]);
  const [typed, setTyped] = useState("");
  const [note, setNote] = useState("");
  const lookup = useRecipientLookup(item, action, typed);
  const has = (address: string) => to.some((each) => each.address.toLowerCase() === address.toLowerCase());
  const full = to.length >= FEED_RECIPIENTS_MAX;
  const add = (entry: { name?: string; address: string }) => { if (!has(entry.address) && !full) setTo((list) => [...list, entry]); };
  const addTyped = () => { const address = typed.trim(); if (ADDRESS.test(address)) { add({ address }); setTyped(""); } };
  const valid = to.length > 0 || ADDRESS.test(typed.trim());
  const matching = suggested.filter((each) => !has(each.address) && (!typed.trim() || `${each.name ?? ""} ${each.address}`.toLowerCase().includes(typed.trim().toLowerCase()))).slice(0, 5);
  const listed = new Set(matching.map((each) => each.address.toLowerCase()));
  const contacts = lookup.people.filter((each) => !has(each.address) && !listed.has(each.address.toLowerCase())).slice(0, SHOWN - matching.length);
  const option = (each: { name?: string; address: string }, testId: string) => (
    <button key={each.address} type="button" data-testid={testId} disabled={full} onClick={() => { add(each); setTyped(""); }}
      className="mt-1 flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[12.5px] hover:bg-state-hover disabled:opacity-50">
      <span className="font-medium">{each.name ?? each.address}</span>{each.name ? <span className="text-muted-foreground">{each.address}</span> : null}
    </button>
  );
  return (
    // noValidate: a name typed to look up isn't an address yet; Next checks the address itself.
    <form className={PANEL} data-testid="feed-recipients-form" noValidate
      onSubmit={(event) => {
        event.preventDefault();
        const address = typed.trim();
        const all = ADDRESS.test(address) && !has(address) && !full ? [...to, { address }] : to;
        if (all.length) onNext({ to: all, ...(note.trim() ? { note: note.trim() } : {}) });
      }}
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); onCancel(); } }}>
      <p className="mb-2 text-[13px]">{action.label} to</p>
      {to.length ? (
        <ul className="mb-2 flex flex-wrap gap-1.5" data-testid="feed-recipients">
          {to.map((each) => (
            <li key={each.address} className="inline-flex h-7 items-center gap-1 rounded-full border border-border px-2.5 text-[12.5px]">
              {each.name ?? each.address}
              <button type="button" aria-label={`Remove ${each.name ?? each.address}`} className="text-muted-foreground hover:text-foreground" onClick={() => setTo((list) => list.filter((entry) => entry.address !== each.address))}><Icon name="X" className="size-3" /></button>
            </li>
          ))}
        </ul>
      ) : null}
      <input value={typed} onChange={(event) => setTyped(event.target.value)} autoFocus type="email" placeholder="Name or address" aria-label="Recipient address"
        onKeyDown={(event) => { if (event.key === ",") { event.preventDefault(); addTyped(); } }}
        className={`${FIELD} w-full`} />
      {full ? <p className="mt-1 text-[12px] text-muted-foreground" data-testid="feed-recipients-full">{action.label} to at most {FEED_RECIPIENTS_MAX} people.</p> : null}
      {matching.map((each) => option(each, "feed-recipient-suggestion"))}
      {contacts.map((each) => option(each, "feed-recipient-contact"))}
      {lookup.note ? <p className="mt-1 text-[12px] text-muted-foreground" data-testid="feed-recipients-lookup-note">{lookup.note}</p> : null}
      <input value={note} onChange={(event) => setNote(event.target.value)} maxLength={2000} placeholder="Add a note (optional)" aria-label="Note" className={`${FIELD} mt-2 w-full`} />
      <div className="mt-2.5 flex justify-end gap-2">
        <button type="button" className={FEED_BTN} onClick={onCancel}>Cancel</button>
        <button type="submit" className={FEED_PRIMARY} data-testid="feed-recipients-next" disabled={!valid}>{action.label}…</button>
      </div>
    </form>
  );
}
