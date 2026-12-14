import { experimental_NewThreadComposer as NewThreadComposer, type NewThreadRequest } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Archive,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Maximize2,
  Minimize2,
  Plus,
  Users,
  X,
} from "lucide-react";
import { marked } from "marked";
import { toast } from "sonner";
import { openAppPath, Tooltip } from "../../kit/app/index";
import { errorMessage } from "../../kit/format";
import { useCall, useLive } from "../../ui/live";
import type { CouncilDetail, CouncilMemberSpec, CouncilMemberState, CouncilPreset, CouncilProviderOption } from "../contract";
import { ActiveCouncilMembersBar, NewCouncilMembersBar } from "./CouncilMembersBar";

marked.setOptions({ breaks: true, gfm: true });

function renderMarkdownHtml(text: string): string {
  const raw = marked.parse(text, { async: false });
  return String(raw)
    .replace(/<script[\s\S]*?<\/script>/giu, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu, "");
}

function stripCouncilWrapper(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("[Council: ")) {
    const splitIndex = trimmed.indexOf("\n\n");
    if (splitIndex > 0) return trimmed.slice(splitIndex + 2).trim();
  }
  if (trimmed.startsWith("[Council cross-check for ")) {
    return "Cross-check round";
  }
  return trimmed;
}

function extractRequestText(request: Pick<NewThreadRequest, "input">): string {
  return (request.input as readonly { type?: string; text?: string }[])
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text!.trim())
    .filter(Boolean)
    .join("\n\n");
}

interface RawTimelineRow {
  id: string;
  kind?: string;
  role?: string;
  text?: string | null;
  title?: string | null;
  summary?: string | null;
  status?: string | null;
  workKind?: string | null;
  toolName?: string | null;
  command?: string | null;
  turnId?: string | null;
  summaryCount?: number | null;
  children?: RawTimelineRow[] | null;
  createdAt?: number | null;
}

function summarizeWorkRow(row: RawTimelineRow): string {
  if (row.title?.trim()) return row.title.trim();
  if (row.toolName?.trim()) return row.toolName.trim();
  if (row.command?.trim()) return row.command.trim().slice(0, 80);
  if (row.summary?.trim()) return row.summary.trim();
  if (row.workKind?.trim()) return row.workKind.trim();
  return "Step";
}

function TurnStepsBlock({ threadId, row }: { threadId: string; row: RawTimelineRow }) {
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState<RawTimelineRow[] | null>(row.children ?? null);
  const [loading, setLoading] = useState(false);

  const toggle = async () => {
    const next = !open;
    setOpen(next);
    if (next && (!details || details.length === 0) && (row.turnId || row.id)) {
      setLoading(true);
      try {
        const key = encodeURIComponent(row.turnId ?? row.id);
        const res = await fetch(`/api/v1/threads/${encodeURIComponent(threadId)}/timeline/turn-summary-details?turnId=${key}`);
        if (res.ok) {
          const body = (await res.json()) as { rows?: RawTimelineRow[]; items?: RawTimelineRow[] };
          setDetails(body.rows ?? body.items ?? []);
        }
      } catch {
        // ignore
      } finally {
        setLoading(false);
      }
    }
  };

  const label =
    row.summary?.trim() ||
    row.title?.trim() ||
    (row.summaryCount ? `${row.summaryCount} step${row.summaryCount === 1 ? "" : "s"}` : "Thinking & tools");

  return (
    <div className="my-1.5">
      <button
        type="button"
        onClick={() => void toggle()}
        className="inline-flex max-w-full items-center gap-1.5 rounded-md px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
      >
        {open ? <ChevronDown className="size-3 shrink-0" /> : <ChevronRight className="size-3 shrink-0" />}
        <span className="truncate">{label}</span>
      </button>
      {open ? (
        <div className="mt-1 ml-2 space-y-1 border-l border-border/70 pl-2.5 text-[11px] text-muted-foreground">
          {loading ? (
            <div className="py-1 opacity-70">Loading steps…</div>
          ) : details && details.length > 0 ? (
            details.map((child) => (
              <div key={child.id} className="space-y-0.5 py-0.5">
                <div className="font-medium text-foreground/80">{summarizeWorkRow(child)}</div>
                {child.text?.trim() ? (
                  <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded bg-foreground/[0.04] p-1.5 font-mono text-[10px] leading-relaxed text-muted-foreground">
                    {child.text.trim().slice(0, 1200)}
                  </pre>
                ) : null}
              </div>
            ))
          ) : row.text?.trim() ? (
            <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded bg-foreground/[0.04] p-1.5 font-mono text-[10px] leading-relaxed text-muted-foreground">
              {row.text.trim().slice(0, 1200)}
            </pre>
          ) : (
            <div className="py-0.5 opacity-60">No additional details.</div>
          )}
        </div>
      ) : null}
    </div>
  );
}

function MemberColumn({
  member,
  focused,
  canRemove,
  onToggleFocus,
  onRemove,
}: {
  member: CouncilMemberState;
  focused: boolean;
  canRemove: boolean;
  onToggleFocus: () => void;
  onRemove: () => void;
}) {
  const [rows, setRows] = useState<RawTimelineRow[]>([]);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const prevRowCount = useRef(0);

  const loadTimeline = useCallback(async () => {
    if (!member.threadId) return;
    try {
      const res = await fetch(`/api/v1/threads/${encodeURIComponent(member.threadId)}/timeline?segmentLimit=16`);
      if (!res.ok) return;
      const body = (await res.json()) as { rows?: RawTimelineRow[] };
      if (Array.isArray(body.rows)) {
        setRows(body.rows);
      }
    } catch {
      // ignore transient network errors
    }
  }, [member.threadId]);

  useEffect(() => {
    void loadTimeline();
    const intervalMs = member.status === "running" ? 2500 : 12000;
    const timer = setInterval(() => void loadTimeline(), intervalMs);
    return () => clearInterval(timer);
  }, [loadTimeline, member.status, member.updatedAt]);

  useEffect(() => {
    if (rows.length > prevRowCount.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
    prevRowCount.current = rows.length;
  }, [rows.length]);

  const modelBadge = member.model ? member.model : member.providerId;

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background/40">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border/60 px-3">
        {member.status === "running" ? (
          <span
            role="img"
            aria-label="Working"
            className="size-2.5 shrink-0 animate-spin rounded-full border-[1.5px] border-success border-r-transparent"
          />
        ) : member.status === "needs_input" ? (
          <span aria-label="Needs input" className="size-2 shrink-0 rounded-full bg-amber-400" />
        ) : member.status === "error" ? (
          <span aria-label="Error" className="size-2 shrink-0 rounded-full bg-destructive" />
        ) : (
          <span className="size-1.5 shrink-0 rounded-full bg-muted-foreground/40" />
        )}
        <span className="truncate text-[13px] font-medium text-foreground">{member.name}</span>
        <span className="truncate rounded bg-foreground/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
          {modelBadge}
        </span>
        <div className="ml-auto flex items-center gap-0.5">
          <Tooltip label={focused ? "Show all columns" : "Focus column"} side="bottom">
            <button
              type="button"
              onClick={onToggleFocus}
              className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground"
            >
              {focused ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
            </button>
          </Tooltip>
          {member.threadId ? (
            <Tooltip label="Open full thread" side="bottom">
              <button
                type="button"
                onClick={() => openAppPath(`/threads/${encodeURIComponent(member.threadId!)}`)}
                className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground"
              >
                <ExternalLink className="size-3.5" />
              </button>
            </Tooltip>
          ) : null}
          {canRemove ? (
            <Tooltip label={`Remove ${member.name}`} side="bottom">
              <button
                type="button"
                onClick={onRemove}
                className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-destructive"
              >
                <X className="size-3.5" />
              </button>
            </Tooltip>
          ) : null}
        </div>
      </div>

      <div ref={scrollRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3 text-[13px] leading-relaxed">
        {rows.length === 0 && member.latestText ? (
          <div
            className="prose prose-sm dark:prose-invert max-w-none break-words text-foreground [&_code]:rounded [&_code]:bg-foreground/[0.07] [&_code]:px-1 [&_code]:py-0.5 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-foreground/[0.06] [&_pre]:p-2.5"
            dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(member.latestText) }}
          />
        ) : rows.length === 0 ? (
          <div className="py-6 text-center text-xs text-muted-foreground">
            {member.status === "running" ? `${member.name} is thinking…` : "Waiting for response…"}
          </div>
        ) : (
          rows.map((row) => {
            if (row.kind === "turn" || row.kind === "work") {
              return <TurnStepsBlock key={row.id} threadId={member.threadId!} row={row} />;
            }
            if (row.role === "user") {
              const clean = stripCouncilWrapper(row.text ?? "");
              if (!clean) return null;
              if (clean === "Cross-check round") {
                return (
                  <div key={row.id} className="flex items-center gap-2 py-1 text-[11px] text-muted-foreground">
                    <div className="h-px flex-1 bg-border/60" />
                    <span>Cross-check</span>
                    <div className="h-px flex-1 bg-border/60" />
                  </div>
                );
              }
              return (
                <div key={row.id} className="flex justify-end">
                  <div className="max-w-[88%] whitespace-pre-wrap break-words rounded-2xl bg-foreground/[0.07] px-3 py-1.5 text-[13px] text-foreground">
                    {clean}
                  </div>
                </div>
              );
            }
            if (row.role === "assistant" && row.text?.trim()) {
              return (
                <div
                  key={row.id}
                  className="prose prose-sm dark:prose-invert max-w-none break-words text-foreground [&_a]:text-primary [&_a]:underline [&_code]:rounded [&_code]:bg-foreground/[0.07] [&_code]:px-1 [&_code]:py-0.5 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-foreground/[0.06] [&_pre]:p-2.5"
                  dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(row.text) }}
                />
              );
            }
            return null;
          })
        )}

        {member.status === "running" ? (
          <div className="flex items-center gap-2 pt-1 text-xs text-muted-foreground">
            <span className="size-2 animate-pulse rounded-full bg-success" />
            <span>Working…</span>
          </div>
        ) : null}

        {member.pendingInteractions && member.pendingInteractions > 0 && member.threadId ? (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
            <span>{member.name} needs your input ({member.pendingInteractions})</span>
            <button
              type="button"
              onClick={() => openAppPath(`/threads/${encodeURIComponent(member.threadId!)}`)}
              className="rounded bg-amber-500/20 px-2 py-0.5 font-medium hover:bg-amber-500/30"
            >
              Open thread →
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function StandaloneNewCouncilView({
  presets,
  providers,
  onRefreshPresets,
}: {
  presets: CouncilPreset[];
  providers: CouncilProviderOption[];
  onRefreshPresets: () => void;
}) {
  const call = useCall();
  const defaultPreset = presets.find((p) => p.isDefault) ?? presets[0] ?? null;
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(defaultPreset?.id ?? null);
  const [members, setMembers] = useState<CouncilMemberSpec[]>(() => defaultPreset?.members ?? []);

  useEffect(() => {
    if (members.length === 0 && defaultPreset) {
      setSelectedPresetId(defaultPreset.id);
      setMembers(defaultPreset.members);
    }
  }, [defaultPreset, members.length]);

  const handleSubmit = async (request: NewThreadRequest) => {
    const prompt = extractRequestText(request) || "See attached.";
    const res = await call("councils.convene", {
      prompt,
      input: request.input as unknown[],
      presetId: selectedPresetId ?? undefined,
      members: members.length > 0 ? members : undefined,
      projectId: request.projectId ?? null,
    });
    openAppPath(`/plugins/studio/studio/councils/${encodeURIComponent(res.council.id)}`);
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col items-center justify-center px-4 py-8">
      <div className="flex w-full max-w-3xl flex-col gap-1">
        <NewThreadComposer
          className="studio-conversation-composer"
          layout="document"
          draftKey="studio-council-new"
          placeholder="Ask the council anything…"
          onSubmit={handleSubmit}
        />
        <NewCouncilMembersBar
          presets={presets}
          providers={providers}
          selectedPresetId={selectedPresetId}
          members={members}
          onSelectPreset={(preset) => {
            setSelectedPresetId(preset.id);
            setMembers(preset.members);
          }}
          onChangeMembers={setMembers}
          onRefreshPresets={onRefreshPresets}
        />
      </div>
    </div>
  );
}

function ActiveCouncilView({
  council,
  providers,
  onRefresh,
}: {
  council: CouncilDetail;
  providers: CouncilProviderOption[];
  onRefresh: () => void;
}) {
  const call = useCall();
  const [focusedMemberId, setFocusedMemberId] = useState<string | null>(null);
  const [mobileMemberId, setMobileMemberId] = useState<string | null>(council.members[0]?.id ?? null);
  const [selectedTargetIds, setSelectedTargetIds] = useState<string[]>([]);
  const [crossChecking, setCrossChecking] = useState(false);
  const [composerSeq, setComposerSeq] = useState(0);

  useEffect(() => {
    if (!council.members.some((m) => m.id === mobileMemberId)) {
      setMobileMemberId(council.members[0]?.id ?? null);
    }
    if (focusedMemberId && !council.members.some((m) => m.id === focusedMemberId)) {
      setFocusedMemberId(null);
    }
  }, [council.members, focusedMemberId, mobileMemberId]);

  const handleSubmit = async (request: NewThreadRequest) => {
    const text = extractRequestText(request) || "See attached.";
    try {
      await call("councils.message", {
        councilId: council.id,
        text,
        input: request.input as unknown[],
        targets: selectedTargetIds.length > 0 ? selectedTargetIds : undefined,
      });
      setComposerSeq((n) => n + 1);
      onRefresh();
    } catch (cause) {
      toast.error(errorMessage(cause) || "Couldn't send message.");
      throw cause;
    }
  };

  const handleCrossCheck = async () => {
    if (crossChecking) return;
    setCrossChecking(true);
    try {
      await call("councils.crossCheck", { councilId: council.id });
      onRefresh();
      toast.success("Cross-check started");
    } catch (cause) {
      toast.error(errorMessage(cause) || "Couldn't start cross-check.");
    } finally {
      setCrossChecking(false);
    }
  };

  const handleRemoveMember = async (member: CouncilMemberState) => {
    try {
      await call("councils.memberRemove", { councilId: council.id, memberId: member.id });
      setSelectedTargetIds((cur) => cur.filter((id) => id !== member.id));
      onRefresh();
    } catch (cause) {
      toast.error(errorMessage(cause) || "Couldn't remove member.");
    }
  };

  const handleArchive = async () => {
    try {
      await call("councils.archive", { councilId: council.id, archived: true });
      openAppPath("/plugins/studio/studio/councils/new");
    } catch (cause) {
      toast.error(errorMessage(cause) || "Couldn't archive council.");
    }
  };

  const runningCount = council.members.filter((m) => m.status === "running").length;
  const visibleDesktopMembers = focusedMemberId
    ? council.members.filter((m) => m.id === focusedMemberId)
    : council.members;
  const activeMobileMember = council.members.find((m) => m.id === mobileMemberId) ?? council.members[0] ?? null;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      {/* Quiet thread-like top bar */}
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border/60 px-4">
        <Users className="size-4 shrink-0 text-muted-foreground" />
        <h1 className="min-w-0 truncate text-sm font-semibold text-foreground">{council.title}</h1>
        {runningCount > 0 ? (
          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-success/15 px-2 py-0.5 text-[11px] font-medium text-success">
            <span className="size-2 animate-spin rounded-full border-[1.5px] border-success border-r-transparent" />
            {runningCount}/{council.members.length} working
          </span>
        ) : null}

        <div className="ml-auto flex items-center gap-1">
          <Tooltip label="Archive council" side="bottom">
            <button
              type="button"
              onClick={() => void handleArchive()}
              className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground"
            >
              <Archive className="size-3.5" />
            </button>
          </Tooltip>
          <Tooltip label="New council" side="bottom">
            <button
              type="button"
              onClick={() => openAppPath("/plugins/studio/studio/councils/new")}
              className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground"
            >
              <Plus className="size-3.5" />
            </button>
          </Tooltip>
        </div>
      </header>

      {/* Mobile / narrow segmented switcher */}
      <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border/60 px-3 py-1.5 lg:hidden">
        {council.members.map((member) => {
          const active = member.id === activeMobileMember?.id;
          return (
            <button
              key={member.id}
              type="button"
              onClick={() => setMobileMemberId(member.id)}
              className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                active
                  ? "bg-state-active text-foreground"
                  : "text-muted-foreground hover:bg-state-hover hover:text-foreground"
              }`}
            >
              {member.status === "running" ? (
                <span className="size-2 animate-spin rounded-full border-[1.5px] border-success border-r-transparent" />
              ) : null}
              <span>{member.name}</span>
            </button>
          );
        })}
      </div>

      {/* Desktop side-by-side columns */}
      <div className="hidden min-h-0 flex-1 divide-x divide-border/60 overflow-x-auto lg:flex">
        {visibleDesktopMembers.map((member) => (
          <div key={member.id} className="flex min-h-0 min-w-[300px] flex-1">
            <MemberColumn
              member={member}
              focused={focusedMemberId === member.id}
              canRemove={council.members.length > 1}
              onToggleFocus={() => setFocusedMemberId((cur) => (cur === member.id ? null : member.id))}
              onRemove={() => void handleRemoveMember(member)}
            />
          </div>
        ))}
      </div>

      {/* Mobile single column */}
      <div className="flex min-h-0 flex-1 lg:hidden">
        {activeMobileMember ? (
          <MemberColumn
            member={activeMobileMember}
            focused={false}
            canRemove={council.members.length > 1}
            onToggleFocus={() => {}}
            onRemove={() => void handleRemoveMember(activeMobileMember)}
          />
        ) : null}
      </div>

      {/* Native BB composer + Council members bar directly underneath */}
      <div className="shrink-0 border-t border-border/60 bg-background/80 px-4 py-3">
        <div className="mx-auto flex max-w-3xl flex-col gap-1">
          <NewThreadComposer
            key={`${council.id}:${composerSeq}`}
            className="studio-conversation-composer"
            layout="document"
            draftKey={`studio-council:${council.id}:${composerSeq}`}
            placeholder="Message the council or @ping a member…"
            onSubmit={handleSubmit}
          />
          <ActiveCouncilMembersBar
            councilId={council.id}
            members={council.members}
            providers={providers}
            selectedTargetIds={selectedTargetIds}
            crossChecking={crossChecking}
            onChangeTargets={setSelectedTargetIds}
            onCrossCheck={() => void handleCrossCheck()}
            onRefresh={onRefresh}
          />
        </div>
      </div>
    </div>
  );
}

export default function CouncilView({ councilId }: { councilId: string }) {
  const isNew = !councilId || councilId === "new";
  const presetsLive = useLive("councils.presets", {}, { pollMs: 60_000 });
  const councilLive = useLive(
    "councils.get",
    { councilId },
    { enabled: !isNew, pollMs: 4_000 },
  );

  const presets = presetsLive.data?.presets ?? [];
  const providers = presetsLive.data?.providers ?? [];

  if (isNew) {
    return (
      <StandaloneNewCouncilView
        presets={presets}
        providers={providers}
        onRefreshPresets={() => presetsLive.refresh()}
      />
    );
  }

  if (councilLive.loading && !councilLive.data) {
    return (
      <div className="flex h-full flex-1 items-center justify-center text-xs text-muted-foreground">
        Loading council…
      </div>
    );
  }

  const council = councilLive.data?.council;
  if (!council) {
    return (
      <div className="flex h-full flex-1 flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
        <span>Council not found.</span>
        <button
          type="button"
          onClick={() => openAppPath("/plugins/studio/studio/councils/new")}
          className="rounded-md border border-border px-3 py-1.5 text-xs text-foreground hover:bg-state-hover"
        >
          Start a new council
        </button>
      </div>
    );
  }

  return (
    <ActiveCouncilView
      council={council}
      providers={providers}
      onRefresh={() => councilLive.refresh()}
    />
  );
}
