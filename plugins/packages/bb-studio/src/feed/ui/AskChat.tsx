// Ask about this, under the reading pane: "Ask [thread ▾] about this…".
// The question goes to the item's owner by default (else Main), with the
// item as a fenced data block (feed.ask); the answer streams in place
// (feed.ask.reply, polled until the turn ends). When the answer's turn
// changed the item's draft (a feed_update replaces the payload; the user's
// own edits only ever touch item.edits), the pane highlights the change and
// this offers Keep the edit or Undo the edit.
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { Icon } from "../../kit/ui/icon";
import { errorMessage } from "../../kit/format";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "../../kit/ui/dropdown-menu";
import { useCall } from "../../ui/live";
import type { FeedAskTarget, FeedItem } from "../contract";
import { editValue } from "./renderers";
import { markAskOpened, showHomeAsk } from "../../ask/ui/state";

/** "ϟ Instant" in the picker: an Instant chat about the item (src/ask), its answer in the pane, not a thread's. */
const QUICK = "quick";

/** What an Instant chat reads about the item: its kind, publisher, title and payload (clipped). */
/** ask.start takes at most 8,000 characters about the item. */
const ABOUT_MAX = 8_000;

export function aboutItem(item: FeedItem): string {
  const payload = JSON.stringify(item.payload ?? {});
  const text = [`${KIND_NOUN[item.kind] ?? item.kind} from ${item.publisher.title}: ${item.title}`, payload.length > 6_000 ? `${payload.slice(0, 6_000)}…` : payload].join("\n\n");
  return text.length > ABOUT_MAX ? `${text.slice(0, ABOUT_MAX - 1)}…` : text;
}

const POLL_MS = 1_000;
/** After the answer is done, how long its turn's change to the draft may take to arrive here. */
const SETTLE_MS = 5_000;
/** How long an answer may take before the chat stops waiting (the conversation still has it). */
const GIVE_UP_MS = 10 * 60_000;

interface AskThread { threadId: string; title: string; role: "owner" | "main" | "recent" }
interface Exchange { question: string; threadId: string; title: string; askId: string; text: string; done: boolean; error: string | null }

/** The draft as the pane shows it for draft.body (with the user's edits), or null. */
export function draftOf(item: FeedItem): string | null {
  const body = publishedDraft(item);
  return body == null ? null : editValue(item.edits, "draft.body", body);
}

/** The draft as its publisher last wrote it: only an update from the agent changes this. */
function publishedDraft(item: FeedItem): string | null {
  const draft = (item.payload as { draft?: { body?: string } }).draft;
  return draft ? draft.body ?? "" : null;
}

const KIND_NOUN: Partial<Record<FeedItem["kind"], string>> = { email: "email", event: "meeting", invite: "invite", task: "task", github_pr: "pull request", decision: "decision" };

export interface AskChatProps {
  item: FeedItem;
  inputRef: RefObject<HTMLInputElement | null>;
  /** The draft before the agent's edit, while the user hasn't kept or undone it; the pane highlights the change. */
  onEditShown(before: string | null): void;
  onOpenThread(threadId: string, title: string): void;
}

export function AskChat({ item, inputRef, onEditShown, onOpenThread }: AskChatProps) {
  const call = useCall();
  const [target, setTarget] = useState<FeedAskTarget | null>(null);
  const [threads, setThreads] = useState<AskThread[]>([]);
  const [singleThread, setSingleThread] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const [question, setQuestion] = useState("");
  const [exchange, setExchange] = useState<Exchange | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The agent's edit on show: the draft before the question, and as the answer left it.
  const [edit, setEdit] = useState<{ before: string; after: string } | null>(null);
  // The draft when the question went: as shown, and as published.
  const asked = useRef<{ shown: string; published: string } | null>(null);
  // From the answer's end, for a moment: the draft as it was asked about, watched for the turn's change.
  const [watching, setWatching] = useState<{ shown: string; published: string } | null>(null);
  const draft = draftOf(item);
  const published = publishedDraft(item);

  const load = useCallback(() => {
    let live = true;
    void call("feed.ask.threads", { id: item.id }).then((answer) => {
      if (!live) return;
      const isSingle = !!answer.singleThread;
      setSingleThread(isSingle);
      setTarget(answer.target);
      setThreads(answer.threads);
      setPicked((current) => {
        if (current && !(isSingle && current === "new")) return current;
        return answer.target.threadId ?? (isSingle ? answer.threads.find((each) => each.role === "main")?.threadId ?? null : "new");
      });
    }, (caught: unknown) => { if (live) setError(errorMessage(caught)); });
    return () => { live = false; };
  }, [call, item.id]);
  useEffect(() => {
    setPicked(null); setSingleThread(false); setExchange(null); setEdit(null); setError(null); setQuestion("");
    asked.current = null;
    setWatching(null);
    return load();
  }, [load]);

  // The answer, polled until the turn that answers it ends.
  useEffect(() => {
    if (!exchange || exchange.done || exchange.error) return;
    const started = Date.now();
    let live = true;
    const timer = setInterval(() => {
      void call("feed.ask.reply", { threadId: exchange.threadId, askId: exchange.askId }).then((reply) => {
        if (!live) return;
        const late = !reply.done && Date.now() - started > GIVE_UP_MS;
        setExchange((current) => current && current.askId === exchange.askId ? { ...current, text: reply.text, done: reply.done || late, error: late ? "Still working: open the conversation to follow it." : null } : current);
      }, () => {});
    }, POLL_MS);
    return () => { live = false; clearInterval(timer); };
  }, [call, exchange?.askId, exchange?.done, exchange?.error]); // eslint-disable-line react-hooks/exhaustive-deps

  // When the answer is done, watch the draft for a moment: its turn's change may arrive after the answer.
  useEffect(() => {
    if (!exchange?.done || !asked.current) return;
    setWatching(asked.current);
    asked.current = null;
  }, [exchange?.done]);
  useEffect(() => {
    if (!watching) return;
    const timer = setTimeout(() => setWatching(null), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [watching]);
  // The agent's edit to keep or undo: the published draft changed. The user's own edit ends the watch.
  useEffect(() => {
    if (!watching || draft == null || published == null || draft === watching.shown) return;
    setWatching(null);
    if (published === watching.published) return;
    setEdit({ before: watching.shown, after: draft });
    onEditShown(watching.shown);
  }, [watching, draft, published, onEditShown]);

  const settle = useCallback(() => { setEdit(null); onEditShown(null); }, [onEditShown]);
  // Once the draft moves on from the agent's version (the user edits it), Undo no longer applies.
  useEffect(() => { if (edit && draft !== edit.after) settle(); }, [draft, edit, settle]);
  const undoEdit = () => {
    if (!edit) return;
    const { before } = edit;
    settle();
    void call("feed.edit", { id: item.id, edits: { "draft.body": before } }).catch((caught: unknown) => setError(errorMessage(caught)));
  };

  const ask = async () => {
    const text = question.trim();
    if (!text) return;
    setError(null);
    if (edit) settle();
    setWatching(null);
    if (picked === QUICK) {
      try {
        const sent = await call("ask.start", { text, about: aboutItem(item), origin: "item" });
        setQuestion("");
        markAskOpened(sent.threadId);
        showHomeAsk(sent.threadId);
      } catch (caught) { setError(errorMessage(caught)); }
      return;
    }
    asked.current = draft != null && published != null ? { shown: draft, published } : null;
    try {
      const sent = await call("feed.ask", { id: item.id, question: text, ...(picked && picked !== target?.threadId ? { threadId: picked } : {}) });
      setQuestion("");
      setExchange({ question: text, threadId: sent.threadId, title: sent.title, askId: sent.askId, text: "", done: false, error: null });
      if (picked === "new") { setPicked(sent.threadId); setThreads((list) => [...list, { threadId: sent.threadId, title: sent.title, role: "recent" }]); }
    } catch (caught) {
      asked.current = null;
      setError(errorMessage(caught));
    }
  };

  const setDefault = (threadId: string | null) => {
    void call("feed.ask.default", { botId: item.botId, scope: { publisher: { type: item.publisher.type, id: item.publisher.id } }, threadId })
      .then(() => load(), (caught: unknown) => setError(errorMessage(caught)));
  };

  const name = (threadId: string | null) => threadId === QUICK ? "ϟ Instant" : threadId === "new" ? "New conversation" : threads.find((each) => each.threadId === threadId)?.title ?? (threadId === target?.threadId ? target?.title : null) ?? "Main";
  const talking = exchange ? exchange.title : name(picked);
  const noun = KIND_NOUN[item.kind] ?? "item";
  const owner = threads.find((each) => each.role === "owner");
  const recent = threads.filter((each) => each.role === "recent");
  const main = threads.find((each) => each.role === "main");

  return (
    <section aria-label="Ask about this" data-testid="home-ask" className="shrink-0 border-t border-border bg-background/60 px-5 pt-2.5 pb-3.5">
      <div className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
        <Icon name="MessageSquare" className="size-3.5" />
        <span className="truncate">{exchange ? `Talking to ${talking} about this ${noun}` : `Ask ${talking} about this ${noun}`}</span>
        {exchange ? (
          <button type="button" className="ml-auto inline-flex items-center gap-1 text-primary hover:underline" data-testid="home-ask-open" onClick={() => onOpenThread(exchange.threadId, exchange.title)}>
            <Icon name="ExternalLink" className="size-3" />Open in conversation
          </button>
        ) : null}
      </div>

      {exchange ? (
        <div className="max-h-56 overflow-y-auto" data-testid="home-ask-exchange">
          <div className="flex justify-end"><p className="max-w-[80%] rounded-[10px] bg-muted px-3 py-1.5 text-[13px]">{exchange.question}</p></div>
          <div className="mt-2 flex gap-2">
            <span aria-hidden className="grid size-[22px] shrink-0 place-items-center rounded-full bg-primary/20 text-[11px] text-primary">{initials(exchange.title)}</span>
            <div className="min-w-0 text-[13px] leading-relaxed whitespace-pre-wrap" data-testid="home-ask-answer">
              {exchange.text || (exchange.done ? "" : <span className="text-muted-foreground">Thinking…</span>)}
              {!exchange.done && exchange.text ? <span aria-hidden className="ml-0.5 inline-block h-3.5 w-[7px] translate-y-0.5 bg-primary/80" /> : null}
              {exchange.error ? <p className="mt-1 text-xs text-muted-foreground">{exchange.error}</p> : null}
              {edit ? (
                <div className="mt-2 flex gap-1.5" data-testid="home-ask-edit">
                  <button type="button" className="inline-flex h-[26px] items-center gap-1.5 rounded-md bg-primary/15 px-2.5 text-xs font-semibold text-primary" onClick={settle}><Icon name="Check" className="size-3" />Keep the edit</button>
                  <button type="button" className="inline-flex h-[26px] items-center rounded-md bg-muted px-2.5 text-xs font-medium text-muted-foreground hover:text-foreground" onClick={undoEdit} data-testid="home-ask-undo-edit">Undo the edit</button>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
      {error ? <p role="alert" className="mt-2 text-xs text-destructive">{error}</p> : null}

      <form className="mt-2.5 flex h-[38px] items-center gap-2 rounded-lg border border-border bg-card pr-1.5 pl-3 text-[13px] text-muted-foreground focus-within:ring-2 focus-within:ring-ring"
        onSubmit={(event) => { event.preventDefault(); void ask(); }}>
        <span>Ask</span>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className="inline-flex h-6 items-center gap-1 rounded-[5px] bg-muted px-2 text-xs font-medium text-foreground" data-testid="home-ask-picker">
              {name(picked)}<Icon name="ChevronDown" className="size-3" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {owner ? <DropdownMenuItem onSelect={() => setPicked(owner.threadId)}>{owner.title}<span className="ml-3 text-[11px] text-muted-foreground">owns this</span></DropdownMenuItem> : null}
            {main ? <DropdownMenuItem onSelect={() => setPicked(main.threadId)}>Main</DropdownMenuItem> : null}
            {recent.length ? <><DropdownMenuSeparator /><DropdownMenuLabel className="text-[11px] text-muted-foreground">Recent</DropdownMenuLabel></> : null}
            {recent.map((each) => <DropdownMenuItem key={each.threadId} onSelect={() => setPicked(each.threadId)}>{each.title}</DropdownMenuItem>)}
            <DropdownMenuSeparator />
            {singleThread ? null : <DropdownMenuItem onSelect={() => setPicked("new")} data-testid="home-ask-new">New conversation</DropdownMenuItem>}
            <DropdownMenuItem onSelect={() => setPicked(QUICK)} data-testid="home-ask-quick">ϟ Instant</DropdownMenuItem>
            {picked && picked !== "new" && picked !== QUICK ? (
              <DropdownMenuItem onSelect={() => setDefault(picked)} data-testid="home-ask-default">Always ask {name(picked)} about {item.publisher.title}</DropdownMenuItem>
            ) : null}
            {target?.via === "publisher" ? <DropdownMenuItem onSelect={() => setDefault(null)}>Forget the default for {item.publisher.title}</DropdownMenuItem> : null}
          </DropdownMenuContent>
        </DropdownMenu>
        <input ref={inputRef} value={question} onChange={(event) => setQuestion(event.target.value)} placeholder="about this…" aria-label="Ask about this" maxLength={4000}
          onKeyDown={(event) => {
            if (event.key === "Escape") { event.preventDefault(); event.currentTarget.blur(); }
            // ⌘↵ sends the question, as ↵ does; it never reaches Home's ⌘↵ (the item's main action).
            else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); }
          }}
          data-testid="home-ask-input" className="h-full min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground" />
        <kbd className="rounded border border-border px-1 font-sans text-[10.5px]">↵</kbd>
        <button type="submit" aria-label="Ask" disabled={!question.trim()} className="grid size-[26px] place-items-center rounded-md bg-muted text-muted-foreground enabled:hover:text-foreground disabled:opacity-50">
          <Icon name="ArrowRight" className="size-3.5" />
        </button>
      </form>
    </section>
  );
}

const initials = (title: string) => title.trim()[0]?.toUpperCase() ?? "?";
