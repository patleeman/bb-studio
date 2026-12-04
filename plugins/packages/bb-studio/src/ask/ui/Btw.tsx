// /btw in a thread's composer (Ask v1): "/btw <question>" asks on the side.
// The question goes to an ask that reads the thread, opened in a workbench
// tab beside it, and the thread gets nothing. BB has no hook before a
// composer sends (message.dispatch only holds or rejects a sent turn), so
// this banner, mounted in every thread composer, takes the Enter that would
// send a /btw draft: a capture listener on the window, for keys typed in
// its own composer only. The banner shows what Enter will do; the send
// menu's "Ask on the side" does the same for any draft.
import { useComposer } from "@get-bb/plugin-sdk/app";
import { useEffect, useRef, useState } from "react";
import { errorMessage } from "../../kit/format";
import { Icon } from "../../kit/ui/icon";
import { STUDIO_PLUGIN } from "../../tab-kinds";
import { openStudioTab } from "../../ui/tab-open";
import { useCall } from "../../ui/live";
import { isBtwDraft, parseBtw } from "../answer";
import { ASK_TAB } from "./open";
import { markAskOpened } from "./state";

/** How far up from the banner to look for its composer's editor. */
const COMPOSER_DEPTH = 10;

/** The element holding both the banner and its composer's editor: keys typed inside it are this composer's. */
export function composerOf(banner: Element | null): Element | null {
  let node = banner?.parentElement ?? null;
  for (let depth = 0; node && depth < COMPOSER_DEPTH; depth++, node = node.parentElement) {
    if (node.querySelector('[contenteditable="true"], textarea')) return node;
  }
  return null;
}

/** BB's composer marks its open @-mention, / command or plugin popup this way (in the composer, or in a drawer on a small screen). */
const COMPOSER_MENU = "[data-promptbox-typeahead-menu]";

/** Whether the composer's menu is open: Enter then picks from it, not /btw. */
export function composerMenuOpen(root: Element | null, doc: Document = document): boolean {
  return !!root?.querySelector(COMPOSER_MENU) || !!doc.querySelector(`[role="dialog"] ${COMPOSER_MENU}`);
}

/** The ranges the composer paints for a /btw draft: the "/btw" itself. */
export function btwMatch(text: string): { from: number; to: number }[] {
  const match = /^(\s*)(\/btw)(?=\s|$)/i.exec(text);
  return match ? [{ from: match[1]!.length, to: match[1]!.length + match[2]!.length }] : [];
}

type Start = (input: { text: string; contextThreadId: string; origin: "btw" }) => Promise<{ ask: { id: string; title: string } | null; threadId: string }>;

/** Asks `question` beside `threadId` and opens its tab there. */
export async function askOnTheSide(start: Start, threadId: string, question: string, open: typeof openStudioTab = openStudioTab): Promise<string> {
  const started = await start({ text: question, contextThreadId: threadId, origin: "btw" });
  markAskOpened(started.threadId);
  await open({ pluginId: STUDIO_PLUGIN, tabId: ASK_TAB, params: { id: started.threadId }, title: started.ask?.title ?? "Ask" }, { threadId }).catch(() => false);
  return started.threadId;
}

export function BtwBanner() {
  const composer = useComposer();
  const call = useCall();
  const threadId = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const ref = useRef<HTMLSpanElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const text = composer.text;
  const btw = !!threadId && isBtwDraft(text);
  const question = btw ? parseBtw(text) : null;

  const latest = useRef({ composer, threadId, question, busy });
  latest.current = { composer, threadId, question, busy };
  const send = useRef(async () => {});
  send.current = async () => {
    const now = latest.current;
    if (!now.threadId || !now.question || now.busy) return;
    setBusy(true); setError(null);
    try {
      await askOnTheSide((input) => call("ask.start", input), now.threadId, now.question);
      now.composer.replace({ text: "", mentions: [] });
    } catch (caught) { setError(errorMessage(caught)); } finally { setBusy(false); }
  };

  useEffect(() => {
    if (!btw) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Enter" || event.shiftKey || event.altKey || event.isComposing || event.keyCode === 229) return;
      const root = composerOf(ref.current);
      if (!root || !(event.target instanceof Node) || !root.contains(event.target)) return;
      if (composerMenuOpen(root)) return;
      // A /btw draft never goes to the thread: with no question yet, Enter does nothing.
      event.preventDefault();
      event.stopImmediatePropagation();
      void send.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [btw]);
  useEffect(() => { if (!btw) setError(null); }, [btw]);

  return (
    <span ref={ref} className={btw ? "block" : "hidden"} data-testid="btw-banner-root">
      {btw ? (
        <span data-testid="btw-banner" className="mb-1.5 flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-1.5 text-xs text-muted-foreground">
          <span aria-hidden>↳</span>
          <span className="min-w-0 flex-1 truncate">{error ?? (question ? "Not sent to this thread" : "No question yet")}</span>
          {busy ? <Icon name="Loading" className="size-3 animate-spin motion-reduce:animate-none" /> : null}
          <button type="button" data-testid="btw-ask" disabled={!question || busy} onClick={() => void send.current()}
            className="inline-flex h-6 items-center gap-1 rounded-[5px] bg-muted px-2 font-medium text-foreground disabled:opacity-50">
            Ask on the side<kbd className="rounded border border-border px-1 font-sans text-[10.5px]">↵</kbd>
          </button>
        </span>
      ) : null}
    </span>
  );
}
