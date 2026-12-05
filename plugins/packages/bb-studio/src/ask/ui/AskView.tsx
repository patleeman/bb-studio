// One Instant chat in a pane: Home's item pane ("Ask … about this", Instant)
// or a /btw tab beside a thread. Its header is Studio's: the source line
// (ϟ Instant · model · tools), the title, "↳ reads: <thread>" and the actions
// (Add to thread beside a thread, Hand off to thread, Copy, Close). Handed
// off, the chat is a thread: it opens in the main area. Under it is BB's own chat
// for the ask's thread (ThreadChat): the messages, streamed by BB, and the
// thread's real composer, whose model picker shows the routed model, and
// whose approval stack answers what the ask's agent asks. BB Studio's run lock
// refuses another model, reasoning level or a higher permission on the chat
// until Hand off; the composer shows the server's plain reason ("This chat's
// settings are locked, so …").
import { ThreadChat } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage } from "../../kit/format";
import { Icon } from "../../kit/ui/icon";
import { isTypingTarget } from "../../ui/typing-target";
import { useCall } from "../../ui/live";
import { splitUsed } from "../answer";
import type { AskExchangeView } from "../contract";
import { sourceLine } from "./AskAnswer";
import { HAND_OFF_HINT } from "./Handoff";
import { invalidateAskInfo } from "./use-ask";
import { takeAskOpened } from "./state";
import { useAsk } from "./use-ask";

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = isMac ? "⌘" : "Ctrl+";

/** The latest finished answer as plain text to copy: its body without the Used line. */
export function copyText(exchanges: readonly AskExchangeView[]): string {
  const last = [...exchanges].reverse().find((each) => each.done && each.answer);
  return last ? splitUsed(last.answer).body.trim() : "";
}

/** Whether a key belongs to this view: focus is inside it and it's on screen (a hidden tab or a covered pane gets none). */
export function viewHasKeys(root: HTMLElement | null, doc: Document = document): boolean {
  if (!root || doc.visibilityState === "hidden") return false;
  const active = doc.activeElement;
  if (!active || !root.contains(active)) return false;
  return typeof root.checkVisibility === "function" ? root.checkVisibility() : root.getClientRects().length > 0;
}

function Key({ children }: { children: string }) {
  return <kbd className="ml-1.5 rounded border border-border px-1 font-sans text-[10.5px] font-medium text-muted-foreground">{children}</kbd>;
}

const ACTION = "inline-flex h-[30px] items-center rounded-md px-2.5 text-[13px] font-medium text-foreground hover:bg-state-hover disabled:opacity-50";
const PRIMARY = "inline-flex h-[30px] items-center rounded-md bg-primary px-3 text-[13px] font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50";

export interface AskViewProps {
  id: string;
  layout: "pane" | "tab";
  /** The thread the tab sits beside: Add to thread posts there. */
  besideThreadId?: string | null;
  onClose?: () => void;
  /** Opens a thread (a handed-off chat, the thread it reads). */
  onOpenThread(threadId: string, title: string): void;
}

export function AskView({ id, layout, besideThreadId = null, onClose, onOpenThread }: AskViewProps) {
  const call = useCall();
  const { detail, error: loadError } = useAsk(id);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const ask = detail?.ask ?? null;
  const exchanges = detail?.exchanges ?? [];
  const working = !!detail?.working;
  const canAdd = layout === "tab" && !!besideThreadId && besideThreadId !== id && !ask?.kept;
  const added = !!besideThreadId && !!ask?.addedTo.includes(besideThreadId);
  const copyable = copyText(exchanges);
  const chatId = ask?.kept ? ask.keptThreadId ?? id : id;

  useEffect(() => { setError(null); setNote(null); }, [id]);
  useEffect(() => { if (!note) return; const timer = setTimeout(() => setNote(null), 2_000); return () => clearTimeout(timer); }, [note]);
  // Just opened by the user (/btw, Home's Ask): the view takes the focus once, so its keys work at once.
  // Mounted again (a tab switched back to, a remount), it leaves the focus where it is.
  useEffect(() => { if (takeAskOpened(id)) rootRef.current?.focus({ preventScroll: true }); }, [id]);

  const act = useCallback(async (work: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await work(); } catch (caught) { setError(errorMessage(caught)); } finally { setBusy(false); }
  }, []);
  const handOff = useCallback(() => act(async () => {
    const result = await call("ask.handOff", { id });
    invalidateAskInfo(id);
    // A Work thread now (this chat, or a new one seeded with it): it continues in the main area.
    onOpenThread(result.threadId, ask?.title ?? "Thread");
    onClose?.();
  }), [act, call, id, ask?.title, onOpenThread, onClose]);
  const copy = useCallback(() => {
    if (!copyable) return;
    void navigator.clipboard?.writeText(copyable).then(() => setNote("Copied"), () => setError("Couldn't copy."));
  }, [copyable]);
  const addToThread = useCallback(() => act(async () => {
    if (!besideThreadId) return;
    await call("ask.addToThread", { id, threadId: besideThreadId });
    setNote("Added to the thread");
  }), [act, call, id, besideThreadId]);

  // ⌘↵ (Add to thread), ⌥⌘↵ (Hand off), C and Esc, only while focus is inside this view and it's on screen; never while typing (the composer keeps its own keys).
  const latest = useRef({ handOff, copy, addToThread, canAdd, onClose, busy, working, kept: !!ask?.kept });
  latest.current = { handOff, copy, addToThread, canAdd, onClose, busy, working, kept: !!ask?.kept };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isTypingTarget(event) || !viewHasKeys(rootRef.current)) return;
      const now = latest.current;
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.shiftKey) {
        // Mid-turn there's nothing to add yet, and a hand-off waits for the turn to end.
        if (now.busy || now.working) return;
        if (event.altKey ? now.kept : !now.canAdd) return;
        event.preventDefault();
        void (event.altKey ? now.handOff() : now.addToThread());
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "Escape" && now.onClose) { event.preventDefault(); now.onClose(); return; }
      if (event.key.toLowerCase() === "c" && !event.shiftKey) { event.preventDefault(); now.copy(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const failed = loadError && !detail ? loadError : null;

  return (
    <div ref={rootRef} tabIndex={-1} data-testid={`ask-${layout}`} data-ask-id={id} className="flex min-h-0 flex-1 flex-col outline-none">
      <header className="shrink-0 border-b border-border px-5 pt-3.5">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span aria-hidden className="grid size-[18px] place-items-center rounded-[5px] bg-muted"><Icon name="Zap" className="size-3" /></span>
          <span data-testid="ask-source" className="truncate">{ask ? sourceLine(ask) : "Ask"}</span>
          {ask?.contextThreadId ? (
            <button type="button" data-testid="ask-reads" onClick={() => onOpenThread(ask.contextThreadId!, ask.contextTitle ?? "Thread")}
              className="inline-flex h-6 max-w-[16rem] items-center gap-1 truncate rounded-full bg-muted px-2.5 text-xs text-muted-foreground hover:text-foreground">
              ↳ reads: {ask.contextTitle ?? "this thread"}
            </button>
          ) : null}
          {working ? <Icon name="Loading" className="ml-auto size-3 animate-spin motion-reduce:animate-none" /> : null}
        </div>
        <h1 data-testid="ask-title" className="mt-2 text-lg font-semibold leading-snug text-foreground">{ask?.title ?? ""}</h1>
        {failed ? <p role="alert" className="mt-2 text-[13px] text-destructive">{failed}</p> : null}
        <footer data-testid="ask-actions" className="-ml-2.5 flex flex-wrap items-center gap-0.5 py-2">
          {canAdd ? (
            <button type="button" data-testid="ask-add-to-thread" className={PRIMARY} disabled={busy || working || !copyable} onClick={() => void addToThread()}>
              {added ? "Added to thread" : "Add to thread"}<Key>{`${MOD}↵`}</Key>
            </button>
          ) : null}
          {ask?.kept ? (
            <button type="button" data-testid="ask-open-kept" className={canAdd ? ACTION : PRIMARY} onClick={() => onOpenThread(ask.keptThreadId ?? id, ask.title)}>Open thread</button>
          ) : (
            <button type="button" data-testid="ask-hand-off" className={canAdd ? ACTION : PRIMARY} disabled={busy || working || !ask} onClick={() => void handOff()}>
              Hand off to thread<Key>{HAND_OFF_HINT}</Key>
            </button>
          )}
          <button type="button" data-testid="ask-copy" className={ACTION} disabled={!copyable} onClick={copy}>Copy<Key>C</Key></button>
          {onClose ? <button type="button" data-testid="ask-close" className={ACTION} onClick={onClose}>Close<Key>Esc</Key></button> : null}
          {note ? <span role="status" className="ml-2 text-xs text-muted-foreground">{note}</span> : null}
          {error ? <span role="alert" className="ml-2 text-xs text-destructive">{error}</span> : null}
        </footer>
      </header>
      <div data-testid="ask-chat" className="relative min-h-0 flex-1">
        {/* Handed off: the thread it became (itself, or a new one seeded with it), never an archived chat. */}
        <ThreadChat key={chatId} threadId={chatId} variant="compact" />
      </div>
    </div>
  );
}
