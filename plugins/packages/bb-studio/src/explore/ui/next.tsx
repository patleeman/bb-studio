// The Next row at the end of a reply (`::next{summary="…" result="…" reply="…" btw="…" do="…"}`):
// a 5-second briefing card (Summary, Result, keyboard-numbered Reply / Ask for,
// and actionable By the way items). Each message logs its suggestions once as
// shown, and every click, so `bb studio pages explore stats` can tell which
// kinds earn their place. On a read-only thread (worker, mirrored, finished)
// the row isn't drawn.
import type { PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import { useEffect, useMemo, useRef } from "react";
import { toast } from "sonner";
import { Icon } from "../../kit/ui/index";
import { isTypingTarget } from "../../kit/ui/typing-target";
import { CHAT_CARD_ICON_BUTTON, ChatCard, ChatCardHeader } from "../../kit/app/chat-card";
import { useExploreRpc } from "../client";
import { SETTINGS_HREF } from "../constants";
import { BUG_EMOJI, nextItemCount, parseNextItems, type BtwNote, type NextKind } from "../next";
import { labelKey, type ExploreItem } from "../shared";
import { composerFor } from "../../kit/composer";
import { appendDraft } from "./composer";
import { useReadOnly } from "../../ui/conversations/ReadOnlyComposer";

const MAX_SHOWN_KEYS = 500;
const NEXT_SHOWN_DELAY_MS = 500;
const reportedShown = new Set<string>();

/** Clears the client-side `explore.nextShown` dedup cache (for tests). */
export function resetNextShownCache(): void {
  reportedShown.clear();
}

const CHIP = "inline-flex min-h-7 items-center gap-1.5 border border-border/80 bg-background/40 px-2.5 py-1 text-left text-xs leading-4 text-foreground transition-colors hover:bg-state-hover";
/** Replies are round; things the agent does (Ask for and By the way) are dashed squares. */
const REPLY_CHIP = `${CHIP} rounded-full`;
const ACTION_CHIP = `${CHIP} rounded-md border-dashed`;
const BTW_CHIP = "inline-flex min-h-6 items-center gap-1.5 rounded-md border border-dashed border-border/80 bg-transparent px-2 py-0.5 text-left text-[11px] leading-4 text-foreground/90 transition-colors hover:bg-state-hover";
const KEY_BADGE = "inline-flex size-4 shrink-0 items-center justify-center rounded bg-foreground/[0.08] font-mono text-[10px] font-medium text-muted-foreground";

function actionsForBtw(note: BtwNote): string[] {
  if (note.actions && note.actions.length > 0) return note.actions;
  return isBug(note) ? ["Fix it", "Spin off thread"] : ["Follow up", "Spin off thread"];
}

interface ActiveCardEntry {
  id: string;
  trigger: (index: number) => boolean;
}

// Track the latest mounted NextDirective per thread so digits 1-9 trigger only the newest card.
const activeCardRegistry = new Map<string, ActiveCardEntry>();
let keydownAttached = false;

function currentThreadIdFromLocation(): string | null {
  if (typeof window === "undefined") return null;
  const match = /^\/threads\/([^/?#]+)/u.exec(window.location.pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return match[1]!;
  }
}

function activeCardForCurrentThread(): ActiveCardEntry | undefined {
  const currentThreadId = currentThreadIdFromLocation();
  if (currentThreadId) {
    const match = activeCardRegistry.get(currentThreadId);
    if (match) return match;
  }
  let latest: ActiveCardEntry | undefined;
  for (const entry of activeCardRegistry.values()) latest = entry;
  return latest;
}

function handleGlobalNextKeyDown(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
  if (isTypingTarget(event)) return;
  const digit = Number(event.key);
  if (!Number.isInteger(digit) || digit < 1 || digit > 9) return;
  const entry = activeCardForCurrentThread();
  if (!entry) return;
  if (entry.trigger(digit - 1)) {
    event.preventDefault();
  }
}

function registerActiveCard(threadId: string, entry: ActiveCardEntry): void {
  activeCardRegistry.delete(threadId);
  activeCardRegistry.set(threadId, entry);
  if (!keydownAttached && typeof window !== "undefined") {
    window.addEventListener("keydown", handleGlobalNextKeyDown);
    keydownAttached = true;
  }
}

function unregisterActiveCard(threadId: string, messageId: string): void {
  if (activeCardRegistry.get(threadId)?.id === messageId) {
    activeCardRegistry.delete(threadId);
  }
  if (activeCardRegistry.size === 0 && keydownAttached && typeof window !== "undefined") {
    window.removeEventListener("keydown", handleGlobalNextKeyDown);
    keydownAttached = false;
  }
}

export function NextDirective({ attributes, message }: PluginMessageDirectiveProps) {
  const rpc = useExploreRpc();
  const items = useMemo(() => parseNextItems(attributes), [attributes]);
  const { threadId, id: messageId } = message;
  const shown = useMemo(
    () => [
      ...items.reply.map((item) => ({ kind: "reply" as const, emoji: item.emoji, label: item.label })),
      ...items.do.map((item) => ({ kind: "do" as const, emoji: item.emoji, label: item.label })),
      ...items.btw.map((note) => ({ kind: (isBug(note) ? "fix" : "more") as NextKind, emoji: note.emoji, label: note.label })),
    ],
    [items],
  );
  const shownKey = useMemo(() => JSON.stringify(shown), [shown]);
  const readOnly = useReadOnly(threadId) !== null;

  useEffect(() => {
    if (!shown.length || readOnly) return;
    const dedupKey = `${threadId}\0${messageId}\0${shownKey}`;
    if (reportedShown.has(dedupKey)) return;
    const timer = setTimeout(() => {
      if (activeCardRegistry.get(threadId)?.id !== messageId) return;
      if (reportedShown.has(dedupKey)) return;
      if (reportedShown.size >= MAX_SHOWN_KEYS) {
        const oldest = reportedShown.values().next().value;
        if (oldest !== undefined) reportedShown.delete(oldest);
      }
      reportedShown.add(dedupKey);
      rpc.call("explore.nextShown", { threadId, messageId, items: shown }).catch(() => {
        reportedShown.delete(dedupKey);
      });
    }, NEXT_SHOWN_DELAY_MS);
    return () => clearTimeout(timer);
  }, [rpc, threadId, messageId, shownKey, readOnly]);

  const actionsRef = useRef<Array<() => void>>([]);

  const hasItems = nextItemCount(items) > 0;
  useEffect(() => {
    if (readOnly || !hasItems) return;
    const entry: ActiveCardEntry = {
      id: messageId,
      trigger: (index: number) => {
        const fn = actionsRef.current[index];
        if (!fn) return false;
        fn();
        return true;
      },
    };
    registerActiveCard(threadId, entry);
    return () => unregisterActiveCard(threadId, messageId);
  }, [threadId, messageId, readOnly, hasItems]);

  if (nextItemCount(items) === 0 || readOnly) return null;

  const logClick = (kind: NextKind, item: ExploreItem) =>
    void rpc.call("explore.nextClicked", { threadId, messageId, kind, emoji: item.emoji, label: item.label }).catch(() => undefined);

  /** Adds `text` to the thread's draft; `item` is what the click log counts. */
  const draft = (kind: NextKind, item: ExploreItem, text: string) => {
    const composer = composerFor(threadId);
    if (!composer) {
      toast.error("Open this thread's composer to use it.");
      return;
    }
    logClick(kind, item);
    composer.replace((current) => ({ text: appendDraft(current.text, text), mentions: current.mentions }));
    composer.focus();
  };

  // Assign sequential keyboard numbers [1..9] across Reply, Ask for, and By the way actions.
  const numberedActions: Array<() => void> = [];
  const registerAction = (fn: () => void): number | null => {
    numberedActions.push(fn);
    return numberedActions.length <= 9 ? numberedActions.length : null;
  };

  const chip = (kind: "reply" | "do", item: ExploreItem) => {
    const run = () => draft(kind, item, `${item.emoji} ${item.label}`);
    const num = registerAction(run);
    return (
      <button
        key={`${kind}:${item.label}`}
        type="button"
        onClick={run}
        className={kind === "do" ? ACTION_CHIP : REPLY_CHIP}
      >
        {num !== null ? <kbd className={KEY_BADGE}>{num}</kbd> : null}
        <span aria-hidden="true">{item.emoji}</span>
        <span>{item.label}</span>
      </button>
    );
  };

  const replyChips = items.reply.map((item) => chip("reply", item));
  const doChips = items.do.map((item) => chip("do", item));
  const btwRows = items.btw.map((note) => {
    const noteActions = actionsForBtw(note).map((actionLabel) => {
      const promptText = `${actionLabel}: ${note.text}`;
      const run = () => draft(isBug(note) ? "fix" : "more", note, promptText);
      const num = registerAction(run);
      return { actionLabel, num, run };
    });
    return { note, noteActions };
  });

  actionsRef.current = numberedActions;

  const hasBriefing = Boolean(items.summary || items.tldr.length > 0);
  const hasActions = replyChips.length > 0 || doChips.length > 0;
  const SECTION_LABEL = "text-[10px] font-medium uppercase tracking-wider text-muted-foreground/75";

  return (
    <ChatCard aria-label="What next?" className="overflow-hidden">
      {hasBriefing ? (
        <div className="flex items-start justify-between gap-2 px-3.5 py-2.5">
          <div className="min-w-0 flex-1 space-y-1.5">
            {items.summary ? (
              <p data-testid="next-summary" className="text-[11px] leading-4 text-muted-foreground">
                {items.summary}
              </p>
            ) : null}
            {items.tldr.length > 0 ? (
              <ul
                data-testid="next-tldr"
                className="space-y-1 text-[12.5px] leading-[18px] text-foreground"
              >
                {items.tldr.map((bullet, idx) => (
                  <li
                    key={bullet}
                    data-testid={idx === 0 ? "next-result" : undefined}
                    className="flex items-start gap-2"
                  >
                    <span aria-hidden="true" className="mt-[7px] size-1 shrink-0 rounded-full bg-foreground/50" />
                    <span className="min-w-0 flex-1">{bullet}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
          <a href={SETTINGS_HREF} aria-label="What next settings" title="Settings" className={`${CHAT_CARD_ICON_BUTTON} -mr-1 -mt-0.5 shrink-0`}>
            <Icon name="Settings" fallback="MoreHorizontal" className="size-3.5" />
          </a>
        </div>
      ) : (
        <ChatCardHeader
          icon="Explore"
          title="What next?"
          actions={
            <a href={SETTINGS_HREF} aria-label="What next settings" title="Settings" className={CHAT_CARD_ICON_BUTTON}>
              <Icon name="Settings" fallback="MoreHorizontal" className="size-3.5" />
            </a>
          }
        />
      )}

      {hasActions ? (
        <div className={`space-y-2.5 px-3.5 py-2.5 ${hasBriefing ? "border-t border-border/50" : "pt-1"}`}>
          {replyChips.length ? (
            <div role="group" aria-label="Continue" className="space-y-1">
              <div className={SECTION_LABEL}>Continue</div>
              <div className="flex flex-wrap gap-1.5">{replyChips}</div>
            </div>
          ) : null}
          {doChips.length ? (
            <div role="group" aria-label="Expand / Cut" className="space-y-1">
              <div className={SECTION_LABEL}>Expand / Cut</div>
              <div className="flex flex-wrap gap-1.5">{doChips}</div>
            </div>
          ) : null}
        </div>
      ) : null}

      {btwRows.length ? (
        <div
          role="group"
          aria-label="By the way"
          className="space-y-1.5 border-t border-border/50 bg-foreground/[0.025] px-3.5 py-2"
        >
          <div className={SECTION_LABEL}>By the way</div>
          <div className="flex flex-col gap-2" aria-label="Things the agent noticed">
            {btwRows.map(({ note, noteActions }) => (
              <div key={labelKey(note.label)} className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs leading-4">
                <div className="flex min-w-0 items-start gap-1.5 text-muted-foreground">
                  <span aria-hidden="true" className="shrink-0">{note.emoji}</span>
                  <span className="text-foreground/85">{note.text}</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {noteActions.map(({ actionLabel, num, run }) => (
                    <button
                      key={actionLabel}
                      type="button"
                      onClick={run}
                      className={BTW_CHIP}
                    >
                      {num !== null ? <kbd className={KEY_BADGE}>{num}</kbd> : null}
                      <span>{actionLabel}</span>
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </ChatCard>
  );
}

const isBug = (note: BtwNote) => note.emoji === BUG_EMOJI;
