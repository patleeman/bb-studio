import {
  experimental_useProviders as useProviders,
  experimental_useSidebarThreads,
  ThreadChat,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { StudioProjectNoteView } from "../../projects/contract";
import { Icon, openAppPath, Tooltip } from "../../kit/app/index";
import { useNow } from "../../kit/app/visible-poll";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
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
import { BotPresence } from "../../presence/ui/BotPresence";
import { shortAge, type LiveThread } from "../conversations/model";
import { ProviderMark } from "../conversations/ProviderMark";
import { useCall, useLive } from "../live";
import { cleanText, isLiveRunning } from "./helpers";

type ThreadScope = "active" | "archived";
type NoteFilter = "all" | "tasks";
type DocFilter = "all" | "doc" | "design" | "artifact";

interface BbProjectSummary {
  id: string;
  name: string;
  path?: string | null;
}

const SPLIT_KEYS = {
  rosterWidth: "bb.studio.projectSplit.rosterWidth",
  topRatio: "bb.studio.projectSplit.topRatio",
  notesRatio: "bb.studio.projectSplit.notesRatio",
} as const;

function readStoredNumber(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  } catch {
    return fallback;
  }
}

function writeStoredNumber(key: string, value: number): void {
  try {
    window.localStorage.setItem(key, String(Math.round(value * 100) / 100));
  } catch {
    // ignore storage failures
  }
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

/** Splits human schedule strings like "Daily 4:30 AM" or "Weekdays 9:00 AM" into a time primary + cadence subline for the timeline rail. */
function splitScheduleLabel(when: string): { primary: string; cadence: string | null } {
  const trimmed = when.trim();
  const timeMatch = trimmed.match(/(\d{1,2}:\d{2}\s*(?:AM|PM)(?:[–-]\d{1,2}:\d{2}\s*(?:AM|PM))?)$/i);
  if (timeMatch && timeMatch.index !== undefined && timeMatch.index > 0) {
    const cadence = trimmed.slice(0, timeMatch.index).replace(/,\s*$/, "").trim();
    const primary = timeMatch[1]!.trim();
    return { primary, cadence: cadence || null };
  }
  const commaIdx = trimmed.indexOf(",");
  if (commaIdx > 0) {
    return {
      primary: trimmed.slice(0, commaIdx).trim(),
      cadence: trimmed.slice(commaIdx + 1).trim() || null,
    };
  }
  return { primary: trimmed || "Scheduled", cadence: null };
}

export default function ProjectOverview({ projectId }: { projectId: string }) {
  const sdk = useSdk();
  const call = useCall();
  const sidebarThreads = experimental_useSidebarThreads();
  const providers = useProviders().providers;
  const now = useNow(60_000);

  const detailLive = useLive("studio_projects_get", { projectId }, { pollMs: 12_000 });
  const spacesLive = useLive("bot_spaces", {}, { pollMs: 60_000 });
  const project = detailLive.data?.project ?? null;
  const automationsLive = useLive(
    "bot_automation_table",
    project?.defaultBotId ? { botId: project.defaultBotId } : {},
    { pollMs: 45_000 },
  );
  const bots = spacesLive.data?.bots ?? [];
  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const allAutomations = automationsLive.data?.rows ?? [];

  const liveMap = useMemo(() => {
    const m = new Map<string, LiveThread>();
    for (const t of sidebarThreads.threads ?? []) {
      m.set(t.id, t as unknown as LiveThread);
    }
    return m;
  }, [sidebarThreads.threads]);

  const [threadScope, setThreadScope] = useState<ThreadScope>("active");
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [chatFocusReq, setChatFocusReq] = useState(0);
  const [digestCollapsed, setDigestCollapsed] = useState(false);
  const [newThreadOpen, setNewThreadOpen] = useState(false);
  const [newThreadBotId, setNewThreadBotId] = useState<string | null | undefined>(undefined);
  const [newThreadPrompt, setNewThreadPrompt] = useState("");
  const [creatingThread, setCreatingThread] = useState(false);

  // Unified Notes (Tasks = Notes with a status)
  const [noteFilter, setNoteFilter] = useState<NoteFilter>("all");
  const [quickIsTask, setQuickIsTask] = useState(false);
  const [quickNoteText, setQuickNoteText] = useState("");
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editNoteTitle, setEditNoteTitle] = useState("");
  const [editNoteBody, setEditNoteBody] = useState("");

  // Secondary Refs Drawer (Repos & Docs)
  const [refsOpen, setRefsOpen] = useState(false);
  const [docSearch, setDocSearch] = useState("");
  const [docFilter, setDocFilter] = useState<DocFilter>("all");
  const [bbProjects, setBbProjects] = useState<BbProjectSummary[]>([]);
  const [repoPickerOpen, setRepoPickerOpen] = useState(false);

  // Header project rename
  const [renamingProject, setRenamingProject] = useState(false);
  const [projectNameDraft, setProjectNameDraft] = useState("");
  const [showAllAutos, setShowAllAutos] = useState(false);

  // Resizable pane dimensions (persisted to localStorage)
  const [rosterWidth, setRosterWidth] = useState(() => readStoredNumber(SPLIT_KEYS.rosterWidth, 280, 190, 500));
  const [topRatio, setTopRatio] = useState(() => readStoredNumber(SPLIT_KEYS.topRatio, 0.65, 0.3, 0.84));
  const [notesRatio, setNotesRatio] = useState(() => readStoredNumber(SPLIT_KEYS.notesRatio, 0.6, 0.25, 0.82));
  const [draggingSplit, setDraggingSplit] = useState<"roster" | "tiers" | "bottom" | null>(null);

  const workbenchRef = useRef<HTMLDivElement | null>(null);
  const bottomTierRef = useRef<HTMLDivElement | null>(null);
  const quickNoteInputRef = useRef<HTMLInputElement | null>(null);

  // Reset transient local state when switching projects
  useEffect(() => {
    setThreadScope("active");
    setNewThreadOpen(false);
    setNewThreadPrompt("");
    setEditingNoteId(null);
    setRenamingProject(false);
    setRefsOpen(false);
    setRepoPickerOpen(false);
    setShowAllAutos(false);
  }, [projectId]);

  // Reset new-thread Bot selection cleanly when switching projects
  useEffect(() => {
    if (!project) return;
    if (project.defaultBotId) {
      setNewThreadBotId(project.defaultBotId);
    } else if (bots.length > 0) {
      const primary = bots.find((b) => b.primary) ?? bots[0]!;
      setNewThreadBotId(primary.id);
    } else {
      setNewThreadBotId(null);
    }
  }, [project?.id, project?.defaultBotId, bots]);

  // Escape closes Repos & Docs drawer
  useEffect(() => {
    if (!refsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setRefsOpen(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [refsOpen]);

  // Listen for Vim pane actions dispatched by src/shortcuts/vim.ts
  useEffect(() => {
    const onVimAction = (e: Event) => {
      const detail = (e as CustomEvent<{ action: string }>).detail;
      if (!detail) return;
      if (detail.action === "new-thread") {
        setNewThreadOpen(true);
      } else if (detail.action === "focus-note-input") {
        quickNoteInputRef.current?.focus();
      } else if (detail.action === "focus-chat-composer") {
        setChatFocusReq((n) => n + 1);
      }
    };
    window.addEventListener("studio:project-vim-action", onVimAction);
    return () => window.removeEventListener("studio:project-vim-action", onVimAction);
  }, []);

  useEffect(() => {
    if (!refsOpen && !repoPickerOpen) return;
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
  }, [refsOpen, repoPickerOpen, sdk]);

  const enrichedThreads = useMemo(() => {
    if (!project) return [];
    return project.threads
      .map((t) => {
        const lt = liveMap.get(t.threadId);
        const archived = t.archived;
        const running = !archived && (t.status === "running" || isLiveRunning(lt));
        const needsYou = !archived && (t.status === "needs-you" || !!lt?.hasPendingInteraction);
        const failed = !archived && t.status === "failed";
        return {
          ...t,
          archived,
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
          Number(a.archived) - Number(b.archived) ||
          Number(b.needsYou) - Number(a.needsYou) ||
          Number(b.running) - Number(a.running) ||
          b.updatedAt - a.updatedAt,
      );
  }, [project, liveMap]);

  const visibleThreads = useMemo(
    () => enrichedThreads.filter((t) => (threadScope === "archived" ? t.archived : !t.archived)),
    [enrichedThreads, threadScope],
  );

  // Keep selectedThreadId valid when switching scope or project
  useEffect(() => {
    if (visibleThreads.length === 0) {
      setSelectedThreadId(null);
      return;
    }
    if (!selectedThreadId || !visibleThreads.some((t) => t.threadId === selectedThreadId)) {
      setSelectedThreadId(visibleThreads[0]!.threadId);
    }
  }, [projectId, threadScope, visibleThreads, selectedThreadId]);

  const selectedThread = useMemo(
    () => enrichedThreads.find((t) => t.threadId === selectedThreadId) ?? visibleThreads[0] ?? null,
    [enrichedThreads, visibleThreads, selectedThreadId],
  );

  // Preview is fetched ONLY for the Activity Digest summary above ThreadChat
  const previewLive = useLive(
    "studio_projects_thread_preview",
    { projectId, threadId: selectedThread?.threadId ?? "", includeMessages: false },
    { enabled: Boolean(selectedThread?.threadId), pollMs: selectedThread?.running ? 5_000 : 15_000 },
  );
  const preview = previewLive.data?.preview ?? null;

  const threadsById = useMemo(
    () => new Map(enrichedThreads.map((t) => [t.threadId, t])),
    [enrichedThreads],
  );

  // Only poll allProjectsLive when an automation references a threadId not already known locally
  const hasForeignAutomationThread = useMemo(
    () => allAutomations.some((a) => a.threadId && !threadsById.has(a.threadId) && !liveMap.has(a.threadId)),
    [allAutomations, threadsById, liveMap],
  );
  const allProjectsLive = useLive(
    "studio_projects_list",
    { includeArchived: false },
    { enabled: hasForeignAutomationThread, pollMs: 45_000 },
  );

  const allThreadTitles = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of allProjectsLive.data?.projects ?? []) {
      for (const t of p.threads) {
        if (t.title && t.title !== t.threadId) m.set(t.threadId, t.title);
      }
    }
    for (const t of enrichedThreads) {
      if (t.title && t.title !== t.threadId) m.set(t.threadId, t.title);
    }
    for (const [id, lt] of liveMap) {
      const title = lt.displayTitle?.trim();
      if (title) m.set(id, title);
    }
    return m;
  }, [allProjectsLive.data?.projects, enrichedThreads, liveMap]);

  const projectAutomations = useMemo(() => {
    const threadIds = new Set(enrichedThreads.map((t) => t.threadId));
    const direct = allAutomations.filter(
      (a) => a.studioProjectId === project?.id || (a.threadId && threadIds.has(a.threadId)),
    );
    return { direct, display: showAllAutos || direct.length === 0 ? allAutomations : direct };
  }, [allAutomations, enrichedThreads, project?.id, showAllAutos]);

  const visibleNotes = useMemo(() => {
    const list = project?.notes ?? [];
    return noteFilter === "tasks" ? list.filter((n) => n.isTask) : list;
  }, [project?.notes, noteFilter]);

  const filteredDocs = useMemo(() => {
    if (!project) return [];
    const q = docSearch.trim().toLowerCase();
    return project.items.filter((item) => {
      if (docFilter !== "all" && item.kind !== docFilter) return false;
      if (q && !item.title.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [project, docSearch, docFilter]);

  /* ── Drag Resizers ── */
  const startRosterResize = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = rosterWidth;
      setDraggingSplit("roster");
      const onMove = (ev: PointerEvent) => {
        const next = Math.min(500, Math.max(190, startW + (ev.clientX - startX)));
        setRosterWidth(next);
        writeStoredNumber(SPLIT_KEYS.rosterWidth, next);
      };
      const onUp = () => {
        setDraggingSplit(null);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [rosterWidth],
  );

  const startTiersResize = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const rect = workbenchRef.current?.getBoundingClientRect();
      if (!rect || rect.height <= 0) return;
      setDraggingSplit("tiers");
      const onMove = (ev: PointerEvent) => {
        const next = Math.min(0.84, Math.max(0.3, (ev.clientY - rect.top) / rect.height));
        setTopRatio(next);
        writeStoredNumber(SPLIT_KEYS.topRatio, next);
      };
      const onUp = () => {
        setDraggingSplit(null);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [],
  );

  const startBottomResize = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const rect = bottomTierRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0) return;
      setDraggingSplit("bottom");
      const onMove = (ev: PointerEvent) => {
        const next = Math.min(0.82, Math.max(0.25, (ev.clientX - rect.left) / rect.width));
        setNotesRatio(next);
        writeStoredNumber(SPLIT_KEYS.notesRatio, next);
      };
      const onUp = () => {
        setDraggingSplit(null);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [],
  );

  /* ── Thread Actions ── */
  const handleCreateThread = useCallback(
    async (promptText?: string, overrideBotId?: string | null) => {
      if (!project || creatingThread) return;
      const text = (promptText ?? newThreadPrompt).trim();
      if (!text) return;
      setCreatingThread(true);
      try {
        const res = await call("bot_conversation_start", {
          botId: overrideBotId !== undefined ? overrideBotId : (newThreadBotId ?? null),
          request: {
            projectId: project.repos[0]?.bbProjectId ?? null,
            input: [{ type: "text", text, mentions: [] }],
          } as never,
        });
        await call("studio_projects_attach_thread", { projectId: project.id, threadId: res.threadId });
        setNewThreadPrompt("");
        setNewThreadOpen(false);
        setThreadScope("active");
        setSelectedThreadId(res.threadId);
        detailLive.refresh();
        toast.success("Started thread in project.");
      } catch (err) {
        toast.error(errorMessage(err));
      } finally {
        setCreatingThread(false);
      }
    },
    [project, creatingThread, newThreadPrompt, newThreadBotId, call, detailLive],
  );

  const handleStopThread = useCallback(
    async (threadId: string) => {
      try {
        await call("studio_projects_thread_stop", { threadId });
        previewLive.refresh();
        detailLive.refresh();
        toast.success("Stopped thread.");
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [call, previewLive, detailLive],
  );

  const handleArchiveThread = useCallback(
    async (threadId: string, archived: boolean) => {
      try {
        await call("studio_projects_thread_archive", { threadId, archived });
        detailLive.refresh();
        previewLive.refresh();
        toast.success(archived ? "Thread archived." : "Thread restored.");
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [call, detailLive, previewLive],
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

  const handleDeleteThread = useCallback(
    async (threadId: string) => {
      try {
        await sdk.threads.delete({ threadId, childThreadsConfirmed: true });
        detailLive.refresh();
        toast.success("Thread deleted.");
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [sdk, detailLive],
  );

  /* ── Note Actions ── */
  const handleQuickNoteSubmit = useCallback(async () => {
    if (!project) return;
    let raw = quickNoteText.trim();
    if (!raw) return;
    let isTask = quickIsTask;
    if (/^\[\s?\]\s+/.test(raw)) {
      isTask = true;
      raw = raw.replace(/^\[\s?\]\s+/, "");
    }
    setQuickNoteText("");
    try {
      await call("studio_projects_note_create", {
        projectId: project.id,
        title: raw,
        isTask,
      });
      detailLive.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }, [project, quickNoteText, quickIsTask, call, detailLive]);

  const handleUpdateNote = useCallback(
    async (
      noteId: string,
      patch: { title?: string; body?: string; isTask?: boolean; done?: boolean; pinned?: boolean; linkedThreadId?: string | null },
    ) => {
      try {
        await call("studio_projects_note_update", { noteId, ...patch });
        detailLive.refresh();
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [call, detailLive],
  );

  const handleDeleteNote = useCallback(
    async (noteId: string) => {
      try {
        await call("studio_projects_note_delete", { noteId });
        if (editingNoteId === noteId) setEditingNoteId(null);
        detailLive.refresh();
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    [call, editingNoteId, detailLive],
  );

  const startEditingNote = useCallback((note: StudioProjectNoteView) => {
    setEditingNoteId(note.id);
    setEditNoteTitle(note.title);
    setEditNoteBody(note.body);
  }, []);

  const commitEditingNote = useCallback(async () => {
    if (!editingNoteId) return;
    const title = editNoteTitle.trim();
    const body = editNoteBody;
    const id = editingNoteId;
    setEditingNoteId(null);
    if (!title) return;
    await handleUpdateNote(id, { title, body });
  }, [editingNoteId, editNoteTitle, editNoteBody, handleUpdateNote]);

  /* ── Project & Repo Actions ── */
  const handleRenameProject = useCallback(async () => {
    if (!project) return;
    const trimmed = projectNameDraft.trim();
    setRenamingProject(false);
    if (!trimmed || trimmed === project.name) return;
    try {
      await call("studio_projects_update", { projectId: project.id, name: trimmed });
      detailLive.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }, [project, projectNameDraft, call, detailLive]);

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

  const jumpToThread = useCallback(
    (threadId: string) => {
      const target = threadsById.get(threadId);
      if (target) {
        setThreadScope(target.archived ? "archived" : "active");
        setSelectedThreadId(target.threadId);
      } else {
        openAppPath(`/threads/${encodeURIComponent(threadId)}`);
      }
    },
    [threadsById],
  );

  if (detailLive.loading && !project) {
    return (
      <div className="studio-root flex h-full items-center justify-center text-xs text-muted-foreground">
        Loading project…
      </div>
    );
  }

  if (!project) {
    return (
      <div className="studio-root flex h-full items-center justify-center text-xs text-muted-foreground">
        Project not found.
      </div>
    );
  }

  const linkedRepoIds = new Set(project.repos.map((r) => r.bbProjectId));
  const availableRepos = bbProjects.filter((r) => !linkedRepoIds.has(r.id));
  const selectedBot = selectedThread?.botId ? botsById.get(selectedThread.botId) ?? null : null;
  const currentStatusLabel = selectedThread?.archived
    ? "Archived"
    : preview?.status === "needs-you" || selectedThread?.needsYou
      ? "Needs you"
      : preview?.status === "running" || selectedThread?.running
        ? "Running"
        : preview?.status === "failed" || selectedThread?.failed
          ? "Failed"
          : "Idle";
  const currentActivityLine =
    preview?.pendingPrompt ||
    preview?.currentActivity ||
    (selectedThread?.latest ? cleanText(selectedThread.latest) : null) ||
    "No recent activity.";

  const effectiveQuickIsTask = quickIsTask || /^\[\s?\]\s*/.test(quickNoteText);

  const renderThreadMenuItems = (t: (typeof enrichedThreads)[number], mode: "dropdown" | "context") => {
    const Item = mode === "dropdown" ? DropdownMenuItem : ContextMenuItem;
    const Sep = mode === "dropdown" ? DropdownMenuSeparator : ContextMenuSeparator;
    return (
      <>
        <Item onSelect={() => openAppPath(`/threads/${encodeURIComponent(t.threadId)}`)}>Open full thread ↗</Item>
        {t.running ? <Item onSelect={() => void handleStopThread(t.threadId)}>Stop running</Item> : null}
        <Item onSelect={() => void handleArchiveThread(t.threadId, !t.archived)}>
          {t.archived ? "Unarchive thread" : "Archive thread"}
        </Item>
        <Item onSelect={() => void handleDetachThread(t.threadId)}>Remove from {project.name}</Item>
        <Sep />
        <Item
          onSelect={() => void handleDeleteThread(t.threadId)}
          className="text-destructive focus:bg-destructive/15 focus:text-destructive"
        >
          Delete thread
        </Item>
      </>
    );
  };

  const renderNoteMenuItems = (note: StudioProjectNoteView, mode: "dropdown" | "context") => {
    const Item = mode === "dropdown" ? DropdownMenuItem : ContextMenuItem;
    const Sep = mode === "dropdown" ? DropdownMenuSeparator : ContextMenuSeparator;
    return (
      <>
        <Item onSelect={() => startEditingNote(note)}>Edit note…</Item>
        <Item onSelect={() => void handleUpdateNote(note.id, { isTask: !note.isTask })}>
          {note.isTask ? "Remove task status" : "Turn into task"}
        </Item>
        {note.isTask ? (
          <Item onSelect={() => void handleUpdateNote(note.id, { done: !note.done })}>
            {note.done ? "Mark open" : "Mark done"}
          </Item>
        ) : null}
        <Item onSelect={() => void handleUpdateNote(note.id, { pinned: !note.pinned })}>
          {note.pinned ? "Unpin" : "Pin to top"}
        </Item>
        <Sep />
        <Item onSelect={() => void handleCreateThread(note.body ? `${note.title}\n\n${note.body}` : note.title)}>
          Start thread from note →
        </Item>
        {selectedThread ? (
          <Item
            onSelect={() =>
              void handleUpdateNote(note.id, {
                linkedThreadId: note.linkedThreadId === selectedThread.threadId ? null : selectedThread.threadId,
              })
            }
          >
            {note.linkedThreadId === selectedThread.threadId ? "Unlink thread" : `Link to ${selectedThread.title}`}
          </Item>
        ) : null}
        <Sep />
        <Item
          onSelect={() => void handleDeleteNote(note.id)}
          className="text-destructive focus:bg-destructive/15 focus:text-destructive"
        >
          Delete
        </Item>
      </>
    );
  };

  return (
    <div
      data-testid="project-overview"
      className={`studio-root relative flex h-full min-h-0 flex-col bg-background/60 ${draggingSplit ? "select-none" : ""}`}
    >
      {/* Compact Hairline Top Bar (icons over text, zero count badges) */}
      <header className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-border/70 px-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-xs text-muted-foreground">Projects /</span>
          {renamingProject ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleRenameProject();
              }}
            >
              <input
                type="text"
                autoFocus
                aria-label="Project name"
                value={projectNameDraft}
                onChange={(e) => setProjectNameDraft(e.target.value)}
                onBlur={() => void handleRenameProject()}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setRenamingProject(false);
                }}
                className="rounded border border-ring bg-background px-1.5 py-0.5 text-[13px] font-semibold text-foreground outline-none"
              />
            </form>
          ) : (
            <h1 className="truncate text-[13.5px] font-semibold tracking-tight text-foreground">{project.name}</h1>
          )}
        </div>

        <div className="flex items-center gap-1">
          {/* Assigned Bot picker */}
          {bots.length > 0 ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  title="Assigned Bot for this project"
                  aria-label="Assigned Bot for this project"
                  className="inline-flex h-6 items-center gap-1.5 rounded border border-border/70 px-2 text-[11.5px] text-muted-foreground hover:bg-state-hover hover:text-foreground"
                >
                  {project.defaultBotId && botsById.get(project.defaultBotId) ? (
                    <>
                      <BotPresence bot={botsById.get(project.defaultBotId)!} size={13} still />
                      <span className="max-w-[110px] truncate text-foreground/90">
                        {botsById.get(project.defaultBotId)!.name}
                      </span>
                    </>
                  ) : (
                    <>
                      <Icon name="Bot" className="size-3.5" />
                      <span>Assign</span>
                    </>
                  )}
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {bots.map((b) => (
                  <DropdownMenuItem
                    key={b.id}
                    onSelect={() => {
                      void call("studio_projects_update", { projectId: project.id, defaultBotId: b.id }).then(() => {
                        detailLive.refresh();
                        toast.success(`Assigned ${b.name} to ${project.name}.`);
                      });
                    }}
                  >
                    <span className="flex items-center gap-2">
                      <BotPresence bot={b} size={14} still />
                      <span>{b.name}</span>
                      {project.defaultBotId === b.id ? <span className="ml-auto text-xs text-muted-foreground">✓</span> : null}
                    </span>
                  </DropdownMenuItem>
                ))}
                {project.defaultBotId ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onSelect={() => {
                        void call("studio_projects_update", { projectId: project.id, defaultBotId: null }).then(() => {
                          detailLive.refresh();
                          toast.success(`Unassigned Bot from ${project.name}.`);
                        });
                      }}
                    >
                      Unassign Bot
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}

          <Tooltip label="Repos & Studio Docs" side="bottom">
            <button
              type="button"
              aria-label="Repos and Studio Docs"
              onClick={() => setRefsOpen(true)}
              className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground"
            >
              <Icon name="FolderGit2" className="size-3.5" />
            </button>
          </Tooltip>

          <DropdownMenu>
            <Tooltip label="Project actions" side="bottom">
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label="Project actions"
                  className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground"
                >
                  <Icon name="MoreHorizontal" className="size-3.5" />
                </button>
              </DropdownMenuTrigger>
            </Tooltip>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                onSelect={() => {
                  setProjectNameDraft(project.name);
                  setRenamingProject(true);
                }}
              >
                Rename project…
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => {
                  void call("studio_projects_refresh_status", { projectId: project.id }).then(() => {
                    detailLive.refresh();
                    toast.success("Refreshed project status.");
                  });
                }}
              >
                Refresh status digest
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={() => {
                  void call("studio_projects_archive", { projectId: project.id, archived: true }).then(() => {
                    toast.success(`Archived "${project.name}".`);
                    openAppPath("/");
                  });
                }}
              >
                Archive project
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>

      {/* Two-Tier Resizable Workbench */}
      <div ref={workbenchRef} className="flex min-h-0 flex-1 flex-col">
        {/* TOP TIER: Project Threads Roster | Real BB ThreadChat */}
        <section
          style={{ flexBasis: `${topRatio * 100}%` }}
          className="flex min-h-[160px] shrink-0 flex-col md:flex-row"
        >
          {/* Left Pane: Project Threads Roster */}
          <div
            data-vim-project-pane="threads"
            tabIndex={-1}
            style={{ width: `${rosterWidth}px` }}
            className="flex min-h-0 shrink-0 flex-col outline-none md:max-w-[45%] max-md:!w-full"
          >
            <div className="flex h-8.5 shrink-0 items-center justify-between border-b border-border/60 bg-foreground/[0.02] px-3">
              <span className="text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
                {threadScope === "archived" ? "Archived Threads" : "Project Threads"}
              </span>
              <div className="flex items-center gap-0.5">
                <Tooltip label={threadScope === "archived" ? "Show active threads" : "Show archived threads"} side="top">
                  <button
                    type="button"
                    aria-label={threadScope === "archived" ? "Show active threads" : "Show archived threads"}
                    aria-pressed={threadScope === "archived"}
                    onClick={() => setThreadScope((s) => (s === "archived" ? "active" : "archived"))}
                    className={`flex size-6 items-center justify-center rounded transition-colors ${
                      threadScope === "archived"
                        ? "bg-state-active text-foreground"
                        : "text-muted-foreground hover:bg-state-hover hover:text-foreground"
                    }`}
                  >
                    <Icon name="Archive" className="size-3.5" />
                  </button>
                </Tooltip>
                <Tooltip label="New group in project" side="top">
                  <button
                    type="button"
                    aria-label="New group in project"
                    onClick={() =>
                      openAppPath(`/plugins/studio/studio/councils/new?projectId=${encodeURIComponent(project.id)}`)
                    }
                    className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground"
                  >
                    <Icon name="Users" className="size-3.5" />
                  </button>
                </Tooltip>
                <Tooltip label={newThreadOpen ? "Cancel new thread" : "New thread in project"} side="top">
                  <button
                    type="button"
                    aria-label="New thread in project"
                    onClick={() => setNewThreadOpen((v) => !v)}
                    className={`flex size-6 items-center justify-center rounded transition-colors ${
                      newThreadOpen
                        ? "bg-state-active text-foreground"
                        : "text-muted-foreground hover:bg-state-hover hover:text-foreground"
                    }`}
                  >
                    <Icon name={newThreadOpen ? "X" : "Plus"} className="size-3.5" />
                  </button>
                </Tooltip>
              </div>
            </div>

            {/* Inline New Thread Creator */}
            {newThreadOpen ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleCreateThread();
                }}
                className="flex flex-col gap-1.5 border-b border-border/60 bg-foreground/[0.03] p-2.5"
              >
                <div className="flex flex-wrap items-center gap-1">
                  {bots.map((b) => (
                    <button
                      key={b.id}
                      type="button"
                      onClick={() => setNewThreadBotId(b.id)}
                      className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors ${
                        newThreadBotId === b.id
                          ? "bg-state-active font-medium text-foreground"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      <BotPresence bot={b} size={12} still />
                      <span>{b.name}</span>
                    </button>
                  ))}
                  <button
                    type="button"
                    onClick={() => setNewThreadBotId(null)}
                    className={`rounded px-1.5 py-0.5 text-[11px] transition-colors ${
                      newThreadBotId === null
                        ? "bg-state-active font-medium text-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    Neutral
                  </button>
                </div>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    autoFocus
                    value={newThreadPrompt}
                    onChange={(e) => setNewThreadPrompt(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") setNewThreadOpen(false);
                    }}
                    placeholder="Start a thread…"
                    className="h-7 min-w-0 flex-1 rounded border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
                  />
                  <Tooltip label="Start thread" side="top">
                    <button
                      type="submit"
                      aria-label="Start thread"
                      disabled={!newThreadPrompt.trim() || creatingThread}
                      className="flex size-7 items-center justify-center rounded border border-border/80 bg-foreground/10 text-foreground hover:bg-foreground/15 disabled:opacity-40"
                    >
                      <Icon name="ArrowUp" className="size-3.5" />
                    </button>
                  </Tooltip>
                </div>
              </form>
            ) : null}

            {/* Roster List */}
            <div className="min-h-0 flex-1 overflow-y-auto">
              {visibleThreads.length === 0 ? (
                <div className="flex flex-col items-start gap-2 px-3.5 py-5 text-xs text-muted-foreground">
                  <p>{threadScope === "archived" ? "No archived threads in this project." : "No active threads yet."}</p>
                  {threadScope === "active" ? (
                    <button
                      type="button"
                      onClick={() => setNewThreadOpen(true)}
                      className="inline-flex items-center gap-1 rounded border border-border/80 px-2 py-1 text-[11px] font-medium text-foreground hover:bg-state-hover"
                    >
                      <Icon name="Plus" className="size-3" />
                      <span>Start a thread</span>
                    </button>
                  ) : null}
                </div>
              ) : (
                visibleThreads.map((t) => {
                  const isSelected = selectedThread?.threadId === t.threadId;
                  const botSpace = t.botId ? botsById.get(t.botId) ?? null : null;
                  const borderAccent = t.archived
                    ? "border-l-transparent"
                    : t.needsYou
                      ? "border-l-warning"
                      : t.running
                        ? "border-l-success"
                        : "border-l-transparent";
                  const statusLabel = t.archived
                    ? "ARCHIVED"
                    : t.needsYou
                      ? "NEEDS YOU"
                      : t.running
                        ? "RUNNING"
                        : t.failed
                          ? "FAILED"
                          : "IDLE";
                  const statusTone = t.archived
                    ? "text-muted-foreground"
                    : t.needsYou
                      ? "text-warning"
                      : t.running
                        ? "text-success"
                        : t.failed
                          ? "text-destructive"
                          : "text-muted-foreground";

                  return (
                    <ContextMenu key={t.threadId}>
                      <ContextMenuTrigger asChild>
                        <div
                          role="button"
                          tabIndex={0}
                          data-vim-row=""
                          data-thread-id={t.threadId}
                          aria-selected={isSelected}
                          onClick={() => setSelectedThreadId(t.threadId)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              setSelectedThreadId(t.threadId);
                            }
                          }}
                          className={`group/row relative border-b border-border/50 border-l-2 px-3 py-2.5 text-left outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring/60 ${borderAccent} ${
                            isSelected
                              ? t.needsYou
                                ? "bg-warning/10"
                                : "bg-state-active"
                              : "hover:bg-state-hover"
                          } ${t.archived ? "opacity-70" : ""}`}
                        >
                          <div className="flex items-center gap-1.5">
                            <span className="inline-flex size-4 shrink-0 items-center justify-center">
                              {botSpace ? (
                                <BotPresence bot={botSpace} size={14} still={!t.running && !t.needsYou} />
                              ) : (
                                <ProviderMark provider={{ providerId: t.providerId }} providers={providers} />
                              )}
                            </span>
                            <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-foreground">
                              {t.title}
                            </span>
                            <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground/75 group-hover/row:hidden">
                              {shortAge(t.updatedAt, now)}
                            </span>
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <button
                                  type="button"
                                  aria-label={`Actions for ${t.title}`}
                                  onClick={(e) => e.stopPropagation()}
                                  className="hidden size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-background/60 hover:text-foreground group-hover/row:inline-flex"
                                >
                                  <Icon name="MoreHorizontal" className="size-3.5" />
                                </button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                {renderThreadMenuItems(t, "dropdown")}
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>

                          <div className="mt-0.5 flex items-center gap-1.5 pl-[22px] font-mono text-[10.5px]">
                            <span className={statusTone}>{statusLabel}</span>
                            {botSpace ? <span className="text-muted-foreground/70">· {botSpace.name}</span> : null}
                          </div>
                          {t.latest ? (
                            <p className="mt-0.5 truncate pl-[22px] text-[11.5px] text-muted-foreground">
                              {cleanText(t.latest)}
                            </p>
                          ) : null}
                        </div>
                      </ContextMenuTrigger>
                      <ContextMenuContent>{renderThreadMenuItems(t, "context")}</ContextMenuContent>
                    </ContextMenu>
                  );
                })
              )}
            </div>
          </div>

          {/* Horizontal Resizer: Roster ↔ ThreadChat */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize threads list"
            onPointerDown={startRosterResize}
            onDoubleClick={() => {
              setRosterWidth(280);
              writeStoredNumber(SPLIT_KEYS.rosterWidth, 280);
            }}
            className={`hidden w-1 shrink-0 cursor-col-resize bg-border/60 transition-colors hover:bg-ring/60 md:block ${
              draggingSplit === "roster" ? "bg-ring" : ""
            }`}
          />

          {/* Right Pane: Real BB ThreadChat + Distinct Collapsible Activity Digest */}
          <div
            data-vim-project-pane="chat"
            tabIndex={-1}
            className="flex min-h-0 min-w-0 flex-1 flex-col bg-background/35 outline-none"
          >
            {selectedThread ? (
              <>
                <div className="flex h-8.5 shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-foreground/[0.02] px-3.5">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-[12px] font-semibold text-foreground">{selectedThread.title}</span>
                    {selectedBot ? (
                      <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">· {selectedBot.name}</span>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    {selectedThread.running ? (
                      <Tooltip label="Stop thread" side="bottom">
                        <button
                          type="button"
                          aria-label="Stop thread"
                          onClick={() => void handleStopThread(selectedThread.threadId)}
                          className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-destructive"
                        >
                          <Icon name="Square" className="size-3" />
                        </button>
                      </Tooltip>
                    ) : null}
                    <Tooltip label={selectedThread.archived ? "Unarchive thread" : "Archive thread"} side="bottom">
                      <button
                        type="button"
                        aria-label={selectedThread.archived ? "Unarchive thread" : "Archive thread"}
                        onClick={() => void handleArchiveThread(selectedThread.threadId, !selectedThread.archived)}
                        className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground"
                      >
                        <Icon name={selectedThread.archived ? "ArchiveRestore" : "Archive"} className="size-3.5" />
                      </button>
                    </Tooltip>
                    <Tooltip label="Open full thread" side="bottom">
                      <button
                        type="button"
                        aria-label="Open full thread"
                        onClick={() => openAppPath(`/threads/${encodeURIComponent(selectedThread.threadId)}`)}
                        className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground"
                      >
                        <Icon name="ExternalLink" className="size-3.5" />
                      </button>
                    </Tooltip>
                  </div>
                </div>

                {/* Visually Separated Collapsible Activity Digest Card */}
                <div className="shrink-0 border-b border-border/70 bg-foreground/[0.03] px-3 py-2">
                  <div
                    className={`rounded-md border shadow-xs ${
                      currentStatusLabel === "Needs you"
                        ? "border-warning/40 bg-warning/[0.08]"
                        : "border-border/80 bg-card/85"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setDigestCollapsed((v) => !v)}
                      aria-expanded={!digestCollapsed}
                      className="flex w-full items-center justify-between gap-3 px-3 py-1.5 text-left"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <span
                          className={`inline-flex shrink-0 items-center gap-1 font-mono text-[10px] font-semibold tracking-wider uppercase ${
                            currentStatusLabel === "Needs you"
                              ? "text-warning"
                              : currentStatusLabel === "Running"
                                ? "text-success"
                                : currentStatusLabel === "Failed"
                                  ? "text-destructive"
                                  : "text-muted-foreground"
                          }`}
                        >
                          <span
                            className={`size-1.5 rounded-full ${
                              currentStatusLabel === "Needs you"
                                ? "bg-warning"
                                : currentStatusLabel === "Running"
                                  ? "bg-success"
                                  : currentStatusLabel === "Failed"
                                    ? "bg-destructive"
                                    : "bg-muted-foreground/60"
                            }`}
                          />
                          {currentStatusLabel}
                        </span>
                        <span className="text-muted-foreground/40">·</span>
                        <span className="truncate text-xs text-foreground/95">{currentActivityLine}</span>
                      </div>
                      <Tooltip label={digestCollapsed ? "Expand activity digest" : "Collapse activity digest"} side="left">
                        <span className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground">
                          <Icon name={digestCollapsed ? "ChevronDown" : "ChevronUp"} className="size-3.5" />
                        </span>
                      </Tooltip>
                    </button>

                    {!digestCollapsed && (preview?.digest.length ?? 0) > 0 ? (
                      <div className="border-t border-border/50 px-3 py-2">
                        <div className="flex flex-col gap-1 border-l border-border/80 pl-2.5">
                          {preview!.digest.slice(0, 4).map((entry, idx) => (
                            <div
                              key={`${entry.time}-${idx}`}
                              className="grid grid-cols-[34px_minmax(0,1fr)] gap-2 text-[11.5px] leading-snug text-muted-foreground"
                            >
                              <span className="font-mono text-[10.5px] text-muted-foreground/70">
                                {shortAge(entry.time, now)}
                              </span>
                              <span className="line-clamp-2 text-foreground/85">{entry.summary}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </div>
                </div>

                {/* Real BB Host ThreadChat (Markdown, Tool Cards, Streaming, Composer, Vim) */}
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  <ThreadChat
                    key={selectedThread.threadId}
                    threadId={selectedThread.threadId}
                    variant={selectedThread.archived ? "timeline" : "full"}
                    layout="contained"
                    permissionPolicy="editable"
                    focusRequest={chatFocusReq}
                    className="min-h-0 flex-1"
                  />
                </div>
              </>
            ) : (
              <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                Select a thread or click + to start one.
              </div>
            )}
          </div>
        </section>

        {/* Vertical Resizer: Top Tier ↔ Bottom Tier */}
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize bottom panel"
          onPointerDown={startTiersResize}
          onDoubleClick={() => {
            setTopRatio(0.65);
            writeStoredNumber(SPLIT_KEYS.topRatio, 0.65);
          }}
          className={`h-1 shrink-0 cursor-row-resize bg-border/60 transition-colors hover:bg-ring/60 ${
            draggingSplit === "tiers" ? "bg-ring" : ""
          }`}
        />

        {/* BOTTOM TIER: Resizable Notes | Automations Timeline */}
        <section
          ref={bottomTierRef}
          className="flex min-h-[140px] flex-1 flex-col bg-background/30 md:flex-row"
        >
          {/* Unified Notes & Tasks Pane */}
          <div
            data-vim-project-pane="notes"
            tabIndex={-1}
            style={{ flexBasis: `${notesRatio * 100}%` }}
            className="flex min-h-0 min-w-0 shrink-0 flex-col outline-none max-md:!basis-auto max-md:flex-1"
          >
            <div className="flex h-8.5 shrink-0 items-center justify-between border-b border-border/60 bg-foreground/[0.02] px-3.5">
              <span className="text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
                {noteFilter === "tasks" ? "Tasks" : "Notes"}
              </span>
              <Tooltip label={noteFilter === "tasks" ? "Show all notes & tasks" : "Show tasks only"} side="top">
                <button
                  type="button"
                  aria-label={noteFilter === "tasks" ? "Show all notes and tasks" : "Show tasks only"}
                  aria-pressed={noteFilter === "tasks"}
                  onClick={() => setNoteFilter((f) => (f === "tasks" ? "all" : "tasks"))}
                  className={`flex size-6 items-center justify-center rounded transition-colors ${
                    noteFilter === "tasks"
                      ? "bg-state-active text-foreground"
                      : "text-muted-foreground hover:bg-state-hover hover:text-foreground"
                  }`}
                >
                  <Icon name="CheckSquare" className="size-3.5" />
                </button>
              </Tooltip>
            </div>

            {/* Fast Capture Bar: Note icon on left (NO misleading checkbox!), quiet task toggle on right */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleQuickNoteSubmit();
              }}
              className="flex shrink-0 items-center gap-2 border-b border-border/60 bg-foreground/[0.015] px-3.5 py-1.5"
            >
              <Icon
                name={effectiveQuickIsTask ? "CheckSquare" : "PenLine"}
                className={`size-3.5 shrink-0 ${effectiveQuickIsTask ? "text-warning" : "text-muted-foreground/70"}`}
              />
              <input
                ref={quickNoteInputRef}
                type="text"
                aria-label="Jot a note or task"
                value={quickNoteText}
                onChange={(e) => setQuickNoteText(e.target.value)}
                placeholder="Jot a note (prefix [] for a task)…"
                className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground/70"
              />
              <Tooltip label={quickIsTask ? "Creating as task (click for note)" : "Create as task"} side="top">
                <button
                  type="button"
                  aria-label={quickIsTask ? "Switch to note" : "Create as task"}
                  aria-pressed={quickIsTask}
                  onClick={() => setQuickIsTask((v) => !v)}
                  className={`flex size-5.5 shrink-0 items-center justify-center rounded transition-colors ${
                    quickIsTask
                      ? "bg-warning/15 text-warning"
                      : "text-muted-foreground/60 hover:bg-state-hover hover:text-foreground"
                  }`}
                >
                  <Icon name="ListTodo" className="size-3.5" />
                </button>
              </Tooltip>
            </form>

            {/* Rich Note/Task Rows */}
            <div className="min-h-0 flex-1 overflow-y-auto">
              {visibleNotes.length === 0 ? (
                <p className="px-3.5 py-4 text-xs text-muted-foreground">
                  {noteFilter === "tasks"
                    ? "No tasks yet. Type [] followed by a task above."
                    : "Jot down your own notes or tasks here — separate from agent-created Studio Docs."}
                </p>
              ) : (
                visibleNotes.map((note) => {
                  const linked = note.linkedThreadId ? threadsById.get(note.linkedThreadId) : null;
                  const isEditing = editingNoteId === note.id;

                  return (
                    <ContextMenu key={note.id}>
                      <ContextMenuTrigger asChild>
                        <div
                          tabIndex={0}
                          data-vim-row=""
                          onKeyDown={(e) => {
                            if (isEditing) return;
                            if (e.key === "Enter") {
                              e.preventDefault();
                              startEditingNote(note);
                            } else if ((e.key === " " || e.key === "x") && note.isTask) {
                              e.preventDefault();
                              void handleUpdateNote(note.id, { done: !note.done });
                            }
                          }}
                          className="group/note flex items-start gap-2.5 border-b border-border/40 px-3.5 py-2 outline-none transition-colors hover:bg-state-hover focus-visible:bg-state-active/60"
                        >
                          <div className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
                            {note.isTask ? (
                              <button
                                type="button"
                                aria-label={note.done ? "Mark task open" : "Mark task done"}
                                onClick={() => void handleUpdateNote(note.id, { done: !note.done })}
                                className={`flex size-3.5 items-center justify-center rounded-[3px] border text-[10px] transition-colors ${
                                  note.done
                                    ? "border-foreground/40 bg-foreground/20 text-foreground"
                                    : "border-muted-foreground/60 hover:border-foreground"
                                }`}
                              >
                                {note.done ? "✓" : ""}
                              </button>
                            ) : (
                              <span className="size-1.5 rounded-full bg-muted-foreground/45" />
                            )}
                          </div>

                          <div className="min-w-0 flex-1">
                            {isEditing ? (
                              <div className="flex flex-col gap-1.5">
                                <input
                                  type="text"
                                  autoFocus
                                  value={editNoteTitle}
                                  onChange={(e) => setEditNoteTitle(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" && !e.shiftKey) {
                                      e.preventDefault();
                                      void commitEditingNote();
                                    } else if (e.key === "Escape") {
                                      setEditingNoteId(null);
                                    }
                                  }}
                                  className="w-full rounded border border-ring bg-background px-2 py-1 text-xs font-medium text-foreground outline-none"
                                />
                                <textarea
                                  rows={2}
                                  value={editNoteBody}
                                  onChange={(e) => setEditNoteBody(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === "Escape") setEditingNoteId(null);
                                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                                      e.preventDefault();
                                      void commitEditingNote();
                                    }
                                  }}
                                  placeholder="Optional note details…"
                                  className="w-full resize-none rounded border border-border bg-background px-2 py-1 text-xs text-foreground/90 outline-none focus:border-ring"
                                />
                                <div className="flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => void commitEditingNote()}
                                    className="rounded bg-foreground px-2 py-0.5 text-[11px] font-medium text-background"
                                  >
                                    Save
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setEditingNoteId(null)}
                                    className="rounded px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
                                  >
                                    Cancel
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <>
                                <div className="flex items-center gap-2">
                                  <button
                                    type="button"
                                    onClick={() => startEditingNote(note)}
                                    className={`min-w-0 truncate text-left text-[12.5px] font-medium ${
                                      note.done ? "text-muted-foreground line-through" : "text-foreground"
                                    }`}
                                  >
                                    {note.title}
                                  </button>
                                  {note.pinned ? (
                                    <Icon name="Pin" className="size-3 shrink-0 text-warning" />
                                  ) : null}
                                </div>
                                {note.body ? (
                                  <p
                                    onClick={() => startEditingNote(note)}
                                    className="mt-0.5 line-clamp-2 cursor-text text-xs leading-relaxed text-muted-foreground"
                                  >
                                    {note.body}
                                  </p>
                                ) : null}
                                <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-muted-foreground/75">
                                  <span>{shortAge(note.updatedAt, now)}</span>
                                  {linked ? (
                                    <button
                                      type="button"
                                      onClick={() => jumpToThread(linked.threadId)}
                                      className="inline-flex items-center gap-1 rounded bg-foreground/[0.06] px-1.5 py-0.5 text-foreground/80 hover:bg-foreground/12 hover:text-foreground"
                                    >
                                      <Icon name="CornerDownRight" className="size-2.5" />
                                      <span>{linked.title}</span>
                                    </button>
                                  ) : null}
                                </div>
                              </>
                            )}
                          </div>

                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <button
                                type="button"
                                aria-label={`Actions for ${note.title}`}
                                className="flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground opacity-40 hover:bg-background/60 hover:text-foreground group-hover/note:opacity-100"
                              >
                                <Icon name="MoreHorizontal" className="size-3.5" />
                              </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">{renderNoteMenuItems(note, "dropdown")}</DropdownMenuContent>
                          </DropdownMenu>
                        </div>
                      </ContextMenuTrigger>
                      <ContextMenuContent>{renderNoteMenuItems(note, "context")}</ContextMenuContent>
                    </ContextMenu>
                  );
                })
              )}
            </div>
          </div>

          {/* Horizontal Resizer: Notes ↔ Automations */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize notes and automations"
            onPointerDown={startBottomResize}
            onDoubleClick={() => {
              setNotesRatio(0.6);
              writeStoredNumber(SPLIT_KEYS.notesRatio, 0.6);
            }}
            className={`hidden w-1 shrink-0 cursor-col-resize bg-border/60 transition-colors hover:bg-ring/60 md:block ${
              draggingSplit === "bottom" ? "bg-ring" : ""
            }`}
          />

          {/* Upcoming Automations — Vertical Schedule Timeline */}
          <div
            data-vim-project-pane="automations"
            tabIndex={-1}
            className="flex min-h-0 min-w-0 flex-1 flex-col outline-none"
          >
            <div className="flex h-8.5 shrink-0 items-center justify-between border-b border-border/60 bg-foreground/[0.02] px-3.5">
              <span className="text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
                Automations
              </span>
              {projectAutomations.direct.length > 0 && projectAutomations.direct.length < allAutomations.length ? (
                <Tooltip label={showAllAutos ? "Project automations only" : "Show all bot automations"} side="top">
                  <button
                    type="button"
                    aria-label={showAllAutos ? "Show project automations only" : "Show all bot automations"}
                    aria-pressed={showAllAutos}
                    onClick={() => setShowAllAutos((v) => !v)}
                    className={`flex size-6 items-center justify-center rounded transition-colors ${
                      showAllAutos
                        ? "bg-state-active text-foreground"
                        : "text-muted-foreground hover:bg-state-hover hover:text-foreground"
                    }`}
                  >
                    <Icon name="ListFilter" className="size-3.5" />
                  </button>
                </Tooltip>
              ) : null}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
              {projectAutomations.display.length === 0 ? (
                <p className="px-1 py-2 text-xs text-muted-foreground">No upcoming automations scheduled.</p>
              ) : (
                <div className="relative flex flex-col">
                  {projectAutomations.display.slice(0, 12).map((auto, idx, arr) => {
                    const targetTitle = auto.threadId ? allThreadTitles.get(auto.threadId) ?? null : null;
                    const { primary, cadence } = splitScheduleLabel(auto.when);
                    const isLast = idx === arr.length - 1;
                    const dotColor =
                      auto.lastRun === "failed"
                        ? "bg-destructive"
                        : auto.status === "active"
                          ? "bg-success"
                          : "bg-muted-foreground/45";

                    return (
                      <div
                        key={auto.id}
                        tabIndex={0}
                        data-vim-row=""
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && auto.threadId) {
                            e.preventDefault();
                            jumpToThread(auto.threadId);
                          }
                        }}
                        className="group/auto grid grid-cols-[74px_16px_minmax(0,1fr)] items-stretch gap-x-2 rounded px-1 outline-none transition-colors hover:bg-state-hover/70 focus-visible:bg-state-active/60"
                      >
                        {/* Left Time / Cadence Column */}
                        <div className="flex flex-col items-end py-2 text-right font-mono leading-tight">
                          <span className="text-[11px] font-medium text-foreground/90">{primary}</span>
                          {cadence ? (
                            <span className="mt-0.5 text-[9.5px] text-muted-foreground/75">{cadence}</span>
                          ) : null}
                        </div>

                        {/* Center Vertical Timeline Rail + Status Node */}
                        <div className="relative flex flex-col items-center">
                          <span className={`mt-2.5 z-10 size-2 shrink-0 rounded-full ring-2 ring-background ${dotColor}`} />
                          {!isLast ? <span className="w-px flex-1 bg-border/80" /> : null}
                        </div>

                        {/* Right Event Details */}
                        <div className="min-w-0 py-1.5 pb-3">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-[12px] font-medium text-foreground">{auto.name}</span>
                            {auto.lastRun ? (
                              <Tooltip
                                label={`${auto.lastRun === "ok" ? "Last run OK" : "Last run failed"}${auto.lastRunAt ? ` · ${shortAge(auto.lastRunAt, now)}` : ""}`}
                                side="top"
                              >
                                <span
                                  className={`inline-flex shrink-0 items-center gap-0.5 font-mono text-[10px] ${
                                    auto.lastRun === "failed" ? "text-destructive" : "text-muted-foreground/75"
                                  }`}
                                >
                                  <Icon
                                    name={auto.lastRun === "failed" ? "AlertCircle" : "Check"}
                                    className="size-3"
                                  />
                                  {auto.lastRunAt ? <span>{shortAge(auto.lastRunAt, now)}</span> : null}
                                </span>
                              </Tooltip>
                            ) : null}
                          </div>

                          {auto.threadId ? (
                            <button
                              type="button"
                              onClick={() => jumpToThread(auto.threadId!)}
                              className="mt-1 inline-flex max-w-full items-center gap-1 truncate rounded bg-foreground/[0.05] px-1.5 py-0.5 font-mono text-[10.5px] text-foreground/80 hover:bg-foreground/12 hover:text-foreground"
                            >
                              <Icon name="CornerDownRight" className="size-2.5 shrink-0" />
                              <span className="truncate">{targetTitle ?? "Open thread"}</span>
                            </button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </section>
      </div>

      {/* Secondary Slide-Over Drawer: Repos & Agent-Created Studio Docs */}
      {refsOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Repos and Studio Docs"
          className="fixed inset-0 z-50 flex justify-end bg-black/50 backdrop-blur-[2px]"
          onClick={() => setRefsOpen(false)}
        >
          <div
            className="flex h-full w-full max-w-md flex-col border-l border-border bg-background shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex h-11 shrink-0 items-center justify-between border-b border-border/70 px-4">
              <span className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
                Repos &amp; Studio Docs
              </span>
              <button
                type="button"
                aria-label="Close Repos and Studio Docs"
                onClick={() => setRefsOpen(false)}
                className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground"
              >
                <Icon name="X" className="size-3.5" />
              </button>
            </div>

            <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4">
              {/* Linked Repos */}
              <section className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
                    Linked Repos
                  </span>
                  <button
                    type="button"
                    onClick={() => setRepoPickerOpen((v) => !v)}
                    className="text-[11px] text-muted-foreground hover:text-foreground"
                  >
                    {repoPickerOpen ? "Done" : "+ Link repo"}
                  </button>
                </div>
                {repoPickerOpen ? (
                  <div className="flex flex-wrap gap-1 rounded-md border border-border/70 bg-card/50 p-2">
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
                  <div className="flex flex-col divide-y divide-border/40">
                    {project.repos.map((repo) => (
                      <div key={repo.bbProjectId} className="group flex items-center justify-between py-1.5 text-xs">
                        <span className="flex min-w-0 items-center gap-1.5 font-mono text-foreground/90">
                          <Icon name="FolderGit2" className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="truncate">{repo.repoName}</span>
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleDetachRepo(repo.bbProjectId)}
                          className="text-[11px] text-muted-foreground opacity-0 hover:text-foreground group-hover:opacity-100"
                        >
                          Unlink
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Agent-created Studio Docs */}
              <section className="flex flex-col gap-2">
                <span className="text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
                  Studio Docs
                </span>
                <input
                  type="text"
                  aria-label="Filter Studio Docs"
                  value={docSearch}
                  onChange={(e) => setDocSearch(e.target.value)}
                  placeholder="Filter docs…"
                  className="h-7 rounded border border-border/70 bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
                />
                <div className="flex items-center gap-1">
                  {(["all", "doc", "design", "artifact"] as const).map((k) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setDocFilter(k)}
                      className={`rounded px-2 py-0.5 text-[11px] capitalize ${
                        docFilter === k ? "bg-state-active font-medium text-foreground" : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {k}
                    </button>
                  ))}
                </div>
                <div className="flex flex-col divide-y divide-border/40">
                  {filteredDocs.length === 0 ? (
                    <p className="py-2 text-xs text-muted-foreground">No matching docs.</p>
                  ) : (
                    filteredDocs.slice(0, 60).map((item) => (
                      <button
                        key={item.itemKey}
                        type="button"
                        onClick={() => {
                          setRefsOpen(false);
                          openAppPath(itemHref(item.pluginId, item.itemId, item.kind));
                        }}
                        className="flex items-center justify-between gap-2 py-2 text-left text-xs hover:text-foreground"
                      >
                        <span className="min-w-0 flex-1 truncate text-foreground/90">{item.title}</span>
                        <span className="shrink-0 font-mono text-[10px] text-muted-foreground uppercase">{item.kind}</span>
                      </button>
                    ))
                  )}
                </div>
              </section>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
