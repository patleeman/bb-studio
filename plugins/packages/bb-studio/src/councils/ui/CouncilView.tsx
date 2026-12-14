import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  Archive,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Maximize2,
  Minimize2,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import { marked } from "marked";
import { toast } from "sonner";
import { openAppPath, Tooltip } from "../../kit/app/index";
import { errorMessage } from "../../kit/format";
import { Popover, PopoverContent, PopoverTrigger } from "../../kit/ui/popover";
import { useCall, useLive } from "../../ui/live";
import type { CouncilDetail, CouncilMemberSpec, CouncilMemberState, CouncilPreset, CouncilProviderOption } from "../contract";

// Minimal safe markdown rendering for assistant responses.
marked.setOptions({ breaks: true, gfm: true });

function renderMarkdownHtml(text: string): string {
  const raw = marked.parse(text, { async: false });
  // Strip <script> / inline event handlers defensively.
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
      {/* Quiet column header */}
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

      {/* Scrollable thread timeline */}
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
              const isCrossCheck = clean === "Cross-check round";
              if (isCrossCheck) {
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

interface MemberEditorListProps {
  members: CouncilMemberSpec[];
  providers: CouncilProviderOption[];
  onChange: (next: CouncilMemberSpec[]) => void;
}

function MemberEditorList({ members, providers, onChange }: MemberEditorListProps) {
  const update = (index: number, patch: Partial<CouncilMemberSpec>) => {
    onChange(members.map((m, i) => (i === index ? { ...m, ...patch } : m)));
  };
  const remove = (index: number) => {
    if (members.length <= 1) return;
    onChange(members.filter((_, i) => i !== index));
  };
  const add = () => {
    const first = providers[0] ?? { id: "antigravity", name: "Antigravity", models: ["claude-opus-5-5"] };
    onChange([
      ...members,
      {
        name: `Expert ${members.length + 1}`,
        providerId: first.id,
        model: first.models[0] ?? null,
        instructions: "",
      },
    ]);
  };

  return (
    <div className="space-y-2">
      {members.map((member, index) => {
        const providerObj = providers.find((p) => p.id === member.providerId);
        const models = providerObj?.models ?? [];
        return (
          <div key={member.id ?? index} className="space-y-1.5 rounded-lg border border-border/70 bg-background/60 p-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={member.name}
                onChange={(e) => update(index, { name: e.target.value })}
                placeholder="Member name"
                className="h-7 min-w-[110px] flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
              />
              <select
                value={member.providerId}
                onChange={(e) => {
                  const nextProvider = providers.find((p) => p.id === e.target.value);
                  update(index, { providerId: e.target.value, model: nextProvider?.models[0] ?? null });
                }}
                className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
              >
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
                {!providers.some((p) => p.id === member.providerId) ? (
                  <option value={member.providerId}>{member.providerId}</option>
                ) : null}
              </select>
              {models.length > 0 ? (
                <select
                  value={member.model ?? ""}
                  onChange={(e) => update(index, { model: e.target.value || null })}
                  className="h-7 min-w-[160px] flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
                >
                  <option value="">Provider default</option>
                  {member.model && !models.includes(member.model) ? (
                    <option value={member.model}>{member.model}</option>
                  ) : null}
                  {models.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  value={member.model ?? ""}
                  onChange={(e) => update(index, { model: e.target.value || null })}
                  placeholder="Model (default)"
                  className="h-7 min-w-[140px] flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
                />
              )}
              {members.length > 1 ? (
                <button
                  type="button"
                  onClick={() => remove(index)}
                  aria-label={`Remove ${member.name}`}
                  className="flex size-7 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-destructive"
                >
                  <Trash2 className="size-3.5" />
                </button>
              ) : null}
            </div>
            <input
              type="text"
              value={member.instructions ?? ""}
              onChange={(e) => update(index, { instructions: e.target.value || null })}
              placeholder="Optional perspective or focus (e.g. systems architecture, security, contrarian)"
              className="h-7 w-full rounded-md border border-border/60 bg-background/80 px-2 text-[11px] text-muted-foreground outline-none focus:border-ring focus:text-foreground"
            />
          </div>
        );
      })}
      {members.length < 8 ? (
        <button
          type="button"
          onClick={add}
          className="inline-flex items-center gap-1 rounded-md border border-dashed border-border px-2.5 py-1 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
        >
          <Plus className="size-3.5" />
          Add member
        </button>
      ) : null}
    </div>
  );
}

export function NewCouncilComposer({
  embedded = false,
}: {
  embedded?: boolean;
}) {
  const presetsLive = useLive("councils.presets", {}, { pollMs: 60_000 });
  const presets = presetsLive.data?.presets ?? [];
  const providers = presetsLive.data?.providers ?? [];
  return (
    <NewCouncilView
      presets={presets}
      providers={providers}
      embedded={embedded}
      onRefreshPresets={() => presetsLive.refresh()}
    />
  );
}

function NewCouncilView({
  presets,
  providers,
  embedded = false,
  onRefreshPresets,
}: {
  presets: CouncilPreset[];
  providers: CouncilProviderOption[];
  embedded?: boolean;
  onRefreshPresets: () => void;
}) {
  const call = useCall();
  const defaultPreset = presets.find((p) => p.isDefault) ?? presets[0] ?? null;
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(defaultPreset?.id ?? null);
  const [members, setMembers] = useState<CouncilMemberSpec[]>(() => defaultPreset?.members ?? []);
  const [editingMembers, setEditingMembers] = useState(false);
  const [presetName, setPresetName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (members.length === 0 && defaultPreset) {
      setSelectedPresetId(defaultPreset.id);
      setMembers(defaultPreset.members);
    }
  }, [defaultPreset, members.length]);

  const pickPreset = (preset: CouncilPreset) => {
    setSelectedPresetId(preset.id);
    setMembers(preset.members);
    setPresetName(preset.name);
  };

  const handleSavePreset = async () => {
    const name = presetName.trim() || "Custom Council";
    try {
      const res = await call("councils.presetSave", {
        id: selectedPresetId && presets.some((p) => p.id === selectedPresetId && p.name === name) ? selectedPresetId : undefined,
        name,
        members,
      });
      setSelectedPresetId(res.preset.id);
      onRefreshPresets();
      toast.success(`Saved preset "${res.preset.name}"`);
    } catch (cause) {
      toast.error(errorMessage(cause) || "Couldn't save preset.");
    }
  };

  const handleConvene = async () => {
    const clean = prompt.trim();
    if (!clean || submitting) return;
    if (members.length === 0) {
      toast.error("Add at least one council member.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await call("councils.convene", {
        prompt: clean,
        presetId: selectedPresetId ?? undefined,
        members,
      });
      openAppPath(`/plugins/studio/studio/councils/${encodeURIComponent(res.council.id)}`);
    } catch (cause) {
      toast.error(errorMessage(cause) || "Couldn't start council.");
      setSubmitting(false);
    }
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleConvene();
    }
  };

  return (
    <div className={embedded ? "flex w-full flex-col gap-4" : "flex h-full min-h-0 flex-1 flex-col items-center justify-center px-6 py-8"}>
      <div className={embedded ? "flex w-full flex-col gap-4" : "flex w-full max-w-2xl flex-col gap-5"}>
        {!embedded ? (
          <div className="space-y-1 text-center">
            <div className="mx-auto flex size-10 items-center justify-center rounded-xl bg-foreground/[0.06] text-foreground">
              <Users className="size-5" />
            </div>
            <h1 className="text-lg font-semibold text-foreground">New Council</h1>
            <p className="text-xs text-muted-foreground">
              Ask multiple models in parallel, inspect their work side by side, and @mention or cross-check them anytime.
            </p>
          </div>
        ) : null}

        {/* Preset pills + configure toggle */}
        <div className="flex flex-wrap items-center justify-center gap-1.5">
          {presets.map((preset) => {
            const active = preset.id === selectedPresetId;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => pickPreset(preset)}
                className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                  active
                    ? "bg-foreground text-background"
                    : "bg-foreground/[0.06] text-muted-foreground hover:bg-foreground/[0.1] hover:text-foreground"
                }`}
              >
                {preset.name}
              </button>
            );
          })}
          <button
            type="button"
            onClick={() => setEditingMembers((v) => !v)}
            className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-1 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
          >
            <SlidersHorizontal className="size-3" />
            {editingMembers ? "Done" : `Configure (${members.length})`}
          </button>
        </div>

        {/* Member preview pills or inline editor */}
        {editingMembers ? (
          <div className="space-y-3 rounded-xl border border-border bg-card/60 p-3.5">
            <MemberEditorList members={members} providers={providers} onChange={setMembers} />
            <div className="flex items-center gap-2 border-t border-border/60 pt-2.5">
              <input
                type="text"
                value={presetName}
                onChange={(e) => setPresetName(e.target.value)}
                placeholder="Save as preset name…"
                className="h-7 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
              />
              <button
                type="button"
                onClick={() => void handleSavePreset()}
                className="h-7 rounded-md bg-foreground/[0.08] px-3 text-xs font-medium text-foreground hover:bg-foreground/[0.14]"
              >
                Save preset
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-center gap-2">
            {members.map((member, index) => (
              <span
                key={member.id ?? index}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 bg-card/50 px-2.5 py-1 text-xs"
              >
                <span className="font-medium text-foreground">{member.name}</span>
                <span className="text-muted-foreground">{member.model || member.providerId}</span>
              </span>
            ))}
          </div>
        )}

        {/* Native BB-style composer */}
        <div className="rounded-2xl border border-border bg-card/80 p-3 shadow-sm focus-within:border-ring">
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={onKeyDown}
            rows={3}
            placeholder="Ask the council anything…"
            autoFocus
            className="w-full resize-none bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          <div className="mt-2 flex items-center justify-between gap-2">
            <span className="text-[11px] text-muted-foreground">
              {members.length} member{members.length === 1 ? "" : "s"} will reply in parallel
            </span>
            <button
              type="button"
              disabled={!prompt.trim() || submitting}
              onClick={() => void handleConvene()}
              className="inline-flex items-center gap-1.5 rounded-full bg-foreground px-3.5 py-1.5 text-xs font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {submitting ? "Starting…" : "Start council"}
              <ArrowUp className="size-3.5" />
            </button>
          </div>
        </div>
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
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [crossChecking, setCrossChecking] = useState(false);
  const [addingMember, setAddingMember] = useState(false);
  const [newMemberName, setNewMemberName] = useState("");
  const [newMemberProvider, setNewMemberProvider] = useState(providers[0]?.id ?? "antigravity");
  const [newMemberModel, setNewMemberModel] = useState(providers[0]?.models[0] ?? "claude-opus-5-5");
  const [newMemberInstructions, setNewMemberInstructions] = useState("");
  const [mentionIndex, setMentionIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!council.members.some((m) => m.id === mobileMemberId)) {
      setMobileMemberId(council.members[0]?.id ?? null);
    }
    if (focusedMemberId && !council.members.some((m) => m.id === focusedMemberId)) {
      setFocusedMemberId(null);
    }
  }, [council.members, focusedMemberId, mobileMemberId]);

  // Detect active `@` mention query at end of text.
  const mentionMatch = useMemo(() => /(?:^|\s)@([A-Za-z0-9._-]*)$/u.exec(text), [text]);
  const mentionOptions = useMemo(() => {
    if (!mentionMatch) return [];
    const query = (mentionMatch[1] ?? "").toLowerCase();
    const items = [
      { id: "all", label: "all", detail: "All council members" },
      ...council.members.map((m) => ({ id: m.id, label: m.name, detail: m.model || m.providerId })),
    ];
    return items.filter((item) => item.label.toLowerCase().includes(query));
  }, [mentionMatch, council.members]);

  // Preview who will receive this message.
  const routedLabels = useMemo(() => {
    const tokens = [...text.matchAll(/@([A-Za-z0-9][A-Za-z0-9._-]{0,59})/gu)].map((m) => m[1]!.toLowerCase());
    if (tokens.length === 0 || tokens.includes("all")) return null;
    const matched = council.members.filter((m) => {
      const lower = m.name.toLowerCase();
      const first = lower.split(/\s+/u)[0] ?? lower;
      const compact = lower.replace(/\s+/gu, "");
      return tokens.some((t) => t === lower || t === first || t === compact);
    });
    return matched.length > 0 ? matched.map((m) => m.name) : null;
  }, [text, council.members]);

  const insertMention = (label: string) => {
    if (!mentionMatch) return;
    const prefix = text.slice(0, text.length - mentionMatch[1]!.length);
    setText(`${prefix}${label} `);
    setMentionIndex(0);
    textareaRef.current?.focus();
  };

  const handleSend = async () => {
    const clean = text.trim();
    if (!clean || sending) return;
    setSending(true);
    setText("");
    try {
      await call("councils.message", { councilId: council.id, text: clean });
      onRefresh();
    } catch (cause) {
      setText(clean);
      toast.error(errorMessage(cause) || "Couldn't send message.");
    } finally {
      setSending(false);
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

  const handleAddMember = async () => {
    const name = newMemberName.trim();
    if (!name) return;
    setAddingMember(true);
    try {
      await call("councils.memberAdd", {
        councilId: council.id,
        member: {
          name,
          providerId: newMemberProvider,
          model: newMemberModel.trim() || null,
          instructions: newMemberInstructions.trim() || null,
        },
      });
      setNewMemberName("");
      setNewMemberInstructions("");
      onRefresh();
      toast.success(`Added ${name} to the council`);
    } catch (cause) {
      toast.error(errorMessage(cause) || "Couldn't add member.");
    } finally {
      setAddingMember(false);
    }
  };

  const handleRemoveMember = async (member: CouncilMemberState) => {
    try {
      await call("councils.memberRemove", { councilId: council.id, memberId: member.id });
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

  const onComposerKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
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
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSend();
    }
  };

  const runningCount = council.members.filter((m) => m.status === "running").length;
  const visibleDesktopMembers = focusedMemberId
    ? council.members.filter((m) => m.id === focusedMemberId)
    : council.members;
  const activeMobileMember = council.members.find((m) => m.id === mobileMemberId) ?? council.members[0] ?? null;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      {/* Top council bar */}
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border/60 px-4">
        <Users className="size-4 shrink-0 text-muted-foreground" />
        <h1 className="min-w-0 truncate text-sm font-semibold text-foreground">{council.title}</h1>
        {runningCount > 0 ? (
          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-success/15 px-2 py-0.5 text-[11px] font-medium text-success">
            <span className="size-2 animate-spin rounded-full border-[1.5px] border-success border-r-transparent" />
            {runningCount}/{council.members.length} working
          </span>
        ) : null}

        <div className="ml-auto flex items-center gap-1.5">
          <Tooltip label="Share each member's latest reply with the others" side="bottom">
            <button
              type="button"
              disabled={crossChecking || council.members.length < 2}
              onClick={() => void handleCrossCheck()}
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs font-medium text-foreground hover:bg-state-hover disabled:opacity-40"
            >
              <RefreshCw className={`size-3.5 ${crossChecking ? "animate-spin" : ""}`} />
              Cross-check
            </button>
          </Tooltip>

          <Popover>
            <PopoverTrigger asChild>
              <button
                type="button"
                className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2.5 text-xs font-medium text-foreground hover:bg-state-hover"
              >
                <UserPlus className="size-3.5" />
                Add
              </button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-80 space-y-2.5 p-3">
              <div className="text-xs font-semibold text-foreground">Add council member</div>
              <input
                type="text"
                value={newMemberName}
                onChange={(e) => setNewMemberName(e.target.value)}
                placeholder="Name (e.g. Security, Sonnet)"
                className="h-7 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
              />
              <div className="flex gap-2">
                <select
                  value={newMemberProvider}
                  onChange={(e) => {
                    const p = providers.find((item) => item.id === e.target.value);
                    setNewMemberProvider(e.target.value);
                    setNewMemberModel(p?.models[0] ?? "");
                  }}
                  className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
                >
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
                {(() => {
                  const activeModels = providers.find((p) => p.id === newMemberProvider)?.models ?? [];
                  return activeModels.length > 0 ? (
                    <select
                      value={newMemberModel}
                      onChange={(e) => setNewMemberModel(e.target.value)}
                      className="h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
                    >
                      <option value="">Provider default</option>
                      {newMemberModel && !activeModels.includes(newMemberModel) ? (
                        <option value={newMemberModel}>{newMemberModel}</option>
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
                      value={newMemberModel}
                      onChange={(e) => setNewMemberModel(e.target.value)}
                      placeholder="Model (default)"
                      className="h-7 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
                    />
                  );
                })()}
              </div>
              <input
                type="text"
                value={newMemberInstructions}
                onChange={(e) => setNewMemberInstructions(e.target.value)}
                placeholder="Optional perspective…"
                className="h-7 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
              />
              <button
                type="button"
                disabled={!newMemberName.trim() || addingMember}
                onClick={() => void handleAddMember()}
                className="h-7 w-full rounded-md bg-foreground text-xs font-medium text-background hover:opacity-90 disabled:opacity-40"
              >
                {addingMember ? "Adding…" : "Add to council"}
              </button>
            </PopoverContent>
          </Popover>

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

      {/* Single shared BB-style composer */}
      <div className="shrink-0 border-t border-border/60 bg-background/80 px-4 py-3">
        <div className="relative mx-auto max-w-4xl">
          {mentionOptions.length > 0 ? (
            <div className="absolute right-0 bottom-full left-0 mb-1.5 max-w-xs overflow-hidden rounded-xl border border-border bg-popover shadow-lg">
              {mentionOptions.map((opt, idx) => (
                <button
                  key={opt.id}
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    insertMention(opt.label);
                  }}
                  className={`flex w-full items-center justify-between px-3 py-1.5 text-left text-xs ${
                    idx === mentionIndex ? "bg-state-active text-foreground" : "text-foreground hover:bg-state-hover"
                  }`}
                >
                  <span className="font-medium">@{opt.label}</span>
                  <span className="text-[11px] text-muted-foreground">{opt.detail}</span>
                </button>
              ))}
            </div>
          ) : null}

          <div className="rounded-2xl border border-border bg-card/80 px-3 py-2 focus-within:border-ring">
            <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              <span>To:</span>
              {routedLabels ? (
                routedLabels.map((name) => (
                  <span key={name} className="rounded bg-primary/15 px-1.5 py-0.5 font-medium text-primary">
                    @{name}
                  </span>
                ))
              ) : (
                <span className="rounded bg-foreground/[0.06] px-1.5 py-0.5 text-foreground/80">All members</span>
              )}
              <span className="ml-auto opacity-70">Type @ to ping specific members</span>
            </div>
            <div className="flex items-end gap-2">
              <textarea
                ref={textareaRef}
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setMentionIndex(0);
                }}
                onKeyDown={onComposerKeyDown}
                rows={1}
                placeholder="Message the council or @ping a member…"
                className="max-h-40 min-h-[28px] flex-1 resize-none bg-transparent py-1 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
              />
              <button
                type="button"
                disabled={!text.trim() || sending}
                onClick={() => void handleSend()}
                aria-label="Send message"
                className="flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground text-background transition-opacity hover:opacity-90 disabled:opacity-35"
              >
                <ArrowUp className="size-4" />
              </button>
            </div>
          </div>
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
      <NewCouncilView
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
