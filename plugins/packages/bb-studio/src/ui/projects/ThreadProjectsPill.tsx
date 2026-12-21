import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Icon, openAppPath } from "../../kit/app/index";
import { errorMessage } from "../../kit/format";
import { useCall, useLive } from "../live";
import { projectPath } from "./ProjectSidebarList";

export function ThreadProjectsPill({ threadId }: { threadId: string }) {
  const call = useCall();
  const attachedLive = useLive("studio_projects_for_thread", { threadId }, { pollMs: 30_000 });
  const [open, setOpen] = useState(false);
  const allLive = useLive("studio_projects_list", { includeArchived: false }, { enabled: open, pollMs: 30_000 });
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const attached = attachedLive.data?.projects ?? [];
  const attachedIds = useMemo(() => new Set(attached.map((p) => p.id)), [attached]);
  const allProjects = allLive.data?.projects ?? [];

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const toggleProject = useCallback(
    async (projectId: string) => {
      if (busy) return;
      setBusy(true);
      try {
        if (attachedIds.has(projectId)) {
          await call("studio_projects_detach_thread", { projectId, threadId });
        } else {
          await call("studio_projects_attach_thread", { projectId, threadId });
        }
        attachedLive.refresh();
        allLive.refresh();
      } catch (err) {
        toast.error(errorMessage(err));
      } finally {
        setBusy(false);
      }
    },
    [busy, attachedIds, call, threadId, attachedLive, allLive],
  );

  const createAndAttach = useCallback(async () => {
    const trimmed = newName.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const res = await call("studio_projects_create", { name: trimmed });
      await call("studio_projects_attach_thread", { projectId: res.project.id, threadId });
      setNewName("");
      attachedLive.refresh();
      allLive.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [newName, busy, call, threadId, attachedLive, allLive]);

  return (
    <div ref={containerRef} className="relative inline-flex items-center gap-1">
      {attached.map((project) => (
        <button
          key={project.id}
          type="button"
          onClick={() => openAppPath(projectPath(project.id))}
          title={`Open Project "${project.name}"`}
          className="inline-flex max-w-[140px] items-center gap-1 rounded-full border border-border/70 bg-foreground/8 px-2 py-0.5 text-[11px] font-medium text-foreground/90 transition-colors hover:bg-foreground/15"
        >
          <span className="truncate">{project.name}</span>
        </button>
      ))}
      <button
        type="button"
        data-testid="thread-projects-trigger"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((v) => !v)}
        title={attached.length > 0 ? "Manage attached Projects" : "Attach this thread to a Studio Project"}
        className="inline-flex items-center gap-1 rounded-full border border-border/60 px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
      >
        <Icon name="FolderKanban" className="size-3" />
        {attached.length === 0 ? <span>Project</span> : null}
      </button>

      {open ? (
        <div
          role="dialog"
          aria-label="Attach Projects"
          data-testid="thread-projects-popover"
          className="absolute right-0 bottom-full z-50 mb-1.5 w-60 rounded-xl border border-border bg-popover p-2 text-xs shadow-lg"
        >
          <div className="mb-1.5 flex items-center justify-between px-1 text-[11px] font-semibold text-muted-foreground">
            <span>Attach Projects</span>
            <span className="font-normal opacity-75">Many-to-many</span>
          </div>
          <div className="flex max-h-48 flex-col gap-0.5 overflow-y-auto">
            {allProjects.length === 0 && !allLive.loading ? (
              <p className="px-1.5 py-2 text-[11px] text-muted-foreground">No Projects yet.</p>
            ) : null}
            {allProjects.map((project) => {
              const checked = attachedIds.has(project.id);
              return (
                <button
                  key={project.id}
                  type="button"
                  disabled={busy}
                  onClick={() => void toggleProject(project.id)}
                  className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-state-hover disabled:opacity-50"
                >
                  <span
                    className={`flex size-3.5 shrink-0 items-center justify-center rounded border ${
                      checked ? "border-foreground bg-foreground text-background" : "border-border"
                    }`}
                  >
                    {checked ? <Icon name="Check" className="size-2.5" /> : null}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-foreground">{project.name}</span>
                </button>
              );
            })}
          </div>
          <form
            data-vim-passthrough=""
            onSubmit={(e) => {
              e.preventDefault();
              void createAndAttach();
            }}
            className="mt-2 flex items-center gap-1 border-t border-border/60 pt-2"
          >
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="New project…"
              className="min-w-0 flex-1 rounded-md border border-border/60 bg-background/60 px-2 py-1 text-[11px] text-foreground outline-none focus:border-ring"
            />
            <button
              type="submit"
              disabled={!newName.trim() || busy}
              className="rounded-md bg-foreground px-2 py-1 text-[11px] font-medium text-background disabled:opacity-40"
            >
              Add
            </button>
          </form>
        </div>
      ) : null}
    </div>
  );
}
