import {
  experimental_NewThreadComposer as NewThreadComposer,
  experimental_useProviders as useProviders,
  experimental_useSidebarThreads,
  useSdk,
  type NewThreadRequest,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Icon, openAppPath } from "../../kit/app/index";
import { errorMessage } from "../../kit/format";
import { BotPresence } from "../../presence/ui/BotPresence";
import { shortAge, type LiveThread } from "../conversations/model";
import { ProviderMark } from "../conversations/ProviderMark";
import { useCall, useLive } from "../live";
import { projectPath } from "./ProjectSidebarList";

type TabKey = "work" | "docs" | "settings";
type DocFilter = "all" | "doc" | "design" | "artifact";

interface BbProjectSummary {
  id: string;
  name: string;
  path?: string | null;
}

const BUSY_LIVE = new Set(["starting", "active", "stopping", "provisioning", "running", "working"]);

function isLiveRunning(t: LiveThread | undefined): boolean {
  if (!t) return false;
  if (t.status && BUSY_LIVE.has(t.status)) return true;
  if (t.runtimeStatus && BUSY_LIVE.has(t.runtimeStatus)) return true;
  return (t.activeBackgroundAgentCount ?? 0) > 0;
}

function stripMarkdownNoise(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[#*_`>]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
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

export default function ProjectOverview({ projectId }: { projectId: string }) {
  const sdk = useSdk();
  const call = useCall();
  const sidebarThreads = experimental_useSidebarThreads();
  const providersCatalog = useProviders();
  const providers = providersCatalog.providers;

  const detailLive = useLive("studio_projects_get", { projectId }, { pollMs: 12_000 });
  const spacesLive = useLive("bot_spaces", {}, { pollMs: 60_000 });
  const project = detailLive.data?.project ?? null;
  const bots = spacesLive.data?.bots ?? [];
  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);

  const liveMap = useMemo(() => {
    const m = new Map<string, LiveThread>();
    for (const t of sidebarThreads.threads ?? []) {
      m.set(t.id, t as unknown as LiveThread);
    }
    return m;
  }, [sidebarThreads.threads]);

  const [tab, setTab] = useState<TabKey>("work");
  // undefined = not yet initialized (defaults to primary Bot); null = Neutral (no Bot)
  const [selectedBotId, setSelectedBotId] = useState<string | null | undefined>(undefined);
  const [briefDraft, setBriefDraft] = useState("");
  const [briefDirty, setBriefDirty] = useState(false);
  const [docSearch, setDocSearch] = useState("");
  const [docFilter, setDocFilter] = useState<DocFilter>("all");
  const [busy, setBusy] = useState(false);
  const [bbProjects, setBbProjects] = useState<BbProjectSummary[]>([]);
  const [repoPickerOpen, setRepoPickerOpen] = useState(false);
  const now = Date.now();

  useEffect(() => {
    if (project && !briefDirty) setBriefDraft(project.brief);
  }, [project?.id, project?.brief, briefDirty]);

  useEffect(() => {
    if (selectedBotId === undefined && bots.length > 0) {
      const primary = bots.find((b) => b.primary) ?? bots[0]!;
      setSelectedBotId(primary.id);
    }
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

  const handleComposeSubmit = useCallback(
    async (request: NewThreadRequest) => {
      if (!project) return;
      try {
        const res = await call("bot_conversation_start", {
          botId: selectedBotId ?? null,
          request: {
            ...request,
            projectId: request.projectId ?? project.repos[0]?.bbProjectId ?? null,
          } as never,
        });
        await call("studio_projects_attach_thread", {
          projectId: project.id,
          threadId: res.threadId,
        });
        detailLive.refresh();
        openAppPath(`/threads/${encodeURIComponent(res.threadId)}`);
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [project, selectedBotId, call, detailLive],
  );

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

  const handleArchiveThread = useCallback(
    async (threadId: string) => {
      try {
        await sdk.threads.archive({ threadId });
        detailLive.refresh();
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [sdk, detailLive],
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

  const handleArchiveProject = useCallback(async () => {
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

  const enrichedThreads = useMemo(() => {
    if (!project) return [];
    return project.threads.map((t) => {
      const lt = liveMap.get(t.threadId);
      const running = t.status === "running" || isLiveRunning(lt);
      const needsYou = t.status === "needs-you" || !!lt?.hasPendingInteraction;
      const failed = t.status === "failed";
      return {
        ...t,
        title: lt?.displayTitle?.trim() || t.title,
        updatedAt: Math.max(t.updatedAt, lt?.updatedAt ?? 0),
        providerId: lt?.providerId ?? null,
        running,
        needsYou,
        failed,
        bucket: needsYou ? ("needs-you" as const) : running ? ("in-progress" as const) : ("active" as const),
      };
    });
  }, [project, liveMap]);

  const groupedThreads = useMemo(() => {
    const needsYou = enrichedThreads.filter((t) => t.bucket === "needs-you");
    const inProgress = enrichedThreads.filter((t) => t.bucket === "in-progress");
    const active = enrichedThreads.filter((t) => t.bucket === "active");
    return { needsYou, inProgress, active };
  }, [enrichedThreads]);

  const filteredDocs = useMemo(() => {
    if (!project) return [];
    const q = docSearch.trim().toLowerCase();
    return project.items.filter((item) => {
      if (docFilter !== "all" && item.kind !== docFilter) return false;
      if (q && !item.title.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [project, docSearch, docFilter]);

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
  const defaultRepoId = project.repos[0]?.bbProjectId ?? null;

  const renderTaskGroup = (
    label: string,
    tone: "warning" | "success" | "muted",
    rows: typeof enrichedThreads,
  ) => {
    if (rows.length === 0) return null;
    return (
      <section className="flex flex-col gap-1.5">
        <div className="flex items-center gap-2 px-1">
          <span
            className={`size-1.5 rounded-full ${
              tone === "warning" ? "bg-warning" : tone === "success" ? "bg-success" : "bg-muted-foreground/40"
            }`}
          />
          <h2 className="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
            {label}
          </h2>
        </div>
        <div className="flex flex-col divide-y divide-border/40 overflow-hidden rounded-xl border border-border/60 bg-card/35">
          {rows.map((t) => {
            const botSpace = t.botId ? botsById.get(t.botId) ?? null : null;
            return (
              <div
                key={t.threadId}
                className="group flex items-center gap-2.5 px-3 py-2.5 transition-colors hover:bg-state-hover"
              >
                <button
                  type="button"
                  onClick={() => openAppPath(`/threads/${encodeURIComponent(t.threadId)}`)}
                  className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                >
                  <span
                    className={`inline-flex size-5 shrink-0 items-center justify-center rounded-full ${
                      t.running
                        ? "ring-[1.5px] ring-success"
                        : t.needsYou
                          ? "ring-[1.5px] ring-warning"
                          : ""
                    }`}
                  >
                    {botSpace ? (
                      <BotPresence bot={botSpace} size={18} still={!t.running && !t.needsYou} />
                    ) : (
                      <span className="size-2 rounded-full bg-muted-foreground/40" />
                    )}
                  </span>
                  <ProviderMark provider={{ providerId: t.providerId }} providers={providers} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13.5px] font-medium text-foreground">{t.title}</div>
                    {t.latest ? (
                      <div className="truncate text-xs text-muted-foreground">{stripMarkdownNoise(t.latest)}</div>
                    ) : null}
                  </div>
                  <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                    {shortAge(t.updatedAt, now)}
                  </span>
                </button>
                <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
                  <button
                    type="button"
                    title="Archive thread"
                    onClick={() => void handleArchiveThread(t.threadId)}
                    className="rounded p-1 text-muted-foreground hover:bg-background/70 hover:text-foreground"
                  >
                    <Icon name="Archive" className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    title={`Remove from ${project.name}`}
                    onClick={() => void handleDetachThread(t.threadId)}
                    className="rounded p-1 text-muted-foreground hover:bg-background/70 hover:text-foreground"
                  >
                    <Icon name="X" className="size-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    );
  };

  return (
    <div data-testid="project-overview" className="studio-root flex h-full min-h-0 flex-col overflow-y-auto px-6 py-6">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-5">
        {/* Clean Header */}
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <h1 className="text-xl font-semibold tracking-tight text-foreground">{project.name}</h1>
            {project.archivedAt ? (
              <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">Archived</span>
            ) : null}
          </div>

          <div className="flex items-center gap-1 rounded-lg border border-border/70 bg-background/40 p-0.5 text-xs font-medium">
            <button
              type="button"
              onClick={() => setTab("work")}
              className={`rounded-md px-2.5 py-1 transition-colors ${
                tab === "work" ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Work
            </button>
            <button
              type="button"
              onClick={() => setTab("docs")}
              className={`rounded-md px-2.5 py-1 transition-colors ${
                tab === "docs" ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Docs ({project.items.length})
            </button>
            <button
              type="button"
              onClick={() => setTab("settings")}
              className={`rounded-md px-2.5 py-1 transition-colors ${
                tab === "settings" ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Context
            </button>
          </div>
        </header>

        {tab === "work" ? (
          <div className="flex flex-col gap-5">
            {/* Inline Start-Work Composer */}
            <section className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1">
                  {bots.map((b) => {
                    const active = selectedBotId === b.id;
                    return (
                      <button
                        key={b.id}
                        type="button"
                        onClick={() => setSelectedBotId(b.id)}
                        className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
                          active
                            ? "border-foreground/40 bg-accent text-foreground font-medium"
                            : "border-border/60 bg-background/40 text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        <BotPresence bot={b} size={14} still />
                        <span>{b.name}</span>
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    onClick={() => setSelectedBotId(null)}
                    className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
                      selectedBotId === null
                        ? "border-foreground/40 bg-accent text-foreground font-medium"
                        : "border-border/60 bg-background/40 text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    Neutral
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => openAppPath(`/plugins/studio/studio/councils/new?projectId=${encodeURIComponent(project.id)}`)}
                  className="inline-flex items-center gap-1 rounded-full border border-border/60 px-2.5 py-0.5 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
                >
                  <Icon name="Users" className="size-3" />
                  New group
                </button>
              </div>
              <NewThreadComposer
                key={`${project.id}:${selectedBotId ?? "neutral"}:${defaultRepoId ?? ""}`}
                className="studio-conversation-composer"
                layout="document"
                draftKey={`studio-project-new:${project.id}`}
                placeholder={`Start a task in ${project.name}…`}
                {...(defaultRepoId ? { defaultProjectId: defaultRepoId } : {})}
                onSubmit={handleComposeSubmit}
              />
            </section>

            {/* Orca-style Status-Grouped Tasks */}
            {renderTaskGroup("Needs You", "warning", groupedThreads.needsYou)}
            {renderTaskGroup("In Progress", "success", groupedThreads.inProgress)}
            {renderTaskGroup("Active", "muted", groupedThreads.active)}

            {/* Clean Activity Timeline */}
            {project.worklog.length > 0 ? (
              <section className="flex flex-col gap-2">
                <h2 className="px-1 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
                  Activity
                </h2>
                <div className="flex flex-col gap-1.5 border-l border-border/50 pl-3">
                  {project.worklog.slice(0, 10).map((entry) => (
                    <div key={entry.id} className="flex items-baseline gap-2 text-xs">
                      <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground/75">
                        {shortAge(entry.createdAt, now)}
                      </span>
                      {entry.botName ? (
                        <span className="shrink-0 font-medium text-foreground/85">{entry.botName}</span>
                      ) : null}
                      <span className="min-w-0 flex-1 truncate text-muted-foreground">
                        {stripMarkdownNoise(entry.summary)}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}
          </div>
        ) : tab === "docs" ? (
          /* Searchable Project Docs & Artifacts Browser */
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="search"
                value={docSearch}
                onChange={(e) => setDocSearch(e.target.value)}
                placeholder={`Search ${project.items.length} docs in ${project.name}…`}
                className="min-w-[200px] flex-1 rounded-lg border border-border/70 bg-background/60 px-3 py-1.5 text-xs text-foreground outline-none focus:border-ring"
              />
              <div className="flex items-center gap-1 text-xs">
                {(["all", "doc", "design", "artifact"] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setDocFilter(k)}
                    className={`rounded-md px-2 py-1 capitalize transition-colors ${
                      docFilter === k ? "bg-accent text-foreground font-medium" : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {k === "doc" ? "Pages" : k === "all" ? "All" : `${k}s`}
                  </button>
                ))}
              </div>
            </div>
            {filteredDocs.length === 0 ? (
              <p className="py-8 text-center text-xs text-muted-foreground">No matching docs.</p>
            ) : (
              <div className="flex flex-col divide-y divide-border/40 overflow-hidden rounded-xl border border-border/60 bg-card/35">
                {filteredDocs.map((item) => (
                  <div
                    key={item.itemKey}
                    className="group flex items-center justify-between gap-2 px-3.5 py-2 text-xs hover:bg-state-hover"
                  >
                    <button
                      type="button"
                      onClick={() => openAppPath(itemHref(item.pluginId, item.itemId, item.kind))}
                      className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                    >
                      <span className="w-14 shrink-0 text-[10px] font-medium uppercase text-muted-foreground">
                        {item.kind === "doc" ? "Page" : item.kind}
                      </span>
                      <span className="truncate font-medium text-foreground">{item.title}</span>
                    </button>
                    {item.updatedAt ? (
                      <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground/70">
                        {shortAge(item.updatedAt, now)}
                      </span>
                    ) : null}
                    <button
                      type="button"
                      title="Remove from project"
                      onClick={() => void handleDetachItem(item.itemKey)}
                      className="rounded p-1 text-muted-foreground opacity-0 hover:bg-background/70 hover:text-foreground group-hover:opacity-100"
                    >
                      <Icon name="X" className="size-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          /* Quiet Context & Settings Tab */
          <div className="flex flex-col gap-5">
            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <h2 className="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
                  Project Brief (shared with Bots)
                </h2>
                {briefDirty ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleSaveBrief()}
                    className="rounded-md bg-foreground px-2.5 py-1 text-xs font-medium text-background disabled:opacity-50"
                  >
                    Save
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
                placeholder="Goals, architecture, constraints, and links any Bot should know…"
                className="w-full rounded-xl border border-border/70 bg-background/60 p-3 font-mono text-xs leading-relaxed text-foreground outline-none focus:border-ring"
              />
            </section>

            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <h2 className="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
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
              {project.repos.length > 0 ? (
                <div className="flex flex-col divide-y divide-border/40 rounded-xl border border-border/60 bg-card/35">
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
              ) : (
                <p className="text-xs text-muted-foreground">No git repos linked.</p>
              )}
            </section>

            <section className="flex items-center justify-between border-t border-border/50 pt-4">
              <span className="text-xs text-muted-foreground">Archive hides this Project from the sidebar without deleting threads or docs.</span>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleArchiveProject()}
                className="rounded-lg border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:opacity-50"
              >
                {project.archivedAt ? "Restore project" : "Archive project"}
              </button>
            </section>
          </div>
        )}
      </div>
    </div>
  );
}

export { projectPath };
