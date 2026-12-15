// The Bot sidebar (round 7, "the Bot as a space"): one Bot per sidebar.
// - Top, sticky: the Bot's space header (SpaceHeader.tsx): avatar, name, its
//   status (running count, Paused), a ··· menu (Edit <name>…, Bot settings…, Default model
//   with bb's model picker, New Bot), and its pages as rows (Home, Memory,
//   Library, and New: every chat starts there, BB's Mod+N too; NewConversation.tsx).
//   Skills and Conversations (every conversation, active and archived, with
//   search; OlderPage.tsx) are reached through Memory. Edit space
//   (EditSpace.tsx) covers the main view, or takes the lists' place where
//   BB has none.
// - Conversations: two-line rows, the title and
//   its time, then the latest reply (a spinner while it works), or, amber
//   and outlined, why it needs the user, with a check on hover to mark it
//   handled (Mark handled is in its menu too;
//   src/needs-you/ui/dismiss.tsx). A fork made at a message has no row:
//   it shows at that message, and its work and needs-you show on its parent's row.
// - Workers nest under the conversation that started them: a conversation
//   with workers has a toggle on its second line (a chevron and the count; a
//   spinner while one runs, amber while one needs the user) that opens its
//   worker threads under it, indented, remembered per conversation. A worker
//   another worker started sits under that one, indented once more. Each
//   level is one list (src/worker-order.ts): working ones first, then by
//   latest activity; a worker a schedule wakes has a quiet badge ("weekly",
//   "daily 1 PM"; its next run on hover) and stays listed between runs. The
//   rest, done, fold into "N done". The Bot's own threads (runners,
//   automation runs) are workers under its Main like any other. A worker with no
//   home at all is under "Other workers" at the bottom, which only shows when
//   it has one. A worker never asks the user itself: the Bot raises it in the
//   worker's conversation.
// - At the bottom, each Bot's icon (the shown one highlighted, an amber mark
//   when it needs the user) and + for a new Bot. A click, a two-finger swipe
//   sideways on the sidebar or "Studio: Show Bot <n>" (Ctrl+Option+1…9)
//   switches the whole sidebar; the main
//   view goes to that Bot's last-open conversation, else its Main.
// The server's view (bot_threads_view) and BB's live thread state are merged
// in model.ts. The header and the switcher are marked no-drag.
import { experimental_ThreadActionsContextMenu as ThreadActionsContextMenu, experimental_useProviders as useProviders, experimental_useSidebarThreads, useBbNavigate, useSdk, type PluginThreadActionTarget, type PluginThreadListProps } from "@get-bb/plugin-sdk/app";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type MutableRefObject, type ReactNode } from "react";
import type { BotSpace } from "../../bot/threads-contract";
import { isSingleThreadBot } from "../../bot/single-thread";
import { Icon, Tooltip } from "../../kit/app/index";
import { useNow } from "../../kit/app/visible-poll";
import { noteBotThread } from "./bot-thread-owners";
import { ContextMenu, ContextMenuCheckboxItem, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger } from "../../kit/ui/context-menu";
import { Button } from "../../kit/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../kit/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "../../kit/ui/dropdown-menu";
import { dragSourceProps, refDragItem, threadDragItem, writeDragItem } from "../../kit/app/item-drag";
import { NoDragStyle } from "../../kit/ui/no-drag";
import { usePathname } from "../../kit/app/route";
import { BotPresence } from "../../presence/ui/BotPresence";
import { useNeedsYouActions, useNeedsYouHidden } from "../../needs-you/ui/dismiss";
import { resolveTheme } from "../../theme/appearance";
import { peekLive, useCall, useLive } from "../live";
import { conversationLines, doneLabel, foldLevel, hiddenThreadTarget, landingThread, nestLabel, nextRunText, olderPath, secondLine, shortAge, shortMachineName, spaceDots, subtree, switchTarget, workerLines, workerNests, type ConversationLine, type LiveThread, type WorkerLine, type WorkerNest, type WorkerNode } from "./model";
export { shortMachineName };
import { collapsedBots, currentBot, hasLanded, isLaunchPage, lastConversation, markLanded, newThreadAsked, openWorkerNests, rememberConversation, setBotCollapsed, setBotSwitcher, setCurrentBot, setConversationStarter, setFocusHandler, setThreadOpener, setWorkerNestOpen, useCurrentBot, watchNewThreadArrivals } from "./state";

import { MEMORY_SUBPATH } from "../../memory/shared";
import { skillsPagePath } from "../skills/paths";
import { EditSpace } from "./EditSpace";
import { setLinkActionHandler } from "../../links/actions";
import { openLinkFromAnywhere } from "../../links/open";
import { useMainViewRect } from "./EditSpaceStage";
import { DefaultModelDialog } from "../bot/DefaultModel";
import { newConversationPath } from "./new-conversation";
import { botLanding, threadLocator } from "../bot/threadListSwitch";
import { noteKnownWorkers } from "./ReadOnlyComposer";
import { resumeWord, SharedSpaceNav, spaceLine, spacePageAt, type SpacePage } from "./SpaceHeader";
import { useNewConversationKey } from "../new-conversation-key";
import { requestNew } from "./new-page";
import { useAppMode } from "./app-mode";
import { publishSceneSignals, workerSlots } from "../../theme/signals";
import { ProviderMark } from "./ProviderMark";
import type { ProviderCatalogEntry } from "../bot/ProviderStatusMark";
import { shownAppearance, useAppearanceDraft, useThemeRegistry } from "../../theme/ui/state";
import { NONE_ID, saveTheme, themeChoices, type ThemeChoice } from "../../theme/ui/quick";
import { errorMessage } from "../../kit/format";
import { toast } from "sonner";
import { isThreadMoveDrag, readDraggedThreadId, THREAD_MOVE_DRAG_TYPE, UnassignedThreadsSection } from "./UnassignedThreadsSection";
import { formatShortcutHint } from "../../shortcuts/catalog";
import { focusComposerElement, openShortcutsModal, openThreadPicker, setSidebarShortcutActions, useModifierHeld } from "../../shortcuts/state";
export { MEMORY_SUBPATH };
/** "+ New" in a section head: BB's ghost button (kit/ui/button.tsx, as bb's shared Button), at the head's size, pressed while held. */
export const OWN_SCROLL_ATTRIBUTE = "data-studio-own-scroll";
const GLASS_NAV = "studio-root relative flex h-full min-h-0 flex-1 flex-col px-1.5";
const GLASS_ROWS = "-mx-1.5 flex min-h-0 flex-1 flex-col overflow-y-auto px-1.5 [scrollbar-width:none]";
const ROWS_FADE = "linear-gradient(to bottom, #000 calc(100% - 24px), transparent)";
const SECTION_HEAD = "flex h-8 items-end gap-2 px-2 pb-1 text-xs font-semibold text-muted-foreground";
/** A row's second line and times: the ink at 55% (6a). */
const INK_55 = "text-[color-mix(in_oklab,var(--foreground)_55%,transparent)]";

/** The DataTransfer MIME type used for drag-and-drop Bot reordering in the sidebar. */
export const BOT_REORDER_DRAG_TYPE = "application/x-bb-studio-bot-id";
export type BotDropPosition = "before" | "after";

/** Computes the next Bot id order after dropping `draggedId` before or after `targetId`, or null when unchanged. */
export function reorderBotIds(ids: readonly string[], draggedId: string, targetId: string, position: BotDropPosition): string[] | null {
  if (draggedId === targetId) return null;
  const from = ids.indexOf(draggedId);
  const target = ids.indexOf(targetId);
  if (from < 0 || target < 0) return null;
  const next = ids.filter((id) => id !== draggedId);
  const targetInNext = next.indexOf(targetId);
  next.splice(position === "after" ? targetInNext + 1 : targetInNext, 0, draggedId);
  return next.every((id, index) => id === ids[index]) ? null : next;
}

function isBotReorderDrag(dataTransfer: DataTransfer | null | undefined, draggingBotId: string | null): boolean {
  if (draggingBotId) return true;
  if (!dataTransfer) return false;
  try {
    return Array.from(dataTransfer.types ?? []).includes(BOT_REORDER_DRAG_TYPE);
  } catch {
    return false;
  }
}

/** The Bot the sidebar shows: this window's choice, else the server's current Bot, else the first. */
export function shownBot(bots: readonly BotSpace[], chosen: string | null, server: string | null): BotSpace | null {
  return bots.find((bot) => bot.id === chosen) ?? bots.find((bot) => bot.id === server) ?? bots[0] ?? null;
}

function StatusGlyph({ status, slot }: { status: WorkerLine["status"]; slot?: number }) {
  if (status === "running" && slot !== undefined) return <span role="img" aria-label="Running" data-status="running" data-testid="worker-dot" data-worker-slot={slot} className="mx-[2.5px] size-[7px] shrink-0 rounded-full bg-[var(--studio-worker)] shadow-[0_0_6px_var(--studio-worker)]" />;
  if (status === "running") return <span role="img" aria-label="Running" data-status="running" className="size-3 shrink-0 animate-spin rounded-full border-[1.5px] border-success border-r-transparent" />;
  if (status === "needs-you") return <span role="img" aria-label="Waiting on an answer" data-status="needs-you" className="mx-[3px] size-1.5 shrink-0 rounded-full bg-warning" />;
  if (status === "failed") return <Icon name="X" className="size-3 shrink-0 text-destructive" aria-label="Failed" />;
  return <Icon name="Check" className="size-3 shrink-0 text-success" aria-label="Done" />;
}

/**
 * A conversation's workers toggle: a chevron and how many workers it has; a
 * spinner while one runs, amber while one needs the user, so a closed nest
 * still shows its work. Separate from the row's own click.
 */
export const WorkersToggle = memo(function WorkersToggle({ nest, open, onToggle, title }: { nest: Pick<WorkerNest<unknown>, "total" | "running" | "needsYou">; open: boolean; onToggle(): void; title: string }) {
  const tone = nest.needsYou ? "needs-you" : nest.running ? "running" : "quiet";
  return (
    <button type="button" data-testid="workers-toggle" data-tone={tone} aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} ${title}'s workers: ${nestLabel(nest)}`}
      onClick={(event) => { event.stopPropagation(); onToggle(); }}
      className={`flex h-[18px] items-center gap-1 rounded px-1 text-[11px] font-medium tabular-nums outline-none hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-ring ${tone === "needs-you" ? "bg-warning/15 text-warning" : tone === "running" ? "text-foreground" : INK_55} ${open ? "bg-state-active" : ""}`}>
      <Icon name={open ? "ChevronDown" : "ChevronRight"} aria-hidden className="size-3 shrink-0" />
      {tone === "needs-you" ? <span aria-hidden data-testid="workers-toggle-amber" className="size-1.5 shrink-0 rounded-full bg-warning" /> : null}
      {tone === "running" ? <span aria-hidden data-testid="workers-toggle-spinner" className="size-2.5 shrink-0 animate-spin rounded-full border-[1.5px] border-success border-r-transparent motion-reduce:animate-none" /> : null}
      <span data-testid="workers-toggle-count">{nest.total}</span>
    </button>
  );
});

const HOVER_PREFETCH_DELAY_MS = 65;

function useHoverPrefetch(threadId: string, selected: boolean, onPrefetch?: (threadId: string) => void) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = useCallback(() => {
    if (timerRef.current !== null) { clearTimeout(timerRef.current); timerRef.current = null; }
  }, []);
  useEffect(() => cancel, [cancel, threadId, selected]);
  const onPointerDown = useCallback((event: { button: number }) => {
    if (event.button !== 0) return;
    cancel();
    if (!selected && onPrefetch) onPrefetch(threadId);
  }, [cancel, onPrefetch, selected, threadId]);
  const onMouseEnter = useCallback(() => {
    if (selected || !onPrefetch) return;
    cancel();
    timerRef.current = setTimeout(() => { timerRef.current = null; onPrefetch(threadId); }, HOVER_PREFETCH_DELAY_MS);
  }, [cancel, onPrefetch, selected, threadId]);
  return { onPointerDown, onMouseEnter, onMouseLeave: cancel };
}

export const ConversationRowView = memo(function ConversationRowView({ row, now, onOpen, onPrefetch, onHandled, menuTarget, providers = NO_PROVIDERS, toggle = null, showMachine = false, draggingThreadId = null, onThreadDragStart, onThreadDragEnd, onReparent, currentBotId = null, assignableBots = NO_BOTS, onAssignBot, onArchiveThread, onDeleteThread }: { row: ConversationLine; now: number; onOpen(row: ConversationLine, event?: ReactMouseEvent<HTMLButtonElement>): void; onPrefetch?(threadId: string): void; onHandled?(row: ConversationLine): void; menuTarget: PluginThreadActionTarget | null; providers?: readonly ProviderCatalogEntry[]; toggle?: ReactNode; showMachine?: boolean; draggingThreadId?: string | null; onThreadDragStart?(threadId: string): void; onThreadDragEnd?(): void; onReparent?(threadId: string, parentThreadId: string): void; currentBotId?: string | null; assignableBots?: readonly BotSpace[]; onAssignBot?(threadId: string, botId: string | null): void; onArchiveThread?(threadId: string): void; onDeleteThread?(threadId: string): void }) {
  const line = secondLine(row);
  const prefetch = useHoverPrefetch(row.threadId, row.selected, onPrefetch);
  const [dropActive, setDropActive] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const canAct = !row.isMain && (!!onArchiveThread || !!onAssignBot || !!onDeleteThread);
  const otherBots = useMemo(() => assignableBots.filter((each) => each.id !== currentBotId), [assignableBots, currentBotId]);
  // Mark handled: a check at the end of the "Needs you" line, shown on hover or focus (a button can't sit inside the row's button).
  const dismiss = line.tone === "needs-you" && onHandled ? (
    <Tooltip label="Mark handled" side="right">
      <button type="button" data-testid="needs-you-dismiss" aria-label={`Mark handled: ${row.title}`}
        onClick={(event) => { event.stopPropagation(); onHandled(row); }}
        className="flex size-[17px] items-center justify-center rounded text-warning opacity-0 outline-none hover:bg-warning/20 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover/row:opacity-100 group-focus-within/row:opacity-100">
        <Icon name="Check" className="size-3" aria-hidden />
      </button>
    </Tooltip>
  ) : null;
  const IDLE_FADE_MS = 12 * 3_600_000;
  const isIdle = !row.needsYou && !row.running && !row.selected && !menuOpen && row.updatedAt > 0 && now - row.updatedAt > IDLE_FADE_MS;
  const reserve = dismiss ? (toggle ? "pr-12 group-hover/row:pr-[68px] group-focus-within/row:pr-[68px]" : "group-hover/row:pr-5 group-focus-within/row:pr-5") : toggle ? "pr-12" : "";
  const titleReserve = canAct ? (menuOpen ? "pr-11" : "group-hover/row:pr-11 group-focus-within/row:pr-11") : "";
  const hoverMetaClass = menuOpen ? "opacity-100" : "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100";
  const button = (
    <button type="button" data-testid="conversation-row" data-thread-id={row.threadId} data-is-main={row.isMain ? "" : undefined} data-sidebar-nav-item="" data-needs-you={row.needsYou ? "" : undefined} data-idle={isIdle ? "" : undefined} aria-current={row.selected ? "page" : undefined}
      onClick={(event) => onOpen(row, event)}
      onPointerDown={prefetch.onPointerDown}
      onMouseEnter={prefetch.onMouseEnter}
      onMouseLeave={prefetch.onMouseLeave}
      draggable
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = "all";
        writeDragItem(event.dataTransfer, threadDragItem({ id: row.threadId, title: row.title }));
        try { event.dataTransfer.setData(THREAD_MOVE_DRAG_TYPE, row.threadId); } catch { /* ignore */ }
        onThreadDragStart?.(row.threadId);
      }}
      onDragEnd={onThreadDragEnd}
      onDragOver={(event) => {
        if (!onReparent || !isThreadMoveDrag(event.dataTransfer, draggingThreadId) || draggingThreadId === row.threadId) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        setDropActive(true);
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setDropActive(false);
      }}
      onDrop={(event) => {
        setDropActive(false);
        if (!onReparent || !isThreadMoveDrag(event.dataTransfer, draggingThreadId)) return;
        event.preventDefault();
        const draggedId = readDraggedThreadId(event.dataTransfer, draggingThreadId);
        if (draggedId && draggedId !== row.threadId) onReparent(draggedId, row.threadId);
      }}
      className={`flex w-full min-w-0 flex-col rounded-md px-2 py-[5px] text-left outline-none transition-opacity hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=page]:bg-state-active ${menuOpen ? "bg-state-hover" : ""} ${row.needsYou ? "bg-warning/10 shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--warning)_45%,transparent)]" : ""} ${isIdle ? "opacity-45 hover:opacity-100 focus-visible:opacity-100" : ""} ${dropActive ? "bg-primary/10 ring-1 ring-primary" : ""}`}>
      <span className={`flex min-w-0 items-center gap-1.5 ${titleReserve}`}>
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          {row.needsYou ? (
            <span
              data-testid="conversation-needs-you-dot"
              aria-label="Needs you"
              className="size-2 shrink-0 rounded-full bg-warning shadow-[0_0_6px_color-mix(in_oklab,var(--warning)_75%,transparent)]"
            />
          ) : null}
          <ProviderMark provider={row} providers={providers} />
          <span data-testid="conversation-title" className="min-w-0 truncate text-[13px] font-medium leading-[18px] text-foreground">{row.title}</span>
        </span>
        {showMachine && row.hostName ? (
          <span data-testid="conversation-machine" title={row.hostName} className={`max-w-[72px] shrink-0 truncate rounded bg-foreground/[0.06] px-1.5 py-px text-[10px] leading-[14px] font-medium text-muted-foreground ${hoverMetaClass}`}>
            {shortMachineName(row.hostName)}
          </span>
        ) : null}
        <span data-testid="conversation-time" className={`shrink-0 text-xs tabular-nums ${INK_55} ${hoverMetaClass}`}>{shortAge(row.updatedAt, now)}</span>
      </span>
      {(!isIdle || toggle) && (line.text || line.tone !== "quiet" || toggle) ? (
        <span data-testid="conversation-line" data-tone={line.tone} className={`flex min-h-[17px] min-w-0 items-center gap-1.5 text-xs leading-[17px] ${reserve} ${line.tone === "needs-you" ? "text-warning" : line.tone === "failed" ? "text-destructive" : INK_55}`}>
          {line.tone === "running" ? <span role="img" aria-label="Working" className="size-2.5 shrink-0 animate-spin rounded-full border-[1.5px] border-success border-r-transparent" /> : null}
          {line.tone === "failed" ? <Icon name="X" className="size-3 shrink-0" aria-hidden /> : null}
          <span className="min-w-0 truncate">{line.text}</span>
        </span>
      ) : null}
    </button>
  );
  const hoverActions = canAct ? (
    <span className={`absolute top-[4px] right-1 flex items-center gap-0.5 ${hoverMetaClass}`} data-studio-no-drag="all">
      {onArchiveThread ? (
        <Tooltip label="Archive" side="top">
          <button
            type="button"
            data-testid="conversation-archive"
            aria-label={`Archive ${row.title}`}
            onClick={(event) => { event.stopPropagation(); onArchiveThread(row.threadId); }}
            className="flex size-5 items-center justify-center rounded text-muted-foreground outline-none hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Icon name="Archive" className="size-3.5" />
          </button>
        </Tooltip>
      ) : null}
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <Tooltip label="More actions" side="top">
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              data-testid="conversation-more"
              aria-label={`More actions for ${row.title}`}
              onClick={(event) => event.stopPropagation()}
              className="flex size-5 items-center justify-center rounded text-muted-foreground outline-none hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Icon name="MoreHorizontal" className="size-3.5" />
            </button>
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuContent align="end">
          {onAssignBot ? (
            <>
              <DropdownMenuItem onSelect={() => onAssignBot(row.threadId, null)}>Move to Threads</DropdownMenuItem>
              {otherBots.length > 0 ? (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>Move to Bot</DropdownMenuSubTrigger>
                  <DropdownMenuSubContent>
                    {otherBots.map((bot) => (
                      <DropdownMenuItem key={bot.id} onSelect={() => onAssignBot(row.threadId, bot.id)}>
                        <span className="mr-1.5">{bot.avatar}</span>
                        <span>{bot.name}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              ) : null}
              <DropdownMenuSeparator />
            </>
          ) : null}
          {onArchiveThread ? <DropdownMenuItem onSelect={() => onArchiveThread(row.threadId)}>Archive</DropdownMenuItem> : null}
          {onDeleteThread ? <DropdownMenuItem variant="destructive" onSelect={() => onDeleteThread(row.threadId)}>Delete</DropdownMenuItem> : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  ) : null;
  const item = (
    <div className="group/row relative">
      {button}
      {hoverActions}
      {toggle || dismiss ? <span className="absolute bottom-[5px] right-1.5 flex items-center gap-1">{dismiss}{toggle}</span> : null}
    </div>
  );
  return menuTarget ? <ThreadActionsContextMenu thread={menuTarget}><div>{item}</div></ThreadActionsContextMenu> : item;
});

export const WorkerRowView = memo(function WorkerRowView({ row, now, onOpen, onPrefetch, menuTarget, slot, providers = NO_PROVIDERS, showMachine = false, onThreadDragStart, onThreadDragEnd }: { row: WorkerLine; now: number; onOpen(row: WorkerLine, event?: ReactMouseEvent<HTMLButtonElement>): void; onPrefetch?(threadId: string): void; menuTarget: PluginThreadActionTarget | null; slot?: number; providers?: readonly ProviderCatalogEntry[]; showMachine?: boolean; onThreadDragStart?(threadId: string): void; onThreadDragEnd?(): void }) {
  const prefetch = useHoverPrefetch(row.threadId, row.selected, onPrefetch);
  const button = (
    <button type="button" data-testid="worker-row" data-thread-id={row.threadId} data-sidebar-nav-item="" data-status={row.status} aria-current={row.selected ? "page" : undefined}
      onClick={(event) => onOpen(row, event)}
      onPointerDown={prefetch.onPointerDown}
      onMouseEnter={prefetch.onMouseEnter}
      onMouseLeave={prefetch.onMouseLeave}
      draggable
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = "all";
        writeDragItem(event.dataTransfer, threadDragItem({ id: row.threadId, title: row.title }));
        try { event.dataTransfer.setData(THREAD_MOVE_DRAG_TYPE, row.threadId); } catch { /* ignore */ }
        onThreadDragStart?.(row.threadId);
      }}
      onDragEnd={onThreadDragEnd}
      className="group/worker flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-left text-[13px] text-foreground outline-none hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=page]:bg-state-active">
      <span className="flex w-3 shrink-0 justify-center"><StatusGlyph status={row.status} slot={slot} /></span>
      <ProviderMark provider={row} providers={providers} />
      <span data-testid="worker-title" className="min-w-0 flex-1 truncate">{row.title}</span>
      {row.sameTitle > 1 ? <span data-testid="worker-repeats" aria-label={`${row.sameTitle} with this title`} className={`shrink-0 text-xs tabular-nums ${INK_55}`}>×{row.sameTitle}</span> : null}
      {row.schedule ? <span data-testid="worker-schedule" title={nextRunText(row.schedule.nextRunAt, now)} aria-label={`${row.schedule.label} · ${nextRunText(row.schedule.nextRunAt, now)}`} className={`shrink-0 whitespace-nowrap rounded px-1 text-[11px] leading-4 ${INK_55}`}>{row.schedule.label}</span> : null}
      {row.tag ? <span data-testid="worker-tag" aria-label={row.branch ? `${row.tag} · ${row.branch}` : row.tag} className="max-w-[72px] shrink-0 truncate rounded bg-foreground/[0.06] px-1.5 text-[11px] leading-4 text-muted-foreground">{row.tag}</span> : null}
      {showMachine && row.hostName ? (
        <span data-testid="worker-machine" title={row.hostName} className="max-w-[72px] shrink-0 truncate rounded bg-foreground/[0.06] px-1.5 py-px text-[10px] leading-[14px] font-medium text-muted-foreground opacity-0 group-hover/worker:opacity-100 group-focus-within/worker:opacity-100">
          {shortMachineName(row.hostName)}
        </span>
      ) : null}
      <span data-testid="worker-time" className={`shrink-0 text-[11px] tabular-nums ${INK_55} opacity-0 group-hover/worker:opacity-100 group-focus-within/worker:opacity-100`}>{shortAge(row.updatedAt, now)}</span>
    </button>
  );
  return menuTarget ? <ThreadActionsContextMenu thread={menuTarget}><div>{button}</div></ThreadActionsContextMenu> : button;
});

const NEST_INDENT = "pl-3";

/**
 * One level of a nest: the running and waiting workers, each with the workers
 * it started under it, then "N done" folding the rest (open while the worker
 * on screen is among them). A single finished worker shows as it is: its fold
 * would take the same row.
 */
export function WorkerNestLevel({ nodes, foldKey, now, row: rowProps, folds, onFold, fold = true }: {
  nodes: readonly WorkerNode<WorkerLine>[]; foldKey: string; now: number;
  /** Fold the finished ones into "N done"; off under a finished worker, whose workers are all finished too and show as they are. */
  fold?: boolean;
  /** The user's choice for each "N done" (by its parent's id, or the conversation's); without one it is open while it holds the worker on screen. */
  folds: ReadonlyMap<string, boolean>; onFold(key: string, open: boolean): void;
  row: Omit<Parameters<typeof WorkerRowView>[0], "row" | "menuTarget" | "slot"> & { targetOf(threadId: string): PluginThreadActionTarget | null; slotOf(threadId: string): number | undefined };
}) {
  const level = fold ? foldLevel(nodes) : { shown: [...nodes], done: [], doneCount: 0 };
  const holdsSelected = level.done.some((node) => subtree(node).some((each) => each.selected));
  const open = folds.get(foldKey) ?? holdsSelected;
  const draw = (node: WorkerNode<WorkerLine>, folding: boolean) => (
    <div key={node.row.threadId} data-testid="worker-node" data-thread-id={node.row.threadId}>
      <WorkerRowView row={node.row} now={now} onOpen={rowProps.onOpen} onPrefetch={rowProps.onPrefetch} providers={rowProps.providers} showMachine={rowProps.showMachine} menuTarget={rowProps.targetOf(node.row.threadId)} slot={rowProps.slotOf(node.row.threadId)} />
      {node.children.length ? (
        <div role="group" aria-label={`Started by ${node.row.title}`} data-testid="worker-children" className={NEST_INDENT}>
          <WorkerNestLevel nodes={node.children} foldKey={node.row.threadId} now={now} row={rowProps} folds={folds} onFold={onFold} fold={folding} />
        </div>
      ) : null}
    </div>
  );
  return <>
    {level.shown.map((node) => draw(node, fold))}
    {level.doneCount ? (
      <button type="button" data-testid="nest-done" aria-expanded={open} onClick={() => onFold(foldKey, !open)}
        className={`flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs outline-none hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${INK_55}`}>
        <Icon name={open ? "ChevronDown" : "ChevronRight"} aria-hidden className="size-3 shrink-0" />{doneLabel(level.doneCount)}
      </button>
    ) : null}
    {open ? level.done.map((node) => draw(node, false)) : null}
  </>;
}

/**
 * The Bot switcher at the bottom (round 7): each Bot's own icon, the shown
 * one highlighted, an amber mark on one that needs the user, and "+" for a new
 * Bot. Right-click an icon for Edit space and its Theme submenu. Ctrl+Option+n shows the nth.
 */
export function SpaceDots({ bots, current, onSwitch, onNew, onEdit, accents, themes, themeOf, onTheme }: { bots: readonly BotSpace[]; current: string | null; onSwitch(botId: string): void; onNew(): void; onEdit(botId: string): void; accents?: Readonly<Record<string, string>>; themes?: readonly ThemeChoice[]; themeOf?: Readonly<Record<string, string | null>>; onTheme?(botId: string, themeId: string | null): void }) {
  const dots = spaceDots(bots, current);
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const next = switchTarget(bots, current, { step: event.key === "ArrowRight" ? 1 : -1 });
    if (next) { event.preventDefault(); onSwitch(next); }
  };
  return (
    <div className="flex items-center justify-center gap-1.5 py-2" data-studio-no-drag="all">
      <div role="tablist" aria-label="Bots" data-testid="space-dots" onKeyDown={onKeyDown} className="flex items-center gap-1.5">
        {dots.map((dot) => {
          const bot = bots.find((each) => each.id === dot.id)!;
          return (
            <ContextMenu key={dot.id}>
              <ContextMenuTrigger asChild>
                <button type="button" role="tab" aria-selected={dot.active} aria-label={dot.label} tabIndex={dot.active ? 0 : -1}
                  title={dot.shortcut ? `${dot.name} (⌃⌥${dot.shortcut})` : dot.name} aria-keyshortcuts={dot.shortcut ? `Control+Alt+${dot.shortcut}` : undefined}
                  data-testid="space-dot" data-bot-id={dot.id} data-active={dot.active ? "" : undefined} data-amber={dot.amber ? "" : undefined}
                  {...dragSourceProps(refDragItem({ kind: "bot", id: dot.id }, dot.name))}
                  onClick={() => onSwitch(dot.id)}
                  className={`relative flex size-7 items-center justify-center rounded-md outline-none hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-ring ${dot.active ? "bg-state-active" : "opacity-60 hover:opacity-100"}`}>
                  <BotPresence bot={bot} size={24} still={!dot.active && !dot.amber && !bot.activity?.turn && !bot.activity?.workers} />
                  {accents?.[dot.id] ? <span aria-hidden data-testid="space-dot-accent" className="absolute inset-x-1.5 bottom-0 h-0.5 rounded-full" style={{ background: accents[dot.id] }} /> : null}
                  {dot.amber ? <span aria-hidden data-testid="space-dot-amber" className="absolute right-0.5 top-0.5 size-2 rounded-full border border-[var(--sidebar,var(--background))] bg-warning" /> : null}
                </button>
              </ContextMenuTrigger>
              <ContextMenuContent>
                <ContextMenuItem onSelect={() => onEdit(dot.id)}>Edit {dot.name}…</ContextMenuItem>
                {themes?.length && onTheme ? (
                  <ContextMenuSub>
                    <ContextMenuSubTrigger data-testid="space-dot-theme">Theme<span aria-hidden className="ml-auto pl-3 text-muted-foreground">›</span></ContextMenuSubTrigger>
                    <ContextMenuSubContent className="max-h-[var(--radix-context-menu-content-available-height)] overflow-y-auto">
                      {themes.map((choice) => (
                        <ContextMenuCheckboxItem key={choice.id ?? NONE_ID} checked={(themeOf?.[dot.id] ?? null) === choice.id} onSelect={() => onTheme(dot.id, choice.id)}>{choice.name}</ContextMenuCheckboxItem>
                      ))}
                    </ContextMenuSubContent>
                  </ContextMenuSub>
                ) : null}
              </ContextMenuContent>
            </ContextMenu>
          );
        })}
      </div>
      <button type="button" data-testid="space-new" aria-label="New Bot" onClick={onNew}
        className="flex size-7 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"><Icon name="Plus" className="size-4" /></button>
    </div>
  );
}

interface BotListEntry {
  id: string;
  state: string;
  inBb?: boolean;
  mainProblem?: string | null;
  mainNeedsModel?: boolean;
  providerId?: string | null;
  defaultModel?: { providerId?: string | null } | null;
}

interface BotGroupSectionProps {
  space: BotSpace;
  isActive: boolean;
  collapsed: boolean;
  onToggleCollapse(botId: string): void;
  onOpenBot(botId: string): void;
  onNewConversation(botId: string, projectId: string | null): void;
  onOpenConversation(botId: string, row: ConversationLine, event?: ReactMouseEvent<HTMLButtonElement>): void;
  onOpenWorker(botId: string, row: WorkerLine, event?: ReactMouseEvent<HTMLButtonElement>): void;
  onPrefetchThread?(threadId: string): void;
  onHandled(row: ConversationLine): void;
  onEdit(botId: string): void;
  onSettings(botId: string): void;
  onDefaultModel(botId: string): void;
  onResume(botId: string, botName: string): void;
  onTheme(botId: string, themeId: string | null): void;
  themes: readonly ThemeChoice[];
  themeId: string | null;
  botRow: BotListEntry | undefined;
  welcomeProblem: string | null;
  live: ReadonlyMap<string, LiveThread>;
  targets: ReadonlyMap<string, PluginThreadActionTarget>;
  activeThreadId: string | null;
  pathname: string;
  now: number;
  providers: readonly ProviderCatalogEntry[];
  cleared: (threadId: string) => boolean;
  openNests: ReadonlySet<string>;
  nestChoices: ReadonlyMap<string, boolean>;
  onToggleNest(threadId: string, open: boolean): void;
  folds: ReadonlyMap<string, boolean>;
  onFold(key: string, open: boolean): void;
  sceneEffectsWorkers: boolean;
  mainProjectsRef: MutableRefObject<Map<string, string | null>>;
  listedByBotRef: MutableRefObject<Map<string, ReadonlySet<string>>>;
  stayOnRef: MutableRefObject<ReadonlySet<string>>;
  onLand(target: string, main: string | null): void;
  canReorder: boolean;
  isDragging: boolean;
  dropPosition: BotDropPosition | null;
  onBotDragStart(botId: string, event: ReactDragEvent<HTMLDivElement>): void;
  onBotDragOver(botId: string, event: ReactDragEvent<HTMLDivElement>): void;
  onBotDragLeave(botId: string, event: ReactDragEvent<HTMLDivElement>): void;
  onBotDrop(botId: string, event: ReactDragEvent<HTMLDivElement>): void;
  onBotDragEnd(): void;
  draggingThreadId: string | null;
  onThreadDragStart(threadId: string): void;
  onThreadDragEnd(): void;
  onAssignBot(threadId: string, botId: string | null): void;
  onReparent(threadId: string, parentThreadId: string | null): void;
  assignableBots: readonly BotSpace[];
  onArchiveThread(threadId: string): void;
  onDeleteThread(threadId: string): void;
  onArchiveBot(botId: string, botName: string): void;
  onDeleteBot(botId: string, botName: string): void;
  botShortcutIndex?: number | null;
  modifierHeld?: boolean;
}

const BotGroupSection = memo(function BotGroupSection({
  space, isActive, collapsed, onToggleCollapse, onOpenBot, onNewConversation, onOpenConversation, onOpenWorker, onPrefetchThread,
  onHandled, onEdit, onSettings, onDefaultModel, onResume, onTheme, themes, themeId, botRow, welcomeProblem,
  live, targets, activeThreadId, pathname, now, providers, cleared, openNests, nestChoices, onToggleNest,
  folds, onFold, sceneEffectsWorkers, mainProjectsRef, listedByBotRef, stayOnRef, onLand,
  canReorder, isDragging, dropPosition, onBotDragStart, onBotDragOver, onBotDragLeave, onBotDrop, onBotDragEnd,
  draggingThreadId, onThreadDragStart, onThreadDragEnd, onAssignBot, onReparent, assignableBots, onArchiveThread, onDeleteThread,
  onArchiveBot, onDeleteBot,
  botShortcutIndex = null, modifierHeld = false,
}: BotGroupSectionProps) {
  // Skip full 15s conversation/worker polling while this bot group is collapsed.
  const view = useLive("bot_threads_view", { botId: space.id }, { enabled: !collapsed, pollMs: 15_000 });
  const data = view.data && view.data.botId === space.id ? view.data : null;
  useEffect(() => {
    for (const row of [...(data?.conversations ?? []), ...(data?.workers ?? [])]) noteBotThread(row.threadId, true);
  }, [data]);
  const conversations = useMemo(() => conversationLines(data?.conversations ?? [], live, activeThreadId, cleared), [data, live, activeThreadId, cleared]);
  const workers = useMemo(() => {
    const lines = workerLines(data?.workers ?? [], live, activeThreadId);
    if (lines.length) noteKnownWorkers(lines.map((row) => row.threadId));
    return lines;
  }, [data, live, activeThreadId]);
  const nested = useMemo(() => workerNests(conversations, workers), [conversations, workers]);
  const listed = useMemo(() => new Set([...conversations, ...workers].map((row) => row.threadId)), [conversations, workers]);

  const mainProjectId = useMemo(() => data?.conversations.find((row) => row.isMain)?.projectId ?? null, [data]);
  useEffect(() => { mainProjectsRef.current.set(space.id, mainProjectId); }, [mainProjectsRef, space.id, mainProjectId]);
  useEffect(() => { listedByBotRef.current.set(space.id, listed); }, [listedByBotRef, space.id, listed]);

  // If the active thread belongs to this bot, remember it and sync active bot context automatically.
  useEffect(() => {
    if (!activeThreadId || !listed.has(activeThreadId)) return;
    rememberConversation(space.id, activeThreadId);
    if (stayOnRef.current.has(activeThreadId)) return;
    if (stayOnRef.current.size) stayOnRef.current = new Set();
    if (currentBot() !== space.id) setCurrentBot(space.id);
  }, [space.id, activeThreadId, listed, stayOnRef]);

  // First-launch landing for the active bot.
  const hasData = !!data;
  useEffect(() => {
    if (!isActive || !data) return;
    const first = !hasLanded();
    markLanded();
    if (activeThreadId || !isLaunchPage(window.location.pathname)) return;
    if (!first && newThreadAsked()) return;
    const main = data.conversations.find((row) => row.isMain)?.threadId ?? landingThread(space, null, null);
    const target = first ? landingThread(space, lastConversation(space.id), listed) : main;
    if (target) onLand(target, main);
  }, [isActive, space.id, hasData, pathname, activeThreadId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Scene signals for the active bot.
  useEffect(() => {
    if (!isActive) return;
    publishSceneSignals({
      botId: space.id,
      workers: workers.map((row) => ({ threadId: row.threadId, status: row.status })),
      conversations: conversations.map((row) => ({ threadId: row.threadId, running: row.running, needsYou: !!row.needsYou })),
    });
  }, [isActive, space.id, workers, conversations]);

  const rowTargets = useMemo(() => {
    const all = new Map(targets);
    for (const row of conversations) if (!all.has(row.threadId)) { const target = hiddenThreadTarget(row, row.running ? "running" : "idle"); if (target) all.set(row.threadId, target); }
    for (const row of workers) if (!all.has(row.threadId)) { const target = hiddenThreadTarget(row, row.status === "running" ? "running" : row.status === "failed" ? "failed" : "idle"); if (target) all.set(row.threadId, target); }
    return all;
  }, [targets, conversations, workers]);

  const showMachine = useMemo(() => {
    if (data?.multiHost) return true;
    const seen = new Set<string>();
    for (const row of conversations) if (row.hostName) seen.add(row.hostName);
    for (const row of workers) if (row.hostName) seen.add(row.hostName);
    return seen.size > 1;
  }, [data?.multiHost, conversations, workers]);
  const slots = useMemo(() => (isActive && sceneEffectsWorkers ? workerSlots(workers) : null), [isActive, sceneEffectsWorkers, workers]);
  const handleConversation = useCallback((row: ConversationLine, event?: ReactMouseEvent<HTMLButtonElement>) => onOpenConversation(space.id, row, event), [onOpenConversation, space.id]);
  const handleWorker = useCallback((row: WorkerLine, event?: ReactMouseEvent<HTMLButtonElement>) => onOpenWorker(space.id, row, event), [onOpenWorker, space.id]);
  const workerRow = useMemo(() => ({ now, onOpen: handleWorker, onPrefetch: onPrefetchThread, providers, showMachine, onThreadDragStart, onThreadDragEnd, targetOf: (id: string) => rowTargets.get(id) ?? null, slotOf: (id: string) => slots?.get(id) }), [now, handleWorker, onPrefetchThread, providers, showMachine, onThreadDragStart, onThreadDragEnd, rowTargets, slots]);
  const nestOpen = (threadId: string, nest: WorkerNest<WorkerLine>) => nestChoices.get(threadId) ?? (openNests.has(threadId) || nest.nodes.some((node) => subtree(node).some((each) => each.selected)));

  const running = collapsed
    ? (space.activity?.turn ? 1 : 0) + (space.activity?.workers ?? 0)
    : workers.filter((row) => row.status === "running").length + conversations.filter((row) => row.running).length;
  const line = welcomeProblem ?? botRow?.mainProblem ?? spaceLine(botRow, running);
  const resume = resumeWord(botRow);
  const chooseModel = !!botRow?.mainNeedsModel;
  const singleThread = isSingleThreadBot(space) || isSingleThreadBot(botRow);
  const isRunningStatus = !welcomeProblem && !botRow?.mainProblem && botRow?.state !== "paused" && botRow?.state !== "stopped" && !botRow?.inBb && running > 0;
  const [threadDropActive, setThreadDropActive] = useState(false);

  return (
    <section aria-label={space.name} data-testid="bot-group" data-bot-id={space.id} data-active={isActive ? "" : undefined} data-amber={space.needsYou ? "" : undefined} className="mt-2 flex flex-col">
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            data-testid="bot-group-header"
            data-dragging={isDragging ? "" : undefined}
            data-drop-position={dropPosition ?? undefined}
            draggable={canReorder || undefined}
            onDragStart={canReorder ? (event) => onBotDragStart(space.id, event) : undefined}
            onDragOver={(event) => {
              if (canReorder && !isThreadMoveDrag(event.dataTransfer, draggingThreadId)) {
                onBotDragOver(space.id, event);
                return;
              }
              if (!singleThread && isThreadMoveDrag(event.dataTransfer, draggingThreadId)) {
                event.preventDefault();
                if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
                setThreadDropActive(true);
              }
            }}
            onDragLeave={(event) => {
              if (canReorder) onBotDragLeave(space.id, event);
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setThreadDropActive(false);
            }}
            onDrop={(event) => {
              setThreadDropActive(false);
              if (!singleThread && isThreadMoveDrag(event.dataTransfer, draggingThreadId)) {
                event.preventDefault();
                const draggedId = readDraggedThreadId(event.dataTransfer, draggingThreadId);
                if (draggedId) onAssignBot(draggedId, space.id);
                return;
              }
              if (canReorder) onBotDrop(space.id, event);
            }}
            onDragEnd={canReorder ? onBotDragEnd : undefined}
            className={`group/bot relative flex items-center gap-1 rounded-md px-1 py-1 hover:bg-state-hover/60 ${isDragging ? "opacity-40" : ""} ${threadDropActive ? "bg-primary/10 ring-1 ring-primary" : ""}`}
            data-studio-no-drag="all"
          >
            {dropPosition ? (
              <span
                aria-hidden
                data-testid="bot-drop-indicator"
                data-position={dropPosition}
                className={`pointer-events-none absolute inset-x-1 z-10 h-0.5 rounded-full bg-primary ${dropPosition === "before" ? "top-0" : "bottom-0"}`}
              />
            ) : null}
            <button type="button" data-testid="bot-group-open" data-bot-id={space.id} data-sidebar-nav-item="" onClick={() => onOpenBot(space.id)}
              {...dragSourceProps(refDragItem({ kind: "bot", id: space.id }, space.name))}
              className="flex min-w-0 flex-1 items-center gap-2 rounded px-1 py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <BotPresence bot={space} size={20} still={!isActive && !space.needsYou && !space.activity?.turn && !space.activity?.workers && !running} />
              <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                <span data-testid={isActive ? "bot-sidebar-name" : "bot-group-name"} data-bot-name="" className="min-w-0 truncate text-[12.5px] font-semibold text-foreground">{space.name}</span>
                {line ? (
                  <span data-testid="bot-group-status" className={`inline-flex shrink-0 items-center gap-1 text-[11px] ${isRunningStatus ? "text-success" : "text-muted-foreground"}`} title={line}>
                    {isRunningStatus ? <span aria-hidden className="size-2 shrink-0 animate-spin rounded-full border-[1.5px] border-success border-r-transparent motion-reduce:animate-none" /> : null}
                    <span className="truncate">{line}</span>
                  </span>
                ) : null}
              </span>
            </button>
            {modifierHeld && botShortcutIndex !== null ? (
              <kbd data-testid="bot-group-shortcut" className="shrink-0 rounded border border-border bg-muted/60 px-1 font-sans text-[10px] font-medium text-foreground/90">
                {formatShortcutHint(`⌃⌥${botShortcutIndex}`, `Ctrl+Alt+${botShortcutIndex}`)}
              </kbd>
            ) : null}
            {singleThread ? null : (
              <Tooltip label={`New conversation with ${space.name}`} side="top">
                <button type="button" data-testid="bot-group-new" aria-label={`New conversation with ${space.name}`}
                  onClick={(event) => { event.stopPropagation(); onNewConversation(space.id, mainProjectId); }}
                  className="flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground opacity-70 outline-none hover:bg-state-hover hover:text-foreground hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring">
                  <Icon name="Plus" className="size-3.5" />
                </button>
              </Tooltip>
            )}
            <button type="button" data-testid="bot-group-toggle" aria-expanded={!collapsed} aria-label={`${collapsed ? "Expand" : "Collapse"} ${space.name}`}
              onClick={(event) => { event.stopPropagation(); onToggleCollapse(space.id); }}
              className="flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground opacity-70 outline-none hover:bg-state-hover hover:text-foreground hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring">
              <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} className="size-3.5" />
            </button>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          {resume ? <>
            <ContextMenuItem data-testid="bot-menu-resume" onSelect={() => onResume(space.id, space.name)}>{resume === "Resume" ? `Resume ${space.name}` : `Run ${space.name} here`}</ContextMenuItem>
            <ContextMenuSeparator />
          </> : null}
          <ContextMenuItem onSelect={() => onEdit(space.id)}>Edit {space.name}…</ContextMenuItem>
          <ContextMenuItem onSelect={() => onSettings(space.id)}>Bot settings…</ContextMenuItem>
          <ContextMenuItem onSelect={() => onDefaultModel(space.id)}>Default model</ContextMenuItem>
          {themes.length ? (
            <ContextMenuSub>
              <ContextMenuSubTrigger data-testid="bot-group-theme">Theme<span aria-hidden className="ml-auto pl-3 text-muted-foreground">›</span></ContextMenuSubTrigger>
              <ContextMenuSubContent className="max-h-[var(--radix-context-menu-content-available-height)] overflow-y-auto">
                {themes.map((choice) => (
                  <ContextMenuCheckboxItem key={choice.id ?? NONE_ID} checked={themeId === choice.id} onSelect={() => onTheme(space.id, choice.id)}>{choice.name}</ContextMenuCheckboxItem>
                ))}
              </ContextMenuSubContent>
            </ContextMenuSub>
          ) : null}
          {!space.primary ? (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem data-testid="bot-menu-archive" onSelect={() => onArchiveBot(space.id, space.name)}>Archive {space.name}</ContextMenuItem>
              <ContextMenuItem data-testid="bot-menu-delete" onSelect={() => onDeleteBot(space.id, space.name)} className="text-destructive focus:bg-destructive/15 focus:text-destructive">Delete {space.name}…</ContextMenuItem>
            </>
          ) : null}
        </ContextMenuContent>
      </ContextMenu>
      {(chooseModel || resume) && !collapsed ? (
        <div className="flex items-center gap-2 px-2 pb-1 text-xs text-muted-foreground">
          {chooseModel ? <button type="button" data-testid="bot-sidebar-choose-model" onClick={() => onDefaultModel(space.id)} className="rounded-sm text-foreground underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">Choose a model</button> : null}
          {resume ? <button type="button" data-testid="bot-sidebar-resume" onClick={() => onResume(space.id, space.name)} className="rounded-sm text-foreground underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">{resume}</button> : null}
        </div>
      ) : null}
      {collapsed ? null : (
        <div data-testid="conversations" className="flex flex-col">
          {conversations.map((row) => {
            const nest = nested.nests.get(row.threadId);
            const open = !!nest && nestOpen(row.threadId, nest);
            return (
              <div key={row.threadId} data-testid="conversation-item">
                <ConversationRowView row={row} now={now} onOpen={handleConversation} onPrefetch={onPrefetchThread} onHandled={onHandled} menuTarget={rowTargets.get(row.threadId) ?? null} providers={providers} showMachine={showMachine}
                  draggingThreadId={draggingThreadId} onThreadDragStart={onThreadDragStart} onThreadDragEnd={onThreadDragEnd} onReparent={onReparent}
                  currentBotId={space.id} assignableBots={assignableBots} onAssignBot={onAssignBot} onArchiveThread={onArchiveThread} onDeleteThread={onDeleteThread}
                  toggle={nest ? <WorkersToggle nest={nest} open={open} title={row.title} onToggle={() => onToggleNest(row.threadId, !open)} /> : null} />
                {nest && open ? (
                  <div role="group" aria-label={`${row.title}'s workers`} data-testid="worker-nest" data-conversation={row.threadId} className={NEST_INDENT}>
                    <WorkerNestLevel nodes={nest.nodes} foldKey={row.threadId} now={now} row={workerRow} folds={folds} onFold={onFold} />
                  </div>
                ) : null}
              </div>
            );
          })}
          {data && !conversations.length ? <Note>No conversations yet</Note> : null}
          {!data && view.error ? <Note>{view.error}</Note> : null}
          {nested.other ? (
            <div aria-label="Other workers" data-testid="other-workers" className="flex flex-col pb-1">
              <div className={SECTION_HEAD}><h3>Other workers</h3></div>
              <WorkerNestLevel nodes={nested.other.nodes} foldKey={`${space.id}:other`} now={now} row={workerRow} folds={folds} onFold={onFold} />
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
});

export function BotSidebarPanel({ onNavigate, activeThreadId }: Pick<PluginThreadListProps, "onNavigate" | "activeThreadId">) {
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const call = useCall();
  const chosen = useCurrentBot();
  const spaces = useLive("bot_spaces", {}, { pollMs: 60_000 });
  const serverBots = spaces.data?.bots ?? NO_BOTS;
  const [optimisticOrder, setOptimisticOrder] = useState<readonly string[] | null>(null);
  const [draggingBotId, setDraggingBotId] = useState<string | null>(null);
  const [draggingThreadId, setDraggingThreadId] = useState<string | null>(null);
  const modifierHeld = useModifierHeld();
  const [dropTarget, setDropTarget] = useState<{ botId: string; position: BotDropPosition } | null>(null);
  const reorderSeqRef = useRef(0);
  useEffect(() => {
    if (!optimisticOrder) return;
    const serverIds = serverBots.map((each) => each.id);
    if (serverIds.length === optimisticOrder.length && serverIds.every((id, index) => id === optimisticOrder[index])) {
      setOptimisticOrder(null);
    }
  }, [serverBots, optimisticOrder]);
  const bots = useMemo(() => {
    if (!optimisticOrder) return serverBots;
    const byId = new Map(serverBots.map((each) => [each.id, each]));
    const ordered: BotSpace[] = [];
    const seen = new Set<string>();
    for (const id of optimisticOrder) {
      const found = byId.get(id);
      if (found && !seen.has(id)) { seen.add(id); ordered.push(found); }
    }
    for (const each of serverBots) {
      if (!seen.has(each.id)) ordered.push(each);
    }
    return ordered;
  }, [serverBots, optimisticOrder]);
  const bot = shownBot(bots, chosen, spaces.data?.currentBotId ?? null);
  const sidebar = experimental_useSidebarThreads();
  const providers = useProviders().providers;
  const pathname = usePathname();
  const page = spacePageAt(pathname);
  const list = useLive("bot_list", { includeArchived: true }, { pollMs: 60_000 });
  const archivedBots = useMemo(() => (list.data?.bots ?? []).filter((each) => each.archivedAt != null), [list.data?.bots]);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  // Polled while onboarding runs: before the first Bot, and after it until its first chat starts (its problem shows on the header's line).
  const welcomeSeen = useRef<boolean | null>(null);
  const welcome = useLive("bot_welcome", {}, { enabled: !!spaces.data && (!bots.length || welcomeSeen.current !== false), pollMs: 2_000 });
  if (welcome.data) welcomeSeen.current = welcome.data.pending;
  const [editing, setEditing] = useState<string | null>(null);
  const [pickingModel, setPickingModel] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(collapsedBots);
  const now = useNow(60_000);
  const newKey = useNewConversationKey();

  // The server learns which Bot is active, so the user's next thread is its conversation.
  useEffect(() => {
    setFocusHandler((botId) => { void call("bot_focus", { botId }).catch(() => {}); });
    return () => setFocusHandler(null);
  }, [call]);
  useEffect(() => { if (bot) setCurrentBot(bot.id); }, [bot?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const live = useMemo(() => new Map<string, LiveThread>(sidebar.threads.map((thread) => [thread.id, thread])), [sidebar.threads]);
  const targets = useMemo(() => new Map(sidebar.threads.map((thread): [string, PluginThreadActionTarget] => [thread.id, {
    id: thread.id, projectId: thread.projectId, parentThreadId: thread.parentThreadId, parentNotifications: thread.parentNotifications, archivedAt: thread.archivedAt,
    pinnedAt: thread.pinnedAt, sectionId: thread.sectionId, isUnread: thread.isUnread, status: thread.status,
    environment: thread.environment?.id == null ? null : { id: thread.environment.id, path: thread.environment.path },
  }])), [sidebar.threads]);

  const cleared = useNeedsYouHidden();
  const needsYouActions = useNeedsYouActions();
  const [openNests, setOpenNests] = useState(openWorkerNests);
  const [nestChoices, setNestChoices] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const toggleNest = useCallback((threadId: string, open: boolean) => {
    setOpenNests(setWorkerNestOpen(threadId, open));
    setNestChoices((choices) => new Map(choices).set(threadId, open));
  }, []);
  const [folds, setFolds] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const onFold = useCallback((key: string, open: boolean) => setFolds((choices) => new Map(choices).set(key, open)), []);
  const toggleCollapse = useCallback((botId: string) => {
    setCollapsed((current) => setBotCollapsed(botId, !current.has(botId)));
  }, []);

  const mainProjectsRef = useRef(new Map<string, string | null>());
  const listedByBotRef = useRef(new Map<string, ReadonlySet<string>>());
  const stayOnRef = useRef<ReadonlySet<string>>(new Set());

  // Fallback owner lookup for active threads not listed in any bot's sidebar view (e.g. older/archived).
  const knownListed = !!activeThreadId && [...listedByBotRef.current.values()].some((set) => set.has(activeThreadId));
  const owner = useLive("bot_thread_info", { threadId: activeThreadId ?? "" }, { enabled: !!activeThreadId && !knownListed, pollMs: 0 });
  useEffect(() => {
    if (!bot || !activeThreadId || knownListed) return;
    if (stayOnRef.current.has(activeThreadId)) return;
    if (stayOnRef.current.size) stayOnRef.current = new Set();
    const info = owner.data?.info;
    if (info && info.threadId === activeThreadId && info.botId !== bot.id && info.archivedAt === null) {
      rememberConversation(info.botId, activeThreadId);
      setCurrentBot(info.botId);
    }
  }, [bot?.id, activeThreadId, knownListed, owner.data]); // eslint-disable-line react-hooks/exhaustive-deps

  const openThread = useCallback((threadId: string, projectId?: string | null) => {
    const fastOpen = (navigate as { experimental_openThread?: (id: string, options: { projectId: string }) => void }).experimental_openThread;
    if (projectId && typeof fastOpen === "function") fastOpen(threadId, { projectId });
    else navigate.toThread(threadId);
    onNavigate();
  }, [navigate, onNavigate]);
  const prefetchThread = useCallback((threadId: string) => {
    (navigate as { experimental_prefetchThread?: (id: string) => void }).experimental_prefetchThread?.(threadId);
  }, [navigate]);
  // "Studio: Show the Bot" opens threads with BB's navigation while this is mounted.
  useEffect(() => { setThreadOpener((threadId) => navigate.toThread(threadId)); return () => setThreadOpener(null); }, [navigate]);
  useEffect(() => setLinkActionHandler("edit-space", () => { if (!bot) return false; navigate.toPluginPanel("studio", { subPath: `bot/${encodeURIComponent(bot.id)}/edit` }); onNavigate(); return true; }), [bot, navigate, onNavigate]);
  useEffect(() => watchNewThreadArrivals(), []);

  const handleLand = useCallback((target: string, main: string | null) => {
    void botLanding(target, main, threadLocator(sdk)).then((found) => { if (found) navigate.toThread(found.threadId); });
  }, [sdk, navigate]);

  const toPanel = useCallback((subPath?: string) => { navigate.toPluginPanel("studio", subPath ? { subPath } : {}); onNavigate(); }, [navigate, onNavigate]);

  const switchTo = useCallback((botId: string) => {
    const space = bots.find((each) => each.id === botId);
    if (!space) return;
    setEditing(null);
    const last = lastConversation(botId);
    stayOnRef.current = new Set([activeThreadId, last, space.mainThreadId].filter((id): id is string => !!id));
    setCurrentBot(botId);
    const optimistic = last ?? space.mainThreadId;
    if (!optimistic) return;
    // If the target thread is already known-live in the cached sidebar view, navigate immediately without an HTTP round-trip.
    const cachedView = peekLive("bot_threads_view", { botId });
    if (cachedView?.conversations.some((c) => c.threadId === optimistic)) {
      openThread(optimistic, space.projectId);
      return;
    }
    void botLanding(last, space.mainThreadId, threadLocator(sdk)).then((target) => {
      if (target) openThread(target.threadId, space.projectId);
      else navigate.toPluginPanel("studio", { subPath: `bot/${encodeURIComponent(botId)}` });
    });
  }, [bots, navigate, openThread, activeThreadId, sdk]);

  // "Studio: Show Bot <n>" (Ctrl+Option+1…9 by default, BB's own keybindings; app.tsx) while the sidebar is mounted.
  useEffect(() => {
    setBotSwitcher({ count: bots.length, show: (index) => { const target = switchTarget(bots, bot?.id ?? null, { index }); if (target) switchTo(target); } });
    return () => setBotSwitcher(null);
  }, [bots, bot?.id, switchTo]);

  const startNewForBot = useCallback((targetBotId: string, projectId: string | null, explicitBot = false) => {
    markLanded();
    setCurrentBot(targetBotId);
    void call("bot_focus", { botId: targetBotId }).catch(() => {});
    requestNew(explicitBot ? targetBotId : null);
    navigate.toPluginPanel("studio", { subPath: newConversationPath(targetBotId, projectId) });
    onNavigate();
  }, [call, navigate, onNavigate]);

  const newConversation = (): boolean => {
    if (!bot) return false;
    startNewForBot(bot.id, mainProjectsRef.current.get(bot.id) ?? null, false);
    return true;
  };
  const newConversationRef = useRef(newConversation);
  newConversationRef.current = newConversation;
  useEffect(() => { setConversationStarter(() => newConversationRef.current()); return () => setConversationStarter(null); }, []);

  const openBotOverview = useCallback((botId: string) => {
    setCurrentBot(botId);
    toPanel(`bot/${encodeURIComponent(botId)}`);
  }, [toPanel]);

  const openConversation = useCallback((botId: string, row: ConversationLine, event?: ReactMouseEvent<HTMLButtonElement>) => {
    if (event?.altKey) {
      void openLinkFromAnywhere(`bb://conversation/${encodeURIComponent(row.threadId)}`, { source: "botPage", how: "secondPane", title: row.title });
      onNavigate();
      return;
    }
    setCurrentBot(botId);
    rememberConversation(botId, row.threadId);
    openThread(row.threadId, row.projectId);
  }, [openThread, onNavigate]);

  const openWorker = useCallback((botId: string, row: WorkerLine, event?: ReactMouseEvent<HTMLButtonElement>) => {
    if (event?.altKey) {
      void openLinkFromAnywhere(`bb://worker/${encodeURIComponent(row.threadId)}`, { source: "botPage", how: "secondPane", title: row.title });
      onNavigate();
      return;
    }
    setCurrentBot(botId);
    rememberConversation(botId, row.threadId);
    openThread(row.threadId, row.projectId);
  }, [openThread, onNavigate]);

  const markHandled = useCallback((row: ConversationLine) => { void needsYouActions.handled(row.threadId); }, [needsYouActions]);

  const editingBot = editing ? bots.find((each) => each.id === editing) ?? null : null;
  const stage = useMainViewRect(!!editingBot);
  const editingInSidebar = !!editingBot && !stage;
  const appearanceDraft = useAppearanceDraft();
  const registry = useThemeRegistry();
  useAppMode();
  const appearance = shownAppearance(bot, appearanceDraft);
  const theme = resolveTheme(registry, appearance).theme;
  const glass = !!theme?.glass;
  const navRef = useRef<HTMLElement>(null);
  const hasMainNav = !(spaces.data && !bots.length);
  useLayoutEffect(() => {
    const content = glass && hasMainNav ? navRef.current?.closest<HTMLElement>('[data-sidebar="content"]') : null;
    if (!content) return;
    content.setAttribute(OWN_SCROLL_ATTRIBUTE, "");
    return () => content.removeAttribute(OWN_SCROLL_ATTRIBUTE);
  }, [glass, hasMainNav]);

  const themes = useMemo(() => themeChoices(registry), [registry]);
  const themeOf = useMemo(() => Object.fromEntries(bots.map((each) => [each.id, shownAppearance(each, { draft: null, saved: appearanceDraft.saved })?.themeId ?? null])), [bots, appearanceDraft.saved]);
  const applyTheme = useCallback((botId: string, themeId: string | null) => {
    const target = bots.find((each) => each.id === botId);
    if (!target) return;
    saveTheme({ bot: target, themeId, registry, save: (id, next) => call("bot_set_appearance", { botId: id, appearance: next }) })
      .catch((cause: unknown) => { toast.error(errorMessage(cause) || "Couldn't apply the theme."); });
  }, [bots, registry, call]);

  const handleResume = useCallback((botId: string, botName: string) => {
    void call("bot_resume", { botId }).then(() => list.refresh(), (cause: unknown) => { toast.error(errorMessage(cause) || `Couldn't resume ${botName}.`); });
  }, [call, list]);

  const startNewUnassigned = useCallback(() => {
    markLanded();
    const targetBotId = bot?.id ?? bots[0]?.id ?? "primary";
    requestNew(null);
    navigate.toPluginPanel("studio", { subPath: newConversationPath(targetBotId, null) });
    onNavigate();
  }, [bot?.id, bots, navigate, onNavigate]);

  const handleAssignBot = useCallback((threadId: string, targetBotId: string | null) => {
    setDraggingThreadId(null);
    void call("thread_assign_bot", { threadId, botId: targetBotId }).then(
      () => { spaces.refresh(); },
      (cause: unknown) => { toast.error(errorMessage(cause) || "Couldn't move thread."); },
    );
  }, [call, spaces]);

  const handleReparent = useCallback((threadId: string, parentThreadId: string | null) => {
    setDraggingThreadId(null);
    void call("thread_reparent", { threadId, parentThreadId }).then(
      () => { spaces.refresh(); },
      (cause: unknown) => { toast.error(errorMessage(cause) || "Couldn't nest thread."); },
    );
  }, [call, spaces]);

  const handleThreadDragStart = useCallback((threadId: string) => setDraggingThreadId(threadId), []);
  const handleThreadDragEnd = useCallback(() => setDraggingThreadId(null), []);
  const assignableBots = useMemo(() => bots.filter((each) => !isSingleThreadBot(each)), [bots]);
  const handleArchiveThread = useCallback((threadId: string) => {
    void sdk.threads.archive({ threadId }).then(
      () => { spaces.refresh(); },
      (cause: unknown) => { toast.error(errorMessage(cause) || "Couldn't archive thread."); },
    );
  }, [sdk, spaces]);
  const handleDeleteThread = useCallback((threadId: string) => {
    void sdk.threads.delete({ threadId, childThreadsConfirmed: true }).then(
      () => { spaces.refresh(); },
      (cause: unknown) => { toast.error(errorMessage(cause) || "Couldn't delete thread."); },
    );
  }, [sdk, spaces]);

  const [deletingBot, setDeletingBot] = useState<{ id: string; name: string } | null>(null);
  const [deletingBotBusy, setDeletingBotBusy] = useState(false);

  const handleArchiveBot = useCallback((botId: string, botName: string) => {
    void call("bot_archive", { botId }).then(
      () => { list.refresh(); spaces.refresh(); toast.success(`Archived ${botName}`); },
      (cause: unknown) => { toast.error(errorMessage(cause) || `Couldn't archive ${botName}.`); },
    );
  }, [call, list, spaces]);

  const handleConfirmDeleteBot = useCallback(() => {
    if (!deletingBot || deletingBotBusy) return;
    setDeletingBotBusy(true);
    const target = deletingBot;
    void call("bot_remove", { botId: target.id }).then(
      () => {
        setDeletingBot(null);
        list.refresh();
        spaces.refresh();
        toast.success(`Deleted ${target.name}`);
      },
      (cause: unknown) => { toast.error(errorMessage(cause) || `Couldn't delete ${target.name}.`); },
    ).finally(() => setDeletingBotBusy(false));
  }, [deletingBot, deletingBotBusy, call, list, spaces]);

  const handleRestoreArchived = useCallback((botId: string, botName: string) => {
    setRestoringId(botId);
    void call("bot_unarchive", { botId }).then(
      () => { list.refresh(); spaces.refresh(); },
      (cause: unknown) => { toast.error(errorMessage(cause) || `Couldn't restore ${botName}.`); },
    ).finally(() => setRestoringId((current) => (current === botId ? null : current)));
  }, [call, list, spaces]);

  const canReorder = bots.length > 1;
  const resolveDropPosition = useCallback((draggedId: string | null, targetId: string, event: ReactDragEvent<HTMLDivElement>): BotDropPosition => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.height > 0) return event.clientY > rect.top + rect.height / 2 ? "after" : "before";
    if (draggedId) {
      const ids = bots.map((each) => each.id);
      const from = ids.indexOf(draggedId);
      const to = ids.indexOf(targetId);
      if (from >= 0 && to >= 0 && from < to) return "after";
    }
    return "before";
  }, [bots]);

  const handleBotDragStart = useCallback((botId: string, event: ReactDragEvent<HTMLDivElement>) => {
    if (event.dataTransfer) {
      if (event.target === event.currentTarget) event.dataTransfer.effectAllowed = "move";
      try { event.dataTransfer.setData(BOT_REORDER_DRAG_TYPE, botId); } catch { /* ignore */ }
    }
    setDraggingBotId(botId);
    setDropTarget(null);
  }, []);

  const handleBotDragOver = useCallback((targetBotId: string, event: ReactDragEvent<HTMLDivElement>) => {
    if (!isBotReorderDrag(event.dataTransfer, draggingBotId)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    if (draggingBotId === targetBotId) {
      setDropTarget((current) => (current?.botId === targetBotId ? null : current));
      return;
    }
    const position = resolveDropPosition(draggingBotId, targetBotId, event);
    setDropTarget((current) => (current?.botId === targetBotId && current.position === position ? current : { botId: targetBotId, position }));
  }, [draggingBotId, resolveDropPosition]);

  const handleBotDragLeave = useCallback((targetBotId: string, event: ReactDragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDropTarget((current) => (current?.botId === targetBotId ? null : current));
  }, []);

  const handleBotDragEnd = useCallback(() => {
    setDraggingBotId(null);
    setDropTarget(null);
  }, []);

  const handleBotDrop = useCallback((targetBotId: string, event: ReactDragEvent<HTMLDivElement>) => {
    if (!isBotReorderDrag(event.dataTransfer, draggingBotId)) return;
    event.preventDefault();
    let draggedId = draggingBotId;
    if (!draggedId && event.dataTransfer) {
      try { draggedId = event.dataTransfer.getData(BOT_REORDER_DRAG_TYPE) || null; } catch { draggedId = null; }
    }
    const position = dropTarget?.botId === targetBotId ? dropTarget.position : resolveDropPosition(draggedId, targetBotId, event);
    setDraggingBotId(null);
    setDropTarget(null);
    if (!draggedId) return;
    const nextIds = reorderBotIds(bots.map((each) => each.id), draggedId, targetBotId, position);
    if (!nextIds) return;
    const seq = ++reorderSeqRef.current;
    setOptimisticOrder(nextIds);
    void call("bot_reorder", { botIds: nextIds }).then(
      () => { if (reorderSeqRef.current === seq) spaces.refresh(); },
      (cause: unknown) => {
        if (reorderSeqRef.current === seq) setOptimisticOrder(null);
        toast.error(errorMessage(cause) || "Couldn't reorder bots.");
      },
    );
  }, [draggingBotId, dropTarget, resolveDropPosition, bots, call, spaces]);

  const openPage = useCallback((next: SpacePage) => {
    if (!bot) return;
    if (next === "memory") toPanel(`${MEMORY_SUBPATH}/${encodeURIComponent(bot.id)}`);
    else if (next === "skills") toPanel(skillsPagePath(bot.id));
    else if (next === "library") toPanel();
    else if (next === "new") newConversation();
    else if (next === "automations") { navigate.toPluginPanel("automations"); onNavigate(); }
    else if (next === "conversations") toPanel(olderPath(bot.id));
  }, [bot, toPanel, navigate, onNavigate]); // eslint-disable-line react-hooks/exhaustive-deps

  const focusSidebar = useCallback(() => {
    const root = navRef.current;
    if (!root) return;
    const active = activeThreadId
      ? root.querySelector<HTMLElement>(`[data-sidebar-nav-item][data-thread-id="${CSS.escape(activeThreadId)}"]`)
      : null;
    const target = active ?? root.querySelector<HTMLElement>("[data-sidebar-nav-item]");
    target?.focus();
  }, [activeThreadId]);

  const stepThread = useCallback((delta: -1 | 1) => {
    const root = navRef.current;
    if (!root) return;
    const rows = Array.from(root.querySelectorAll<HTMLButtonElement>("[data-sidebar-nav-item][data-thread-id]"));
    if (!rows.length) return;
    const currentIndex = activeThreadId ? rows.findIndex((el) => el.dataset.threadId === activeThreadId) : -1;
    const nextIndex = currentIndex < 0
      ? (delta > 0 ? 0 : rows.length - 1)
      : (currentIndex + delta + rows.length) % rows.length;
    rows[nextIndex]?.click();
  }, [activeThreadId]);

  useEffect(() => {
    setSidebarShortcutActions({
      focusSidebar,
      stepThread,
      openPage,
      activeThreadId: () => activeThreadId ?? null,
      archiveThread: handleArchiveThread,
    });
    return () => setSidebarShortcutActions(null);
  }, [focusSidebar, stepThread, openPage, activeThreadId, handleArchiveThread]);

  // ⌘1–⌘9 and ⌘0 (Ctrl+1–0 on non-Mac) jump directly to the 1st–10th visible thread in Studio's sidebar.
  useEffect(() => {
    const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || "");
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!mod || event.altKey || event.shiftKey) return;
      if (!/^[0-9]$/.test(event.key)) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      const root = navRef.current;
      if (!root) return;
      const rows = Array.from(root.querySelectorAll<HTMLButtonElement>("[data-sidebar-nav-item][data-thread-id]"));
      const index = event.key === "0" ? 9 : Number(event.key) - 1;
      const target = rows[index];
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      target.click();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  // While holding ⌘ or ⌃, stamp ⌘1..⌘9, ⌘0 onto the first 10 visible sidebar threads in visual order.
  useLayoutEffect(() => {
    const root = navRef.current;
    if (!root) return;
    const rows = Array.from(root.querySelectorAll<HTMLElement>("[data-sidebar-nav-item][data-thread-id]"));
    if (!modifierHeld) {
      for (const el of rows) el.removeAttribute("data-shortcut-hint");
      return;
    }
    const prefix = formatShortcutHint("⌘", "Ctrl+");
    rows.forEach((el, index) => {
      if (index < 10) {
        const digit = index === 9 ? "0" : String(index + 1);
        el.setAttribute("data-shortcut-hint", `${prefix}${digit}`);
      } else {
        el.removeAttribute("data-shortcut-hint");
      }
    });
    return () => {
      for (const el of rows) el.removeAttribute("data-shortcut-hint");
    };
  }, [modifierHeld, bots, collapsed, openNests]);

  const handleSidebarKeyDown = useCallback((event: ReactKeyboardEvent<HTMLElement>) => {
    const root = navRef.current;
    if (!root) return;
    const target = event.target as HTMLElement | null;
    if (!target || target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable) return;
    if (event.key === "Escape") {
      if (focusComposerElement()) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    const items = Array.from(root.querySelectorAll<HTMLElement>("[data-sidebar-nav-item]"));
    const index = items.indexOf(target);
    if (index < 0) return;

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length];
      next?.focus();
      return;
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const botIdAttr = target.dataset.botId;
      if (botIdAttr && target.dataset.testid === "bot-group-open") {
        const isCollapsed = collapsed.has(botIdAttr);
        if ((event.key === "ArrowLeft" && !isCollapsed) || (event.key === "ArrowRight" && isCollapsed)) {
          event.preventDefault();
          toggleCollapse(botIdAttr);
        }
        return;
      }
      const toggleBtn = target.closest('[data-testid="conversation-item"]')?.querySelector<HTMLButtonElement>('[data-testid="workers-toggle"]');
      if (toggleBtn) {
        const expanded = toggleBtn.getAttribute("aria-expanded") === "true";
        if ((event.key === "ArrowLeft" && expanded) || (event.key === "ArrowRight" && !expanded)) {
          event.preventDefault();
          toggleBtn.click();
        }
      }
      return;
    }
    const threadIdAttr = target.dataset.threadId;
    const isMainAttr = target.hasAttribute("data-is-main");
    if (threadIdAttr && !isMainAttr) {
      if ((event.metaKey || event.ctrlKey) && event.key === "Backspace") {
        event.preventDefault();
        handleArchiveThread(threadIdAttr);
        return;
      }
      if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === "m") {
        event.preventDefault();
        openThreadPicker({ mode: "move", threadId: threadIdAttr });
      }
    }
  }, [collapsed, toggleCollapse, handleArchiveThread]);

  if (spaces.data && !bots.length && welcome.data?.pending !== false) {
    return <nav aria-label="Bot" aria-busy="true" data-testid="bot-sidebar" className="studio-root" />;
  }
  if (spaces.data && !bots.length) {
    return (
      <nav aria-label="Bot" data-testid="bot-sidebar" className="studio-root flex flex-col gap-2 px-3 py-3 text-sm">
        <NoDragStyle />
        <p className="text-muted-foreground">No Bot yet.</p>
        <button type="button" data-studio-no-drag="all" onClick={() => toPanel("bot/new")} className="self-start rounded-md border border-border px-2.5 py-1 text-foreground hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">Make your Bot</button>
      </nav>
    );
  }

  return (
    <nav aria-label={bots.length > 1 ? "Bots" : (bot ? bot.name : "Bot")} data-testid="bot-sidebar" ref={navRef} onKeyDown={handleSidebarKeyDown} className={glass ? GLASS_NAV : "studio-root relative flex min-h-full shrink-0 flex-col px-1.5"}>
      <NoDragStyle />
      <div data-testid="bot-sidebar-rows" {...(glass ? { "data-fork-overlay-scroll": "" } : {})} className={glass ? GLASS_ROWS : "contents"} style={glass ? { maskImage: ROWS_FADE, WebkitMaskImage: ROWS_FADE } : undefined}>
        <SharedSpaceNav newKey={newKey} bot={bot} glass={glass} page={page} onPage={openPage} />
        {editingBot ? <EditSpace key={editingBot.id} bot={editingBot} bots={bots} stage={stage} onClose={() => setEditing(null)} /> : null}
        {editingInSidebar ? null : (
          <div data-testid="bot-groups" className="flex flex-col pb-2">
            {bots.map((space, index) => (
              <BotGroupSection
                key={space.id}
                space={space}
                botShortcutIndex={index < 9 ? index + 1 : null}
                modifierHeld={modifierHeld}
                isActive={space.id === bot?.id}
                collapsed={collapsed.has(space.id)}
                onToggleCollapse={toggleCollapse}
                onOpenBot={openBotOverview}
                onNewConversation={(id, projectId) => startNewForBot(id, projectId, true)}
                onOpenConversation={openConversation}
                onOpenWorker={openWorker}
                onPrefetchThread={prefetchThread}
                onHandled={markHandled}
                onEdit={(id) => { setCurrentBot(id); toPanel(`bot/${encodeURIComponent(id)}/edit`); }}
                onSettings={(id) => { setCurrentBot(id); toPanel(`bot/${encodeURIComponent(id)}/controls`); }}
                onArchiveBot={handleArchiveBot}
                onDeleteBot={(id, name) => setDeletingBot({ id, name })}
                onDefaultModel={(id) => setPickingModel(id)}
                onResume={handleResume}
                onTheme={applyTheme}
                themes={themes}
                themeId={themeOf[space.id] ?? null}
                botRow={list.data?.bots.find((each) => each.id === space.id)}
                welcomeProblem={space.id === bot?.id && welcome.data?.pending && welcome.data.problem ? welcome.data.problem : null}
                live={live}
                targets={targets}
                activeThreadId={activeThreadId}
                pathname={pathname}
                now={now}
                providers={providers}
                cleared={cleared}
                openNests={openNests}
                nestChoices={nestChoices}
                onToggleNest={toggleNest}
                folds={folds}
                onFold={onFold}
                sceneEffectsWorkers={theme?.kind === "scene" && !!appearance?.effects.workers}
                mainProjectsRef={mainProjectsRef}
                listedByBotRef={listedByBotRef}
                stayOnRef={stayOnRef}
                onLand={handleLand}
                canReorder={canReorder}
                isDragging={draggingBotId === space.id}
                dropPosition={dropTarget?.botId === space.id ? dropTarget.position : null}
                onBotDragStart={handleBotDragStart}
                onBotDragOver={handleBotDragOver}
                onBotDragLeave={handleBotDragLeave}
                onBotDrop={handleBotDrop}
                onBotDragEnd={handleBotDragEnd}
                draggingThreadId={draggingThreadId}
                onThreadDragStart={handleThreadDragStart}
                onThreadDragEnd={handleThreadDragEnd}
                onAssignBot={handleAssignBot}
                onReparent={handleReparent}
                assignableBots={assignableBots}
                onArchiveThread={handleArchiveThread}
                onDeleteThread={handleDeleteThread}
              />
            ))}
            <UnassignedThreadsSection
              bots={bots}
              activeThreadId={activeThreadId}
              now={now}
              draggingThreadId={draggingThreadId}
              onThreadDragStart={handleThreadDragStart}
              onThreadDragEnd={handleThreadDragEnd}
              onNewThread={startNewUnassigned}
              onOpenThread={(threadId, projectId, event) => {
                if (event?.altKey) {
                  void openLinkFromAnywhere(`bb://conversation/${encodeURIComponent(threadId)}`, { source: "botPage", how: "secondPane" });
                  onNavigate();
                  return;
                }
                openThread(threadId, projectId);
              }}
              onPrefetchThread={prefetchThread}
              onAssignBot={handleAssignBot}
              onReparent={handleReparent}
            />
            {archivedBots.length > 0 ? (
              <div className="mt-1 flex flex-col gap-0.5 px-1" data-testid="archived-bots-section">
                <button
                  type="button"
                  data-testid="archived-bots-toggle"
                  aria-expanded={archivedOpen}
                  onClick={() => setArchivedOpen((open) => !open)}
                  className="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
                >
                  <Icon name={archivedOpen ? "ChevronDown" : "ChevronRight"} className="size-3 shrink-0" />
                  <span className="truncate">Archived bots ({archivedBots.length})</span>
                </button>
                {archivedOpen ? (
                  <div className="flex flex-col gap-0.5 pl-2" data-testid="archived-bots-list">
                    {archivedBots.map((archived) => (
                      <div key={archived.id} data-archived-bot={archived.id} className="flex h-7 items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-state-hover">
                        <button
                          type="button"
                          onClick={() => toPanel(`bot/${encodeURIComponent(archived.id)}/controls`)}
                          className="flex min-w-0 flex-1 items-center gap-1.5 truncate text-left hover:text-foreground"
                        >
                          <span className="shrink-0">{archived.avatar}</span>
                          <span className="truncate">{archived.name}</span>
                        </button>
                        <button
                          type="button"
                          data-testid="archived-bot-restore"
                          disabled={restoringId === archived.id}
                          onClick={() => handleRestoreArchived(archived.id, archived.name)}
                          className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-foreground hover:bg-state-active disabled:opacity-50"
                        >
                          Restore
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
        <div className="flex-1" />
      </div>
      {pickingModel ? <DefaultModelDialog key={pickingModel} botId={pickingModel} onClose={() => setPickingModel(null)} /> : null}
      <Dialog open={!!deletingBot} onOpenChange={(open) => { if (!open && !deletingBotBusy) setDeletingBot(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete {deletingBot?.name}?</DialogTitle>
            <DialogDescription>This permanently removes {deletingBot?.name} and archives its conversations. Pages, files, and Library items stay.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" disabled={deletingBotBusy} onClick={() => setDeletingBot(null)}>Cancel</Button>
            <Button type="button" variant="destructive" size="sm" data-testid="bot-delete-confirm" disabled={deletingBotBusy} onClick={handleConfirmDeleteBot}>Delete {deletingBot?.name}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {editingInSidebar ? null : (
        <footer className={glass ? "-mx-1.5 flex shrink-0 items-center gap-1 px-2 py-1.5" : "sticky bottom-0 z-10 -mx-1.5 flex items-center gap-1 border-t border-border px-2 py-1.5"} style={glass ? undefined : { background: "var(--sidebar, var(--background))" }} data-studio-no-drag="all">
          <button type="button" data-testid="space-new" aria-label="New bot" onClick={() => toPanel("bot/new")}
            className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-xs font-medium text-muted-foreground outline-none hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
            <Icon name="Plus" className="size-3.5 shrink-0" />
            <span className="truncate">New bot</span>
          </button>
          <Tooltip label={`Keyboard shortcuts (${formatShortcutHint("⌘/", "Ctrl+/")})`} side="top">
            <button type="button" data-testid="sidebar-shortcuts-btn" aria-label="Keyboard shortcuts" onClick={openShortcutsModal}
              className="flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-muted-foreground outline-none hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
              <kbd className="font-sans">{formatShortcutHint("⌘/", "Ctrl+/")}</kbd>
            </button>
          </Tooltip>
        </footer>
      )}
    </nav>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <p className="px-2 py-1 text-xs text-muted-foreground">{children}</p>;
}

const NO_BOTS: never[] = [];
const NO_PROVIDERS: readonly ProviderCatalogEntry[] = [];
