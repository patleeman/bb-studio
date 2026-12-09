// Interactive Dataset Review Workbench surface (/plugins/studio/studio/reviews/:reviewId).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../contract";
import { errorMessage } from "../../kit/format";
import { Icon, cn } from "../../kit/ui/index";
import {
  dictationParagraphs,
  spacedAfter,
  TALK_FIELD_ATTR,
  TALK_FIELD_LABEL_ATTR,
  TALK_INSERT_EVENT,
  toggleTalk,
  useTalk,
} from "../../pages/ui/talk";
import {
  computeReviewStats,
  formatVerdictLabel,
  hasHumanVerdict,
  isRowBlind,
  normalizeVerdict,
  rowAgreement,
  type CandidateView,
  type DatasetReviewView as ReviewData,
  type DatasetRow,
  type GradingMode,
  type StepComment,
  type VerdictRecord,
} from "../shared";

type QueueFilter = "all" | "flagged" | "todo";

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function emptyVerdict(rowId: string): VerdictRecord {
  return {
    rowId,
    verdict: null,
    tags: [],
    comment: "",
    stepComments: [],
    updatedAt: 0,
  };
}

function CandidateContent({
  candidate,
  altLabel,
  onZoomImage,
}: {
  candidate: CandidateView | undefined;
  altLabel: string;
  onZoomImage: (url: string, alt: string) => void;
}) {
  if (!candidate) {
    return <div className="p-4 text-sm text-muted-foreground">Empty</div>;
  }
  if (candidate.kind === "image" && candidate.assetUrl) {
    return (
      <div className="flex flex-1 items-center justify-center overflow-auto bg-muted/20 p-3">
        <button
          type="button"
          onClick={() => onZoomImage(candidate.assetUrl!, altLabel)}
          className="group relative cursor-zoom-in overflow-hidden rounded-md border border-border/60 bg-background"
          aria-label="Zoom image"
        >
          <img
            src={candidate.assetUrl}
            alt={altLabel}
            className="max-h-[55vh] max-w-full object-contain"
          />
        </button>
      </div>
    );
  }
  if (candidate.kind === "html") {
    return (
      <div className="flex-1 overflow-hidden bg-white">
        <iframe
          title={altLabel}
          sandbox=""
          src={candidate.assetUrl}
          srcDoc={candidate.assetUrl ? undefined : candidate.html ?? ""}
          className="h-full min-h-[360px] w-full border-0"
        />
      </div>
    );
  }
  if (candidate.kind === "code") {
    return (
      <pre className="flex-1 overflow-auto p-4 font-mono text-xs leading-relaxed text-foreground">
        <code>{candidate.text ?? ""}</code>
      </pre>
    );
  }
  return (
    <div className="flex-1 overflow-auto p-4 text-sm leading-relaxed whitespace-pre-wrap text-foreground">
      {candidate.text ?? ""}
    </div>
  );
}

function JudgeBanner({
  row,
  verdict,
  mode,
}: {
  row: DatasetRow;
  verdict: VerdictRecord | undefined;
  mode: GradingMode;
}) {
  if (!row.judge) return null;
  const agreement = rowAgreement(row, verdict, mode);
  const judgeVerdictText = row.judge.verdict
    ? formatVerdictLabel(row.judge.verdict, mode)
    : row.judge.score !== undefined
      ? `${row.judge.score}`
      : null;

  return (
    <div
      data-testid="judge-reveal"
      className={cn(
        "flex flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-xs",
        agreement === "agreed"
          ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
          : agreement === "disagreed"
            ? "bg-amber-500/10 text-amber-700 dark:text-amber-300"
            : "bg-muted/40 text-muted-foreground",
      )}
    >
      <span className="font-medium text-foreground">
        {row.judge.label ? `Judge (${row.judge.label})` : "Judge"}:
      </span>
      {judgeVerdictText ? (
        <span className="rounded bg-background/80 px-1.5 py-0.5 font-medium text-foreground">
          {judgeVerdictText}
        </span>
      ) : null}
      {row.judge.score !== undefined && row.judge.verdict ? (
        <span className="tabular-nums text-muted-foreground">score {row.judge.score}</span>
      ) : null}
      {agreement ? (
        <span
          data-testid="judge-agreement-badge"
          className={cn(
            "rounded px-1.5 py-0.5 font-medium",
            agreement === "agreed"
              ? "bg-emerald-500/20 text-emerald-700 dark:text-emerald-200"
              : "bg-amber-500/20 text-amber-800 dark:text-amber-200",
          )}
        >
          {agreement === "agreed" ? "Agreed" : "Disagreed"}
        </span>
      ) : null}
      {row.judge.rationale ? (
        <span className="min-w-0 flex-1 truncate text-muted-foreground" title={row.judge.rationale}>
          {row.judge.rationale}
        </span>
      ) : null}
    </div>
  );
}

function CustomStageFrame({
  rendererHtml,
  row,
  blind,
}: {
  rendererHtml: string;
  row: DatasetRow;
  blind: boolean;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);

  const postRow = useCallback(() => {
    iframeRef.current?.contentWindow?.postMessage(
      { type: "dataset-review:row", row: row.raw ?? row, blind },
      "*",
    );
  }, [row, blind]);

  useEffect(() => {
    postRow();
  }, [postRow]);

  return (
    <iframe
      ref={iframeRef}
      title={`Custom view ${row.id}`}
      sandbox="allow-scripts"
      srcDoc={rendererHtml}
      onLoad={postRow}
      className="h-full min-h-[420px] w-full flex-1 border-0 bg-white"
    />
  );
}

const BLIND_REDACTED_RAW_KEYS = new Set([
  "judge",
  "judge_verdict",
  "judgeVerdict",
  "judge_rationale",
  "judgeRationale",
  "judge_score",
  "judgeScore",
  "winner",
  "chosen",
  "rejected",
  "model",
  "modelA",
  "modelB",
  "model_a",
  "model_b",
]);

function formatRowForRawJson(row: DatasetRow, blind: boolean): string {
  if (!blind) {
    return JSON.stringify(row.raw ?? row, null, 2);
  }
  const source = row.raw && typeof row.raw === "object" && !Array.isArray(row.raw)
    ? Object.fromEntries(
        Object.entries(row.raw as Record<string, unknown>).filter(
          ([key]) => !BLIND_REDACTED_RAW_KEYS.has(key),
        ),
      )
    : {
        id: row.id,
        label: row.label,
        ...(row.prompt ? { prompt: row.prompt } : {}),
        ...(row.a ? { a: { ...row.a, label: "Candidate A" } } : {}),
        ...(row.b ? { b: { ...row.b, label: "Candidate B" } } : {}),
        ...(row.output ? { output: { ...row.output, label: "Output" } } : {}),
        ...(row.reference ? { reference: row.reference } : {}),
        ...(row.steps ? { steps: row.steps } : {}),
      };
  return JSON.stringify(source, null, 2);
}

export function DatasetReviewView({ reviewId }: { reviewId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const [review, setReview] = useState<ReviewData | null | undefined>(undefined);
  const [activeIndex, setActiveIndex] = useState(0);
  const [queueOpen, setQueueOpen] = useState(true);
  const [filter, setFilter] = useState<QueueFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [rawJson, setRawJson] = useState(false);
  const [commentDraft, setCommentDraft] = useState("");
  const [tagsOpen, setTagsOpen] = useState(false);
  const [newTag, setNewTag] = useState("");
  const [pinStepIndex, setPinStepIndex] = useState<number | null>(null);
  const [pinDraft, setPinDraft] = useState("");
  const [zoomImage, setZoomImage] = useState<{ url: string; alt: string } | null>(null);
  const [sending, setSending] = useState(false);

  const commentRef = useRef<HTMLTextAreaElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const noteFieldRef = useRef<HTMLDivElement>(null);
  const tagsPopoverRef = useRef<HTMLDivElement>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Load review
  useEffect(() => {
    let cancelled = false;
    setReview(undefined);
    rpc
      .call("datasetReview.get", { reviewId })
      .then((res) => {
        if (!cancelled) {
          setReview(res.review);
          setActiveIndex(0);
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setReview(null);
          toast.error(errorMessage(error));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [reviewId, rpc]);

  const hasAnyJudge = useMemo(
    () => Boolean(review?.rows.some((r) => Boolean(r.judge?.verdict || r.judge?.score !== undefined))),
    [review],
  );

  const filteredRows = useMemo(() => {
    if (!review) return [];
    const q = searchQuery.trim().toLowerCase();
    return review.rows.filter((row) => {
      const v = review.verdicts[row.id];
      const voted = hasHumanVerdict(v);
      const rowBlind = isRowBlind(review.blind, v);
      if (filter === "todo" && voted) return false;
      if (filter === "flagged") {
        if (hasAnyJudge) {
          if (rowBlind) return false;
          if (voted) {
            if (rowAgreement(row, v, review.gradingMode) !== "disagreed") return false;
          } else if (normalizeVerdict(row.judge?.verdict, review.gradingMode) !== "fail") {
            return false;
          }
        } else if (normalizeVerdict(v?.verdict, review.gradingMode) !== "fail") {
          return false;
        }
      }
      if (!q) return true;
      const haystack: string[] = [row.id, row.label];
      if (row.prompt) haystack.push(row.prompt);
      if (v?.comment) haystack.push(v.comment);
      if (v?.tags?.length) haystack.push(...v.tags);
      if (!rowBlind) {
        if (row.a?.label) haystack.push(row.a.label);
        if (row.b?.label) haystack.push(row.b.label);
        if (row.output?.label) haystack.push(row.output.label);
        if (row.judge?.verdict) haystack.push(row.judge.verdict);
        if (row.judge?.rationale) haystack.push(row.judge.rationale);
      }
      return haystack.some((part) => part.toLowerCase().includes(q));
    });
  }, [review, filter, hasAnyJudge, searchQuery]);

  const activeRow = filteredRows[activeIndex] ?? filteredRows[0] ?? null;
  const activeVerdict = activeRow && review ? review.verdicts[activeRow.id] : undefined;
  const activeRowBlind = review && activeRow ? isRowBlind(review.blind, activeVerdict) : true;

  // Keep activeIndex in bounds when filter changes
  useEffect(() => {
    if (activeIndex >= filteredRows.length && filteredRows.length > 0) {
      setActiveIndex(filteredRows.length - 1);
    }
  }, [activeIndex, filteredRows.length]);

  // Sync comment draft when active row changes
  useEffect(() => {
    setCommentDraft(activeVerdict?.comment ?? "");
    setPinStepIndex(null);
    setPinDraft("");
  }, [activeRow?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Close tags popover on outside click
  useEffect(() => {
    if (!tagsOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (tagsPopoverRef.current && !tagsPopoverRef.current.contains(event.target as Node)) {
        setTagsOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [tagsOpen]);

  const persistVerdict = useCallback(
    async (
      rowId: string,
      patch: Partial<Pick<VerdictRecord, "verdict" | "tags" | "comment" | "stepComments">>,
    ) => {
      if (!review) return;
      const current = review.verdicts[rowId] ?? emptyVerdict(rowId);
      const next: VerdictRecord = {
        rowId,
        verdict: patch.verdict !== undefined ? patch.verdict : current.verdict,
        tags: patch.tags !== undefined ? patch.tags : current.tags,
        comment: patch.comment !== undefined ? patch.comment : current.comment,
        stepComments: patch.stepComments !== undefined ? patch.stepComments : current.stepComments,
        updatedAt: Date.now(),
      };

      // Optimistic local state update
      setReview((prev) => {
        if (!prev) return prev;
        const nextTags = [...prev.tags];
        for (const t of next.tags) {
          if (!nextTags.includes(t)) nextTags.push(t);
        }
        return {
          ...prev,
          tags: nextTags,
          verdicts: { ...prev.verdicts, [rowId]: next },
        };
      });

      try {
        const res = await rpc.call("datasetReview.saveVerdict", {
          reviewId: review.id,
          rowId,
          verdict: next.verdict,
          tags: next.tags,
          comment: next.comment,
          stepComments: next.stepComments,
        });
        setReview((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            tags: res.tags,
            verdicts: { ...prev.verdicts, [rowId]: res.verdict },
          };
        });
      } catch (error) {
        toast.error(errorMessage(error));
      }
    },
    [review, rpc],
  );

  const scheduleCommentSave = useCallback(
    (rowId: string, text: string) => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => {
        void persistVerdict(rowId, { comment: text });
      }, 350);
    },
    [persistVerdict],
  );

  useEffect(() => {
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, []);

  // Talk dictation wiring for the notes textarea
  const fieldKey = activeRow && review ? `dataset-review:${review.id}:${activeRow.id}` : `dataset-review:${reviewId}`;
  const talk = useTalk(fieldKey);
  const recording = talk.mode === "here";
  const working = recording && ["starting", "finalizing", "transcribing"].includes(talk.phase);

  const activeRowIdRef = useRef<string | null>(null);
  activeRowIdRef.current = activeRow?.id ?? null;
  const commentDraftRef = useRef(commentDraft);
  commentDraftRef.current = commentDraft;
  const persistVerdictRef = useRef(persistVerdict);
  persistVerdictRef.current = persistVerdict;

  useEffect(() => {
    const field = noteFieldRef.current;
    if (!field) return;
    const onInsert = (event: Event) => {
      const transcript = (event as CustomEvent<{ text?: unknown }>).detail?.text;
      const paragraphs = typeof transcript === "string" ? dictationParagraphs(transcript) : [];
      if (!paragraphs.length) return;
      event.preventDefault();
      event.stopPropagation();
      const current = commentDraftRef.current;
      const nextText = current.trim()
        ? current + spacedAfter(current, paragraphs.join("\n"))
        : paragraphs.join("\n");
      setCommentDraft(nextText);
      const rowId = activeRowIdRef.current;
      if (rowId) {
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        void persistVerdictRef.current(rowId, { comment: nextText });
      }
    };
    field.addEventListener(TALK_INSERT_EVENT, onInsert);
    return () => field.removeEventListener(TALK_INSERT_EVENT, onInsert);
  }, [activeRow?.id]);

  const castVerdict = useCallback(
    (verdictValue: string) => {
      if (!activeRow) return;
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      void persistVerdict(activeRow.id, { verdict: verdictValue, comment: commentDraft });
    },
    [activeRow, commentDraft, persistVerdict],
  );

  const toggleTag = useCallback(
    (tag: string) => {
      if (!activeRow) return;
      const currentTags = activeVerdict?.tags ?? [];
      const nextTags = currentTags.includes(tag)
        ? currentTags.filter((t) => t !== tag)
        : [...currentTags, tag];
      void persistVerdict(activeRow.id, { tags: nextTags });
    },
    [activeRow, activeVerdict?.tags, persistVerdict],
  );

  const addNewTag = useCallback(() => {
    const clean = newTag.trim();
    if (!clean || !activeRow) return;
    const currentTags = activeVerdict?.tags ?? [];
    if (!currentTags.includes(clean)) {
      void persistVerdict(activeRow.id, { tags: [...currentTags, clean] });
    }
    setNewTag("");
  }, [newTag, activeRow, activeVerdict?.tags, persistVerdict]);

  const addStepComment = useCallback(
    (stepIndex: number) => {
      const text = pinDraft.trim();
      if (!text || !activeRow) return;
      const next: StepComment[] = [
        ...(activeVerdict?.stepComments ?? []),
        { stepIndex, text, createdAt: Date.now() },
      ];
      setPinDraft("");
      setPinStepIndex(null);
      void persistVerdict(activeRow.id, { stepComments: next });
    },
    [pinDraft, activeRow, activeVerdict?.stepComments, persistVerdict],
  );

  const removeStepComment = useCallback(
    (indexToRemove: number) => {
      if (!activeRow) return;
      const next = (activeVerdict?.stepComments ?? []).filter((_, i) => i !== indexToRemove);
      void persistVerdict(activeRow.id, { stepComments: next });
    },
    [activeRow, activeVerdict?.stepComments, persistVerdict],
  );

  const handleToggleBlind = useCallback(async () => {
    if (!review) return;
    const next = !review.blind;
    setReview((prev) => (prev ? { ...prev, blind: next } : prev));
    try {
      await rpc.call("datasetReview.setBlind", { reviewId: review.id, blind: next });
    } catch (error) {
      setReview((prev) => (prev ? { ...prev, blind: !next } : prev));
      toast.error(errorMessage(error));
    }
  }, [review, rpc]);

  const handleSendFeedback = useCallback(async () => {
    if (!review || sending) return;
    setSending(true);
    try {
      await rpc.call("datasetReview.sendFeedback", { reviewId: review.id });
      toast.success("Feedback sent");
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSending(false);
    }
  }, [review, rpc, sending]);

  // Global keyboard shortcuts when not focused in an input/textarea
  useEffect(() => {
    if (!review) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "Escape") {
        if (zoomImage) {
          setZoomImage(null);
          return;
        }
        if (tagsOpen) {
          setTagsOpen(false);
          return;
        }
        return;
      }
      if (isTypingTarget(event.target)) return;

      const key = event.key.toLowerCase();
      if (key === "[") {
        event.preventDefault();
        setQueueOpen((prev) => !prev);
        return;
      }
      if (key === "j" || event.key === "ArrowDown") {
        event.preventDefault();
        setActiveIndex((prev) => Math.min(filteredRows.length - 1, prev + 1));
        return;
      }
      if (key === "k" || event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex((prev) => Math.max(0, prev - 1));
        return;
      }
      if (key === "c") {
        event.preventDefault();
        commentRef.current?.focus();
        return;
      }
      if (event.key === "/") {
        event.preventDefault();
        setQueueOpen(true);
        requestAnimationFrame(() => searchRef.current?.focus());
        return;
      }
      if (!activeRow) return;
      if (key === "s") {
        event.preventDefault();
        castVerdict("skip");
        return;
      }
      if (review.gradingMode === "pairwise") {
        if (key === "a") {
          event.preventDefault();
          castVerdict("a");
        } else if (key === "t") {
          event.preventDefault();
          castVerdict("tie");
        } else if (key === "b") {
          event.preventDefault();
          castVerdict("b");
        }
      } else if (review.gradingMode === "binary") {
        if (key === "p") {
          event.preventDefault();
          castVerdict("pass");
        } else if (key === "f") {
          event.preventDefault();
          castVerdict("fail");
        }
      } else if (review.gradingMode === "rubric") {
        if (/^[1-5]$/.test(key)) {
          event.preventDefault();
          castVerdict(key);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [review, filteredRows.length, activeRow, castVerdict, zoomImage, tagsOpen]);

  if (review === undefined) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        Loading review…
      </div>
    );
  }

  if (review === null) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        Review not found
      </div>
    );
  }

  const stats = computeReviewStats(review.rows, review.verdicts, review.gradingMode);
  const currentVerdictNorm = normalizeVerdict(activeVerdict?.verdict, review.gradingMode);
  const activeTags = activeVerdict?.tags ?? [];
  const dictateLabel = recording
    ? working
      ? "Transcribing note"
      : "Stop dictating note"
    : "Dictate note";

  return (
    <div
      data-testid="dataset-review-view"
      className="flex h-full min-h-0 flex-col bg-background text-foreground"
    >
      {/* Top bar (minimal: queue toggle, title, progress + agreement, Blind toggle, Send feedback) */}
      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-4">
        <button
          type="button"
          data-testid="toggle-queue"
          aria-label="Toggle queue"
          aria-pressed={queueOpen}
          title="Toggle queue ([)"
          onClick={() => setQueueOpen((prev) => !prev)}
          className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 font-mono text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
        >
          <span>[</span>
        </button>

        <h1 className="min-w-0 truncate text-sm font-semibold text-foreground">{review.title}</h1>

        <span
          data-testid="review-progress"
          className="shrink-0 text-xs tabular-nums text-muted-foreground"
        >
          {stats.reviewed}/{stats.total}
        </span>

        {stats.agreementPct !== null ? (
          <span
            data-testid="review-agreement"
            className="shrink-0 text-xs tabular-nums text-muted-foreground"
          >
            {stats.agreementPct}% agree
          </span>
        ) : null}

        <span className="min-w-0 flex-1" />

        <button
          type="button"
          data-testid="toggle-raw-json"
          aria-pressed={rawJson}
          onClick={() => setRawJson((prev) => !prev)}
          className={cn(
            "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2.5 font-mono text-xs font-medium transition-colors",
            rawJson
              ? "border-border bg-state-active text-foreground"
              : "border-border bg-transparent text-muted-foreground hover:bg-state-hover hover:text-foreground",
          )}
        >
          <span>JSON</span>
        </button>

        <button
          type="button"
          data-testid="toggle-blind"
          aria-pressed={review.blind}
          onClick={() => void handleToggleBlind()}
          className={cn(
            "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors",
            review.blind
              ? "border-border bg-state-active text-foreground"
              : "border-border bg-transparent text-muted-foreground hover:bg-state-hover hover:text-foreground",
          )}
        >
          <Icon name={review.blind ? "EyeOff" : "Eye"} className="size-3.5" />
          <span>{review.blind ? "Blind: ON" : "Blind: OFF"}</span>
        </button>

        <button
          type="button"
          data-testid="send-feedback"
          disabled={sending}
          onClick={() => void handleSendFeedback()}
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
        >
          <span>Send feedback ({stats.reviewed})</span>
        </button>
      </header>

      {/* Main split: collapsible queue rail + center stage */}
      <div className="flex min-h-0 flex-1">
        {queueOpen ? (
          <aside
            data-testid="review-queue"
            aria-label="Row queue"
            className="flex w-[215px] shrink-0 flex-col border-r border-border bg-muted/15"
          >
            <div className="shrink-0 border-b border-border p-1.5">
              <div className="relative">
                <input
                  ref={searchRef}
                  type="search"
                  data-testid="queue-search"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setActiveIndex(0);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      setSearchQuery("");
                      e.currentTarget.blur();
                    }
                  }}
                  placeholder="Search rows…"
                  aria-label="Search rows"
                  className="h-7 w-full rounded border border-input bg-background px-2 pr-6 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                />
                {searchQuery ? (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => {
                      setSearchQuery("");
                      setActiveIndex(0);
                      searchRef.current?.focus();
                    }}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    <Icon name="X" className="size-3" />
                  </button>
                ) : null}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1 border-b border-border p-1.5">
              {(
                [
                  ["all", "All"],
                  ["flagged", hasAnyJudge ? "Disagreed" : "Failed"],
                  ["todo", "Todo"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  data-testid={`queue-filter-${value}`}
                  onClick={() => {
                    setFilter(value);
                    setActiveIndex(0);
                  }}
                  className={cn(
                    "flex-1 rounded px-1.5 py-1 text-[11px] font-medium transition-colors",
                    filter === value
                      ? "bg-state-active text-foreground"
                      : "text-muted-foreground hover:bg-state-hover hover:text-foreground",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="flex-1 overflow-y-auto p-1">
              {filteredRows.length === 0 ? (
                <div className="px-2 py-4 text-center text-xs text-muted-foreground">No rows</div>
              ) : (
                filteredRows.map((row, idx) => {
                  const v = review.verdicts[row.id];
                  const voted = hasHumanVerdict(v);
                  const rowBlind = isRowBlind(review.blind, v);
                  const agreement = !rowBlind ? rowAgreement(row, v, review.gradingMode) : null;
                  const norm = normalizeVerdict(v?.verdict, review.gradingMode);
                  const judgeNorm = !rowBlind ? normalizeVerdict(row.judge?.verdict, review.gradingMode) : null;

                  let dotClass = "bg-muted-foreground/30";
                  let dotStatus = "unreviewed";
                  if (voted) {
                    if (norm === "skip") {
                      dotClass = "bg-muted-foreground/60";
                      dotStatus = "skipped";
                    } else if (agreement === "disagreed" || norm === "fail") {
                      dotClass = "bg-amber-500";
                      dotStatus = agreement === "disagreed" ? "disagreed" : "failed";
                    } else {
                      dotClass = "bg-emerald-500";
                      dotStatus = agreement === "agreed" ? "agreed" : "voted";
                    }
                  } else if (!rowBlind && judgeNorm) {
                    dotClass = judgeNorm === "fail" ? "bg-amber-500/70" : "bg-sky-500/70";
                    dotStatus = `judge-${judgeNorm}`;
                  }

                  const selected = activeRow?.id === row.id;
                  return (
                    <button
                      key={row.id}
                      type="button"
                      data-testid={`queue-row-${row.id}`}
                      onClick={() => setActiveIndex(idx)}
                      className={cn(
                        "flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left text-xs transition-colors",
                        selected
                          ? "bg-state-active font-medium text-foreground"
                          : "text-muted-foreground hover:bg-state-hover hover:text-foreground",
                      )}
                    >
                      <span className="shrink-0 font-mono text-[11px] opacity-80">{row.id}</span>
                      <span className="min-w-0 flex-1 truncate">{row.label}</span>
                      <span
                        data-testid={`queue-dot-${row.id}`}
                        data-status={dotStatus}
                        className={cn("size-2 shrink-0 rounded-full", dotClass)}
                      />
                    </button>
                  );
                })
              )}
            </div>
          </aside>
        ) : null}

        {/* Data-aware center stage */}
        <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {!activeRow ? (
            <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
              No rows match this filter
            </div>
          ) : (
            <>
              {!activeRowBlind ? (
                <JudgeBanner row={activeRow} verdict={activeVerdict} mode={review.gradingMode} />
              ) : null}

              {activeRow.prompt ? (
                <div
                  data-testid="row-prompt"
                  className="shrink-0 border-b border-border bg-muted/20 px-4 py-2.5 text-xs text-foreground"
                >
                  <span className="mr-2 font-medium text-muted-foreground">Prompt</span>
                  <span className="whitespace-pre-wrap">{activeRow.prompt}</span>
                </div>
              ) : null}

              {/* Raw JSON inspector (blind-safe: strips judge/model labels while row is blind) */}
              {rawJson ? (
                <div data-testid="stage-raw-json" className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  <div className="flex h-9 shrink-0 items-center justify-between border-b border-border bg-muted/15 px-3 text-xs">
                    <span className="font-mono text-[11px] text-muted-foreground">
                      {activeRow.id}
                      {activeRowBlind ? " · blind fields redacted" : ""}
                    </span>
                    <button
                      type="button"
                      data-testid="copy-raw-json"
                      onClick={() => {
                        const payload = formatRowForRawJson(activeRow, activeRowBlind);
                        void navigator.clipboard?.writeText(payload).then(
                          () => toast.success("Copied JSON"),
                          () => toast.error("Copy failed"),
                        );
                      }}
                      className="inline-flex h-6 items-center gap-1 rounded border border-border px-2 text-[11px] text-muted-foreground hover:bg-state-hover hover:text-foreground"
                    >
                      <Icon name="Copy" className="size-3" />
                      <span>Copy</span>
                    </button>
                  </div>
                  <pre className="flex-1 overflow-auto p-4 font-mono text-xs leading-relaxed text-foreground">
                    {formatRowForRawJson(activeRow, activeRowBlind)}
                  </pre>
                </div>
              ) : null}

              {/* Stage: pair */}
              {!rawJson && review.stage === "pair" ? (
                <div data-testid="stage-pair" className="grid min-h-0 flex-1 grid-cols-2 divide-x divide-border">
                  <section className="flex min-h-0 flex-col overflow-hidden">
                    <div className="flex h-9 shrink-0 items-center justify-between border-b border-border bg-muted/15 px-3 text-xs font-medium">
                      <span data-testid="candidate-a-label">
                        {activeRowBlind ? "Candidate A" : activeRow.a?.label || "Candidate A"}
                      </span>
                      <span className="font-mono text-[11px] text-muted-foreground">A</span>
                    </div>
                    <CandidateContent
                      candidate={activeRow.a}
                      altLabel={activeRowBlind ? "Candidate A" : activeRow.a?.label || "Candidate A"}
                      onZoomImage={(url, alt) => setZoomImage({ url, alt })}
                    />
                  </section>

                  <section className="flex min-h-0 flex-col overflow-hidden">
                    <div className="flex h-9 shrink-0 items-center justify-between border-b border-border bg-muted/15 px-3 text-xs font-medium">
                      <span data-testid="candidate-b-label">
                        {activeRowBlind ? "Candidate B" : activeRow.b?.label || "Candidate B"}
                      </span>
                      <span className="font-mono text-[11px] text-muted-foreground">B</span>
                    </div>
                    <CandidateContent
                      candidate={activeRow.b}
                      altLabel={activeRowBlind ? "Candidate B" : activeRow.b?.label || "Candidate B"}
                      onZoomImage={(url, alt) => setZoomImage({ url, alt })}
                    />
                  </section>
                </div>
              ) : null}

              {/* Stage: transcript */}
              {!rawJson && review.stage === "transcript" ? (
                <div data-testid="stage-transcript" className="flex-1 space-y-2.5 overflow-y-auto p-4">
                  {(activeRow.steps ?? []).map((step) => {
                    const pinned = (activeVerdict?.stepComments ?? [])
                      .map((sc, originalIndex) => ({ ...sc, originalIndex }))
                      .filter((sc) => sc.stepIndex === step.index);
                    const isError = Boolean(step.error);
                    return (
                      <div
                        key={step.index}
                        data-testid={`transcript-step-${step.index}`}
                        className={cn(
                          "rounded-lg border p-3 text-xs",
                          isError
                            ? "border-red-500/50 bg-red-500/5"
                            : "border-border bg-card/50",
                        )}
                      >
                        <div className="mb-1.5 flex items-center gap-2">
                          <span className="font-mono text-[11px] text-muted-foreground">
                            #{step.index + 1}
                          </span>
                          <span
                            className={cn(
                              "rounded px-1.5 py-0.5 text-[11px] font-medium uppercase",
                              isError
                                ? "bg-red-500/15 text-red-600 dark:text-red-300"
                                : "bg-muted text-foreground",
                            )}
                          >
                            {step.role}
                          </span>
                          {step.name ? (
                            <span className="font-mono text-[11px] font-medium text-foreground">
                              {step.name}
                            </span>
                          ) : null}
                          {step.latencyMs !== undefined ? (
                            <span className="tabular-nums text-[11px] text-muted-foreground">
                              {step.latencyMs}ms
                            </span>
                          ) : null}
                          <span className="flex-1" />
                          <button
                            type="button"
                            data-testid={`pin-step-${step.index}`}
                            onClick={() => {
                              setPinStepIndex((prev) => (prev === step.index ? null : step.index));
                              setPinDraft("");
                            }}
                            className="inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] text-muted-foreground hover:bg-state-hover hover:text-foreground"
                          >
                            <Icon name="Pin" className="size-3" />
                            <span>Pin note</span>
                          </button>
                        </div>

                        {step.text ? (
                          <div className="whitespace-pre-wrap text-sm leading-relaxed text-foreground">
                            {step.text}
                          </div>
                        ) : null}
                        {step.args ? (
                          <pre className="mt-1.5 overflow-x-auto rounded bg-muted/40 p-2 font-mono text-[11px] text-foreground">
                            {step.args}
                          </pre>
                        ) : null}
                        {step.output ? (
                          <pre className="mt-1.5 overflow-x-auto rounded bg-muted/30 p-2 font-mono text-[11px] text-muted-foreground">
                            {step.output}
                          </pre>
                        ) : null}
                        {step.error ? (
                          <div className="mt-1.5 rounded bg-red-500/10 px-2 py-1 font-mono text-[11px] text-red-600 dark:text-red-300">
                            {step.error}
                          </div>
                        ) : null}

                        {pinned.length > 0 ? (
                          <div className="mt-2 space-y-1 border-t border-border/60 pt-2">
                            {pinned.map((sc) => (
                              <div
                                key={`${sc.stepIndex}-${sc.originalIndex}`}
                                data-testid={`step-comment-${sc.stepIndex}`}
                                className="flex items-start gap-2 rounded bg-amber-500/10 px-2 py-1 text-xs text-foreground"
                              >
                                <span className="shrink-0 font-mono text-[11px] font-medium text-amber-700 dark:text-amber-300">
                                  @step #{sc.stepIndex + 1}
                                </span>
                                <span className="min-w-0 flex-1 whitespace-pre-wrap">{sc.text}</span>
                                <button
                                  type="button"
                                  aria-label="Remove pinned note"
                                  onClick={() => removeStepComment(sc.originalIndex)}
                                  className="text-muted-foreground hover:text-foreground"
                                >
                                  <Icon name="X" className="size-3" />
                                </button>
                              </div>
                            ))}
                          </div>
                        ) : null}

                        {pinStepIndex === step.index ? (
                          <div className="mt-2 flex items-center gap-1.5">
                            <input
                              type="text"
                              data-testid={`pin-step-input-${step.index}`}
                              value={pinDraft}
                              onChange={(e) => setPinDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  addStepComment(step.index);
                                } else if (e.key === "Escape") {
                                  setPinStepIndex(null);
                                }
                              }}
                              placeholder={`Note on @step #${step.index + 1}…`}
                              autoFocus
                              className="h-7 flex-1 rounded border border-input bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                            />
                            <button
                              type="button"
                              data-testid={`pin-step-save-${step.index}`}
                              onClick={() => addStepComment(step.index)}
                              className="h-7 rounded bg-primary px-2.5 text-xs font-medium text-primary-foreground"
                            >
                              Pin
                            </button>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}

              {/* Stage: single */}
              {!rawJson && review.stage === "single" ? (
                <div
                  data-testid="stage-single"
                  className={cn(
                    "grid min-h-0 flex-1 divide-border",
                    activeRow.reference ? "grid-cols-2 divide-x" : "grid-cols-1",
                  )}
                >
                  <section className="flex min-h-0 flex-col overflow-hidden">
                    <div className="flex h-9 shrink-0 items-center justify-between border-b border-border bg-muted/15 px-3 text-xs font-medium">
                      <span data-testid="single-output-label">
                        {activeRowBlind || !activeRow.output?.label
                          ? "Output"
                          : `Output · ${activeRow.output.label}`}
                      </span>
                    </div>
                    <CandidateContent
                      candidate={activeRow.output}
                      altLabel={activeRowBlind ? "Item preview" : activeRow.output?.label || "Item preview"}
                      onZoomImage={(url, alt) => setZoomImage({ url, alt })}
                    />
                  </section>

                  {activeRow.reference ? (
                    <section className="flex min-h-0 flex-col overflow-hidden">
                      <div className="flex h-9 shrink-0 items-center justify-between border-b border-border bg-muted/15 px-3 text-xs font-medium">
                        <span>{activeRow.reference.label || "Reference"}</span>
                      </div>
                      <CandidateContent
                        candidate={activeRow.reference}
                        altLabel={activeRow.reference.label || "Reference"}
                        onZoomImage={(url, alt) => setZoomImage({ url, alt })}
                      />
                    </section>
                  ) : null}
                </div>
              ) : null}

              {/* Stage: custom */}
              {!rawJson && review.stage === "custom" ? (
                <div data-testid="stage-custom" className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  <CustomStageFrame
                    rendererHtml={review.rendererHtml ?? ""}
                    row={activeRow}
                    blind={activeRowBlind}
                  />
                </div>
              ) : null}
            </>
          )}
        </main>
      </div>

      {/* Bottom keyboard dock (generous padding, larger verdict buttons, multi-line notes + Talk dictation, tucked Tags popover) */}
      <footer className="shrink-0 border-t border-border bg-card/50 px-5 py-3.5">
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {review.gradingMode === "pairwise" ? (
              <>
                {(
                  [
                    ["a", "A wins", "A"],
                    ["tie", "Tie", "T"],
                    ["b", "B wins", "B"],
                    ["skip", "Skip", "S"],
                  ] as const
                ).map(([value, label, shortcut]) => (
                  <button
                    key={value}
                    type="button"
                    data-testid={`verdict-${value}`}
                    aria-pressed={currentVerdictNorm === value}
                    disabled={!activeRow}
                    onClick={() => castVerdict(value)}
                    className={cn(
                      "inline-flex h-9 items-center gap-2 rounded-md border px-4 text-sm font-medium transition-colors disabled:opacity-50",
                      currentVerdictNorm === value
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border bg-background text-foreground hover:bg-state-hover",
                    )}
                  >
                    <span>{label}</span>
                    <kbd className="rounded bg-black/10 px-1.5 py-0.5 font-mono text-[11px] dark:bg-white/10">
                      {shortcut}
                    </kbd>
                  </button>
                ))}
              </>
            ) : null}

            {review.gradingMode === "binary" ? (
              <>
                {(
                  [
                    ["pass", "Pass", "P"],
                    ["fail", "Fail", "F"],
                    ["skip", "Skip", "S"],
                  ] as const
                ).map(([value, label, shortcut]) => (
                  <button
                    key={value}
                    type="button"
                    data-testid={`verdict-${value}`}
                    aria-pressed={currentVerdictNorm === value}
                    disabled={!activeRow}
                    onClick={() => castVerdict(value)}
                    className={cn(
                      "inline-flex h-9 items-center gap-2 rounded-md border px-4 text-sm font-medium transition-colors disabled:opacity-50",
                      currentVerdictNorm === value
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border bg-background text-foreground hover:bg-state-hover",
                    )}
                  >
                    <span>{label}</span>
                    <kbd className="rounded bg-black/10 px-1.5 py-0.5 font-mono text-[11px] dark:bg-white/10">
                      {shortcut}
                    </kbd>
                  </button>
                ))}
              </>
            ) : null}

            {review.gradingMode === "rubric" ? (
              <>
                {(["1", "2", "3", "4", "5"] as const).map((score) => (
                  <button
                    key={score}
                    type="button"
                    data-testid={`verdict-${score}`}
                    aria-pressed={currentVerdictNorm === score}
                    disabled={!activeRow}
                    onClick={() => castVerdict(score)}
                    className={cn(
                      "inline-flex h-9 min-w-10 items-center justify-center rounded-md border px-4 text-sm font-medium tabular-nums transition-colors disabled:opacity-50",
                      currentVerdictNorm === score
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border bg-background text-foreground hover:bg-state-hover",
                    )}
                  >
                    {score}
                  </button>
                ))}
                <button
                  type="button"
                  data-testid="verdict-skip"
                  aria-pressed={currentVerdictNorm === "skip"}
                  disabled={!activeRow}
                  onClick={() => castVerdict("skip")}
                  className={cn(
                    "inline-flex h-9 items-center gap-2 rounded-md border px-4 text-sm font-medium transition-colors disabled:opacity-50",
                    currentVerdictNorm === "skip"
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-background text-foreground hover:bg-state-hover",
                  )}
                >
                  <span>Skip</span>
                  <kbd className="rounded bg-black/10 px-1.5 py-0.5 font-mono text-[11px] dark:bg-white/10">
                    S
                  </kbd>
                </button>
              </>
            ) : null}

            <span className="min-w-0 flex-1" />

            {/* Tucked-away Tags popover button on the right side of the dock */}
            <div ref={tagsPopoverRef} className="relative">
              <button
                type="button"
                data-testid="tags-toggle"
                aria-expanded={tagsOpen}
                disabled={!activeRow}
                onClick={() => setTagsOpen((prev) => !prev)}
                className={cn(
                  "inline-flex h-9 items-center gap-1.5 rounded-md border px-3 text-xs font-medium transition-colors disabled:opacity-50",
                  activeTags.length > 0
                    ? "border-border bg-state-active text-foreground"
                    : "border-border/70 bg-transparent text-muted-foreground hover:bg-state-hover hover:text-foreground",
                )}
              >
                <Icon name="Tag" className="size-3.5" />
                <span>{activeTags.length > 0 ? `Tags (${activeTags.length})` : "Tags"}</span>
              </button>

              {tagsOpen ? (
                <div
                  data-testid="tags-popover"
                  className="absolute right-0 bottom-11 z-30 w-72 rounded-lg border border-border bg-popover p-3 shadow-lg"
                >
                  <div className="mb-2 flex flex-wrap gap-1.5">
                    {review.tags.length === 0 ? (
                      <span className="text-xs text-muted-foreground">No tags yet</span>
                    ) : (
                      review.tags.map((tag) => {
                        const selected = activeTags.includes(tag);
                        return (
                          <button
                            key={tag}
                            type="button"
                            data-testid={`tag-chip-${tag}`}
                            aria-pressed={selected}
                            onClick={() => toggleTag(tag)}
                            className={cn(
                              "rounded-full border px-2.5 py-0.5 text-xs transition-colors",
                              selected
                                ? "border-primary bg-primary/15 font-medium text-foreground"
                                : "border-border bg-background text-muted-foreground hover:bg-state-hover hover:text-foreground",
                            )}
                          >
                            {tag}
                          </button>
                        );
                      })
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      data-testid="new-tag-input"
                      value={newTag}
                      onChange={(e) => setNewTag(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          addNewTag();
                        }
                      }}
                      placeholder="+ tag"
                      className="h-7 flex-1 rounded border border-input bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                    />
                    <button
                      type="button"
                      data-testid="new-tag-add"
                      onClick={addNewTag}
                      className="h-7 rounded border border-border px-2 text-xs font-medium text-foreground hover:bg-state-hover"
                    >
                      Add
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          </div>

          {/* Multi-line notes textarea with Talk dictation */}
          <div
            ref={noteFieldRef}
            {...(activeRow
              ? {
                  [TALK_FIELD_ATTR]: fieldKey,
                  [TALK_FIELD_LABEL_ATTR]: `${review.title} · ${activeRow.id}`,
                }
              : {})}
            className="relative"
          >
            <textarea
              ref={commentRef}
              data-testid="row-comment-input"
              rows={3}
              disabled={!activeRow}
              value={commentDraft}
              placeholder="Notes… (C)"
              aria-label="Notes"
              onChange={(event) => {
                const text = event.target.value;
                setCommentDraft(text);
                if (activeRow) scheduleCommentSave(activeRow.id, text);
              }}
              onBlur={() => {
                if (activeRow) {
                  if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
                  void persistVerdict(activeRow.id, { comment: commentDraft });
                }
              }}
              className="block min-h-[68px] w-full resize-y rounded-md border border-input bg-background py-2 pr-10 pl-3 text-sm leading-5 text-foreground placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50"
            />
            {activeRow && talk.mode !== "unavailable" ? (
              <button
                type="button"
                data-testid="dictate-note-btn"
                aria-label={dictateLabel}
                aria-pressed={recording}
                title={talk.mode === "elsewhere" ? "Talk is busy with another recording." : dictateLabel}
                disabled={working || talk.mode === "elsewhere"}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => toggleTalk(fieldKey)}
                className="absolute top-2 right-2 flex size-7 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:opacity-50"
              >
                <Icon
                  name={recording && !working ? "Square" : "Mic"}
                  className={cn("size-4", working ? "animate-pulse" : recording && "text-red-500")}
                />
              </button>
            ) : null}
          </div>
        </div>
      </footer>

      {/* Image click-to-zoom lightbox */}
      {zoomImage ? (
        <div
          data-testid="image-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="Image preview"
          onClick={() => setZoomImage(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6"
        >
          <img
            src={zoomImage.url}
            alt={zoomImage.alt}
            onClick={(e) => e.stopPropagation()}
            className="max-h-full max-w-full rounded-md object-contain shadow-2xl"
          />
          <button
            type="button"
            aria-label="Close preview"
            onClick={() => setZoomImage(null)}
            className="absolute top-4 right-4 flex size-9 items-center justify-center rounded-full bg-black/60 text-white hover:bg-black/80"
          >
            <Icon name="X" className="size-5" />
          </button>
        </div>
      ) : null}
    </div>
  );
}

export default DatasetReviewView;
