// The Next row at the end of a reply (`::next{summary="…" result="…" reply="…" btw="…" do="…"}`):
// a 5-second briefing card (Summary, Result, keyboard-numbered Reply / Ask for,
// and actionable By the way items). Each message logs its suggestions once as
// shown, and every click, so `bb studio pages explore stats` can tell which
// kinds earn their place. On a read-only thread (worker, mirrored, finished)
// the row isn't drawn.
import type { PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { toast } from "sonner";
import { Icon } from "../../kit/ui/index";
import { CHAT_CARD_ICON_BUTTON, ChatCard, ChatCardHeader } from "../../kit/app/chat-card";
import { useExploreRpc } from "../client";
import { PLUGIN_ID } from "../constants";
import { BUG_EMOJI, nextItemCount, parseNextItems, type BtwNote, type NextKind } from "../next";
import { labelKey, type ExploreItem } from "../shared";
import { composerFor } from "../../kit/composer";
import { appendDraft } from "./composer";
import { useReadOnly } from "../../ui/conversations/ReadOnlyComposer";

const SETTINGS_HREF = `/settings/plugins/${PLUGIN_ID}`;
const MAX_SHOWN_KEYS = 500;
const reportedShown = new Set<string>();

/** Clears the client-side `explore.nextShown` dedup cache (for tests). */
export function resetNextShownCache(): void {
  reportedShown.clear();
}

const CHIP = "inline-flex min-h-6 items-center gap-1.5 border border-border bg-transparent px-2 py-0.5 text-left text-xs leading-4 text-foreground hover:bg-state-hover";
/** Replies are round; things the agent does (Ask for and By the way) are dashed squares. */
const REPLY_CHIP = `${CHIP} rounded-full`;
const ACTION_CHIP = `${CHIP} rounded-md border-dashed`;
const KEY_BADGE = "inline-flex size-4 shrink-0 items-center justify-center rounded bg-foreground/[0.08] font-mono text-[10px] font-medium text-muted-foreground";

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function actionsForBtw(note: BtwNote): string[] {
  if (note.actions && note.actions.length > 0) return note.actions;
  return isBug(note) ? ["Fix it", "Spin off thread"] : ["Follow up", "Spin off thread"];
}

// Track the latest mounted NextDirective per thread so digits 1-9 trigger only the newest card.
const activeCardRegistry = new Map<string, { id: string; trigger: (index: number) => void }>();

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
  const shownKey = JSON.stringify(shown);
  const readOnly = useReadOnly(threadId) !== null;

  useEffect(() => {
    if (!shown.length || readOnly) return;
    const dedupKey = `${threadId}\0${messageId}\0${shownKey}`;
    if (reportedShown.has(dedupKey)) return;
    if (reportedShown.size >= MAX_SHOWN_KEYS) {
      const oldest = reportedShown.values().next().value;
      if (oldest !== undefined) reportedShown.delete(oldest);
    }
    reportedShown.add(dedupKey);
    rpc.call("explore.nextShown", { threadId, messageId, items: shown }).catch(() => {
      reportedShown.delete(dedupKey);
    });
  }, [rpc, threadId, messageId, shownKey, readOnly]);

  const actionsRef = useRef<Array<() => void>>([]);

  useEffect(() => {
    if (readOnly || nextItemCount(items) === 0) return;
    const entry = {
      id: messageId,
      trigger: (index: number) => {
        actionsRef.current[index]?.();
      },
    };
    activeCardRegistry.set(threadId, entry);

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (activeCardRegistry.get(threadId)?.id !== messageId) return;
      if (isEditableElement(event.target) || isEditableElement(document.activeElement)) return;
      const digit = Number(event.key);
      if (!Number.isInteger(digit) || digit < 1 || digit > 9) return;
      const fn = actionsRef.current[digit - 1];
      if (!fn) return;
      event.preventDefault();
      fn();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (activeCardRegistry.get(threadId)?.id === messageId) {
        activeCardRegistry.delete(threadId);
      }
    };
  }, [threadId, messageId, readOnly, items]);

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

  return (
    <ChatCard aria-label="What next?" className="pb-1.5">
      <ChatCardHeader
        icon="Explore"
        title="What next?"
        actions={
          <a href={SETTINGS_HREF} aria-label="What next settings" title="Settings" className={CHAT_CARD_ICON_BUTTON}>
            <Icon name="Settings" fallback="MoreHorizontal" className="size-3.5" />
          </a>
        }
      />
      {items.summary ? (
        <NextSection label="Summary">
          <p data-testid="next-summary" className="pt-0.5 text-xs leading-4 text-muted-foreground">
            {items.summary}
          </p>
        </NextSection>
      ) : null}
      {items.result ? (
        <NextSection label="Result">
          <p data-testid="next-result" className="pt-0.5 text-xs leading-4 text-foreground">
            {items.result}
          </p>
        </NextSection>
      ) : null}
      {replyChips.length ? (
        <NextSection label="Reply">
          <div className="flex flex-wrap gap-1.5">{replyChips}</div>
        </NextSection>
      ) : null}
      {doChips.length ? (
        <NextSection label="Ask for">
          <div className="flex flex-wrap gap-1.5">{doChips}</div>
        </NextSection>
      ) : null}
      {btwRows.length ? (
        <NextSection label="By the way">
          <div className="flex flex-col gap-2" aria-label="Things the agent noticed">
            {btwRows.map(({ note, noteActions }) => (
              <div key={labelKey(note.label)} className="flex flex-col gap-1">
                <div className="flex items-start gap-1.5 text-xs leading-4 text-muted-foreground">
                  <span aria-hidden="true" className="shrink-0">{note.emoji}</span>
                  <span className="text-foreground/90">{note.text}</span>
                </div>
                <div className="flex flex-wrap gap-1.5 pl-4">
                  {noteActions.map(({ actionLabel, num, run }) => (
                    <button
                      key={actionLabel}
                      type="button"
                      onClick={run}
                      className={ACTION_CHIP}
                    >
                      {num !== null ? <kbd className={KEY_BADGE}>{num}</kbd> : null}
                      <span>{actionLabel}</span>
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </NextSection>
      ) : null}
    </ChatCard>
  );
}

/** One kind of next step: a short label in the gutter. */
function NextSection({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={label} className="flex gap-3 px-3 py-1">
      <span className="w-16 shrink-0 pt-0.5 text-[11px] leading-4 text-muted-foreground">
        {label}
      </span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

const isBug = (note: BtwNote) => note.emoji === BUG_EMOJI;
