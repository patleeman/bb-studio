// One ask, opened (Ask v1). Two layouts of the same thing:
// - "pane", Home's item pane (design 6a): the source line, the title, the
//   Used line and the answer laid out like an opened item; Keep as thread
//   (⌘↵), Copy (C), Close (Esc); follow-ups in the "Ask [Quick ⌄]" bar.
// - "tab", a workbench tab (6c): the thread it reads ("↳ reads: …"), the
//   question, the answer, the actions (Add to thread first in a thread) and
//   the follow-up bar.
import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage } from "../../kit/format";
import { Icon } from "../../kit/ui/icon";
import { isTypingTarget, keyInScope } from "../../ui/typing-target";
import { useCall } from "../../ui/live";
import { splitUsed } from "../answer";
import type { AskExchangeView } from "../contract";
import type { ApprovalView } from "../../worker-approvals";
import { ApprovalPanel, useResolve } from "../../ui/conversations/ApprovalCard";
import { AskFollowUp, choiceInput, type AskChoice } from "./AskFollowUp";
import { ExchangeAnswer, sourceLine, UsedLine } from "./AskAnswer";
import { useAskDetail } from "./use-ask";

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = isMac ? "⌘" : "Ctrl+";

/** The latest answer as plain text to copy: its body without the Used line. */
export function copyText(exchanges: readonly AskExchangeView[]): string {
  const last = exchanges.at(-1);
  return last ? splitUsed(last.answer).body.trim() : "";
}

function Key({ children }: { children: string }) {
  return <kbd className="ml-1.5 rounded border border-border px-1 font-sans text-[10.5px] font-medium text-muted-foreground">{children}</kbd>;
}

/** An approval the ask's agent waits on: BB's own Approve / Deny, here, since nobody else sees the ask's thread. */
function AskApproval({ askId, title, approval, after }: { askId: string; title: string; approval: ApprovalView; after(): void }) {
  const resolve = useResolve(askId, approval.id, after);
  return (
    <div className="mt-3">
      <ApprovalPanel worker={{ threadId: askId, title }} approval={approval} state={resolve.decided ?? approval.state} busy={resolve.busy} error={resolve.error}
        onDecide={(decision) => void resolve.decide(decision)} testId="ask-approval" />
    </div>
  );
}

const ACTION = "inline-flex h-[30px] items-center rounded-md px-2.5 text-[13px] font-medium text-foreground hover:bg-state-hover disabled:opacity-50";
const PRIMARY = "inline-flex h-[30px] items-center rounded-md bg-primary px-3 text-[13px] font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50";

export interface AskViewProps {
  id: string;
  layout: "pane" | "tab";
  /** The thread the tab sits beside: Add to thread posts there. */
  besideThreadId?: string | null;
  onClose?: () => void;
  /** Opens a thread (a kept ask, the thread it reads). */
  onOpenThread(threadId: string, title: string): void;
  /** A follow-up on another provider became a new ask: show that one. */
  onReplaced?(id: string): void;
}

export function AskView({ id, layout, besideThreadId = null, onClose, onOpenThread, onReplaced }: AskViewProps) {
  const call = useCall();
  const { detail, error: loadError, refresh } = useAskDetail(id);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const ask = detail?.ask ?? null;
  const exchanges = detail?.exchanges ?? [];
  const working = !!detail?.working || exchanges.some((each) => !each.done);
  const canAdd = layout === "tab" && !!besideThreadId && besideThreadId !== id && !ask?.kept;
  const added = !!besideThreadId && !!ask?.addedTo.includes(besideThreadId);

  useEffect(() => { setError(null); setNote(null); }, [id]);
  useEffect(() => { if (!note) return; const timer = setTimeout(() => setNote(null), 2_000); return () => clearTimeout(timer); }, [note]);
  // The answer streams in: keep the bottom in view while it grows.
  const answerLength = exchanges.reduce((sum, each) => sum + each.answer.length, 0);
  useEffect(() => {
    const box = scrollRef.current;
    if (!box || exchanges.length < 2) return;
    box.scrollTop = box.scrollHeight;
  }, [answerLength, exchanges.length]);

  const act = useCallback(async (work: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await work(); } catch (caught) { setError(errorMessage(caught)); } finally { setBusy(false); }
  }, []);
  const keep = useCallback(() => act(async () => {
    const kept = await call("ask.keep", { id });
    onOpenThread(kept.threadId, ask?.title ?? "Ask");
    onClose?.();
  }), [act, call, id, ask?.title, onOpenThread, onClose]);
  const copy = useCallback(() => {
    const text = copyText(exchanges);
    if (!text) return;
    void navigator.clipboard?.writeText(text).then(() => setNote("Copied."), () => setError("Couldn't copy."));
  }, [exchanges]);
  const addToThread = useCallback(() => act(async () => {
    if (!besideThreadId) return;
    await call("ask.addToThread", { id, threadId: besideThreadId });
    setNote("Added to the thread.");
  }), [act, call, id, besideThreadId]);
  const send = useCallback(async (text: string, choice: AskChoice) => {
    const sent = await call("ask.send", { id, text, ...choiceInput(choice) });
    if (sent.ask.id !== id) onReplaced?.(sent.ask.id);
  }, [call, id, onReplaced]);

  // The pane's and tab's keys, while focus is in it (or nowhere): ⌘↵, C, Esc.
  const latest = useRef({ keep, copy, addToThread, canAdd, onClose, busy });
  latest.current = { keep, copy, addToThread, canAdd, onClose, busy };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !keyInScope(event.target, rootRef.current)) return;
      const now = latest.current;
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        if (isTypingTarget(event) || now.busy) return;
        event.preventDefault();
        void (now.canAdd ? now.addToThread() : now.keep());
        return;
      }
      if (isTypingTarget(event) || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "Escape" && now.onClose) { event.preventDefault(); now.onClose(); return; }
      if (event.key.toLowerCase() === "c" && !event.shiftKey) { event.preventDefault(); now.copy(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const first = exchanges[0] ?? null;
  const later = exchanges.slice(1);
  const firstUsed = first ? splitUsed(first.answer).used : null;
  const failed = loadError && !detail ? loadError : null;

  const actions = (
    <footer data-testid="ask-actions" className="flex flex-wrap items-center gap-0.5 px-3.5 py-2.5 pl-5">
      {canAdd ? (
        <button type="button" data-testid="ask-add-to-thread" className={PRIMARY} disabled={busy || working || !exchanges.length} onClick={() => void addToThread()}>
          {added ? "Added to thread" : "Add to thread"}<Key>{`${MOD}↵`}</Key>
        </button>
      ) : null}
      {ask?.kept ? (
        <button type="button" data-testid="ask-open-kept" className={canAdd ? ACTION : PRIMARY} onClick={() => onOpenThread(id, ask.title)}>Open thread</button>
      ) : (
        <button type="button" data-testid="ask-keep" className={canAdd ? ACTION : PRIMARY} disabled={busy || !ask} onClick={() => void keep()}>
          Keep as thread{canAdd ? null : <Key>{`${MOD}↵`}</Key>}
        </button>
      )}
      <button type="button" data-testid="ask-copy" className={ACTION} disabled={!copyText(exchanges)} onClick={copy}>Copy<Key>C</Key></button>
      {onClose ? <button type="button" data-testid="ask-close" className={ACTION} onClick={onClose}>Close<Key>Esc</Key></button> : null}
      {note ? <span role="status" className="ml-2 text-xs text-muted-foreground">{note}</span> : null}
      {error ? <span role="alert" className="ml-2 text-xs text-destructive">{error}</span> : null}
    </footer>
  );

  return (
    <div ref={rootRef} data-testid={`ask-${layout}`} data-ask-id={id} className="@container flex min-h-0 flex-1 flex-col">
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
        {layout === "pane" ? (
          <header className="px-5 pt-3.5">
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span aria-hidden className="grid size-[18px] place-items-center rounded-[5px] bg-muted"><Icon name="Search" className="size-3" /></span>
              <span data-testid="ask-source" className="truncate">{ask ? sourceLine(ask, first?.tools ?? []) : "Ask"}</span>
              {working ? <Icon name="Loading" className="ml-auto size-3 animate-spin motion-reduce:animate-none" /> : null}
            </div>
            <h1 data-testid="ask-title" className="mt-2 text-lg font-semibold leading-snug text-foreground">{ask?.title ?? ""}</h1>
            <UsedLine used={firstUsed ?? ask?.used ?? null} />
          </header>
        ) : (
          <header className="px-5 pt-3.5">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span data-testid="ask-source" className="truncate">{ask ? sourceLine(ask, first?.tools ?? []) : "Ask"}</span>
              {ask?.contextThreadId ? (
                <button type="button" data-testid="ask-reads" onClick={() => onOpenThread(ask.contextThreadId!, ask.contextTitle ?? "Thread")}
                  className="inline-flex h-6 max-w-[16rem] items-center gap-1 truncate rounded-full bg-muted px-2.5 text-xs text-muted-foreground hover:text-foreground">
                  ↳ reads: {ask.contextTitle ?? "this thread"}
                </button>
              ) : null}
              {working ? <Icon name="Loading" className="ml-auto size-3 animate-spin motion-reduce:animate-none" /> : null}
            </div>
            {first ? <div className="mt-3 flex justify-end"><p data-testid="ask-question" className="max-w-[85%] rounded-[10px] bg-muted px-3 py-1.5 text-[13px] whitespace-pre-wrap text-foreground">{first.question}</p></div> : null}
            <UsedLine used={firstUsed} />
          </header>
        )}
        <div className="px-5 pt-1 pb-4">
          {failed ? <p role="alert" className="mt-3 text-[13px] text-destructive">{failed}</p> : null}
          {!detail && !failed ? <p className="mt-3 text-[13px] text-muted-foreground">Loading…</p> : null}
          {first ? <ExchangeAnswer exchange={first} showUsed={false} /> : null}
          {later.map((exchange, index) => (
            <div key={index} className="mt-4">
              <div className="flex justify-end"><p className="max-w-[85%] rounded-[10px] bg-muted px-3 py-1.5 text-[13px] whitespace-pre-wrap text-foreground">{exchange.question}</p></div>
              <ExchangeAnswer exchange={exchange} />
            </div>
          ))}
          {working ? detail?.waiting.approvals.map((approval) => <AskApproval key={approval.id} askId={id} title={ask?.title ?? "Ask"} approval={approval} after={refresh} />) : null}
          {working && detail?.waiting.question ? (
            <p data-testid="ask-question-waiting" className="mt-3 flex items-center gap-2 text-[13px] text-muted-foreground">
              Waiting for your answer
              <button type="button" className={ACTION} onClick={() => onOpenThread(id, ask?.title ?? "Ask")}>Open thread</button>
            </p>
          ) : null}
        </div>
      </div>
      {/* Pinned under the answer, so a long one keeps them in reach. */}
      <div className="shrink-0 border-t border-border">{actions}</div>
      {ask?.kept ? null : <AskFollowUp send={send} onKeep={() => void keep()} label={layout === "pane" ? "Follow up" : "Ask a follow-up"} />}
    </div>
  );
}
