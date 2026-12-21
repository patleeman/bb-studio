import { useCallback, useMemo, useState } from "react";
import { toast } from "sonner";
import type { CouncilSummary } from "../../councils/contract";
import type { StudioProjectSummary } from "../../projects/contract";
import { Icon, openAppPath } from "../../kit/app/index";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "../../kit/ui/context-menu";
import { errorMessage } from "../../kit/format";
import { usePathname } from "../../kit/app/route";
import { useCall, useLive } from "../live";

export const PROJECTS_SUBPATH = "projects";
export const projectPath = (projectId: string) =>
  `/plugins/studio/studio/${PROJECTS_SUBPATH}/${encodeURIComponent(projectId)}`;

const COLLAPSED_KEY = "bb.studio.collapsedProjects";

function readCollapsedProjects(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === "string")) : new Set();
  } catch {
    return new Set();
  }
}

function writeCollapsedProjects(ids: Set<string>): void {
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...ids]));
  } catch {
    // ignore storage errors
  }
}

/**
 * Unified sidebar `Projects` section:
 * - Projects start expanded so threads are 1 click away (collapse state persisted).
 * - Clean single-line headers (no emojis, no thread count numbers, no 2nd-line descriptions).
 * - Live status dot only when something is running, waiting on you, or failed.
 */
export function ProjectSidebarList({
  activeThreadId,
  onOpenThread,
}: {
  activeThreadId: string | null;
  onOpenThread: (threadId: string) => void;
}) {
  const pathname = usePathname();
  const call = useCall();
  const live = useLive("studio_projects_list", { includeArchived: false }, { pollMs: 15_000 });
  const councilsLive = useLive("councils.list", {}, { pollMs: 15_000 });
  const [collapsed, setCollapsed] = useState<Set<string>>(readCollapsedProjects);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [busy, setBusy] = useState(false);

  const projects = live.data?.projects ?? [];

  const groupsByProject = useMemo(() => {
    const byId = new Map((councilsLive.data?.councils ?? []).map((g) => [g.id, g]));
    const map = new Map<string, CouncilSummary[]>();
    for (const project of projects) {
      const list = (project.groupIds ?? [])
        .map((id) => byId.get(id))
        .filter((g): g is CouncilSummary => Boolean(g));
      if (list.length > 0) map.set(project.id, list);
    }
    return map;
  }, [projects, councilsLive.data?.councils]);

  const toggleCollapse = useCallback((projectId: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      writeCollapsedProjects(next);
      return next;
    });
  }, []);

  const handleCreate = useCallback(async () => {
    const trimmed = newName.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const res = await call("studio_projects_create", { name: trimmed });
      setNewName("");
      setCreating(false);
      live.refresh();
      openAppPath(projectPath(res.project.id));
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [newName, busy, call, live]);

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
      live.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [renamingId, renameDraft, busy, call, live]);

  const handleRefreshStatus = useCallback(
    async (projectId: string) => {
      try {
        await call("studio_projects_refresh_status", { projectId });
        live.refresh();
        toast.success("Status refreshed.");
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [call, live],
  );

  const handleArchive = useCallback(
    async (project: StudioProjectSummary) => {
      try {
        await call("studio_projects_archive", { projectId: project.id, archived: true });
        live.refresh();
        toast.success(`Archived "${project.name}".`);
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [call, live],
  );

  const handleDelete = useCallback(
    async (project: StudioProjectSummary) => {
      try {
        await call("studio_projects_delete", { projectId: project.id });
        live.refresh();
        toast.success(`Deleted "${project.name}".`);
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [call, live],
  );

  return (
    <section data-testid="projects-sidebar-section" className="mb-1 flex flex-col gap-0.5 px-1">
      <div className="flex h-7 items-center justify-between px-1.5">
        <span className="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
          Projects
        </span>
        <button
          type="button"
          data-studio-no-drag="all"
          onClick={() => setCreating((v) => !v)}
          title="New Project"
          className="flex size-5 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground"
        >
          <Icon name="Plus" className="size-3.5" />
        </button>
      </div>

      {creating ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleCreate();
          }}
          className="mx-1 mb-1 flex items-center gap-1 rounded-lg border border-border bg-background/80 px-2 py-1"
        >
          <input
            type="text"
            autoFocus
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setCreating(false);
                setNewName("");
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
        </form>
      ) : null}

      {projects.map((project) => {
        const href = projectPath(project.id);
        const isSelected = pathname === href || pathname === `/plugins/studio/studio/${PROJECTS_SUBPATH}/${project.slug}`;
        const projectGroups = groupsByProject.get(project.id) ?? [];
        const hasChildren = project.threads.length > 0 || projectGroups.length > 0;
        const isOpen = hasChildren && !collapsed.has(project.id);
        const isRenaming = renamingId === project.id;

        return (
          <div key={project.id} className="flex flex-col">
            <ContextMenu>
              <ContextMenuTrigger asChild>
                <div
                  data-testid="project-sidebar-row"
                  data-project-id={project.id}
                  data-studio-no-drag="all"
                  className={`group flex h-7 items-center gap-1 rounded-md px-1 text-left transition-colors ${
                    isSelected ? "bg-accent text-foreground" : "text-foreground/90 hover:bg-state-hover"
                  }`}
                >
                  <button
                    type="button"
                    aria-label={isOpen ? "Collapse project" : "Expand project"}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (hasChildren) toggleCollapse(project.id);
                    }}
                    className={`flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground ${
                      hasChildren ? "" : "pointer-events-none opacity-0"
                    }`}
                  >
                    <Icon name={isOpen ? "ChevronDown" : "ChevronRight"} className="size-3" />
                  </button>
                  {isRenaming ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void handleRenameSubmit();
                      }}
                      className="flex min-w-0 flex-1 items-center"
                    >
                      <input
                        type="text"
                        autoFocus
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onBlur={() => void handleRenameSubmit()}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") setRenamingId(null);
                        }}
                        className="min-w-0 flex-1 rounded border border-ring bg-background px-1.5 py-0.5 text-xs text-foreground outline-none"
                      />
                    </form>
                  ) : (
                    <button
                      type="button"
                      onClick={() => openAppPath(href)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                    >
                      <span className="truncate text-[12.5px] font-semibold">{project.name}</span>
                      {project.needsYouCount > 0 ? (
                        <span aria-label="Needs you" className="size-1.5 shrink-0 rounded-full bg-warning" />
                      ) : project.runningCount > 0 ? (
                        <span aria-label="Running" className="size-2 shrink-0 animate-spin rounded-full border-[1.5px] border-success border-r-transparent" />
                      ) : project.failedCount > 0 ? (
                        <span aria-label="Failed" className="size-1.5 shrink-0 rounded-full bg-destructive" />
                      ) : null}
                    </button>
                  )}
                </div>
              </ContextMenuTrigger>
              <ContextMenuContent>
                <ContextMenuItem onSelect={() => openAppPath(href)}>Open overview</ContextMenuItem>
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
                <ContextMenuItem onSelect={() => void handleRefreshStatus(project.id)}>
                  Refresh status
                </ContextMenuItem>
                <ContextMenuSeparator />
                <ContextMenuItem onSelect={() => void handleArchive(project)}>
                  Archive
                </ContextMenuItem>
                <ContextMenuItem
                  onSelect={() => void handleDelete(project)}
                  className="text-destructive focus:bg-destructive/15 focus:text-destructive"
                >
                  Delete
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>

            {isOpen ? (
              <div className="ml-3.5 flex flex-col gap-0.5 border-l border-border/40 pl-2 pb-1">
                {projectGroups.map((group) => {
                  const groupHref = `/plugins/studio/studio/councils/${encodeURIComponent(group.id)}`;
                  const active = pathname === groupHref;
                  return (
                    <button
                      key={group.id}
                      type="button"
                      onClick={() => openAppPath(groupHref)}
                      className={`flex h-7 items-center gap-1.5 rounded-md px-1.5 text-left text-[12.5px] transition-colors ${
                        active ? "bg-accent text-foreground" : "text-foreground/80 hover:bg-state-hover hover:text-foreground"
                      }`}
                    >
                      <Icon name="Users" className="size-3 shrink-0 opacity-70" />
                      <span className="min-w-0 flex-1 truncate">{group.title}</span>
                      <span className="shrink-0 text-[10px] text-muted-foreground">
                        {group.members.map((m) => m.name.split(/\s+/u)[0]).slice(0, 2).join(", ")}
                      </span>
                    </button>
                  );
                })}
                {project.threads.slice(0, 8).map((thread) => {
                  const active = thread.threadId === activeThreadId;
                  return (
                    <button
                      key={thread.threadId}
                      type="button"
                      onClick={() => onOpenThread(thread.threadId)}
                      className={`flex flex-col rounded-md px-1.5 py-1 text-left transition-colors ${
                        active ? "bg-accent text-foreground" : "text-foreground/85 hover:bg-state-hover hover:text-foreground"
                      }`}
                    >
                      <div className="flex items-center gap-1.5">
                        {thread.status === "needs-you" ? (
                          <span className="size-1.5 shrink-0 rounded-full bg-warning" />
                        ) : thread.status === "running" ? (
                          <span className="size-2 shrink-0 animate-spin rounded-full border-[1.5px] border-success border-r-transparent" />
                        ) : thread.status === "failed" ? (
                          <span className="size-1.5 shrink-0 rounded-full bg-destructive" />
                        ) : null}
                        <span className="min-w-0 flex-1 truncate text-[12.5px]">{thread.title}</span>
                        {thread.botName ? (
                          <span className="shrink-0 text-[10px] text-muted-foreground/80">
                            {thread.botName.split(/\s+/u)[0]}
                          </span>
                        ) : null}
                      </div>
                      {thread.latest ? (
                        <p className="truncate text-[11px] text-muted-foreground/75">{thread.latest}</p>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}
