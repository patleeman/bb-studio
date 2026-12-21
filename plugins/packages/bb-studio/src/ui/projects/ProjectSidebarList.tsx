import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import type { BotSpace } from "../../bot/threads-contract";
import type { CouncilSummary } from "../../councils/contract";
import type { StudioProjectSummary } from "../../projects/contract";
import { Icon, openAppPath, Tooltip } from "../../kit/app/index";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "../../kit/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../kit/ui/dropdown-menu";
import { errorMessage } from "../../kit/format";
import { usePathname } from "../../kit/app/route";
import { BotPresence } from "../../presence/ui/BotPresence";
import type { ProviderCatalogEntry } from "../bot/ProviderStatusMark";
import { shortAge, type LiveThread } from "../conversations/model";
import { ProviderMark } from "../conversations/ProviderMark";
import { useCall } from "../live";
import { cleanText, IDLE_FADE_MS, isLiveRunning } from "./helpers";

export const PROJECTS_SUBPATH = "projects";
export const projectPath = (projectId: string) =>
  `/plugins/studio/studio/${PROJECTS_SUBPATH}/${encodeURIComponent(projectId)}`;

const EXPANDED_KEY = "bb.studio.expandedProjects";

function readExpandedProjects(): Set<string> {
  try {
    const raw = localStorage.getItem(EXPANDED_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === "string")) : new Set();
  } catch {
    return new Set();
  }
}

function writeExpandedProjects(ids: Set<string>): void {
  try {
    localStorage.setItem(EXPANDED_KEY, JSON.stringify([...ids]));
  } catch {
    // ignore storage errors
  }
}

export interface ProjectSidebarListProps {
  bots: readonly BotSpace[];
  projects: readonly StudioProjectSummary[];
  councils: readonly CouncilSummary[];
  onRefreshProjects: () => void;
  live: ReadonlyMap<string, LiveThread>;
  providers: readonly ProviderCatalogEntry[];
  now: number;
  activeThreadId: string | null;
  onOpenThread: (threadId: string) => void;
  onPrefetchThread?: (threadId: string) => void;
  onArchiveThread?: (threadId: string) => void;
  onDeleteThread?: (threadId: string) => void;
  onNewThreadInProject?: (projectId: string, defaultBotId: string | null) => void;
}

/**
 * Unified sidebar `Projects` section (below `Bots`, above `Threads`):
 * - Projects start collapsed by default with the expand caret on the right side (flush-left names).
 * - Opening a thread in full view automatically expands its parent project so the thread is highlighted.
 * - Expanded thread items use a clean 2-level layout (Line 1: icon + title + age, Line 2: current activity)
 *   with no left border, full right-click ContextMenu, and hover Archive / `···` controls.
 */
export function ProjectSidebarList({
  bots,
  projects,
  councils,
  onRefreshProjects,
  live: liveThreads,
  providers,
  now,
  activeThreadId,
  onOpenThread,
  onPrefetchThread,
  onArchiveThread,
  onDeleteThread,
  onNewThreadInProject,
}: ProjectSidebarListProps) {
  const pathname = usePathname();
  const call = useCall();
  const [expanded, setExpanded] = useState<Set<string>>(readExpandedProjects);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const primaryBotId = useMemo(() => bots.find((b) => b.primary)?.id ?? bots[0]?.id ?? null, [bots]);

  // When the user opens a full thread that belongs to a Project, expand that Project in the sidebar.
  useEffect(() => {
    if (!activeThreadId || projects.length === 0) return;
    const owning = projects.filter((p) => p.threads.some((t) => !t.archived && t.threadId === activeThreadId));
    if (owning.length === 0) return;
    setExpanded((prev) => {
      if (owning.every((p) => prev.has(p.id))) return prev;
      const next = new Set(prev);
      for (const p of owning) next.add(p.id);
      writeExpandedProjects(next);
      return next;
    });
  }, [activeThreadId, projects]);

  const groupsByProject = useMemo(() => {
    const byId = new Map(councils.map((g) => [g.id, g]));
    const map = new Map<string, CouncilSummary[]>();
    for (const project of projects) {
      const list = (project.groupIds ?? [])
        .map((id) => byId.get(id))
        .filter((g): g is CouncilSummary => Boolean(g));
      if (list.length > 0) map.set(project.id, list);
    }
    return map;
  }, [projects, councils]);

  const toggleExpand = useCallback((projectId: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      writeExpandedProjects(next);
      return next;
    });
  }, []);

  const cancelCreate = useCallback(() => {
    setCreating(false);
    setNewName("");
  }, []);

  const handleCreate = useCallback(async () => {
    const trimmed = newName.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const res = await call("studio_projects_create", { name: trimmed });
      setNewName("");
      setCreating(false);
      onRefreshProjects();
      openAppPath(projectPath(res.project.id));
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [newName, busy, call, onRefreshProjects]);

  const handleRenameSubmit = useCallback(async () => {
    const trimmed = renameDraft.trim();
    if (!renamingId || !trimmed || busy) {
      setRenamingId(null);
      return;
    }
    setBusy(true);
    try {
      await call("studio_projects_update", { projectId: renamingId, name: trimmed });
      setRenamingId(null);
      onRefreshProjects();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [renamingId, renameDraft, busy, call, onRefreshProjects]);

  const handleArchiveProject = useCallback(
    async (project: StudioProjectSummary) => {
      try {
        await call("studio_projects_archive", { projectId: project.id, archived: true });
        onRefreshProjects();
        toast.success(`Archived "${project.name}".`);
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [call, onRefreshProjects],
  );

  const handleDeleteProject = useCallback(
    async (project: StudioProjectSummary) => {
      try {
        await call("studio_projects_delete", { projectId: project.id });
        onRefreshProjects();
        toast.success(`Deleted "${project.name}".`);
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [call, onRefreshProjects],
  );

  const handleDetachThread = useCallback(
    async (projectId: string, threadId: string) => {
      try {
        await call("studio_projects_detach_thread", { projectId, threadId });
        onRefreshProjects();
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [call, onRefreshProjects],
  );

  const handleMoveThread = useCallback(
    async (fromProjectId: string, toProjectId: string, threadId: string) => {
      try {
        await call("studio_projects_attach_thread", { projectId: toProjectId, threadId });
        await call("studio_projects_detach_thread", { projectId: fromProjectId, threadId });
        onRefreshProjects();
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [call, onRefreshProjects],
  );

  return (
    <section data-testid="projects-sidebar-section" className="mt-2 mb-1 flex flex-col gap-0.5 px-1">
      <div className="flex h-7 items-center justify-between px-1.5">
        <span className="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
          Projects
        </span>
        <Tooltip label="New Project" side="top">
          <button
            type="button"
            data-studio-no-drag="all"
            onClick={() => (creating ? cancelCreate() : setCreating(true))}
            aria-label="New Project"
            className="flex size-5 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground"
          >
            <Icon name={creating ? "X" : "Plus"} className="size-3.5" />
          </button>
        </Tooltip>
      </div>

      {creating ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleCreate();
          }}
          data-vim-passthrough=""
          className="mx-1 mb-1 flex items-center gap-1 rounded-lg border border-border bg-background/80 px-2 py-1"
        >
          <input
            type="text"
            autoFocus
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDownCapture={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                cancelCreate();
              }
            }}
            placeholder="Project name…"
            className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
          />
          <button
            type="submit"
            disabled={!newName.trim() || busy}
            className="rounded px-1.5 py-0.5 text-[11px] font-medium text-foreground hover:bg-state-hover disabled:opacity-40"
          >
            Add
          </button>
          <button
            type="button"
            aria-label="Cancel creating project"
            onClick={cancelCreate}
            className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground"
          >
            <Icon name="X" className="size-3" />
          </button>
        </form>
      ) : null}

      {projects.map((project) => {
        const href = projectPath(project.id);
        const isSelected = pathname === href || pathname === `/plugins/studio/studio/${PROJECTS_SUBPATH}/${project.slug}`;
        const projectGroups = groupsByProject.get(project.id) ?? [];
        const activeProjectThreads = project.threads.filter((t) => !t.archived);
        const hasChildren = activeProjectThreads.length > 0 || projectGroups.length > 0;
        const isOpen = hasChildren && expanded.has(project.id);
        const isRenaming = renamingId === project.id;

        const anyRunning = project.runningCount > 0 || activeProjectThreads.some((t) => isLiveRunning(liveThreads.get(t.threadId)));
        const anyNeedsYou = project.needsYouCount > 0 || activeProjectThreads.some((t) => liveThreads.get(t.threadId)?.hasPendingInteraction);
        const anyUnread = project.unreadCount > 0 || activeProjectThreads.some((t) => liveThreads.get(t.threadId)?.isUnread);
        const latestActivity = activeProjectThreads.reduce((max, t) => Math.max(max, t.updatedAt, liveThreads.get(t.threadId)?.updatedAt ?? 0), project.updatedAt);
        const projectIdle = !isSelected && !anyRunning && !anyNeedsYou && !anyUnread && latestActivity > 0 && now - latestActivity > IDLE_FADE_MS;

        return (
          <div key={project.id} className="flex flex-col">
            <ContextMenu>
              <ContextMenuTrigger asChild>
                <div
                  data-testid="project-sidebar-row"
                  data-project-id={project.id}
                  data-studio-no-drag="all"
                  className={`group/proj flex h-7 items-center gap-1 rounded-md px-1.5 text-left transition-opacity ${
                    isSelected ? "bg-accent text-foreground" : "text-foreground/90 hover:bg-state-hover"
                  } ${projectIdle ? "opacity-50 hover:opacity-100" : ""}`}
                >
                  {isRenaming ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void handleRenameSubmit();
                      }}
                      data-vim-passthrough=""
                      className="flex min-w-0 flex-1 items-center gap-1"
                    >
                      <input
                        type="text"
                        autoFocus
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onBlur={() => void handleRenameSubmit()}
                        onKeyDownCapture={(e) => {
                          if (e.key === "Escape") {
                            e.preventDefault();
                            e.stopPropagation();
                            setRenamingId(null);
                          }
                        }}
                        className="min-w-0 flex-1 rounded border border-ring bg-background px-1.5 py-0.5 text-xs text-foreground outline-none"
                      />
                    </form>
                  ) : (
                    <>
                      <button
                        type="button"
                        data-sidebar-nav-item=""
                        onClick={() => openAppPath(href)}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring rounded"
                      >
                        <span
                          className={`size-1.5 shrink-0 rounded-full ${
                            anyNeedsYou
                              ? "bg-warning"
                              : anyRunning
                                ? "bg-success"
                                : anyUnread
                                  ? "bg-primary"
                                  : "bg-muted-foreground/35"
                          }`}
                        />
                        <span className="truncate text-[12.5px] font-medium">{project.name}</span>
                      </button>
                      <Tooltip label={`New thread in ${project.name}`} side="top">
                        <button
                          type="button"
                          aria-label={`New thread in ${project.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (onNewThreadInProject) onNewThreadInProject(project.id, project.defaultBotId ?? primaryBotId);
                            else openAppPath(href);
                          }}
                          className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground opacity-0 hover:bg-background/60 hover:text-foreground group-hover/proj:opacity-100 focus-visible:opacity-100"
                        >
                          <Icon name="Plus" className="size-3.5" />
                        </button>
                      </Tooltip>
                      <button
                        type="button"
                        aria-label={isOpen ? "Collapse project" : "Expand project"}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (hasChildren) toggleExpand(project.id);
                        }}
                        className={`flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-background/60 hover:text-foreground ${
                          hasChildren ? "" : "pointer-events-none opacity-0"
                        }`}
                      >
                        <Icon name={isOpen ? "ChevronDown" : "ChevronRight"} className="size-3" />
                      </button>
                    </>
                  )}
                </div>
              </ContextMenuTrigger>
              <ContextMenuContent>
                <ContextMenuItem onSelect={() => openAppPath(href)}>Open project</ContextMenuItem>
                <ContextMenuItem
                  onSelect={() => {
                    if (onNewThreadInProject) onNewThreadInProject(project.id, project.defaultBotId ?? primaryBotId);
                    else openAppPath(href);
                  }}
                >
                  New thread in project
                </ContextMenuItem>
                <ContextMenuItem
                  onSelect={() => openAppPath(`/plugins/studio/studio/councils/new?projectId=${encodeURIComponent(project.id)}`)}
                >
                  New group in project
                </ContextMenuItem>
                <ContextMenuItem
                  onSelect={() => {
                    setRenamingId(project.id);
                    setRenameDraft(project.name);
                  }}
                >
                  Rename…
                </ContextMenuItem>
                <ContextMenuSeparator />
                <ContextMenuItem onSelect={() => void handleArchiveProject(project)}>Archive</ContextMenuItem>
                <ContextMenuItem
                  onSelect={() => void handleDeleteProject(project)}
                  className="text-destructive focus:bg-destructive/15 focus:text-destructive"
                >
                  Delete
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>

            {(() => {
              // When collapsed, still auto-surface any live (running / needs-you) threads so active work is visible at a glance
              const shownThreads = isOpen
                ? activeProjectThreads.slice(0, 10)
                : activeProjectThreads.filter((t) => {
                    const lt = liveThreads.get(t.threadId);
                    return t.status === "running" || t.status === "needs-you" || isLiveRunning(lt) || !!lt?.hasPendingInteraction;
                  });
              const shownGroups = isOpen
                ? projectGroups
                : projectGroups.filter((g) => g.runningCount > 0 || g.needsInputCount > 0);
              if (shownGroups.length === 0 && shownThreads.length === 0) return null;
              return (
              <div className="flex flex-col gap-0.5 pl-3 pb-1">
                {shownGroups.map((group) => {
                  const groupHref = `/plugins/studio/studio/councils/${encodeURIComponent(group.id)}`;
                  const active = pathname === groupHref;
                  return (
                    <button
                      key={group.id}
                      type="button"
                      data-sidebar-nav-item=""
                      onClick={() => openAppPath(groupHref)}
                      className={`flex h-7 items-center gap-1.5 rounded-md px-1.5 text-left text-[12.5px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
                        active ? "bg-accent text-foreground" : "text-foreground/85 hover:bg-state-hover hover:text-foreground"
                      }`}
                    >
                      {group.runningCount > 0 ? (
                        <span className="size-2.5 shrink-0 animate-spin rounded-full border-[1.5px] border-success border-r-transparent" />
                      ) : group.needsInputCount > 0 ? (
                        <span className="size-2 shrink-0 rounded-full bg-warning" />
                      ) : (
                        <Icon name="Users" className="size-3.5 shrink-0 opacity-70" />
                      )}
                      <span className="min-w-0 flex-1 truncate">{group.title}</span>
                    </button>
                  );
                })}
                {shownThreads.map((thread) => {
                  const lt = liveThreads.get(thread.threadId);
                  const active = thread.threadId === activeThreadId;
                  const running = thread.status === "running" || isLiveRunning(lt);
                  const needsYou = thread.status === "needs-you" || !!lt?.hasPendingInteraction;
                  const failed = thread.status === "failed";
                  const unread = thread.unread || !!lt?.isUnread;
                  const title = lt?.displayTitle?.trim() || thread.title;
                  const updatedAt = Math.max(thread.updatedAt, lt?.updatedAt ?? 0);
                  const botSpace = thread.botId ? botsById.get(thread.botId) ?? null : null;
                  const menuKey = `${project.id}:${thread.threadId}`;
                  const menuOpen = openMenuId === menuKey;
                  const otherProjects = projects.filter((p) => p.id !== project.id);
                  const isIdle = !active && !running && !needsYou && !unread && !failed && !menuOpen && updatedAt > 0 && now - updatedAt > IDLE_FADE_MS;
                  const statusHighlight = needsYou
                    ? "bg-warning/10 shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--warning)_45%,transparent)]"
                    : running
                      ? "bg-success/[0.08] shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--success)_30%,transparent)]"
                      : failed
                        ? "bg-destructive/[0.09] shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--destructive)_35%,transparent)]"
                        : "";

                  return (
                    <ContextMenu key={thread.threadId}>
                      <ContextMenuTrigger asChild>
                        <div className="group/trow relative flex items-center">
                          <button
                            type="button"
                            data-sidebar-nav-item=""
                            data-thread-id={thread.threadId}
                            data-needs-you={needsYou ? "" : undefined}
                            data-status={needsYou ? "needs-you" : running ? "running" : failed ? "failed" : "idle"}
                            data-idle={isIdle ? "" : undefined}
                            data-unread={unread ? "" : undefined}
                            aria-current={active ? "page" : undefined}
                            onMouseEnter={() => onPrefetchThread?.(thread.threadId)}
                            onClick={() => onOpenThread(thread.threadId)}
                            className={`flex w-full min-w-0 flex-col rounded-md px-1.5 py-1 text-left outline-none transition-opacity hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=page]:bg-state-active ${statusHighlight} ${isIdle ? "opacity-45 hover:opacity-100 focus-visible:opacity-100" : ""} ${menuOpen ? "bg-state-hover pr-11" : "group-hover/trow:pr-11 group-focus-within/trow:pr-11"}`}
                          >
                            <div className="flex min-w-0 items-center gap-1.5">
                              {/* Single clean icon on the left: Bot icon (with running/needs-you ring & unread dot), provider mark only on hover */}
                              <span
                                title={
                                  botSpace
                                    ? `${botSpace.name}${running ? " · working" : needsYou ? " · needs you" : ""}`
                                    : running
                                      ? "Working"
                                      : needsYou
                                        ? "Needs you"
                                        : undefined
                                }
                                className={`relative inline-flex size-4 shrink-0 items-center justify-center rounded-full ${
                                  running
                                    ? "ring-[1.5px] ring-success shadow-[0_0_6px_color-mix(in_oklab,var(--success)_70%,transparent)]"
                                    : needsYou
                                      ? "ring-[1.5px] ring-warning shadow-[0_0_6px_color-mix(in_oklab,var(--warning)_70%,transparent)]"
                                      : failed
                                        ? "ring-[1.5px] ring-destructive"
                                        : ""
                                }`}
                              >
                                {botSpace ? (
                                  <BotPresence bot={botSpace} size={15} still={!running && !needsYou} />
                                ) : running ? (
                                  <span className="size-2.5 animate-spin rounded-full border-[1.5px] border-success border-r-transparent" />
                                ) : needsYou ? (
                                  <span className="size-2 rounded-full bg-warning" />
                                ) : (
                                  <ProviderMark provider={{ providerId: lt?.providerId ?? null }} providers={providers} />
                                )}
                                {unread && !needsYou && !running ? (
                                  <span
                                    aria-label="Unread"
                                    className="absolute -top-0.5 -right-0.5 size-2 rounded-full border border-background bg-primary shadow-[0_0_5px_color-mix(in_oklab,var(--primary)_70%,transparent)]"
                                  />
                                ) : null}
                              </span>
                              <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium leading-[17px] text-foreground">
                                {title}
                              </span>
                              <span className="shrink-0 text-[10.5px] tabular-nums text-muted-foreground/70 group-hover/trow:hidden">
                                {shortAge(updatedAt, now)}
                              </span>
                            </div>
                            <span
                              className={`truncate pl-[22px] text-[11px] leading-[15px] ${
                                needsYou
                                  ? "text-warning"
                                  : running
                                    ? "text-success"
                                    : failed
                                      ? "text-destructive"
                                      : "text-muted-foreground/75"
                              }`}
                            >
                              {needsYou
                                ? thread.latest
                                  ? `Needs you · ${cleanText(thread.latest)}`
                                  : "Needs you"
                                : running
                                  ? thread.latest
                                    ? `Working · ${cleanText(thread.latest)}`
                                    : "Working…"
                                  : failed
                                    ? thread.latest
                                      ? `Failed · ${cleanText(thread.latest)}`
                                      : "Failed"
                                    : thread.latest
                                      ? cleanText(thread.latest)
                                      : "Idle"}
                            </span>
                          </button>

                          {/* Hover quick actions: Archive + ··· menu */}
                          <span
                            data-studio-no-drag="all"
                            className={`absolute top-1 right-1 flex items-center gap-0.5 ${
                              menuOpen ? "opacity-100" : "opacity-0 group-hover/trow:opacity-100 group-focus-within/trow:opacity-100"
                            }`}
                          >
                            {onArchiveThread ? (
                              <Tooltip label="Archive thread" side="top">
                                <button
                                  type="button"
                                  aria-label={`Archive ${title}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onArchiveThread(thread.threadId);
                                  }}
                                  className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-background/70 hover:text-foreground"
                                >
                                  <Icon name="Archive" className="size-3" />
                                </button>
                              </Tooltip>
                            ) : null}
                            <DropdownMenu open={menuOpen} onOpenChange={(o) => setOpenMenuId(o ? menuKey : null)}>
                              <Tooltip label="More actions" side="top">
                                <DropdownMenuTrigger asChild>
                                  <button
                                    type="button"
                                    aria-label={`More actions for ${title}`}
                                    onClick={(e) => e.stopPropagation()}
                                    className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-background/70 hover:text-foreground"
                                  >
                                    <Icon name="MoreHorizontal" className="size-3.5" />
                                  </button>
                                </DropdownMenuTrigger>
                              </Tooltip>
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem onSelect={() => void handleDetachThread(project.id, thread.threadId)}>
                                  Remove from {project.name}
                                </DropdownMenuItem>
                                {onArchiveThread ? (
                                  <DropdownMenuItem onSelect={() => onArchiveThread(thread.threadId)}>
                                    Archive thread
                                  </DropdownMenuItem>
                                ) : null}
                                {onDeleteThread ? (
                                  <>
                                    <DropdownMenuSeparator />
                                    <DropdownMenuItem
                                      variant="destructive"
                                      onSelect={() => onDeleteThread(thread.threadId)}
                                    >
                                      Delete thread
                                    </DropdownMenuItem>
                                  </>
                                ) : null}
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </span>
                        </div>
                      </ContextMenuTrigger>
                      <ContextMenuContent>
                        <ContextMenuItem onSelect={() => onOpenThread(thread.threadId)}>Open</ContextMenuItem>
                        {otherProjects.length > 0 ? (
                          <ContextMenuSub>
                            <ContextMenuSubTrigger>
                              Move to Project
                              <span aria-hidden className="ml-auto pl-3 text-muted-foreground">›</span>
                            </ContextMenuSubTrigger>
                            <ContextMenuSubContent>
                              {otherProjects.map((target) => (
                                <ContextMenuItem
                                  key={target.id}
                                  onSelect={() => void handleMoveThread(project.id, target.id, thread.threadId)}
                                >
                                  {target.name}
                                </ContextMenuItem>
                              ))}
                            </ContextMenuSubContent>
                          </ContextMenuSub>
                        ) : null}
                        <ContextMenuItem onSelect={() => void handleDetachThread(project.id, thread.threadId)}>
                          Remove from {project.name}
                        </ContextMenuItem>
                        <ContextMenuSeparator />
                        {onArchiveThread ? (
                          <ContextMenuItem onSelect={() => onArchiveThread(thread.threadId)}>Archive</ContextMenuItem>
                        ) : null}
                        {onDeleteThread ? (
                          <ContextMenuItem
                            onSelect={() => onDeleteThread(thread.threadId)}
                            className="text-destructive focus:bg-destructive/15 focus:text-destructive"
                          >
                            Delete
                          </ContextMenuItem>
                        ) : null}
                      </ContextMenuContent>
                    </ContextMenu>
                  );
                })}
                {isOpen && activeProjectThreads.length > 10 ? (
                  <button
                    type="button"
                    onClick={() => openAppPath(href)}
                    className="flex h-6 items-center px-1.5 text-left text-[11px] text-muted-foreground hover:text-foreground"
                  >
                    +{activeProjectThreads.length - 10} more
                  </button>
                ) : null}
              </div>
              );
            })()}
          </div>
        );
      })}
    </section>
  );
}
