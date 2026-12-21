import { experimental_NewThreadComposer as NewThreadComposer, type NewThreadRequest } from "@get-bb/plugin-sdk/app";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  Archive,
  ChevronDown,
  ChevronRight,
  CornerDownLeft,
  ExternalLink,
  Loader2,
  Maximize2,
  Mic,
  Minimize2,
  Plus,
  RefreshCw,
  Sparkles,
  Square,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { openAppPath, Tooltip } from "../../kit/app/index";
import { visiblePoll } from "../../kit/app/visible-poll";
import { errorMessage } from "../../kit/format";
import { Popover, PopoverContent, PopoverTrigger } from "../../kit/ui/popover";
import { useCall, useLive } from "../../ui/live";
import type {
  CouncilDetail,
  CouncilMemberSpec,
  CouncilMemberState,
  CouncilPreset,
  CouncilProviderOption,
  CouncilSynthesis,
} from "../contract";
import { NewCouncilMembersBar } from "./CouncilMembersBar";
import { cleanAssistantMarkdown, renderMarkdownHtml } from "./markdown";

export { renderMarkdownHtml };

const STALE_SYNTHESIS_MS = 2 * 60 * 1000;

const MEMBER_DOT_COLORS = [
  "bg-emerald-400",
  "bg-amber-400",
  "bg-indigo-400",
  "bg-rose-400",
  "bg-cyan-400",
  "bg-violet-400",
  "bg-orange-400",
  "bg-teal-400",
] as const;

function memberDotClass(index: number): string {
  return MEMBER_DOT_COLORS[index % MEMBER_DOT_COLORS.length]!;
}

function stripCouncilWrapper(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("[Council: ") || trimmed.startsWith("[Group: ")) {
    const splitIndex = trimmed.indexOf("\n\n");
    if (splitIndex > 0) return trimmed.slice(splitIndex + 2).trim();
  }
  if (trimmed.startsWith("[Council cross-check for ") || trimmed.startsWith("[Group cross-check for ")) {
    return "__CROSS_CHECK__";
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

function TurnStepsPill({ threadId, rows }: { threadId: string; rows: RawTimelineRow[] }) {
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState<RawTimelineRow[] | null>(null);
  const [loading, setLoading] = useState(false);

  const totalSteps = rows.reduce((sum, r) => sum + (r.summaryCount ?? r.children?.length ?? 1), 0);

  const toggle = async () => {
    const next = !open;
    setOpen(next);
    if (next && details === null) {
      const inline = rows.flatMap((r) => (r.children && r.children.length > 0 ? r.children : []));
      if (inline.length > 0) {
        setDetails(inline);
        return;
      }
      setLoading(true);
      try {
        const fetched: RawTimelineRow[] = [];
        for (const r of rows) {
          const key = r.turnId ?? r.id;
          if (!key) continue;
          const res = await fetch(
            `/api/v1/threads/${encodeURIComponent(threadId)}/timeline/turn-summary-details?turnId=${encodeURIComponent(key)}`,
          );
          if (res.ok) {
            const body = (await res.json()) as { rows?: RawTimelineRow[]; items?: RawTimelineRow[] };
            fetched.push(...(body.rows ?? body.items ?? []));
          }
        }
        setDetails(fetched);
      } catch {
        setDetails([]);
      } finally {
        setLoading(false);
      }
    }
  };

  return (
    <div className="inline-block">
      <button
        type="button"
        onClick={() => void toggle()}
        className="inline-flex items-center gap-1 rounded-md bg-foreground/[0.05] px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-foreground/[0.1] hover:text-foreground"
      >
        {open ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
        <span>
          {totalSteps} step{totalSteps === 1 ? "" : "s"}
        </span>
      </button>
      {open ? (
        <div className="mt-2 space-y-1 border-l border-border/70 pl-2.5 text-[11px] text-muted-foreground">
          {loading ? (
            <div className="py-0.5 opacity-70">Loading steps…</div>
          ) : details && details.length > 0 ? (
            details.map((child) => (
              <div key={child.id} className="space-y-0.5 py-0.5">
                <div className="font-medium text-foreground/80">{summarizeWorkRow(child)}</div>
                {child.text?.trim() ? (
                  <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded bg-foreground/[0.04] p-1.5 font-mono text-[10px] leading-relaxed">
                    {child.text.trim().slice(0, 1000)}
                  </pre>
                ) : null}
              </div>
            ))
          ) : (
            rows.map((r) => (
              <div key={r.id} className="py-0.5">
                {summarizeWorkRow(r)}
              </div>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}

interface StreamTurn {
  key: string;
  kind: "user" | "divider" | "member";
  createdAt: number;
  text?: string;
  member?: CouncilMemberState;
  memberIndex?: number;
  stepRows?: RawTimelineRow[];
}

function buildUnifiedStream(
  members: readonly CouncilMemberState[],
  timelinesByMember: Readonly<Record<string, RawTimelineRow[]>>,
): StreamTurn[] {
  const items: StreamTurn[] = [];
  const seenUserPrompts: Array<{ normalized: string; createdAt: number }> = [];
  const seenDividers: number[] = [];

  members.forEach((member, memberIndex) => {
    const rows = timelinesByMember[member.id] ?? [];
    let pendingSteps: RawTimelineRow[] = [];

    if (rows.length === 0 && member.latestText?.trim()) {
      items.push({
        key: `fallback:${member.id}`,
        kind: "member",
        createdAt: member.updatedAt || Date.now(),
        text: member.latestText,
        member,
        memberIndex,
        stepRows: [],
      });
      return;
    }

    rows.forEach((row, idx) => {
      const ts = row.createdAt ?? member.updatedAt ?? idx;
      if (row.kind === "turn" || row.kind === "work") {
        pendingSteps.push(row);
        return;
      }
      if (row.role === "user") {
        pendingSteps = [];
        const clean = stripCouncilWrapper(row.text ?? "");
        if (!clean) return;
        if (clean === "__CROSS_CHECK__") {
          const dupDivider = seenDividers.some((t) => Math.abs(t - ts) < 60_000);
          if (!dupDivider) {
            seenDividers.push(ts);
            items.push({ key: `div:${member.id}:${row.id}`, kind: "divider", createdAt: ts, text: "Discussion round" });
          }
          return;
        }
        const normalized = clean.replace(/\s+/gu, " ").trim().toLowerCase();
        const dup = seenUserPrompts.some((p) => p.normalized === normalized && Math.abs(p.createdAt - ts) < 60_000);
        if (!dup) {
          seenUserPrompts.push({ normalized, createdAt: ts });
          items.push({ key: `user:${member.id}:${row.id}`, kind: "user", createdAt: ts, text: clean });
        }
        return;
      }
      if (row.role === "assistant" && row.text?.trim()) {
        items.push({
          key: `asst:${member.id}:${row.id}`,
          kind: "member",
          createdAt: ts,
          text: row.text,
          member,
          memberIndex,
          stepRows: pendingSteps,
        });
        pendingSteps = [];
      }
    });
  });

  // Sort chronologically while keeping user prompt strictly before member replies from the same round.
  return items.sort((a, b) => {
    if (Math.abs(a.createdAt - b.createdAt) < 1500) {
      const rank = (k: StreamTurn["kind"]) => (k === "user" ? 0 : k === "divider" ? 1 : 2);
      const diff = rank(a.kind) - rank(b.kind);
      if (diff !== 0) return diff;
    }
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return (a.memberIndex ?? 0) - (b.memberIndex ?? 0);
  });
}

const EMPTY_TIMELINE_ROWS: RawTimelineRow[] = [];

function timelineRowsEqual(prev: readonly RawTimelineRow[] | undefined, next: readonly RawTimelineRow[]): boolean {
  if (!prev || prev.length !== next.length) return false;
  if (prev.length === 0) return true;
  const a = prev[prev.length - 1]!;
  const b = next[next.length - 1]!;
  return a.id === b.id && a.text === b.text && a.status === b.status;
}

const SynthesisCard = memo(function SynthesisCard({
  synthesis,
  canSynthesize,
  synthesizing,
  onSynthesize,
}: {
  synthesis: CouncilSynthesis | null;
  canSynthesize: boolean;
  synthesizing: boolean;
  onSynthesize: () => void;
}) {
  if (!synthesis && !canSynthesize) return null;

  const isStaleRunning =
    !synthesizing &&
    synthesis?.status === "running" &&
    Date.now() - synthesis.updatedAt > STALE_SYNTHESIS_MS;
  const isRunning = synthesizing || synthesis?.status === "running";
  const buttonDisabled = isRunning && !isStaleRunning;

  return (
    <div className="my-4 rounded-xl border border-border/80 bg-card/70 p-4 shadow-sm backdrop-blur-md">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
          <Sparkles className={`size-3.5 text-primary ${isRunning ? "animate-pulse" : ""}`} />
          <span>Group Synthesis</span>
        </div>
        <button
          type="button"
          disabled={buttonDisabled}
          onClick={onSynthesize}
          className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:opacity-40"
        >
          <RefreshCw className={`size-3 ${isRunning && !isStaleRunning ? "animate-spin" : ""}`} />
          <span>
            {synthesis?.status === "error" || isStaleRunning
              ? "Retry"
              : synthesis
                ? "Refresh"
                : "Synthesize"}
          </span>
        </button>
      </div>
      {isRunning ? (
        <div className="flex items-center gap-2 py-1 text-xs text-muted-foreground">
          <span className="size-2.5 animate-spin rounded-full border-[1.5px] border-primary border-r-transparent" />
          <span>Synthesizing consensus, tensions, and recommendation…</span>
        </div>
      ) : synthesis?.content ? (
        <div
          className="prose prose-sm dark:prose-invert max-w-none break-words text-[13px] leading-relaxed text-foreground/95 [&_li]:my-1 [&_ul]:my-1 [&_ul]:pl-4"
          dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(synthesis.content) }}
        />
      ) : (
        <div className="text-xs text-muted-foreground">
          Click <span className="font-medium text-foreground">Synthesize</span> to generate a concise summary of consensus, tensions, and recommendation.
        </div>
      )}
    </div>
  );
});

const StreamMemberMessage = memo(function StreamMemberMessage({
  turn,
  onPingMember,
}: {
  turn: StreamTurn;
  onPingMember: (name: string) => void;
}) {
  const member = turn.member!;
  const dotClass = memberDotClass(turn.memberIndex ?? 0);
  const cleanText = cleanAssistantMarkdown(turn.text ?? "");
  const isLong = cleanText.length > 750;
  const [expanded, setExpanded] = useState(!isLong);

  return (
    <div className="group py-2.5">
      <div className="mb-1 flex items-center gap-2">
        <span className={`size-2 shrink-0 rounded-full ${dotClass}`} />
        <button
          type="button"
          onClick={() => onPingMember(member.name)}
          title={`Ping @${member.name}`}
          className="text-[13px] font-semibold text-foreground hover:underline"
        >
          {member.name}
        </button>
        <span className="rounded bg-foreground/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
          {member.model || member.providerId}
        </span>
        {turn.stepRows && turn.stepRows.length > 0 && member.threadId ? (
          <TurnStepsPill threadId={member.threadId} rows={turn.stepRows} />
        ) : null}
        {member.threadId ? (
          <Tooltip label="Open full thread" side="top">
            <button
              type="button"
              onClick={() => openAppPath(`/threads/${encodeURIComponent(member.threadId!)}`)}
              className="ml-auto flex size-6 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-state-hover hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
            >
              <ExternalLink className="size-3.5" />
            </button>
          </Tooltip>
        ) : null}
      </div>
      <div className="pl-4">
        <div
          className={`prose prose-sm dark:prose-invert max-w-none break-words text-[13px] leading-relaxed text-foreground/95 [&_a]:text-primary [&_a]:underline [&_code]:rounded [&_code]:bg-foreground/[0.07] [&_code]:px-1 [&_code]:py-0.5 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-foreground/[0.06] [&_pre]:p-2.5 ${
            !expanded ? "line-clamp-6" : ""
          }`}
          dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(cleanText) }}
        />
        {isLong ? (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="mt-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
          >
            {expanded ? "Show less" : "Show full reply"}
          </button>
        ) : null}
      </div>
    </div>
  );
});

const MemberColumn = memo(function MemberColumn({
  member,
  memberIndex,
  rows,
  focused,
  canRemove,
  onToggleFocus,
  onRemove,
}: {
  member: CouncilMemberState;
  memberIndex: number;
  rows: RawTimelineRow[];
  focused: boolean;
  canRemove: boolean;
  onToggleFocus: (memberId: string) => void;
  onRemove: (member: CouncilMemberState) => void;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const prevRowCount = useRef(0);

  useEffect(() => {
    if (rows.length > prevRowCount.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
    prevRowCount.current = rows.length;
  }, [rows.length]);

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background/30">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border/60 px-3">
        {member.status === "running" ? (
          <span className="size-2.5 shrink-0 animate-spin rounded-full border-[1.5px] border-success border-r-transparent" />
        ) : (
          <span className={`size-2 shrink-0 rounded-full ${memberDotClass(memberIndex)}`} />
        )}
        <span className="truncate text-[13px] font-medium text-foreground">{member.name}</span>
        <span className="truncate rounded bg-foreground/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
          {member.model || member.providerId}
        </span>
        <div className="ml-auto flex items-center gap-0.5">
          <Tooltip label={focused ? "Show all columns" : "Focus column"} side="bottom">
            <button
              type="button"
              onClick={() => onToggleFocus(member.id)}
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
                onClick={() => onRemove(member)}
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
              return member.threadId ? <TurnStepsPill key={row.id} threadId={member.threadId} rows={[row]} /> : null;
            }
            if (row.role === "user") {
              const clean = stripCouncilWrapper(row.text ?? "");
              if (!clean) return null;
              if (clean === "__CROSS_CHECK__") {
                return (
                  <div key={row.id} className="flex items-center gap-2 py-1 text-[11px] text-muted-foreground">
                    <div className="h-px flex-1 bg-border/60" />
                    <span>Discussion</span>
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
      </div>
    </div>
  );
});

function HeaderMembersPopover({
  councilId,
  members,
  providers,
  onRefresh,
}: {
  councilId: string;
  members: CouncilMemberState[];
  providers: CouncilProviderOption[];
  onRefresh: () => void;
}) {
  const call = useCall();
  const [newName, setNewName] = useState("");
  const [newProvider, setNewProvider] = useState(providers[0]?.id ?? "");
  const [newModel, setNewModel] = useState(providers[0]?.models[0] ?? "");
  const [newInstructions, setNewInstructions] = useState("");
  const [adding, setAdding] = useState(false);

  const hadProvidersRef = useRef(providers.length > 0);
  useEffect(() => {
    if (providers.length === 0) {
      hadProvidersRef.current = false;
      return;
    }
    const current = providers.find((p) => p.id === newProvider);
    if (!hadProvidersRef.current || !current) {
      hadProvidersRef.current = true;
      const fallback = current ?? providers[0]!;
      setNewProvider(fallback.id);
      setNewModel(fallback.models[0] ?? "");
    }
  }, [providers, newProvider]);

  const resolvedProvider = providers.find((p) => p.id === newProvider) ?? providers[0];
  const activeModels = resolvedProvider?.models ?? [];

  const handleAdd = async () => {
    const name = newName.trim();
    if (!name || adding) return;
    setAdding(true);
    try {
      const matched = providers.find((p) => p.id === newProvider) ?? providers[0];
      const providerId = matched?.id ?? (newProvider || "antigravity");
      const modelValue =
        matched && matched.id !== newProvider ? (matched.models[0] ?? "") : newModel;
      await call("councils.memberAdd", {
        councilId,
        member: {
          name,
          providerId,
          model: modelValue.trim() || null,
          instructions: newInstructions.trim() || null,
        },
      });
      setNewName("");
      setNewInstructions("");
      onRefresh();
      toast.success(`Added ${name}`);
    } catch (cause) {
      toast.error(errorMessage(cause) || "Couldn't add member.");
    } finally {
      setAdding(false);
    }
  };

  const handleRemove = async (member: CouncilMemberState) => {
    try {
      await call("councils.memberRemove", { councilId, memberId: member.id });
      onRefresh();
    } catch (cause) {
      toast.error(errorMessage(cause) || "Couldn't remove member.");
    }
  };

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex h-7 max-w-[260px] items-center gap-1.5 rounded-full border border-border/70 bg-card/60 px-2.5 text-xs text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
        >
          <span className="truncate">
            {members.length} member{members.length === 1 ? "" : "s"} · {members.map((m) => m.name).join(", ")}
          </span>
          <ChevronDown className="size-3 shrink-0 opacity-70" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={6} className="w-[380px] max-w-[calc(100vw-2rem)] space-y-3 p-3">
        <div className="text-xs font-semibold text-foreground">Group members</div>
        <div className="space-y-1">
          {members.map((m, idx) => (
            <div key={m.id} className="flex items-center justify-between gap-2 rounded-md bg-foreground/[0.04] px-2.5 py-1.5 text-xs">
              <div className="flex min-w-0 items-center gap-2">
                <span className={`size-2 shrink-0 rounded-full ${memberDotClass(idx)}`} />
                <div className="min-w-0">
                  <div className="truncate font-medium text-foreground">{m.name}</div>
                  <div className="truncate text-[11px] text-muted-foreground">
                    {m.providerId}
                    {m.model ? ` · ${m.model}` : ""}
                  </div>
                </div>
              </div>
              {members.length > 1 ? (
                <button
                  type="button"
                  onClick={() => void handleRemove(m)}
                  aria-label={`Remove ${m.name}`}
                  className="flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-destructive"
                >
                  <Trash2 className="size-3.5" />
                </button>
              ) : null}
            </div>
          ))}
        </div>

        {members.length < 8 ? (
          <div className="space-y-2 border-t border-border/60 pt-2.5">
            <div className="text-[11px] font-medium text-muted-foreground">Add member</div>
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Name (e.g. Security, Qwen)"
              className="h-7 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
            />
            <div className="flex gap-1.5">
              <select
                value={resolvedProvider?.id ?? newProvider}
                onChange={(e) => {
                  const p = providers.find((item) => item.id === e.target.value);
                  setNewProvider(e.target.value);
                  setNewModel(p?.models[0] ?? "");
                }}
                className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
              >
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              {activeModels.length > 0 ? (
                <select
                  value={newModel}
                  onChange={(e) => setNewModel(e.target.value)}
                  className="h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
                >
                  <option value="">Provider default</option>
                  {newModel && !activeModels.includes(newModel) ? (
                    <option value={newModel}>{newModel}</option>
                  ) : null}
                  {activeModels.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  value={newModel}
                  onChange={(e) => setNewModel(e.target.value)}
                  placeholder="Model (default)"
                  className="h-7 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
                />
              )}
            </div>
            <input
              type="text"
              value={newInstructions}
              onChange={(e) => setNewInstructions(e.target.value)}
              placeholder="Optional perspective…"
              className="h-7 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
            />
            <button
              type="button"
              disabled={!newName.trim() || adding}
              onClick={() => void handleAdd()}
              className="h-7 w-full rounded-md bg-foreground text-xs font-medium text-background hover:opacity-90 disabled:opacity-40"
            >
              {adding ? "Adding…" : "Add to council"}
            </button>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

interface AttachedImage {
  id: string;
  name: string;
  dataUrl: string;
  mimeType: string;
}

interface QueuedFollowup {
  id: string;
  text: string;
  createdAt: number;
}

function RoomComposer({
  members,
  sending,
  anyRunning,
  queuedFollowups,
  externalMention,
  onClearExternalMention,
  onSend,
  onStop,
}: {
  members: CouncilMemberState[];
  sending: boolean;
  anyRunning: boolean;
  queuedFollowups: QueuedFollowup[];
  externalMention: string | null;
  onClearExternalMention: () => void;
  onSend: (text: string, images: AttachedImage[], mode: "auto" | "queue-if-active") => Promise<void>;
  onStop: () => Promise<void>;
}) {
  const call = useCall();
  const [text, setText] = useState("");
  const [images, setImages] = useState<AttachedImage[]>([]);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [dictating, setDictating] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [stopping, setStopping] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);

  // Auto-grow textarea height smoothly like BB's native composer.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 44), 200)}px`;
  }, [text]);

  useEffect(() => {
    if (!externalMention) return;
    setText((cur) => {
      const token = `@${externalMention} `;
      if (cur.toLowerCase().includes(token.trim().toLowerCase())) return cur;
      return cur ? `${cur.trimEnd()} ${token}` : token;
    });
    textareaRef.current?.focus();
    onClearExternalMention();
  }, [externalMention, onClearExternalMention]);

  useEffect(() => {
    return () => {
      if (recorderRef.current && recorderRef.current.state !== "inactive") {
        recorderRef.current.stop();
        recorderRef.current.stream.getTracks().forEach((t) => t.stop());
      }
    };
  }, []);

  const mentionMatch = useMemo(() => /(?:^|\s)@([A-Za-z0-9._-]*)$/u.exec(text), [text]);
  const mentionOptions = useMemo(() => {
    if (!mentionMatch) return [];
    const query = (mentionMatch[1] ?? "").toLowerCase();
    const all = [
      { id: "all", label: "all", detail: "All members" },
      ...members.map((m) => ({ id: m.id, label: m.name, detail: m.model || m.providerId })),
    ];
    return all.filter((opt) => opt.label.toLowerCase().includes(query));
  }, [mentionMatch, members]);

  const insertMention = (label: string) => {
    if (mentionMatch) {
      const prefix = text.slice(0, text.length - mentionMatch[1]!.length);
      setText(`${prefix}${label} `);
    } else {
      setText((cur) => {
        const token = `@${label} `;
        return cur ? `${cur.trimEnd()} ${token}` : token;
      });
    }
    setMentionIndex(0);
    textareaRef.current?.focus();
  };

  const toggleDictation = async () => {
    if (transcribing) return;
    if (dictating && recorderRef.current) {
      recorderRef.current.stop();
      setDictating(false);
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : MediaRecorder.isTypeSupported("audio/webm")
          ? "audio/webm"
          : "audio/mp4";
      const recorder = new MediaRecorder(stream, { mimeType });
      chunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = async () => {
        stream.getTracks().forEach((track) => track.stop());
        const blob = new Blob(chunksRef.current, { type: mimeType });
        chunksRef.current = [];
        if (blob.size < 256) return;
        setTranscribing(true);
        try {
          const base64 = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => {
              const res = typeof reader.result === "string" ? reader.result : "";
              const idx = res.indexOf(",");
              resolve(idx >= 0 ? res.slice(idx + 1) : res);
            };
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
          });
          const { text: spoken } = await call("councils.transcribe", {
            audioBase64: base64,
            mimeType,
          });
          if (spoken.trim()) {
            setText((cur) => (cur.trim() ? `${cur.trimEnd()} ${spoken.trim()}` : spoken.trim()));
            textareaRef.current?.focus();
          }
        } catch (cause) {
          toast.error(errorMessage(cause) || "Dictation failed.");
        } finally {
          setTranscribing(false);
        }
      };
      recorderRef.current = recorder;
      recorder.start();
      setDictating(true);
    } catch (cause) {
      toast.error(errorMessage(cause) || "Microphone access denied.");
    }
  };

  const addFiles = (files: FileList | File[]) => {
    for (const file of Array.from(files)) {
      if (!file.type.startsWith("image/")) continue;
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === "string") {
          setImages((cur) => [
            ...cur,
            {
              id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
              name: file.name || "image.png",
              dataUrl: reader.result as string,
              mimeType: file.type,
            },
          ]);
        }
      };
      reader.readAsDataURL(file);
    }
  };

  const handlePaste = (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const items = event.clipboardData?.files;
    if (items && items.length > 0) {
      const imgs = Array.from(items).filter((f) => f.type.startsWith("image/"));
      if (imgs.length > 0) {
        event.preventDefault();
        addFiles(imgs);
      }
    }
  };

  const submit = async () => {
    const clean = text.trim();
    if ((!clean && images.length === 0) || sending) return;
    const payloadText = clean || "See attached.";
    const payloadImages = images;
    setText("");
    setImages([]);
    try {
      await onSend(payloadText, payloadImages, anyRunning ? "queue-if-active" : "auto");
    } catch {
      setText(clean);
      setImages(payloadImages);
    }
  };

  const handleStopClick = async () => {
    if (stopping) return;
    setStopping(true);
    try {
      await onStop();
    } finally {
      setStopping(false);
    }
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionOptions.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setMentionIndex((i) => (i + 1) % mentionOptions.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setMentionIndex((i) => (i - 1 + mentionOptions.length) % mentionOptions.length);
        return;
      }
      if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
        event.preventDefault();
        const chosen = mentionOptions[mentionIndex] ?? mentionOptions[0];
        if (chosen) insertMention(chosen.label);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setText((cur) => cur.replace(/@[A-Za-z0-9._-]*$/u, ""));
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void submit();
    }
  };

  const hasContent = text.trim().length > 0 || images.length > 0;

  return (
    <div className="relative mx-auto w-full max-w-3xl">
      {/* Queued follow-ups strip */}
      {queuedFollowups.length > 0 ? (
        <div className="mb-2 space-y-1 rounded-xl border border-white/[0.08] bg-black/45 px-3 py-2 text-xs backdrop-blur-md">
          <div className="text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
            Queued follow-up{queuedFollowups.length > 1 ? `s (${queuedFollowups.length})` : ""}
          </div>
          {queuedFollowups.map((item) => (
            <div key={item.id} className="truncate text-foreground/85">
              {item.text}
            </div>
          ))}
        </div>
      ) : null}

      {/* Upward-opening @mention popover */}
      {mentionOptions.length > 0 ? (
        <div
          role="listbox"
          className="absolute bottom-full left-0 z-30 mb-2 w-72 overflow-hidden rounded-xl border border-white/[0.1] bg-popover/95 p-1 shadow-xl backdrop-blur-xl"
        >
          {mentionOptions.map((opt, idx) => (
            <button
              key={opt.id}
              type="button"
              role="option"
              aria-selected={idx === mentionIndex}
              onMouseDown={(e) => {
                e.preventDefault();
                insertMention(opt.label);
              }}
              className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                idx === mentionIndex ? "bg-state-active font-medium text-foreground" : "text-foreground hover:bg-state-hover"
              }`}
            >
              <span>@{opt.label}</span>
              <span className="text-[11px] text-muted-foreground">{opt.detail}</span>
            </button>
          ))}
        </div>
      ) : null}

      {/* Native BB-style glass composer card */}
      <div className="rounded-xl border border-white/[0.1] bg-black/50 px-3.5 pt-3 pb-2.5 shadow-lg backdrop-blur-xl transition-colors focus-within:border-white/[0.2]">
        <textarea
          ref={textareaRef}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setMentionIndex(0);
          }}
          onPaste={handlePaste}
          onKeyDown={onKeyDown}
          rows={1}
          placeholder={anyRunning ? "Queue a follow-up or @ping a member…" : "Follow up or @ping a member…"}
          className="max-h-[200px] min-h-[44px] w-full resize-none bg-transparent text-[14px] leading-relaxed text-foreground placeholder:text-muted-foreground/75 focus:outline-none"
        />

        {images.length > 0 ? (
          <div className="mt-2 mb-1 flex flex-wrap gap-2">
            {images.map((img) => (
              <div key={img.id} className="relative">
                <img src={img.dataUrl} alt={img.name} className="h-14 w-20 rounded-lg border border-white/[0.12] object-cover" />
                <button
                  type="button"
                  onClick={() => setImages((cur) => cur.filter((x) => x.id !== img.id))}
                  aria-label={`Remove ${img.name}`}
                  className="absolute -top-1.5 -right-1.5 flex size-4 items-center justify-center rounded-full bg-black/80 text-white ring-1 ring-white/20 hover:bg-black"
                >
                  <X className="size-2.5" />
                </button>
              </div>
            ))}
          </div>
        ) : null}

        <div className="mt-2 flex items-center gap-1.5">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files) addFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <Tooltip label="Attach image" side="top">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-white/[0.08] hover:text-foreground"
            >
              <Plus className="size-4" />
            </button>
          </Tooltip>

          {/* Clickable @Member chips */}
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            {members.map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => insertMention(m.name)}
                className="shrink-0 rounded-md bg-white/[0.05] px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-white/[0.11] hover:text-foreground"
              >
                @{m.name}
              </button>
            ))}
          </div>

          {/* Dictation mic button — always visible next to Send/Stop */}
          <Tooltip label={dictating ? "Stop dictation" : transcribing ? "Transcribing…" : "Dictate"} side="top">
            <button
              type="button"
              disabled={transcribing}
              onClick={() => void toggleDictation()}
              aria-label={dictating ? "Stop dictation" : "Dictate"}
              className={`flex size-7 shrink-0 items-center justify-center rounded-md transition-colors ${
                dictating
                  ? "bg-red-500/20 text-red-400 hover:bg-red-500/30"
                  : "text-muted-foreground hover:bg-white/[0.08] hover:text-foreground"
              }`}
            >
              {transcribing ? (
                <Loader2 className="size-4 animate-spin" />
              ) : dictating ? (
                <span className="size-2.5 animate-pulse rounded-full bg-red-400" />
              ) : (
                <Mic className="size-4" />
              )}
            </button>
          </Tooltip>

          {/* Stop button when running */}
          {anyRunning && !hasContent ? (
            <Tooltip label="Stop all members" side="top">
              <button
                type="button"
                disabled={stopping}
                onClick={() => void handleStopClick()}
                aria-label="Stop council"
                className="flex h-7 w-9 shrink-0 items-center justify-center rounded-lg bg-white/90 text-black transition-opacity hover:bg-white disabled:opacity-40"
              >
                <Square className="size-3 fill-current" />
              </button>
            </Tooltip>
          ) : (
            <div className="flex items-center gap-1">
              {anyRunning ? (
                <Tooltip label="Stop all members" side="top">
                  <button
                    type="button"
                    disabled={stopping}
                    onClick={() => void handleStopClick()}
                    aria-label="Stop council"
                    className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-white/[0.08] hover:text-foreground"
                  >
                    <Square className="size-3 fill-current" />
                  </button>
                </Tooltip>
              ) : null}
              <Tooltip label={anyRunning ? "Queue follow-up" : "Send"} side="top">
                <button
                  type="button"
                  disabled={!hasContent || sending}
                  onClick={() => void submit()}
                  aria-label={anyRunning ? "Queue follow-up" : "Send message"}
                  className={`flex h-7 w-9 shrink-0 items-center justify-center rounded-lg transition-all ${
                    hasContent && !sending
                      ? "bg-white text-black hover:bg-white/90"
                      : "bg-white/[0.14] text-white/45"
                  }`}
                >
                  <CornerDownLeft className="size-3.5" />
                </button>
              </Tooltip>
            </div>
          )}
        </div>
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
    const studioProjectId = typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("projectId")
      : null;
    const res = await call("councils.convene", {
      prompt,
      input: request.input as unknown[],
      presetId: selectedPresetId ?? undefined,
      members: members.length > 0 ? members : undefined,
      projectId: request.projectId ?? null,
      ...(studioProjectId?.startsWith("sproj_") ? { studioProjectId } : {}),
    });
    openAppPath(`/plugins/studio/studio/councils/${encodeURIComponent(res.council.id)}`);
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col items-center justify-center px-4 py-8">
      <div className="flex w-full max-w-3xl flex-col gap-3">
        <div className="flex justify-center">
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
        <NewThreadComposer
          className="studio-conversation-composer"
          layout="document"
          draftKey="studio-council-new"
          placeholder="Ask the council anything…"
          onSubmit={handleSubmit}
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
  const [layout, setLayout] = useState<"stream" | "columns">("stream");
  const [focusedMemberId, setFocusedMemberId] = useState<string | null>(null);
  const [timelinesByMember, setTimelinesByMember] = useState<Record<string, RawTimelineRow[]>>({});
  const [sending, setSending] = useState(false);
  const [discussing, setDiscussing] = useState(false);
  const [synthesizing, setSynthesizing] = useState(false);
  const [pendingPing, setPendingPing] = useState<string | null>(null);
  const [queuedFollowups, setQueuedFollowups] = useState<QueuedFollowup[]>([]);
  const streamScrollRef = useRef<HTMLDivElement | null>(null);
  const prevTurnCount = useRef(0);

  const runningMembers = useMemo(() => council.members.filter((m) => m.status === "running"), [council.members]);
  const anyRunning = runningMembers.length > 0;

  // Clear optimistic queued banners once all members finish or pick them up.
  useEffect(() => {
    if (!anyRunning && queuedFollowups.length > 0) {
      setQueuedFollowups([]);
    }
  }, [anyRunning, queuedFollowups.length]);

  const fetchTimelines = useCallback(async () => {
    const entries = await Promise.all(
      council.members.map(async (member): Promise<[string, RawTimelineRow[]]> => {
        if (!member.threadId) return [member.id, EMPTY_TIMELINE_ROWS];
        try {
          const res = await fetch(`/api/v1/threads/${encodeURIComponent(member.threadId)}/timeline?segmentLimit=16`);
          if (!res.ok) return [member.id, EMPTY_TIMELINE_ROWS];
          const body = (await res.json()) as { rows?: RawTimelineRow[] };
          return [member.id, Array.isArray(body.rows) && body.rows.length > 0 ? body.rows : EMPTY_TIMELINE_ROWS];
        } catch {
          return [member.id, EMPTY_TIMELINE_ROWS];
        }
      }),
    );
    setTimelinesByMember((previous) => {
      let changed = Object.keys(previous).length !== entries.length;
      const next: Record<string, RawTimelineRow[]> = {};
      for (const [memberId, rows] of entries) {
        const prevRows = previous[memberId];
        if (timelineRowsEqual(prevRows, rows)) {
          next[memberId] = prevRows!;
        } else {
          next[memberId] = rows;
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [council.members]);

  useEffect(() => {
    void fetchTimelines();
    return visiblePoll(() => void fetchTimelines(), anyRunning ? 2500 : 12000);
  }, [fetchTimelines, anyRunning, council.updatedAt]);

  const streamTurns = useMemo(
    () => buildUnifiedStream(council.members, timelinesByMember),
    [council.members, timelinesByMember],
  );

  useEffect(() => {
    if (layout === "stream" && streamTurns.length > prevTurnCount.current && streamScrollRef.current) {
      streamScrollRef.current.scrollTop = streamScrollRef.current.scrollHeight;
    }
    prevTurnCount.current = streamTurns.length;
  }, [layout, streamTurns.length]);

  const latestSynthesis = useMemo(() => {
    const list = council.syntheses ?? [];
    return list.length > 0 ? list[list.length - 1]! : null;
  }, [council.syntheses]);

  const handleSend = async (text: string, images: AttachedImage[], mode: "auto" | "queue-if-active") => {
    setSending(true);
    if (mode === "queue-if-active") {
      setQueuedFollowups((cur) => [...cur, { id: `${Date.now()}`, text, createdAt: Date.now() }]);
    }
    try {
      const inputParts: unknown[] = [
        { type: "text", text, mentions: [] },
        ...images.map((img) => ({
          type: "image",
          url: img.dataUrl,
          mimeType: img.mimeType,
          name: img.name,
        })),
      ];
      await call("councils.message", {
        councilId: council.id,
        text,
        input: inputParts,
        mode,
      });
      onRefresh();
      void fetchTimelines();
    } catch (cause) {
      if (mode === "queue-if-active") {
        setQueuedFollowups((cur) => cur.slice(0, -1));
      }
      toast.error(errorMessage(cause) || "Couldn't send message.");
      throw cause;
    } finally {
      setSending(false);
    }
  };

  const handleStop = async () => {
    try {
      await call("councils.stop", { councilId: council.id });
      setQueuedFollowups([]);
      onRefresh();
    } catch (cause) {
      toast.error(errorMessage(cause) || "Couldn't stop council.");
    }
  };

  const handleDiscuss = async () => {
    if (discussing) return;
    setDiscussing(true);
    try {
      await call("councils.crossCheck", { councilId: council.id });
      onRefresh();
      toast.success("Discussion round started");
    } catch (cause) {
      toast.error(errorMessage(cause) || "Couldn't start discussion round.");
    } finally {
      setDiscussing(false);
    }
  };

  const handleSynthesize = useCallback(async () => {
    if (synthesizing) return;
    setSynthesizing(true);
    try {
      await call("councils.synthesize", { councilId: council.id, force: true });
      onRefresh();
    } catch (cause) {
      toast.error(errorMessage(cause) || "Couldn't run synthesis.");
    } finally {
      setSynthesizing(false);
    }
  }, [synthesizing, call, council.id, onRefresh]);

  const onSynthesizeClick = useCallback(() => {
    void handleSynthesize();
  }, [handleSynthesize]);

  const handleToggleFocus = useCallback((memberId: string) => {
    setFocusedMemberId((cur) => (cur === memberId ? null : memberId));
  }, []);

  const handleRemoveMember = useCallback((member: CouncilMemberState) => {
    void call("councils.memberRemove", { councilId: council.id, memberId: member.id }).then(
      () => onRefresh(),
      (cause) => toast.error(errorMessage(cause) || "Couldn't remove member."),
    );
  }, [call, council.id, onRefresh]);

  const handleArchive = async () => {
    try {
      await call("councils.archive", { councilId: council.id, archived: true });
      openAppPath("/plugins/studio/studio/councils/new");
    } catch (cause) {
      toast.error(errorMessage(cause) || "Couldn't archive council.");
    }
  };

  const repliedCount = council.members.filter((m) => m.latestText && m.latestText.trim().length > 0).length;
  const visibleColumnMembers = focusedMemberId
    ? council.members.filter((m) => m.id === focusedMemberId)
    : council.members;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      {/* Quiet top header: title | Members dropdown | Stream/Columns | Discuss | Archive */}
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border/60 px-4">
        <Users className="size-4 shrink-0 text-muted-foreground" />
        <h1 className="min-w-0 truncate text-sm font-semibold text-foreground">{council.title}</h1>
        {anyRunning ? (
          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-success/15 px-2 py-0.5 text-[11px] font-medium text-success">
            <span className="size-2 animate-spin rounded-full border-[1.5px] border-success border-r-transparent" />
            {runningMembers.length}/{council.members.length}
          </span>
        ) : null}

        <div className="ml-auto flex items-center gap-1.5">
          <HeaderMembersPopover
            councilId={council.id}
            members={council.members}
            providers={providers}
            onRefresh={onRefresh}
          />

          <div
            role="tablist"
            aria-label="Council layout"
            className="hidden items-center gap-0.5 rounded-full border border-border/70 bg-card/60 p-0.5 text-[11px] md:inline-flex"
          >
            <button
              type="button"
              role="tab"
              aria-selected={layout === "stream"}
              onClick={() => setLayout("stream")}
              className={`rounded-full px-2.5 py-0.5 font-medium transition-colors ${
                layout === "stream" ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Stream
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={layout === "columns"}
              onClick={() => setLayout("columns")}
              className={`rounded-full px-2.5 py-0.5 font-medium transition-colors ${
                layout === "columns" ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Columns
            </button>
          </div>

          <Tooltip label="Have members respond to each other" side="bottom">
            <button
              type="button"
              disabled={discussing || council.members.length < 2}
              onClick={() => void handleDiscuss()}
              className="inline-flex h-7 items-center gap-1.5 rounded-full border border-border/70 bg-card/60 px-2.5 text-xs font-medium text-foreground hover:bg-state-hover disabled:opacity-40"
            >
              <RefreshCw className={`size-3 ${discussing ? "animate-spin" : ""}`} />
              <span>Discuss</span>
            </button>
          </Tooltip>

          <Tooltip label="Archive council" side="bottom">
            <button
              type="button"
              onClick={() => void handleArchive()}
              className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground"
            >
              <Archive className="size-3.5" />
            </button>
          </Tooltip>
        </div>
      </header>

      {/* Main body: Slack-style Stream (default) OR Columns */}
      {layout === "stream" ? (
        <div ref={streamScrollRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-5">
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-1">
            {streamTurns.map((turn) => {
              if (turn.kind === "user") {
                return (
                  <div key={turn.key} className="my-2 flex justify-end">
                    <div className="max-w-[82%] whitespace-pre-wrap break-words rounded-2xl bg-foreground/[0.08] px-4 py-2 text-[13px] leading-relaxed text-foreground">
                      {turn.text}
                    </div>
                  </div>
                );
              }
              if (turn.kind === "divider") {
                return (
                  <div key={turn.key} className="my-3 flex items-center gap-3 text-[11px] text-muted-foreground">
                    <div className="h-px flex-1 bg-border/60" />
                    <span>{turn.text}</span>
                    <div className="h-px flex-1 bg-border/60" />
                  </div>
                );
              }
              return (
                <StreamMemberMessage
                  key={turn.key}
                  turn={turn}
                  onPingMember={setPendingPing}
                />
              );
            })}

            {/* Pending interactions */}
            {council.members
              .filter((m) => m.pendingInteractions && m.pendingInteractions > 0 && m.threadId)
              .map((m) => (
                <div
                  key={`pending:${m.id}`}
                  className="my-2 flex items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-200"
                >
                  <span>
                    {m.name} needs your input ({m.pendingInteractions})
                  </span>
                  <button
                    type="button"
                    onClick={() => openAppPath(`/threads/${encodeURIComponent(m.threadId!)}`)}
                    className="rounded bg-amber-500/20 px-2 py-0.5 font-medium hover:bg-amber-500/30"
                  >
                    Open thread →
                  </button>
                </div>
              ))}

            {/* Working indicator */}
            {anyRunning ? (
              <div className="flex items-center gap-2 py-2 pl-1 text-xs text-muted-foreground">
                <span className="size-2 animate-pulse rounded-full bg-success" />
                <span>
                  {runningMembers.map((m) => m.name).join(", ")} {runningMembers.length === 1 ? "is" : "are"} thinking…
                </span>
              </div>
            ) : null}

            {/* Auto-synthesis card */}
            <SynthesisCard
              synthesis={latestSynthesis}
              canSynthesize={!anyRunning && repliedCount >= 2}
              synthesizing={synthesizing}
              onSynthesize={onSynthesizeClick}
            />
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 divide-x divide-border/60 overflow-x-auto">
          {visibleColumnMembers.map((member) => {
            const idx = council.members.findIndex((m) => m.id === member.id);
            return (
              <div key={member.id} className="flex min-h-0 min-w-[300px] flex-1">
                <MemberColumn
                  member={member}
                  memberIndex={idx >= 0 ? idx : 0}
                  rows={timelinesByMember[member.id] ?? EMPTY_TIMELINE_ROWS}
                  focused={focusedMemberId === member.id}
                  canRemove={council.members.length > 1}
                  onToggleFocus={handleToggleFocus}
                  onRemove={handleRemoveMember}
                />
              </div>
            );
          })}
        </div>
      )}

      {/* Clean room composer with upward @Member menu, dictation, queue, and stop */}
      <div className="shrink-0 px-4 pt-2 pb-4">
        <RoomComposer
          members={council.members}
          sending={sending}
          anyRunning={anyRunning}
          queuedFollowups={queuedFollowups}
          externalMention={pendingPing}
          onClearExternalMention={() => setPendingPing(null)}
          onSend={handleSend}
          onStop={handleStop}
        />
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
