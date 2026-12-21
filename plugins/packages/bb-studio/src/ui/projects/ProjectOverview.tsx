import { useSdk } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Icon, openAppPath } from "../../kit/app/index";
import { errorMessage } from "../../kit/format";
import { newConversationPath } from "../conversations/new-conversation";
import { useCall, useLive } from "../live";
import { projectPath } from "./ProjectSidebarList";

type TabKey = "overview" | "context";

interface BbProjectSummary {
  id: string;
  name: string;
  path?: string | null;
}

function itemHref(pluginId: string, itemId: string, kind: string): string {
  if (pluginId === "councils" || kind === "group") return `/plugins/studio/studio/councils/${encodeURIComponent(itemId)}`;
  if (pluginId === "pages" || kind === "doc") return `/plugins/studio/studio/pages/${encodeURIComponent(itemId)}`;
  if (pluginId === "drawings" || kind === "whiteboard") return `/plugins/studio/studio/drawings/${encodeURIComponent(itemId)}`;
  if (pluginId === "designs" || kind === "design") return `/plugins/studio/studio/designs/${encodeURIComponent(itemId)}`;
  if (pluginId === "artifacts" || kind === "artifact") return `/plugins/studio/studio/artifacts/${encodeURIComponent(itemId)}`;
  if (pluginId === "recordings" || kind === "recording") return `/plugins/studio/studio/recordings/${encodeURIComponent(itemId)}`;
  if (pluginId === "minis" || kind === "mini") return `/plugins/studio/studio/apps/${encodeURIComponent(itemId)}`;
  return `/plugins/studio/studio/browse`;
}

function relativeTime(ts: number): string {
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export default function ProjectOverview({ projectId }: { projectId: string }) {
  const sdk = useSdk();
  const call = useCall();

  const detailLive = useLive("studio_projects_get", { projectId }, { pollMs: 12_000 });
  const spacesLive = useLive("bot_spaces", {}, { pollMs: 60_000 });
  const project = detailLive.data?.project ?? null;
  const bots = spacesLive.data?.bots ?? [];

  const [tab, setTab] = useState<TabKey>("overview");
  const [briefDraft, setBriefDraft] = useState("");
  const [briefDirty, setBriefDirty] = useState(false);
  const [statusDraft, setStatusDraft] = useState("");
  const [editingStatus, setEditingStatus] = useState(false);
  const [noteDraft, setNoteDraft] = useState("");
  const [selectedBotId, setSelectedBotId] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [bbProjects, setBbProjects] = useState<BbProjectSummary[]>([]);
  const [repoPickerOpen, setRepoPickerOpen] = useState(false);

  useEffect(() => {
    if (project && !briefDirty) setBriefDraft(project.brief);
  }, [project?.id, project?.brief, briefDirty]);

  useEffect(() => {
    if (!selectedBotId && bots.length > 0) setSelectedBotId(bots[0]!.id);
  }, [bots, selectedBotId]);

  useEffect(() => {
    if (!repoPickerOpen) return;
    let cancelled = false;
    void sdk.projects
      .list()
      .then((list) => {
        if (!cancelled) {
          setBbProjects(
            list.map((p) => ({
              id: p.id,
              name: p.name,
              path: (p as { path?: string | null }).path ?? null,
            })),
          );
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [repoPickerOpen, sdk]);

  const handleSaveBrief = useCallback(async () => {
    if (!project || busy) return;
    setBusy(true);
    try {
      await call("studio_projects_update", { projectId: project.id, brief: briefDraft });
      setBriefDirty(false);
      detailLive.refresh();
      toast.success("Brief saved.");
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [project, briefDraft, busy, call, detailLive]);

  const handleSaveStatus = useCallback(async () => {
    if (!project || busy) return;
    setBusy(true);
    try {
      await call("studio_projects_update", { projectId: project.id, statusSummary: statusDraft.trim() });
      setEditingStatus(false);
      detailLive.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [project, statusDraft, busy, call, detailLive]);

  const handleRefreshStatus = useCallback(async () => {
    if (!project || refreshing) return;
    setRefreshing(true);
    try {
      await call("studio_projects_refresh_status", { projectId: project.id });
      detailLive.refresh();
      toast.success("Project status refreshed.");
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setRefreshing(false);
    }
  }, [project, refreshing, call, detailLive]);

  const handleAddWorklog = useCallback(async () => {
    if (!project || !noteDraft.trim() || busy) return;
    setBusy(true);
    try {
      await call("studio_projects_log_work", {
        projectId: project.id,
        summary: noteDraft.trim(),
      });
      setNoteDraft("");
      detailLive.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [project, noteDraft, busy, call, detailLive]);

  const handleNewThread = useCallback(async () => {
    if (!project || busy) return;
    const botId = selectedBotId || bots[0]?.id;
    if (!botId) {
      toast.error("No Bot available to start a thread.");
      return;
    }
    openAppPath(newConversationPath(botId, project.repos[0]?.bbProjectId ?? null));
  }, [project, selectedBotId, bots, busy]);

  const handleAttachRepo = useCallback(
    async (repo: BbProjectSummary) => {
      if (!project) return;
      try {
        await call("studio_projects_attach_repo", {
          projectId: project.id,
          bbProjectId: repo.id,
          repoName: repo.name,
          repoPath: repo.path ?? null,
        });
        setRepoPickerOpen(false);
        detailLive.refresh();
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [project, call, detailLive],
  );

  const handleDetachRepo = useCallback(
    async (bbProjectId: string) => {
      if (!project) return;
      try {
        await call("studio_projects_detach_repo", { projectId: project.id, bbProjectId });
        detailLive.refresh();
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [project, call, detailLive],
  );

  const handleDetachThread = useCallback(
    async (threadId: string) => {
      if (!project) return;
      try {
        await call("studio_projects_detach_thread", { projectId: project.id, threadId });
        detailLive.refresh();
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [project, call, detailLive],
  );

  const handleDetachItem = useCallback(
    async (itemKey: string) => {
      if (!project) return;
      try {
        await call("studio_projects_detach_item", { projectId: project.id, itemKey });
        detailLive.refresh();
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [project, call, detailLive],
  );

  const handleArchive = useCallback(async () => {
    if (!project || busy) return;
    setBusy(true);
    try {
      await call("studio_projects_archive", {
        projectId: project.id,
        archived: project.archivedAt === null,
      });
      detailLive.refresh();
      toast.success(project.archivedAt === null ? "Project archived." : "Project restored.");
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [project, busy, call, detailLive]);

  if (detailLive.loading && !project) {
    return (
      <div className="studio-root flex h-full items-center justify-center text-sm text-muted-foreground">
        Loading project…
      </div>
    );
  }

  if (!project) {
    return (
      <div className="studio-root flex h-full flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
        <p>Project not found.</p>
      </div>
    );
  }

  const linkedRepoIds = new Set(project.repos.map((r) => r.bbProjectId));
  const availableRepos = bbProjects.filter((r) => !linkedRepoIds.has(r.id));

  return (
    <div data-testid="project-overview" className="studio-root flex h-full min-h-0 flex-col overflow-y-auto px-6 py-6">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-5">
        {/* Header */}
        <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border/60 pb-4">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <h1 className="text-xl font-semibold tracking-tight text-foreground">
                {project.icon ? `${project.icon} ` : ""}
                {project.name}
              </h1>
              {project.archivedAt ? (
                <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                  Archived
                </span>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {project.runningCount > 0 ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-success/15 px-2 py-0.5 text-success">
                  <span className="size-1.5 rounded-full bg-success" />
                  {project.runningCount} running
                </span>
              ) : null}
              {project.needsYouCount > 0 ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-warning/15 px-2 py-0.5 text-warning">
                  <span className="size-1.5 rounded-full bg-warning" />
                  {project.needsYouCount} needs you
                </span>
              ) : null}
              <span>
                {project.threadCount} thread{project.threadCount === 1 ? "" : "s"}
              </span>
              <span>·</span>
              <span>
                {project.itemCount} doc{project.itemCount === 1 ? "" : "s"}
              </span>
              <span>·</span>
              <span>
                {project.repoCount} repo{project.repoCount === 1 ? "" : "s"}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {bots.length > 0 ? (
              <div className="flex items-center overflow-hidden rounded-lg border border-border bg-background/60">
                <select
                  aria-label="Bot for new thread"
                  value={selectedBotId}
                  onChange={(e) => setSelectedBotId(e.target.value)}
                  className="bg-transparent px-2 py-1.5 text-xs text-foreground outline-none"
                >
                  {bots.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleNewThread()}
                  className="flex items-center gap-1 border-l border-border bg-foreground/10 px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-foreground/15 disabled:opacity-50"
                >
                  <Icon name="Plus" className="size-3.5" />
                  New thread
                </button>
              </div>
            ) : null}
            <button
              type="button"
              onClick={() => openAppPath(`/plugins/studio/studio/councils/new?projectId=${encodeURIComponent(project.id)}`)}
              title="Start a Group chat with Bots for this Project"
              className="flex items-center gap-1 rounded-lg border border-border px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
            >
              <Icon name="Users" className="size-3.5" />
              New group
            </button>
            <button
              type="button"
              disabled={refreshing}
              onClick={() => void handleRefreshStatus()}
              title="Refresh Current Status with local decision model"
              className="flex items-center gap-1 rounded-lg border border-border px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:opacity-50"
            >
              <Icon name="RefreshCw" className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />
              Refresh
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleArchive()}
              className="rounded-lg border border-border px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:opacity-50"
            >
              {project.archivedAt ? "Restore" : "Archive"}
            </button>
          </div>
        </header>

        {/* Segmented tabs: Overview (for Patrick) vs Context (quiet tab for Bots) */}
        <div className="flex items-center gap-1 self-start rounded-lg border border-border/70 bg-background/40 p-0.5 text-xs font-medium">
          <button
            type="button"
            onClick={() => setTab("overview")}
            className={`rounded-md px-3 py-1 transition-colors ${
              tab === "overview" ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Overview
          </button>
          <button
            type="button"
            onClick={() => setTab("context")}
            className={`rounded-md px-3 py-1 transition-colors ${
              tab === "context" ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Context ({project.itemCount + project.repoCount})
          </button>
        </div>

        {tab === "overview" ? (
          <div className="flex flex-col gap-5">
            {/* Current Status card */}
            <section className="rounded-xl border border-border/70 bg-card/50 p-4">
              <div className="mb-1.5 flex items-center justify-between">
                <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                  Current Status
                </h2>
                {!editingStatus ? (
                  <button
                    type="button"
                    onClick={() => {
                      setStatusDraft(project.statusSummary);
                      setEditingStatus(true);
                    }}
                    className="text-[11px] text-muted-foreground hover:text-foreground"
                  >
                    Edit
                  </button>
                ) : null}
              </div>
              {editingStatus ? (
                <div className="flex flex-col gap-2">
                  <textarea
                    rows={2}
                    value={statusDraft}
                    onChange={(e) => setStatusDraft(e.target.value)}
                    placeholder="2-line operational status…"
                    className="w-full rounded-lg border border-border bg-background/80 p-2 text-sm text-foreground outline-none focus:border-ring"
                  />
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setEditingStatus(false)}
                      className="rounded-md px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleSaveStatus()}
                      className="rounded-md bg-foreground px-2.5 py-1 text-xs font-medium text-background disabled:opacity-50"
                    >
                      Save
                    </button>
                  </div>
                </div>
              ) : (
                <p className="text-sm leading-relaxed text-foreground/90">
                  {project.statusSummary || "No status summary yet. Attach a thread or click Refresh to synthesize one."}
                </p>
              )}
            </section>

            {/* Live Threads across all Bots */}
            <section className="flex flex-col gap-2">
              <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                Threads ({project.threads.length})
              </h2>
              {project.threads.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border/60 p-4 text-xs text-muted-foreground">
                  No threads attached yet. Click <strong>New thread</strong> above or attach any existing thread from its composer footer.
                </div>
              ) : (
                <div className="flex flex-col divide-y divide-border/50 overflow-hidden rounded-xl border border-border/70 bg-card/40">
                  {project.threads.map((t) => (
                    <div
                      key={t.threadId}
                      className="group flex items-center gap-3 px-3.5 py-2.5 hover:bg-state-hover"
                    >
                      <button
                        type="button"
                        onClick={() => openAppPath(`/threads/${encodeURIComponent(t.threadId)}`)}
                        className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                      >
                        <span
                          className={`size-2 shrink-0 rounded-full ${
                            t.status === "needs-you"
                              ? "bg-warning"
                              : t.status === "running"
                                ? "bg-success"
                                : t.status === "failed"
                                  ? "bg-destructive"
                                  : "bg-muted-foreground/40"
                          }`}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-sm font-medium text-foreground">{t.title}</span>
                            {t.botName ? (
                              <span className="shrink-0 rounded bg-foreground/10 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                                {t.botName}
                              </span>
                            ) : null}
                          </div>
                          {t.latest ? (
                            <p className="truncate text-xs text-muted-foreground">{t.latest}</p>
                          ) : null}
                        </div>
                        <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                          {relativeTime(t.updatedAt)}
                        </span>
                      </button>
                      <button
                        type="button"
                        title="Detach thread from project"
                        onClick={() => void handleDetachThread(t.threadId)}
                        className="rounded p-1 text-muted-foreground opacity-0 hover:bg-background/80 hover:text-foreground group-hover:opacity-100"
                      >
                        <Icon name="X" className="size-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Linked Repos summary */}
            {project.repos.length > 0 ? (
              <section className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                    Linked Repos
                  </h2>
                  <button
                    type="button"
                    onClick={() => setTab("context")}
                    className="text-[11px] text-muted-foreground hover:text-foreground"
                  >
                    Manage
                  </button>
                </div>
                <div className="flex flex-wrap gap-2">
                  {project.repos.map((repo) => (
                    <span
                      key={repo.bbProjectId}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-border/70 bg-card/50 px-2.5 py-1 text-xs text-foreground"
                    >
                      <Icon name="FolderGit2" className="size-3.5 text-muted-foreground" />
                      <span>{repo.repoName}</span>
                    </span>
                  ))}
                </div>
              </section>
            ) : null}

            {/* Recent Work Log */}
            <section className="flex flex-col gap-2">
              <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                Recent Work Log
              </h2>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleAddWorklog();
                }}
                className="flex items-center gap-2"
              >
                <input
                  type="text"
                  value={noteDraft}
                  onChange={(e) => setNoteDraft(e.target.value)}
                  placeholder="Log a milestone, decision, or note…"
                  className="min-w-0 flex-1 rounded-lg border border-border/70 bg-background/60 px-3 py-1.5 text-xs text-foreground outline-none focus:border-ring"
                />
                <button
                  type="submit"
                  disabled={!noteDraft.trim() || busy}
                  className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-state-hover disabled:opacity-40"
                >
                  Log
                </button>
              </form>
              {project.worklog.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  Work log entries are recorded automatically when attached threads finish work, or manually above.
                </p>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {project.worklog.map((entry) => (
                    <div
                      key={entry.id}
                      className="flex items-start gap-2.5 rounded-lg border border-border/50 bg-card/30 px-3 py-2 text-xs"
                    >
                      <span className="mt-0.5 shrink-0 text-[11px] tabular-nums text-muted-foreground">
                        {relativeTime(entry.createdAt)}
                      </span>
                      <p className="min-w-0 flex-1 text-foreground/90">{entry.summary}</p>
                      {entry.botName ? (
                        <span className="shrink-0 rounded bg-foreground/8 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          {entry.botName}
                        </span>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        ) : (
          /* Context Tab (quiet tab for Bots) */
          <div className="flex flex-col gap-5">
            {/* Editable Brief */}
            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                  Project Brief
                </h2>
                {briefDirty ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleSaveBrief()}
                    className="rounded-md bg-foreground px-2.5 py-1 text-xs font-medium text-background disabled:opacity-50"
                  >
                    Save brief
                  </button>
                ) : null}
              </div>
              <textarea
                rows={7}
                value={briefDraft}
                onChange={(e) => {
                  setBriefDraft(e.target.value);
                  setBriefDirty(true);
                }}
                placeholder="Goals, architecture, key constraints, and links any Bot should know when working on this Project…"
                className="w-full rounded-xl border border-border/70 bg-background/60 p-3 font-mono text-xs leading-relaxed text-foreground outline-none focus:border-ring"
              />
            </section>

            {/* Linked Repos */}
            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                  Linked Repos ({project.repos.length})
                </h2>
                <button
                  type="button"
                  onClick={() => setRepoPickerOpen((v) => !v)}
                  className="rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
                >
                  + Link repo
                </button>
              </div>
              {repoPickerOpen ? (
                <div className="flex flex-wrap gap-1.5 rounded-xl border border-border bg-card/60 p-3">
                  {availableRepos.length === 0 ? (
                    <span className="text-xs text-muted-foreground">All available BB repos are already linked.</span>
                  ) : (
                    availableRepos.map((repo) => (
                      <button
                        key={repo.id}
                        type="button"
                        onClick={() => void handleAttachRepo(repo)}
                        className="rounded-md border border-border px-2.5 py-1 text-xs text-foreground hover:bg-state-hover"
                      >
                        + {repo.name}
                      </button>
                    ))
                  )}
                </div>
              ) : null}
              {project.repos.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  No git repos linked. Projects can have 0, 1, or multiple repos.
                </p>
              ) : (
                <div className="flex flex-col divide-y divide-border/50 rounded-xl border border-border/70 bg-card/40">
                  {project.repos.map((repo) => (
                    <div key={repo.bbProjectId} className="flex items-center justify-between gap-2 px-3.5 py-2 text-xs">
                      <div className="min-w-0">
                        <div className="font-medium text-foreground">{repo.repoName}</div>
                        {repo.repoPath ? (
                          <div className="truncate font-mono text-[11px] text-muted-foreground">{repo.repoPath}</div>
                        ) : null}
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleDetachRepo(repo.bbProjectId)}
                        className="rounded px-2 py-1 text-muted-foreground hover:bg-state-hover hover:text-foreground"
                      >
                        Unlink
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Attached Docs & Studio Items */}
            <section className="flex flex-col gap-2">
              <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                Attached Docs ({project.items.length})
              </h2>
              {project.items.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  Pages, Designs, Drawings, Artifacts, and Recordings created in attached threads automatically appear here.
                </p>
              ) : (
                <div className="flex flex-col divide-y divide-border/50 rounded-xl border border-border/70 bg-card/40">
                  {project.items.map((item) => (
                    <div
                      key={item.itemKey}
                      className="group flex items-center justify-between gap-2 px-3.5 py-2 text-xs hover:bg-state-hover"
                    >
                      <button
                        type="button"
                        onClick={() => openAppPath(itemHref(item.pluginId, item.itemId, item.kind))}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left"
                      >
                        <span className="rounded bg-foreground/10 px-1.5 py-0.5 text-[10px] uppercase text-muted-foreground">
                          {item.kind}
                        </span>
                        <span className="truncate font-medium text-foreground">{item.title}</span>
                      </button>
                      <button
                        type="button"
                        title="Detach doc"
                        onClick={() => void handleDetachItem(item.itemKey)}
                        className="rounded p-1 text-muted-foreground opacity-0 hover:bg-background/80 hover:text-foreground group-hover:opacity-100"
                      >
                        <Icon name="X" className="size-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    </div>
  );
}

export { projectPath };
