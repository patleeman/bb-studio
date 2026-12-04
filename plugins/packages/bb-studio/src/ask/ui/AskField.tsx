// The Ask field (design 6b): at the top of the Bot sidebar on every page,
// "Ask anything ⌘J". Focused, it drops down the recent asks (newest first:
// title, a line of the answer, age; a /btw ask shows the thread it was asked
// in); typing searches every ask. ↵ asks, ↑↓ then ↵ opens a recent one,
// ⌘↵ asks as a full thread, Esc closes. The answer opens where the user is
// (src/ask/ui/open.ts).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errorMessage } from "../../kit/format";
import { Icon } from "../../kit/ui/icon";
import { Popover, PopoverAnchor, PopoverContent } from "../../kit/ui/popover";
import { usePathname } from "../../kit/app/route";
import { useNow } from "../../kit/app/visible-poll";
import { shortAge } from "../../ui/conversations/model";
import { useCall } from "../../ui/live";
import type { AskView } from "../contract";
import { askPlace, openAsk } from "./open";
import { attachAskField } from "./state";
import { useAskList, useAskShortcut } from "./use-ask";

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

/** A row's second line: "Waiting for approval" while its agent waits on the user, "Kept as thread →" once kept, "in <thread>" for a /btw ask, else its answer's line. */
export function rowLine(ask: Pick<AskView, "origin" | "contextTitle" | "kept" | "summary" | "waiting">): string {
  if (ask.waiting === "approval") return "Waiting for approval";
  if (ask.waiting === "question") return "Waiting for your answer";
  if (ask.kept) return "Kept as thread →";
  if (ask.origin === "btw" && ask.contextTitle) return `in ${ask.contextTitle}`;
  return ask.summary;
}

/** A row's title: a /btw ask reads "btw: <question>". */
export function rowTitle(ask: Pick<AskView, "origin" | "title">): string {
  return ask.origin === "btw" ? `btw: ${ask.title}` : ask.title;
}

export interface AskFieldProps {
  activeThreadId?: string | null;
  /** Home, for an answer that has nowhere else to open. */
  goHome(): void;
  openThread(threadId: string): void;
}

export function AskField({ activeThreadId = null, goHome, openThread }: AskFieldProps) {
  const call = useCall();
  const pathname = usePathname();
  const now = useNow(60_000);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [cursor, setCursor] = useState(-1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const asks = useAskList(text, open);
  const modJ = useAskShortcut();
  const rows = useMemo(() => asks ?? [], [asks]);
  const searching = !!text.trim();

  useEffect(() => attachAskField({
    focus: () => {
      const input = inputRef.current;
      if (!input || !input.isConnected || input.getClientRects().length === 0) return false;
      input.focus();
      input.select();
      return true;
    },
  }), []);
  useEffect(() => setCursor(-1), [text]);

  const close = useCallback(() => { setOpen(false); setCursor(-1); setError(null); }, []);
  const place = () => askPlace(pathname, activeThreadId);
  const show = (ask: AskView) => {
    close();
    setText("");
    inputRef.current?.blur();
    void openAsk(ask, place(), { goHome, openThread });
  };
  const ask = async (asThread: boolean) => {
    const question = text.trim();
    if (!question || busy) return;
    setBusy(true); setError(null);
    const where = place();
    try {
      const started = await call("ask.start", { text: question, origin: "field", ...(asThread ? { asThread: true } : {}), ...(where.kind === "thread" ? { contextThreadId: where.threadId } : {}) });
      if (started.ask) show(started.ask);
      else { close(); setText(""); inputRef.current?.blur(); openThread(started.threadId); }
    } catch (caught) {
      setError(errorMessage(caught));
    } finally { setBusy(false); }
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); if (text) setText(""); else { close(); inputRef.current?.blur(); } return; }
    // The arrows are the dropdown's: the sidebar's own list keys don't see them.
    if (event.key === "ArrowDown") { event.preventDefault(); event.stopPropagation(); setOpen(true); setCursor((at) => Math.min(rows.length - 1, at + 1)); return; }
    if (event.key === "ArrowUp") { event.preventDefault(); event.stopPropagation(); setCursor((at) => Math.max(-1, at - 1)); return; }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (event.metaKey || event.ctrlKey) { void ask(true); return; }
      const picked = cursor >= 0 ? rows[cursor] : null;
      if (picked) show(picked);
      else void ask(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={(next) => { if (!next) close(); }}>
      <PopoverAnchor asChild>
        <label data-testid="ask-field" className="mb-2 flex h-8 cursor-text items-center gap-2 rounded-md border border-input bg-transparent px-2.5 text-[13px] text-muted-foreground focus-within:ring-1 focus-within:ring-ring">
          <Icon name={busy ? "Loading" : "Search"} className={busy ? "size-3.5 shrink-0 animate-spin motion-reduce:animate-none" : "size-3.5 shrink-0"} />
          <input ref={inputRef} value={text} placeholder="Ask anything" aria-label="Ask anything" maxLength={20_000}
            onChange={(event) => { setText(event.target.value); setOpen(true); }}
            onFocus={() => setOpen(true)}
            onKeyDown={onKeyDown}
            data-testid="ask-field-input"
            className="h-full min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground" />
          {open || modJ ? <kbd data-testid="ask-field-key" className="shrink-0 rounded border border-border px-1 font-sans text-[10.5px] font-medium text-muted-foreground">{open ? "esc" : isMac ? "⌘J" : "Ctrl+J"}</kbd> : null}
        </label>
      </PopoverAnchor>
      <PopoverContent side="bottom" align="start" sideOffset={6} data-testid="ask-dropdown" className="w-[360px] p-1.5"
        onOpenAutoFocus={(event) => event.preventDefault()} onCloseAutoFocus={(event) => event.preventDefault()}
        onInteractOutside={(event) => { if (event.target instanceof Node && inputRef.current?.parentElement?.contains(event.target)) event.preventDefault(); }}>
        <div className="flex items-center justify-between px-2.5 pt-1.5 pb-1 text-[11px] font-semibold tracking-wide text-muted-foreground">
          <span>{searching ? "ASKS" : "RECENT ASKS"}</span><span className="font-normal">{searching ? (asks ? `${rows.length} found` : "") : "type to search all"}</span>
        </div>
        {error ? <p role="alert" className="px-2.5 py-1.5 text-xs text-destructive">{error}</p> : null}
        <ul role="listbox" aria-label="Asks" className="flex flex-col">
          {rows.map((each, index) => (
            <li key={each.id} role="option" aria-selected={index === cursor} data-testid="ask-row"
              onMouseEnter={() => setCursor(index)} onMouseDown={(event) => event.preventDefault()} onClick={() => show(each)}
              className={`flex cursor-default items-start gap-2.5 rounded-md px-2.5 py-1.5 ${index === cursor ? "bg-state-hover" : ""}`}>
              <span aria-hidden className="w-4 pt-px text-center text-muted-foreground">{each.origin === "btw" ? "↳" : <Icon name="Search" className="inline size-3.5" />}</span>
              <span className="min-w-0 flex-1">
                <b className="block truncate text-[13px] font-medium text-foreground">{rowTitle(each)}</b>
                {rowLine(each) ? <span data-testid={each.waiting ? "ask-row-waiting" : undefined} className={`block truncate text-xs ${each.waiting ? "font-medium text-warning" : "text-muted-foreground"}`}>{rowLine(each)}</span> : null}
              </span>
              <span className="shrink-0 text-xs whitespace-nowrap text-muted-foreground">{shortAge(each.updatedAt, now)}</span>
            </li>
          ))}
          {asks && !rows.length ? <li className="px-2.5 py-2 text-xs text-muted-foreground">{searching ? "No ask matches. ↵ asks it." : "No asks yet."}</li> : null}
        </ul>
        <div className="mt-1 flex gap-3.5 border-t border-border px-2.5 pt-2 pb-1 text-xs text-muted-foreground">
          <span>↵ ask new</span><span>↑↓ open recent</span><span>{isMac ? "⌘↵" : "Ctrl+↵"} ask as thread</span>
        </div>
      </PopoverContent>
    </Popover>
  );
}
