import { useCallback, useState } from "react";
import { toast } from "sonner";
import type { StudioProjectSummary } from "../../projects/contract";
import { Icon, openAppPath } from "../../kit/app/index";
import { errorMessage } from "../../kit/format";
import { usePathname } from "../../kit/app/route";
import { useCall, useLive } from "../live";

export const PROJECTS_SUBPATH = "projects";
export const projectPath = (projectId: string) => `/plugins/studio/studio/${PROJECTS_SUBPATH}/${encodeURIComponent(projectId)}`;

const SIDEBAR_MODE_KEY = "bb.studio.sidebarMode";
export type SidebarMode = "bots" | "projects";

export function readSidebarMode(): SidebarMode {
  try {
    return localStorage.getItem(SIDEBAR_MODE_KEY) === "projects" ? "projects" : "bots";
  } catch {
    return "bots";
  }
}

export function writeSidebarMode(mode: SidebarMode): void {
  try {
    localStorage.setItem(SIDEBAR_MODE_KEY, mode);
  } catch {
    // ignore storage errors
  }
}

function ProjectStatusDot({ project }: { project: StudioProjectSummary }) {
  if (project.needsYouCount > 0) {
    return <span aria-label="Needs you" className="size-2 shrink-0 rounded-full bg-warning shadow-[0_0_6px_var(--warning)]" />;
  }
  if (project.runningCount > 0) {
    return <span aria-label="Running" className="size-2 shrink-0 rounded-full bg-[var(--studio-worker,var(--success))] shadow-[0_0_6px_var(--studio-worker,var(--success))]" />;
  }
  if (project.failedCount > 0) {
    return <span aria-label="Failed" className="size-2 shrink-0 rounded-full bg-destructive" />;
  }
  return <span aria-label="Idle" className="size-1.5 shrink-0 rounded-full bg-muted-foreground/40" />;
}

export function SidebarModeToggle({
  mode,
  onChange,
  projectCount,
}: {
  mode: SidebarMode;
  onChange: (mode: SidebarMode) => void;
  projectCount?: number;
}) {
  return (
    <div
      data-testid="sidebar-mode-toggle"
      data-studio-no-drag="all"
      className="mx-1.5 mb-1.5 flex items-center rounded-lg border border-border/60 bg-background/40 p-0.5 text-[11px] font-medium"
      role="tablist"
      aria-label="Sidebar view"
    >
      <button
        type="button"
        role="tab"
        aria-selected={mode === "bots"}
        onClick={() => onChange("bots")}
        className={`flex-1 rounded-md px-2 py-1 transition-colors ${
          mode === "bots"
            ? "bg-accent text-foreground shadow-xs"
            : "text-muted-foreground hover:text-foreground"
        }`}
      >
        Bots
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={mode === "projects"}
        onClick={() => onChange("projects")}
        className={`flex flex-1 items-center justify-center gap-1 rounded-md px-2 py-1 transition-colors ${
          mode === "projects"
            ? "bg-accent text-foreground shadow-xs"
            : "text-muted-foreground hover:text-foreground"
        }`}
      >
        <span>Projects</span>
        {projectCount ? (
          <span className="rounded-full bg-foreground/10 px-1.5 text-[10px] tabular-nums">
            {projectCount}
          </span>
        ) : null}
      </button>
    </div>
  );
}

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
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);

  const projects = live.data?.projects ?? [];
  const importableTagCount = live.data?.importableTagCount ?? 0;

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
    <div data-testid="projects-sidebar-list" className="flex flex-col gap-1 px-1 pb-3">
      <div className="flex items-center justify-between px-1.5 py-1">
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
              Import tags ({importableTagCount})
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => setCreating((v) => !v)}
            title="New Studio Project"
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

      {projects.length === 0 && !live.loading ? (
        <div className="px-2 py-4 text-center text-xs text-muted-foreground">
          <p className="mb-2">No Projects yet.</p>
          <p className="text-[11px] opacity-80">
            Create a Project to share briefs, docs, repos, and live threads across any Bot.
          </p>
        </div>
      ) : null}

      {projects.map((project) => {
        const href = projectPath(project.id);
        const isSelected = pathname === href || pathname === `/plugins/studio/studio/${PROJECTS_SUBPATH}/${project.slug}`;
        const isOpen = expanded.has(project.id);
        return (
          <div key={project.id} className="flex flex-col">
            <div
              className={`group flex items-start gap-1.5 rounded-lg px-2 py-1.5 text-left transition-colors ${
                isSelected ? "bg-accent text-foreground" : "hover:bg-state-hover text-foreground/90"
              }`}
            >
              <button
                type="button"
                aria-label={isOpen ? "Collapse threads" : "Expand threads"}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleExpand(project.id);
                }}
                className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground"
              >
                <Icon
                  name={isOpen ? "ChevronDown" : "ChevronRight"}
                  className={`size-3 ${project.threads.length === 0 ? "opacity-30" : ""}`}
                />
              </button>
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
                      : project.threadCount > 0
                        ? `${project.threadCount}`
                        : ""}
                  </span>
                </div>
                {project.statusSummary ? (
                  <p className="line-clamp-1 text-[11px] text-muted-foreground">
                    {project.statusSummary}
                  </p>
                ) : (
                  <p className="text-[11px] text-muted-foreground/70">
                    {project.itemCount} doc{project.itemCount === 1 ? "" : "s"}
                    {project.repoCount > 0 ? ` · ${project.repoCount} repo${project.repoCount === 1 ? "" : "s"}` : ""}
                  </p>
                )}
              </button>
            </div>

            {isOpen && project.threads.length > 0 ? (
              <div className="ml-5 flex flex-col gap-0.5 border-l border-border/50 pl-2 pt-0.5 pb-1">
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
                          {thread.botName}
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
    </div>
  );
}
