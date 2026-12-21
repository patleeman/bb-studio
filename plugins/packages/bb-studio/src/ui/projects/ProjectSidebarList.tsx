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

function ProjectStatusDot({ project }: { project: StudioProjectSummary }) {
  if (project.needsYouCount > 0) {
    return <span aria-label="Needs you" className="size-2 shrink-0 rounded-full bg-warning shadow-[0_0_6px_var(--warning)]" />;
  }
  if (project.runningCount > 0) {
    return (
      <span
        aria-label="Running"
        className="size-2 shrink-0 rounded-full bg-[var(--studio-worker,var(--success))] shadow-[0_0_6px_var(--studio-worker,var(--success))]"
      />
    );
  }
  if (project.failedCount > 0) {
    return <span aria-label="Failed" className="size-2 shrink-0 rounded-full bg-destructive" />;
  }
  return <span aria-label="Idle" className="size-1.5 shrink-0 rounded-full bg-muted-foreground/40" />;
}

/**
 * Unified sidebar `Projects` section: each Project opens its Mission Control view,
 * has a full right-click context menu, and expands inline to show attached Groups and Threads.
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
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [busy, setBusy] = useState(false);

  const projects = live.data?.projects ?? [];
  const importableTagCount = live.data?.importableTagCount ?? 0;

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

  const toggleExpand = useCallback((projectId: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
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

  const handleImportTags = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await call("studio_projects_import_tags", {});
      toast.success(`Imported ${res.created} project${res.created === 1 ? "" : "s"} (${res.linkedItems} docs linked).`);
      live.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [busy, call, live]);

  return (
    <section data-testid="projects-sidebar-section" className="mb-1 flex flex-col gap-0.5 px-1">
      <div className="flex h-7 items-center justify-between px-1.5">
        <span className="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
          Projects
        </span>
        <div className="flex items-center gap-1">
          {importableTagCount > 0 ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleImportTags()}
              title="Promote existing Studio tags into Projects"
              className="rounded-md border border-border/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:opacity-50"
            >
              Import ({importableTagCount})
            </button>
          ) : null}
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
        const isOpen = expanded.has(project.id);
        const projectGroups = groupsByProject.get(project.id) ?? [];
        const hasChildren = project.threads.length > 0 || projectGroups.length > 0;
        const isRenaming = renamingId === project.id;

        return (
          <div key={project.id} className="flex flex-col">
            <ContextMenu>
              <ContextMenuTrigger asChild>
                <div
                  data-testid="project-sidebar-row"
                  data-project-id={project.id}
                  data-studio-no-drag="all"
                  className={`group flex items-start gap-1 rounded-lg px-1.5 py-1.5 text-left transition-colors ${
                    isSelected ? "bg-accent text-foreground" : "text-foreground/90 hover:bg-state-hover"
                  }`}
                >
                  <button
                    type="button"
                    aria-label={isOpen ? "Collapse project" : "Expand project"}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleExpand(project.id);
                    }}
                    className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                  >
                    <Icon
                      name={isOpen ? "ChevronDown" : "ChevronRight"}
                      className={`size-3 ${hasChildren ? "" : "opacity-25"}`}
                    />
                  </button>
                  {isRenaming ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void handleRenameSubmit();
                      }}
                      className="flex min-w-0 flex-1 items-center gap-1"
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
                      className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
                    >
                      <div className="flex items-center gap-1.5">
                        <ProjectStatusDot project={project} />
                        <span className="truncate text-[13px] font-medium">
                          {project.icon ? `${project.icon} ` : ""}
                          {project.name}
                        </span>
                        <span className="ml-auto shrink-0 text-[10px] tabular-nums text-muted-foreground">
                          {project.runningCount > 0
                            ? `${project.runningCount} live`
                            : project.threadCount + projectGroups.length > 0
                              ? `${project.threadCount + projectGroups.length}`
                              : ""}
                        </span>
                      </div>
                      {project.statusSummary ? (
                        <p className="line-clamp-1 text-[11px] text-muted-foreground">{project.statusSummary}</p>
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

            {isOpen && hasChildren ? (
              <div className="ml-4 flex flex-col gap-0.5 border-l border-border/50 pl-2 pt-0.5 pb-1">
                {projectGroups.map((group) => {
                  const groupHref = `/plugins/studio/studio/councils/${encodeURIComponent(group.id)}`;
                  const active = pathname === groupHref;
                  return (
                    <button
                      key={group.id}
                      type="button"
                      onClick={() => openAppPath(groupHref)}
                      className={`flex items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[12px] transition-colors ${
                        active ? "bg-accent/80 text-foreground" : "text-muted-foreground hover:bg-state-hover hover:text-foreground"
                      }`}
                    >
                      <Icon name="Users" className="size-3 shrink-0 opacity-75" />
                      <span className="min-w-0 flex-1 truncate">{group.title}</span>
                      <span className="shrink-0 rounded bg-foreground/8 px-1 text-[10px] text-muted-foreground">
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
                      className={`flex items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[12px] transition-colors ${
                        active ? "bg-accent/80 text-foreground" : "text-muted-foreground hover:bg-state-hover hover:text-foreground"
                      }`}
                    >
                      <span
                        className={`size-1.5 shrink-0 rounded-full ${
                          thread.status === "needs-you"
                            ? "bg-warning"
                            : thread.status === "running"
                              ? "bg-[var(--studio-worker,var(--success))]"
                              : thread.status === "failed"
                                ? "bg-destructive"
                                : "bg-muted-foreground/40"
                        }`}
                      />
                      <span className="min-w-0 flex-1 truncate">{thread.title}</span>
                      {thread.botName ? (
                        <span className="shrink-0 rounded bg-foreground/8 px-1 text-[10px] text-muted-foreground">
                          {thread.botName.split(/\s+/u)[0]}
                        </span>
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
