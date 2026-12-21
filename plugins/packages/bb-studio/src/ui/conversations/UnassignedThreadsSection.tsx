import { useSdk } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent, type MouseEvent as ReactMouseEvent } from "react";
import type { BotSpace, UnassignedThreadRow } from "../../bot/threads-contract";
import { isSingleThreadBot } from "../../bot/single-thread";
import { Icon, openAppPath, Tooltip } from "../../kit/app/index";
import { usePathname } from "../../kit/app/route";
import { threadDragItem, writeDragItem } from "../../kit/app/item-drag";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger } from "../../kit/ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "../../kit/ui/dropdown-menu";
import { errorMessage } from "../../kit/format";
import { toast } from "sonner";
import { useCall, useLive } from "../live";
import type { CouncilSummary } from "../../councils/contract";
import type { StudioProjectSummary } from "../../projects/contract";
import { IDLE_FADE_MS } from "../projects/helpers";
import { shortAge, shortMachineName, type LiveThread } from "./model";

export const THREAD_MOVE_DRAG_TYPE = "application/x-bb-studio-thread-id";

export function isThreadMoveDrag(dataTransfer: DataTransfer | null | undefined, draggingThreadId: string | null): boolean {
  if (draggingThreadId) return true;
  if (!dataTransfer) return false;
  try {
    return Array.from(dataTransfer.types ?? []).includes(THREAD_MOVE_DRAG_TYPE);
  } catch {
    return false;
  }
}

export function readDraggedThreadId(dataTransfer: DataTransfer | null | undefined, draggingThreadId: string | null): string | null {
  if (draggingThreadId) return draggingThreadId;
  if (!dataTransfer) return null;
  try {
    return dataTransfer.getData(THREAD_MOVE_DRAG_TYPE) || null;
  } catch {
    return null;
  }
}

interface ThreadNode {
  row: UnassignedThreadRow;
  children: ThreadNode[];
}

export function buildUnassignedTree(rows: readonly UnassignedThreadRow[]): ThreadNode[] {
  const byId = new Map<string, ThreadNode>(rows.map((row) => [row.threadId, { row, children: [] }]));
  const roots: ThreadNode[] = [];
  for (const row of rows) {
    const node = byId.get(row.threadId)!;
    const parent = row.parentThreadId && row.parentThreadId !== row.threadId ? byId.get(row.parentThreadId) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

const INK_55 = "text-[color-mix(in_oklab,var(--foreground)_55%,transparent)]";
const HOVER_PREFETCH_DELAY_MS = 65;

export interface BotThreadListItem {
  threadId: string;
  title: string;
  botId: string;
  botName: string;
  projectId: string | null;
  running: boolean;
  needsYou: boolean;
  failed: boolean;
  updatedAt: number;
  latest: string | null;
}

export interface UnassignedThreadsSectionProps {
  bots: readonly BotSpace[];
  projects?: readonly StudioProjectSummary[];
  councils?: readonly CouncilSummary[];
  onRefreshProjects?: () => void;
  onRefreshCouncils?: () => void;
  botThreads?: readonly BotThreadListItem[];
  activeThreadId: string | null;
  live?: ReadonlyMap<string, LiveThread>;
  now: number;
  draggingThreadId: string | null;
  onThreadDragStart(threadId: string): void;
  onThreadDragEnd(): void;
  onNewThread(): void;
  onOpenThread(threadId: string, projectId?: string | null, event?: ReactMouseEvent<HTMLButtonElement>): void;
  onPrefetchThread?(threadId: string): void;
  onAssignBot(threadId: string, botId: string | null): void;
  onReparent(threadId: string, parentThreadId: string | null): void;
}

export function UnassignedThreadsSection({
  bots,
  projects = [],
  councils: allCouncils = [],
  onRefreshProjects,
  onRefreshCouncils,
  botThreads = [],
  activeThreadId,
  live: liveThreads,
  now,
  draggingThreadId,
  onThreadDragStart,
  onThreadDragEnd,
  onNewThread,
  onOpenThread,
  onPrefetchThread,
  onAssignBot,
  onReparent,
}: UnassignedThreadsSectionProps) {
  const sdk = useSdk();
  const call = useCall();
  const pathname = usePathname();
  const live = useLive("threads_unassigned", {}, { pollMs: 30_000 });
  const attachedGroupIds = useMemo(() => {
    const ids = new Set<string>();
    for (const project of projects) {
      for (const gid of project.groupIds ?? []) ids.add(gid);
    }
    return ids;
  }, [projects]);
  const attachedThreadIds = useMemo(() => {
    const ids = new Set<string>();
    for (const project of projects) {
      for (const t of project.threads ?? []) ids.add(t.threadId);
    }
    return ids;
  }, [projects]);
  const rows = useMemo(
    () => (live.data?.threads ?? []).filter((t) => !attachedThreadIds.has(t.threadId)),
    [live.data?.threads, attachedThreadIds],
  );
  const unattachedBotThreads = useMemo(() => {
    const seen = new Set(rows.map((r) => r.threadId));
    return botThreads
      .filter((t) => !attachedThreadIds.has(t.threadId) && !seen.has(t.threadId))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [botThreads, attachedThreadIds, rows]);
  const councils = useMemo(
    () => allCouncils.filter((c) => !attachedGroupIds.has(c.id)),
    [allCouncils, attachedGroupIds],
  );
  const multiHost = !!live.data?.multiHost;
  const tree = useMemo(() => buildUnassignedTree(rows), [rows]);
  const assignableBots = useMemo(() => bots.filter((each) => !isSingleThreadBot(each)), [bots]);
  const [headerDropActive, setHeaderDropActive] = useState(false);
  const [rowDropTarget, setRowDropTarget] = useState<string | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const hoverPrefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelHoverPrefetch = useCallback(() => {
    if (hoverPrefetchTimerRef.current !== null) {
      clearTimeout(hoverPrefetchTimerRef.current);
      hoverPrefetchTimerRef.current = null;
    }
  }, []);
  useEffect(() => cancelHoverPrefetch, [cancelHoverPrefetch, activeThreadId]);
  const scheduleHoverPrefetch = useCallback((threadId: string) => {
    if (!onPrefetchThread) return;
    cancelHoverPrefetch();
    hoverPrefetchTimerRef.current = setTimeout(() => {
      hoverPrefetchTimerRef.current = null;
      onPrefetchThread(threadId);
    }, HOVER_PREFETCH_DELAY_MS);
  }, [cancelHoverPrefetch, onPrefetchThread]);
  const activeCouncilId = useMemo(() => {
    const match = /\/plugins\/studio\/studio\/councils\/([^/?#]+)/u.exec(pathname);
    return match ? decodeURIComponent(match[1]!) : null;
  }, [pathname]);

  const openArchivedPage = () => {
    window.history.pushState({}, "", "/archived");
    window.dispatchEvent(new PopStateEvent("popstate"));
  };

  const archiveCouncil = (councilId: string) => {
    void call("councils.archive", { councilId, archived: true }).then(
      () => onRefreshCouncils?.(),
      (cause: unknown) => toast.error(errorMessage(cause) || "Couldn't archive group."),
    );
  };

  const deleteCouncil = (councilId: string) => {
    void call("councils.delete", { councilId }).then(
      () => onRefreshCouncils?.(),
      (cause: unknown) => toast.error(errorMessage(cause) || "Couldn't delete group."),
    );
  };

  const handleHeaderDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!isThreadMoveDrag(event.dataTransfer, draggingThreadId)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    setHeaderDropActive(true);
  };

  const handleHeaderDragLeave = (event: ReactDragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setHeaderDropActive(false);
  };

  const handleHeaderDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    setHeaderDropActive(false);
    if (!isThreadMoveDrag(event.dataTransfer, draggingThreadId)) return;
    event.preventDefault();
    const draggedId = readDraggedThreadId(event.dataTransfer, draggingThreadId);
    if (draggedId) onAssignBot(draggedId, null);
  };

  const archiveThread = (threadId: string) => {
    void sdk.threads.archive({ threadId }).then(
      () => live.refresh(),
      (cause: unknown) => toast.error(errorMessage(cause) || "Couldn't archive thread."),
    );
  };

  const deleteThread = (threadId: string) => {
    void sdk.threads.delete({ threadId, childThreadsConfirmed: true }).then(
      () => live.refresh(),
      (cause: unknown) => toast.error(errorMessage(cause) || "Couldn't delete thread."),
    );
  };

  const renderNode = (node: ThreadNode, depth: number) => {
    const { row } = node;
    const selected = row.threadId === activeThreadId;
    const liveThread = liveThreads?.get(row.threadId);
    const needsYou = !!liveThread?.hasPendingInteraction;
    const unread = !selected && !row.running && !!(liveThread?.indicator === "unread-success" || liveThread?.isUnread);
    const dropHere = rowDropTarget === row.threadId;
    const menuOpen = openMenuId === row.threadId;
    const isIdle = !row.running && !needsYou && !selected && !unread && !menuOpen && row.updatedAt > 0 && now - row.updatedAt > IDLE_FADE_MS;
    return (
      <div key={row.threadId} className={depth > 0 ? "pl-3" : undefined}>
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <div className="group/thread relative flex items-center">
              <button
                type="button"
                data-testid="unassigned-thread-row"
                data-thread-id={row.threadId}
                data-sidebar-nav-item=""
                data-needs-you={needsYou ? "" : undefined}
                data-unread={unread ? "" : undefined}
                aria-current={selected ? "page" : undefined}
                onClick={(event) => onOpenThread(row.threadId, row.projectId, event)}
                onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  cancelHoverPrefetch();
                  if (!selected) onPrefetchThread?.(row.threadId);
                }}
                onMouseEnter={() => { if (!selected) scheduleHoverPrefetch(row.threadId); }}
                onMouseLeave={cancelHoverPrefetch}
                draggable
                onDragStart={(event) => {
                  event.dataTransfer.effectAllowed = "all";
                  writeDragItem(event.dataTransfer, threadDragItem({ id: row.threadId, title: row.title }));
                  try { event.dataTransfer.setData(THREAD_MOVE_DRAG_TYPE, row.threadId); } catch { /* ignore */ }
                  onThreadDragStart(row.threadId);
                }}
                onDragEnd={onThreadDragEnd}
                onDragOver={(event) => {
                  if (!isThreadMoveDrag(event.dataTransfer, draggingThreadId)) return;
                  if (draggingThreadId === row.threadId) return;
                  event.preventDefault();
                  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
                  setRowDropTarget(row.threadId);
                }}
                onDragLeave={(event) => {
                  if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                  setRowDropTarget((current) => (current === row.threadId ? null : current));
                }}
                onDrop={(event) => {
                  setRowDropTarget(null);
                  if (!isThreadMoveDrag(event.dataTransfer, draggingThreadId)) return;
                  event.preventDefault();
                  const draggedId = readDraggedThreadId(event.dataTransfer, draggingThreadId);
                  if (draggedId && draggedId !== row.threadId) onReparent(draggedId, row.threadId);
                }}
                className={`flex w-full min-w-0 flex-col rounded-md px-2 py-1 text-left text-[13px] text-foreground outline-none transition-opacity hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=page]:bg-state-active ${
                  needsYou
                    ? "bg-warning/10 shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--warning)_45%,transparent)]"
                    : row.running
                      ? "bg-success/[0.08] shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--success)_30%,transparent)]"
                      : ""
                } ${menuOpen ? "bg-state-hover pr-12" : "group-hover/thread:pr-12 group-focus-within/thread:pr-12"} ${isIdle ? "opacity-45 hover:opacity-100 focus-visible:opacity-100" : ""} ${dropHere ? "bg-primary/10 ring-1 ring-primary" : ""}`}
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  {row.running ? (
                    <span role="img" aria-label="Working" className="size-2.5 shrink-0 animate-spin rounded-full border-[1.5px] border-success border-r-transparent" />
                  ) : needsYou ? (
                    <span role="img" aria-label="Needs you" className="size-2 shrink-0 rounded-full bg-warning" />
                  ) : unread ? (
                    <span
                      data-testid="unassigned-thread-unread-dot"
                      aria-label="Unread"
                      className="size-2 shrink-0 rounded-full bg-primary shadow-[0_0_6px_color-mix(in_oklab,var(--primary)_60%,transparent)]"
                    />
                  ) : null}
                  <span data-testid="unassigned-thread-title" className="min-w-0 flex-1 truncate text-[12.5px] font-medium leading-[17px]">{row.title}</span>
                  {row.repoName ? (
                    <span data-testid="unassigned-thread-repo" title={row.branch ? `${row.repoName} · ${row.branch}` : row.repoName} className="max-w-[72px] shrink-0 truncate rounded bg-foreground/[0.06] px-1.5 text-[11px] leading-4 text-muted-foreground">
                      {row.repoName}
                    </span>
                  ) : null}
                  {multiHost && row.hostName ? (
                    <span data-testid="unassigned-thread-machine" title={row.hostName} className={`max-w-[72px] shrink-0 truncate rounded bg-foreground/[0.06] px-1.5 py-px text-[10px] leading-[14px] font-medium text-muted-foreground ${menuOpen ? "opacity-100" : "opacity-0 group-hover/thread:opacity-100 group-focus-within/thread:opacity-100"}`}>
                      {shortMachineName(row.hostName)}
                    </span>
                  ) : null}
                  <span className={`shrink-0 text-[10.5px] tabular-nums ${INK_55} ${menuOpen ? "opacity-100" : "group-hover/thread:hidden group-focus-within/thread:hidden"}`}>{shortAge(row.updatedAt, now)}</span>
                </div>
                <span className={`truncate text-[11px] leading-[15px] ${needsYou ? "text-warning" : row.running ? "text-success" : "text-muted-foreground/75"}`}>
                  {needsYou ? "Needs you" : row.running ? "Working…" : "Idle"}
                </span>
              </button>
              <span className={`absolute right-1 flex items-center gap-0.5 ${menuOpen ? "opacity-100" : "opacity-0 group-hover/thread:opacity-100 group-focus-within/thread:opacity-100"}`} data-studio-no-drag="all">
                <Tooltip label="Archive" side="top">
                  <button
                    type="button"
                    data-testid="unassigned-thread-archive"
                    aria-label={`Archive ${row.title}`}
                    onClick={(event) => { event.stopPropagation(); archiveThread(row.threadId); }}
                    className="flex size-5 items-center justify-center rounded text-muted-foreground outline-none hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Icon name="Archive" className="size-3.5" />
                  </button>
                </Tooltip>
                <DropdownMenu open={menuOpen} onOpenChange={(open) => setOpenMenuId(open ? row.threadId : null)}>
                  <Tooltip label="More actions" side="top">
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        data-testid="unassigned-thread-more"
                        aria-label={`More actions for ${row.title}`}
                        onClick={(event) => event.stopPropagation()}
                        className="flex size-5 items-center justify-center rounded text-muted-foreground outline-none hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <Icon name="MoreHorizontal" className="size-3.5" />
                      </button>
                    </DropdownMenuTrigger>
                  </Tooltip>
                  <DropdownMenuContent align="end">
                    {assignableBots.length > 0 ? (
                      <DropdownMenuSub>
                        <DropdownMenuSubTrigger>Move to Bot</DropdownMenuSubTrigger>
                        <DropdownMenuSubContent>
                          {assignableBots.map((bot) => (
                            <DropdownMenuItem key={bot.id} onSelect={() => onAssignBot(row.threadId, bot.id)}>
                              <span className="mr-1.5">{bot.avatar}</span>
                              <span>{bot.name}</span>
                            </DropdownMenuItem>
                          ))}
                        </DropdownMenuSubContent>
                      </DropdownMenuSub>
                    ) : null}
                    {row.parentThreadId ? (
                      <DropdownMenuItem onSelect={() => onReparent(row.threadId, null)}>Move to top level</DropdownMenuItem>
                    ) : null}
                    {assignableBots.length > 0 || row.parentThreadId ? <DropdownMenuSeparator /> : null}
                    <DropdownMenuItem onSelect={() => archiveThread(row.threadId)}>Archive</DropdownMenuItem>
                    <DropdownMenuItem variant="destructive" onSelect={() => deleteThread(row.threadId)}>Delete</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </span>
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent>
            {assignableBots.length > 0 ? (
              <ContextMenuSub>
                <ContextMenuSubTrigger>Move to Bot<span aria-hidden className="ml-auto pl-3 text-muted-foreground">›</span></ContextMenuSubTrigger>
                <ContextMenuSubContent>
                  {assignableBots.map((bot) => (
                    <ContextMenuItem key={bot.id} onSelect={() => onAssignBot(row.threadId, bot.id)}>
                      <span className="mr-1.5">{bot.avatar}</span>
                      <span>{bot.name}</span>
                    </ContextMenuItem>
                  ))}
                </ContextMenuSubContent>
              </ContextMenuSub>
            ) : null}
            {row.parentThreadId ? (
              <ContextMenuItem onSelect={() => onReparent(row.threadId, null)}>Move to top level</ContextMenuItem>
            ) : null}
            {assignableBots.length > 0 || row.parentThreadId ? <ContextMenuSeparator /> : null}
            <ContextMenuItem onSelect={() => archiveThread(row.threadId)}>Archive</ContextMenuItem>
            <ContextMenuItem onSelect={() => deleteThread(row.threadId)} className="text-destructive focus:bg-destructive/15 focus:text-destructive">Delete</ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
        {node.children.length > 0 ? node.children.map((child) => renderNode(child, depth + 1)) : null}
      </div>
    );
  };

  const renderCouncilRow = (council: CouncilSummary) => {
    const selected = council.id === activeCouncilId;
    const menuKey = `council:${council.id}`;
    const menuOpen = openMenuId === menuKey;
    const isIdle = council.runningCount === 0 && council.needsInputCount === 0 && !selected && !menuOpen && council.updatedAt > 0 && now - council.updatedAt > IDLE_FADE_MS;
    return (
      <div key={council.id} className="group/thread relative flex items-center">
        <button
          type="button"
          data-testid="council-sidebar-row"
          data-council-id={council.id}
          data-sidebar-nav-item=""
          aria-current={selected ? "page" : undefined}
          onClick={() => openAppPath(`/plugins/studio/studio/councils/${encodeURIComponent(council.id)}`)}
          className={`flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-left text-[13px] text-foreground outline-none transition-opacity hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=page]:bg-state-active ${menuOpen ? "bg-state-hover pr-12" : "group-hover/thread:pr-12 group-focus-within/thread:pr-12"} ${isIdle ? "opacity-45 hover:opacity-100 focus-visible:opacity-100" : ""}`}
        >
          {council.runningCount > 0 ? (
            <span role="img" aria-label="Working" className="size-2.5 shrink-0 animate-spin rounded-full border-[1.5px] border-success border-r-transparent" />
          ) : council.needsInputCount > 0 ? (
            <span role="img" aria-label="Needs input" className="size-2 shrink-0 rounded-full bg-amber-400" />
          ) : (
            <Icon name="Users" className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="min-w-0 flex-1 truncate">{council.title}</span>
          <span className={`shrink-0 text-[11px] tabular-nums ${INK_55} ${menuOpen ? "opacity-100" : "opacity-0 group-hover/thread:opacity-100 group-focus-within/thread:opacity-100"}`}>
            {shortAge(council.updatedAt, now)}
          </span>
        </button>
        <span className={`absolute right-1 flex items-center gap-0.5 ${menuOpen ? "opacity-100" : "opacity-0 group-hover/thread:opacity-100 group-focus-within/thread:opacity-100"}`} data-studio-no-drag="all">
          <Tooltip label="Archive" side="top">
            <button
              type="button"
              aria-label={`Archive ${council.title}`}
              onClick={(event) => { event.stopPropagation(); archiveCouncil(council.id); }}
              className="flex size-5 items-center justify-center rounded text-muted-foreground outline-none hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Icon name="Archive" className="size-3.5" />
            </button>
          </Tooltip>
          <DropdownMenu open={menuOpen} onOpenChange={(open) => setOpenMenuId(open ? menuKey : null)}>
            <Tooltip label="More actions" side="top">
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={`More actions for ${council.title}`}
                  onClick={(event) => event.stopPropagation()}
                  className="flex size-5 items-center justify-center rounded text-muted-foreground outline-none hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Icon name="MoreHorizontal" className="size-3.5" />
                </button>
              </DropdownMenuTrigger>
            </Tooltip>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => archiveCouncil(council.id)}>Archive</DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onSelect={() => deleteCouncil(council.id)}>Delete</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      </div>
    );
  };

  const totalLoose = councils.length + unattachedBotThreads.length + tree.length;
  if (totalLoose === 0 && !draggingThreadId) return null;

  return (
    <section aria-label="Threads" data-testid="unassigned-threads-section" className="mt-2 flex flex-col">
      <div
        data-testid="unassigned-threads-header"
        onDragOver={handleHeaderDragOver}
        onDragLeave={handleHeaderDragLeave}
        onDrop={handleHeaderDrop}
        className={`flex h-7 items-center gap-1 rounded-md px-2 text-xs font-semibold text-muted-foreground ${headerDropActive ? "bg-primary/10 text-foreground ring-1 ring-primary" : ""}`}
        data-studio-no-drag="all"
      >
        <span className="min-w-0 flex-1 truncate">Threads</span>
        <Tooltip label="Archived threads" side="top">
          <button
            type="button"
            data-testid="unassigned-threads-archived-toggle"
            aria-label="Archived threads"
            onClick={openArchivedPage}
            className="flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground opacity-70 outline-none hover:bg-state-hover hover:text-foreground hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Icon name="Archive" className="size-3.5" />
          </button>
        </Tooltip>
        <Tooltip label="New thread" side="top">
          <button
            type="button"
            data-testid="unassigned-threads-new"
            aria-label="New thread"
            onClick={onNewThread}
            className="flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground opacity-70 outline-none hover:bg-state-hover hover:text-foreground hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Icon name="Plus" className="size-3.5" />
          </button>
        </Tooltip>
      </div>
      {councils.length > 0 || unattachedBotThreads.length > 0 || tree.length > 0 ? (
        <div data-testid="unassigned-threads-list" className="flex flex-col">
          {councils.map((council) => renderCouncilRow(council))}
          {unattachedBotThreads.map((item) => {
            const selected = item.threadId === activeThreadId;
            const liveThread = liveThreads?.get(item.threadId);
            const unread = !selected && !item.running && !item.needsYou && !!(liveThread?.indicator === "unread-success" || liveThread?.isUnread);
            const menuKey = `bot-thread:${item.threadId}`;
            const menuOpen = openMenuId === menuKey;
            const isIdle = !item.running && !item.needsYou && !item.failed && !selected && !unread && !menuOpen && item.updatedAt > 0 && now - item.updatedAt > IDLE_FADE_MS;
            const activeProjects = projects;
            return (
              <ContextMenu key={item.threadId}>
                <ContextMenuTrigger asChild>
                  <div className="group/thread relative flex items-center">
                    <button
                      type="button"
                      data-sidebar-nav-item=""
                      data-thread-id={item.threadId}
                      data-needs-you={item.needsYou ? "" : undefined}
                      data-unread={unread ? "" : undefined}
                      aria-current={selected ? "page" : undefined}
                      onMouseEnter={() => scheduleHoverPrefetch(item.threadId)}
                      onMouseLeave={cancelHoverPrefetch}
                      onClick={(event) => onOpenThread(item.threadId, item.projectId, event)}
                      className={`flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-left text-[13px] text-foreground outline-none transition-opacity hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=page]:bg-state-active ${menuOpen ? "bg-state-hover pr-12" : "group-hover/thread:pr-12 group-focus-within/thread:pr-12"} ${isIdle ? "opacity-45 hover:opacity-100 focus-visible:opacity-100" : ""}`}
                    >
                      {item.needsYou ? (
                        <span role="img" aria-label="Needs you" className="size-1.5 shrink-0 rounded-full bg-warning" />
                      ) : item.running ? (
                        <span role="img" aria-label="Running" className="size-2.5 shrink-0 animate-spin rounded-full border-[1.5px] border-success border-r-transparent" />
                      ) : item.failed ? (
                        <span role="img" aria-label="Failed" className="size-1.5 shrink-0 rounded-full bg-destructive" />
                      ) : unread ? (
                        <span
                          aria-label="Unread"
                          className="size-2 shrink-0 rounded-full bg-primary shadow-[0_0_6px_color-mix(in_oklab,var(--primary)_60%,transparent)]"
                        />
                      ) : (
                        <span className="size-1.5 shrink-0 rounded-full bg-muted-foreground/35" />
                      )}
                      <span className="min-w-0 flex-1 truncate">{item.title}</span>
                      <span className="shrink-0 rounded bg-foreground/8 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        {item.botName.split(/\s+/u)[0]}
                      </span>
                      <span className={`shrink-0 text-[11px] tabular-nums ${INK_55} ${menuOpen ? "opacity-100" : "opacity-0 group-hover/thread:opacity-100 group-focus-within/thread:opacity-100"}`}>
                        {shortAge(item.updatedAt, now)}
                      </span>
                    </button>
                    <span className={`absolute right-1 flex items-center gap-0.5 ${menuOpen ? "opacity-100" : "opacity-0 group-hover/thread:opacity-100 group-focus-within/thread:opacity-100"}`} data-studio-no-drag="all">
                      <Tooltip label="Archive" side="top">
                        <button
                          type="button"
                          aria-label={`Archive ${item.title}`}
                          onClick={(event) => { event.stopPropagation(); archiveThread(item.threadId); }}
                          className="flex size-5 items-center justify-center rounded text-muted-foreground outline-none hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <Icon name="Archive" className="size-3.5" />
                        </button>
                      </Tooltip>
                      <DropdownMenu open={menuOpen} onOpenChange={(open) => setOpenMenuId(open ? menuKey : null)}>
                        <Tooltip label="More actions" side="top">
                          <DropdownMenuTrigger asChild>
                            <button
                              type="button"
                              aria-label={`More actions for ${item.title}`}
                              onClick={(event) => event.stopPropagation()}
                              className="flex size-5 items-center justify-center rounded text-muted-foreground outline-none hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              <Icon name="MoreHorizontal" className="size-3.5" />
                            </button>
                          </DropdownMenuTrigger>
                        </Tooltip>
                        <DropdownMenuContent align="end">
                          {activeProjects.length > 0 ? (
                            <DropdownMenuSub>
                              <DropdownMenuSubTrigger>Attach to Project</DropdownMenuSubTrigger>
                              <DropdownMenuSubContent>
                                {activeProjects.map((project) => (
                                  <DropdownMenuItem
                                    key={project.id}
                                    onSelect={() => {
                                      void call("studio_projects_attach_thread", { projectId: project.id, threadId: item.threadId })
                                        .then(() => {
                                          onRefreshProjects?.();
                                          toast.success(`Attached to "${project.name}".`);
                                        })
                                        .catch((err) => toast.error(errorMessage(err)));
                                    }}
                                  >
                                    {project.name}
                                  </DropdownMenuItem>
                                ))}
                              </DropdownMenuSubContent>
                            </DropdownMenuSub>
                          ) : null}
                          {activeProjects.length > 0 ? <DropdownMenuSeparator /> : null}
                          <DropdownMenuItem onSelect={() => archiveThread(item.threadId)}>Archive</DropdownMenuItem>
                          <DropdownMenuItem variant="destructive" onSelect={() => deleteThread(item.threadId)}>Delete</DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </span>
                  </div>
                </ContextMenuTrigger>
                <ContextMenuContent>
                  {activeProjects.length > 0 ? (
                    <ContextMenuSub>
                      <ContextMenuSubTrigger>
                        Attach to Project
                        <span aria-hidden className="ml-auto pl-3 text-muted-foreground">›</span>
                      </ContextMenuSubTrigger>
                      <ContextMenuSubContent>
                        {activeProjects.map((project) => (
                          <ContextMenuItem
                            key={project.id}
                            onSelect={() => {
                              void call("studio_projects_attach_thread", { projectId: project.id, threadId: item.threadId })
                                .then(() => {
                                  onRefreshProjects?.();
                                  toast.success(`Attached to "${project.name}".`);
                                })
                                .catch((err) => toast.error(errorMessage(err)));
                            }}
                          >
                            {project.name}
                          </ContextMenuItem>
                        ))}
                      </ContextMenuSubContent>
                    </ContextMenuSub>
                  ) : null}
                  {activeProjects.length > 0 ? <ContextMenuSeparator /> : null}
                  <ContextMenuItem onSelect={() => archiveThread(item.threadId)}>Archive</ContextMenuItem>
                  <ContextMenuItem
                    onSelect={() => deleteThread(item.threadId)}
                    className="text-destructive focus:bg-destructive/15 focus:text-destructive"
                  >
                    Delete
                  </ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            );
          })}
          {tree.map((node) => renderNode(node, 0))}
        </div>
      ) : null}
    </section>
  );
}
