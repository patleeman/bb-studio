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

type DocFilter = "all" | "doc" | "design" | "artifact";

interface BbProjectSummary {
  id: string;
  name: string;
  path?: string | null;
}

interface ParsedBrief {
  notes: string;
  tasks: Array<{ text: string; done: boolean; lineIndex: number }>;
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

function parseBrief(raw: string): ParsedBrief {
  const lines = raw.split(/\r?\n/);
  const tasks: ParsedBrief["tasks"] = [];
  const noteLines: string[] = [];
  lines.forEach((line, idx) => {
    const match = /^\s*[-*]\s+\[([ xX])\]\s+(.+)$/.exec(line);
    if (match) {
      tasks.push({ done: match[1]!.toLowerCase() === "x", text: match[2]!.trim(), lineIndex: idx });
    } else {
      noteLines.push(line);
    }
  });
  return { notes: noteLines.join("\n").trim(), tasks };
}

function serializeBrief(notes: string, tasks: Array<{ text: string; done: boolean }>): string {
  const parts: string[] = [];
  if (notes.trim()) parts.push(notes.trim());
  if (tasks.length > 0) {
    parts.push(tasks.map((t) => `- [${t.done ? "x" : " "}] ${t.text}`).join("\n"));
  }
  return parts.join("\n\n");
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
  const providers = useProviders().providers;

  const detailLive = useLive("studio_projects_get", { projectId }, { pollMs: 12_000 });
  const spacesLive = useLive("bot_spaces", {}, { pollMs: 60_000 });
  const automationsLive = useLive("bot_automation_table", {}, { pollMs: 60_000 });
  const project = detailLive.data?.project ?? null;
  const bots = spacesLive.data?.bots ?? [];
  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const automations = automationsLive.data?.rows ?? [];

  const liveMap = useMemo(() => {
    const m = new Map<string, LiveThread>();
    for (const t of sidebarThreads.threads ?? []) {
      m.set(t.id, t as unknown as LiveThread);
    }
    return m;
  }, [sidebarThreads.threads]);

  // undefined = not initialized yet (defaults to Neutral); null = Neutral
  const [selectedBotId, setSelectedBotId] = useState<string | null | undefined>(undefined);
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [sendingThreadId, setSendingThreadId] = useState<string | null>(null);
  const [notesDraft, setNotesDraft] = useState("");
  const [notesDirty, setNotesDirty] = useState(false);
  const [newTaskText, setNewTaskText] = useState("");
  const [editingStatus, setEditingStatus] = useState(false);
  const [statusDraft, setStatusDraft] = useState("");
  const [refreshingStatus, setRefreshingStatus] = useState(false);
  const [docSearch, setDocSearch] = useState("");
  const [docFilter, setDocFilter] = useState<DocFilter>("all");
  const [bbProjects, setBbProjects] = useState<BbProjectSummary[]>([]);
  const [repoPickerOpen, setRepoPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const now = Date.now();

  const parsed = useMemo(() => parseBrief(project?.brief ?? ""), [project?.brief]);

  useEffect(() => {
    if (project && !notesDirty) setNotesDraft(parsed.notes);
  }, [project?.id, parsed.notes, notesDirty]);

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

  const persistBrief = useCallback(
    async (nextNotes: string, nextTasks: Array<{ text: string; done: boolean }>) => {
      if (!project) return;
      const serialized = serializeBrief(nextNotes, nextTasks);
      await call("studio_projects_update", { projectId: project.id, brief: serialized });
      detailLive.refresh();
    },
    [project, call, detailLive],
  );

  const handleSaveNotes = useCallback(async () => {
    if (!project || busy) return;
    setBusy(true);
    try {
      await persistBrief(notesDraft, parsed.tasks);
      setNotesDirty(false);
      toast.success("Notes saved.");
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [project, busy, persistBrief, notesDraft, parsed.tasks]);

  const handleAddTask = useCallback(async () => {
    const trimmed = newTaskText.trim();
    if (!project || !trimmed) return;
    setNewTaskText("");
    try {
      await persistBrief(notesDirty ? notesDraft : parsed.notes, [...parsed.tasks, { text: trimmed, done: false }]);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }, [project, newTaskText, persistBrief, notesDirty, notesDraft, parsed.notes, parsed.tasks]);

  const handleToggleTask = useCallback(
    async (index: number) => {
      if (!project) return;
      const next = parsed.tasks.map((t, i) => (i === index ? { ...t, done: !t.done } : t));
      try {
        await persistBrief(notesDirty ? notesDraft : parsed.notes, next);
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [project, parsed.tasks, parsed.notes, notesDirty, notesDraft, persistBrief],
  );

  const handleDeleteTask = useCallback(
    async (index: number) => {
      if (!project) return;
      const next = parsed.tasks.filter((_, i) => i !== index);
      try {
        await persistBrief(notesDirty ? notesDraft : parsed.notes, next);
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [project, parsed.tasks, parsed.notes, notesDirty, notesDraft, persistBrief],
  );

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

  const handleInlineReply = useCallback(
    async (threadId: string) => {
      const text = (replyDrafts[threadId] ?? "").trim();
      if (!text || sendingThreadId) return;
      setSendingThreadId(threadId);
      try {
        await call("studio_projects_reply_thread", { threadId, text });
        setReplyDrafts((prev) => ({ ...prev, [threadId]: "" }));
        detailLive.refresh();
      } catch (err) {
        toast.error(errorMessage(err));
      } finally {
        setSendingThreadId(null);
      }
    },
    [replyDrafts, sendingThreadId, call, detailLive],
  );

  const handleRefreshStatus = useCallback(async () => {
    if (!project || refreshingStatus) return;
    setRefreshingStatus(true);
    try {
      await call("studio_projects_refresh_status", { projectId: project.id });
      detailLive.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setRefreshingStatus(false);
    }
  }, [project, refreshingStatus, call, detailLive]);

  const handleSaveStatus = useCallback(async () => {
    if (!project) return;
    try {
      await call("studio_projects_update", { projectId: project.id, statusSummary: statusDraft.trim() });
      setEditingStatus(false);
      detailLive.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }, [project, statusDraft, call, detailLive]);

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

  const enrichedThreads = useMemo(() => {
    if (!project) return [];
    return project.threads
      .map((t) => {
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
        };
      })
      .sort(
        (a, b) =>
          Number(b.needsYou) - Number(a.needsYou) ||
          Number(b.running) - Number(a.running) ||
          b.updatedAt - a.updatedAt,
      );
  }, [project, liveMap]);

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
  const runningCount = enrichedThreads.filter((t) => t.running).length;
  const needsYouCount = enrichedThreads.filter((t) => t.needsYou).length;

  return (
    <div data-testid="project-overview" className="studio-root flex h-full min-h-0 flex-col">
      {/* Sticky Top Bar */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-4 border-b border-border/60 bg-background/40 px-5 backdrop-blur-md">
        <div className="flex min-w-0 items-center gap-2.5">
          <h1 className="truncate text-[15px] font-semibold tracking-tight text-foreground">{project.name}</h1>
          {needsYouCount > 0 ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-warning/15 px-2 py-0.5 text-[11px] font-medium text-warning">
              <span className="size-1.5 rounded-full bg-warning" />
              {needsYouCount} needs you
            </span>
          ) : null}
          {runningCount > 0 ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-success/15 px-2 py-0.5 text-[11px] font-medium text-success">
              <span className="size-2 animate-spin rounded-full border-[1.5px] border-success border-r-transparent" />
              {runningCount} working
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => openAppPath(`/plugins/studio/studio/councils/new?projectId=${encodeURIComponent(project.id)}`)}
            className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border/70 px-2.5 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
          >
            <Icon name="Users" className="size-3.5" />
            New group
          </button>
        </div>
      </header>

      {/* 2-Column Command Center */}
      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,1fr)_310px]">
        {/* MAIN WORKSPACE COLUMN */}
        <main className="flex min-h-0 flex-col gap-5 overflow-y-auto px-5 py-4">
          {/* Quick-Start Composer */}
          <section className="flex flex-col gap-2">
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
                        ? "border-foreground/40 bg-accent font-medium text-foreground"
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
                    ? "border-foreground/40 bg-accent font-medium text-foreground"
                    : "border-border/60 bg-background/40 text-muted-foreground hover:text-foreground"
                }`}
              >
                Neutral
              </button>
            </div>
            <NewThreadComposer
              key={`${project.id}:${selectedBotId ?? "neutral"}:${defaultRepoId ?? ""}`}
              className="studio-conversation-composer"
              layout="document"
              draftKey={`studio-project-new:${project.id}`}
              placeholder={`Start a new thread or ideate in ${project.name}…`}
              {...(defaultRepoId ? { defaultProjectId: defaultRepoId } : {})}
              onSubmit={handleComposeSubmit}
            />
          </section>

          {/* Live Interactive Thread Cards */}
          {enrichedThreads.length > 0 ? (
            <section className="flex flex-col gap-2">
              <h2 className="px-0.5 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
                Active Threads
              </h2>
              <div className={`grid gap-3 ${enrichedThreads.length > 1 ? "xl:grid-cols-2" : "grid-cols-1"}`}>
                {enrichedThreads.map((t) => {
                  const botSpace = t.botId ? botsById.get(t.botId) ?? null : null;
                  const draft = replyDrafts[t.threadId] ?? "";
                  const isSending = sendingThreadId === t.threadId;
                  return (
                    <article
                      key={t.threadId}
                      className={`flex flex-col overflow-hidden rounded-xl border bg-card/55 backdrop-blur-md ${
                        t.needsYou
                          ? "border-warning/50"
                          : t.running
                            ? "border-success/40"
                            : "border-border/70"
                      }`}
                    >
                      <div className="flex items-center gap-2 border-b border-border/40 px-3 py-2.5">
                        <span
                          className={`inline-flex size-5 shrink-0 items-center justify-center rounded-full ${
                            t.running ? "ring-[1.5px] ring-success" : t.needsYou ? "ring-[1.5px] ring-warning" : ""
                          }`}
                        >
                          {botSpace ? (
                            <BotPresence bot={botSpace} size={18} still={!t.running && !t.needsYou} />
                          ) : (
                            <ProviderMark provider={{ providerId: t.providerId }} providers={providers} />
                          )}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13px] font-semibold text-foreground">{t.title}</div>
                          <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                            {t.running ? (
                              <span className="font-medium text-success">Working</span>
                            ) : t.needsYou ? (
                              <span className="font-medium text-warning">Needs you</span>
                            ) : (
                              <span>Idle</span>
                            )}
                            {botSpace ? <span>· {botSpace.name}</span> : null}
                            <span>· {shortAge(t.updatedAt, now)}</span>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => openAppPath(`/threads/${encodeURIComponent(t.threadId)}`)}
                          className="rounded-md px-2 py-1 text-[11px] font-medium text-muted-foreground hover:bg-state-hover hover:text-foreground"
                        >
                          Open ↗
                        </button>
                        <button
                          type="button"
                          title="Archive thread"
                          onClick={() => void handleArchiveThread(t.threadId)}
                          className="rounded p-1 text-muted-foreground hover:bg-state-hover hover:text-foreground"
                        >
                          <Icon name="Archive" className="size-3.5" />
                        </button>
                        <button
                          type="button"
                          title={`Remove from ${project.name}`}
                          onClick={() => void handleDetachThread(t.threadId)}
                          className="rounded p-1 text-muted-foreground hover:bg-state-hover hover:text-foreground"
                        >
                          <Icon name="X" className="size-3.5" />
                        </button>
                      </div>

                      <div className="min-h-[60px] px-3.5 py-2.5 text-xs leading-relaxed text-foreground/85">
                        {t.latest ? (
                          <p className="line-clamp-3">{stripMarkdownNoise(t.latest)}</p>
                        ) : (
                          <p className="text-muted-foreground">No recent message preview.</p>
                        )}
                      </div>

                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          void handleInlineReply(t.threadId);
                        }}
                        className="flex items-center gap-1.5 border-t border-border/40 bg-background/35 px-2.5 py-1.5"
                      >
                        <input
                          type="text"
                          value={draft}
                          onChange={(e) => setReplyDrafts((prev) => ({ ...prev, [t.threadId]: e.target.value }))}
                          placeholder={t.running ? "Steer or queue follow-up…" : `Reply to ${t.title}…`}
                          className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground/70"
                        />
                        <button
                          type="submit"
                          disabled={!draft.trim() || isSending}
                          className="rounded-md bg-foreground/12 px-2 py-1 text-[11px] font-medium text-foreground hover:bg-foreground/20 disabled:opacity-40"
                        >
                          {isSending ? "…" : "Send"}
                        </button>
                      </form>
                    </article>
                  );
                })}
              </div>
            </section>
          ) : null}

          {/* Project Notes & Upcoming Plan / Tasks */}
          <section className="grid gap-4 xl:grid-cols-2">
            {/* Planned / Upcoming Tasks Checklist */}
            <div className="flex flex-col gap-2 rounded-xl border border-border/65 bg-card/45 p-3.5">
              <div className="flex items-center justify-between">
                <h2 className="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
                  Planned &amp; Upcoming
                </h2>
                <span className="text-[11px] text-muted-foreground">
                  {parsed.tasks.filter((t) => !t.done).length} open
                </span>
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleAddTask();
                }}
                className="flex items-center gap-1.5"
              >
                <input
                  type="text"
                  value={newTaskText}
                  onChange={(e) => setNewTaskText(e.target.value)}
                  placeholder="Add an upcoming task or milestone…"
                  className="min-w-0 flex-1 rounded-md border border-border/60 bg-background/50 px-2.5 py-1 text-xs text-foreground outline-none focus:border-ring"
                />
                <button
                  type="submit"
                  disabled={!newTaskText.trim()}
                  className="rounded-md border border-border/70 px-2.5 py-1 text-xs font-medium text-foreground hover:bg-state-hover disabled:opacity-40"
                >
                  Add
                </button>
              </form>
              {parsed.tasks.length === 0 ? (
                <p className="py-2 text-xs text-muted-foreground">
                  Track what's planned next here — every Bot in this Project sees these items automatically.
                </p>
              ) : (
                <div className="flex flex-col gap-1">
                  {parsed.tasks.map((task, idx) => (
                    <div key={`${idx}-${task.text}`} className="group flex items-center gap-2 rounded-md px-1.5 py-1 hover:bg-state-hover">
                      <input
                        type="checkbox"
                        checked={task.done}
                        onChange={() => void handleToggleTask(idx)}
                        className="size-3.5 cursor-pointer accent-foreground"
                      />
                      <span
                        className={`min-w-0 flex-1 text-xs ${
                          task.done ? "text-muted-foreground line-through" : "text-foreground/90"
                        }`}
                      >
                        {task.text}
                      </span>
                      <button
                        type="button"
                        aria-label="Remove task"
                        onClick={() => void handleDeleteTask(idx)}
                        className="rounded p-0.5 text-muted-foreground opacity-0 hover:text-foreground group-hover:opacity-100"
                      >
                        <Icon name="X" className="size-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Freeform Project Notes & Context */}
            <div className="flex flex-col gap-2 rounded-xl border border-border/65 bg-card/45 p-3.5">
              <div className="flex items-center justify-between">
                <h2 className="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
                  Project Notes &amp; Context
                </h2>
                {notesDirty ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleSaveNotes()}
                    className="rounded-md bg-foreground px-2 py-0.5 text-[11px] font-medium text-background disabled:opacity-50"
                  >
                    Save
                  </button>
                ) : null}
              </div>
              <textarea
                rows={5}
                value={notesDraft}
                onChange={(e) => {
                  setNotesDraft(e.target.value);
                  setNotesDirty(true);
                }}
                placeholder="Jot down ideas, decisions, constraints, or architecture notes…"
                className="min-h-[110px] w-full flex-1 resize-y rounded-lg border border-border/50 bg-background/45 p-2.5 text-xs leading-relaxed text-foreground outline-none focus:border-ring"
              />
            </div>
          </section>
        </main>

        {/* ALWAYS-VISIBLE RIGHT CONTEXT RAIL */}
        <aside className="flex min-h-0 flex-col gap-5 overflow-y-auto border-t border-border/60 bg-background/35 px-4 py-4 backdrop-blur-md lg:border-t-0 lg:border-l">
          {/* Current State */}
          <section className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <h2 className="text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase">
                Current State
              </h2>
              <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                <button
                  type="button"
                  onClick={() => {
                    setStatusDraft(project.statusSummary);
                    setEditingStatus((v) => !v);
                  }}
                  className="hover:text-foreground"
                >
                  {editingStatus ? "Cancel" : "Edit"}
                </button>
                <button
                  type="button"
                  disabled={refreshingStatus}
                  onClick={() => void handleRefreshStatus()}
                  title="Synthesize current state"
                  className="hover:text-foreground disabled:opacity-40"
                >
                  <Icon name="RefreshCw" className={`size-3 ${refreshingStatus ? "animate-spin" : ""}`} />
                </button>
              </div>
            </div>
            {editingStatus ? (
              <div className="flex flex-col gap-1.5">
                <textarea
                  rows={3}
                  value={statusDraft}
                  onChange={(e) => setStatusDraft(e.target.value)}
                  className="w-full rounded-lg border border-border bg-background/70 p-2 text-xs text-foreground outline-none focus:border-ring"
                />
                <button
                  type="button"
                  onClick={() => void handleSaveStatus()}
                  className="self-end rounded-md bg-foreground px-2.5 py-1 text-[11px] font-medium text-background"
                >
                  Save
                </button>
              </div>
            ) : (
              <p className="rounded-lg border border-border/50 bg-card/35 p-2.5 text-xs leading-relaxed text-foreground/85">
                {project.statusSummary || "No summary yet."}
              </p>
            )}
          </section>

          {/* Linked Repos */}
          <section className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <h2 className="text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase">
                Repos
              </h2>
              <button
                type="button"
                onClick={() => setRepoPickerOpen((v) => !v)}
                className="text-[11px] text-muted-foreground hover:text-foreground"
              >
                {repoPickerOpen ? "Done" : "+ Link"}
              </button>
            </div>
            {repoPickerOpen ? (
              <div className="flex flex-wrap gap-1 rounded-lg border border-border/60 bg-card/50 p-2">
                {availableRepos.length === 0 ? (
                  <span className="text-[11px] text-muted-foreground">All repos linked.</span>
                ) : (
                  availableRepos.map((repo) => (
                    <button
                      key={repo.id}
                      type="button"
                      onClick={() => void handleAttachRepo(repo)}
                      className="rounded border border-border/70 px-2 py-0.5 text-[11px] text-foreground hover:bg-state-hover"
                    >
                      + {repo.name}
                    </button>
                  ))
                )}
              </div>
            ) : null}
            {project.repos.length === 0 ? (
              <p className="text-xs text-muted-foreground">No git repos linked.</p>
            ) : (
              <div className="flex flex-col gap-0.5">
                {project.repos.map((repo) => (
                  <div key={repo.bbProjectId} className="group flex items-center justify-between rounded-md px-2 py-1 text-xs hover:bg-state-hover">
                    <span className="flex min-w-0 items-center gap-1.5 truncate text-foreground/90">
                      <Icon name="FolderGit2" className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate">{repo.repoName}</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleDetachRepo(repo.bbProjectId)}
                      className="text-[10px] text-muted-foreground opacity-0 hover:text-foreground group-hover:opacity-100"
                    >
                      Unlink
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Automations */}
          {automations.length > 0 ? (
            <section className="flex flex-col gap-1.5">
              <h2 className="text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase">
                Automations
              </h2>
              <div className="flex flex-col gap-0.5">
                {automations.slice(0, 6).map((auto) => (
                  <div key={auto.id} className="flex items-center gap-2 rounded-md px-2 py-1 text-xs text-foreground/85 hover:bg-state-hover">
                    <span
                      className={`size-1.5 shrink-0 rounded-full ${
                        auto.status === "paused" ? "bg-muted-foreground/40" : "bg-success"
                      }`}
                    />
                    <span className="min-w-0 flex-1 truncate">{auto.name}</span>
                    <span className="shrink-0 text-[10.5px] text-muted-foreground">{auto.when}</span>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {/* Searchable Project Docs */}
          <section className="flex min-h-0 flex-1 flex-col gap-2">
            <div className="flex items-center justify-between">
              <h2 className="text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase">
                Docs ({project.items.length})
              </h2>
              <div className="flex items-center gap-1 text-[10.5px]">
                {(["all", "doc", "design", "artifact"] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setDocFilter(k)}
                    className={`rounded px-1.5 py-0.5 ${
                      docFilter === k ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {k === "doc" ? "Pages" : k === "all" ? "All" : `${k}s`}
                  </button>
                ))}
              </div>
            </div>
            <input
              type="search"
              value={docSearch}
              onChange={(e) => setDocSearch(e.target.value)}
              placeholder="Filter docs…"
              className="h-7 w-full rounded-md border border-border/60 bg-background/50 px-2.5 text-xs text-foreground outline-none focus:border-ring"
            />
            <div className="flex flex-col gap-0.5">
              {filteredDocs.slice(0, 30).map((item) => (
                <button
                  key={item.itemKey}
                  type="button"
                  onClick={() => openAppPath(itemHref(item.pluginId, item.itemId, item.kind))}
                  className="flex items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-foreground/85 hover:bg-state-hover hover:text-foreground"
                >
                  <span className="w-10 shrink-0 text-[9.5px] uppercase text-muted-foreground">
                    {item.kind === "doc" ? "Page" : item.kind}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{item.title}</span>
                </button>
              ))}
              {filteredDocs.length > 30 ? (
                <span className="px-2 py-1 text-[11px] text-muted-foreground">
                  +{filteredDocs.length - 30} more — filter to narrow
                </span>
              ) : null}
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}

export { projectPath };
