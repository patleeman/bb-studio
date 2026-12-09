// Frontend directive card (`::review{id="rev_…"}`) and plugin app registration for dataset_review.
import { useEffect, useState } from "react";
import { useBbNavigate, useRpc, type PluginAppBuilder, type PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../contract";
import { CHAT_CARD, CHAT_CARD_HEAD, Icon, remember } from "../kit/app/index";
import { cn } from "../kit/ui/index";
import {
  computeReviewStats,
  isReviewId,
  REVIEWS_SUBPATH,
  stageModeBadge,
  type DatasetReviewView,
} from "./shared";

function useReviewSummary(reviewId: string): DatasetReviewView | null | undefined {
  const rpc = useRpc<typeof rpcContract>();
  const [review, setReview] = useState<DatasetReviewView | null | undefined>(undefined);

  useEffect(() => {
    if (!isReviewId(reviewId)) {
      setReview(null);
      return;
    }
    let cancelled = false;
    rpc
      .call("datasetReview.get", { reviewId })
      .then((res) => {
        if (!cancelled) setReview(res.review);
      })
      .catch(() => {
        if (!cancelled) setReview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [reviewId, rpc]);

  return remember(`review:${reviewId}`, review);
}

/** `::review{id="rev_…"}` card in chat replies. */
export function ReviewCard({ attributes }: PluginMessageDirectiveProps) {
  const navigate = useBbNavigate();
  const id = attributes.id ?? "";
  const valid = isReviewId(id);
  const review = useReviewSummary(valid ? id : "");

  if (!valid || review === null) {
    return (
      <div data-studio-card="" className={cn(CHAT_CARD, "flex-row items-center gap-2 px-3 py-2 text-sm text-muted-foreground")}>
        <Icon name="ListChecks" className="size-4 shrink-0" />
        <span>Review not found</span>
      </div>
    );
  }

  if (!review) {
    return (
      <div data-studio-card="" className={cn(CHAT_CARD, "flex-row items-center gap-2 px-3 py-2.5 text-sm text-muted-foreground")}>
        <Icon name="ListChecks" className="size-4 shrink-0" />
        <span>Loading review…</span>
      </div>
    );
  }

  const stats = computeReviewStats(review.rows, review.verdicts, review.gradingMode);
  const badge = stageModeBadge(review.stage, review.gradingMode, review.rows);
  const subPath = `${REVIEWS_SUBPATH}/${encodeURIComponent(review.id)}`;

  return (
    <div data-studio-card="" data-testid="dataset-review-card" className={CHAT_CARD}>
      <div data-studio-card-head="" className={cn(CHAT_CARD_HEAD, "gap-2.5 py-2.5")}>
        <Icon name="ListChecks" className="size-4 shrink-0 text-muted-foreground" />
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <span data-studio-card-title="" className="truncate text-sm font-medium text-foreground">
            {review.title}
          </span>
          <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
            {badge}
          </span>
          <span className="text-xs tabular-nums text-muted-foreground">
            {stats.reviewed}/{stats.total}
          </span>
        </div>
        <button
          type="button"
          data-testid="open-review-btn"
          onClick={() => navigate.toPluginPanel("studio", { subPath })}
          className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground hover:opacity-90"
        >
          <span>Open Review</span>
          <Icon name="ArrowUpRight" className="size-3.5" />
        </button>
      </div>
    </div>
  );
}

export function registerDatasetReviewApp(app: PluginAppBuilder): void {
  app.slots.messageDirective({ id: "review", component: ReviewCard });
}
