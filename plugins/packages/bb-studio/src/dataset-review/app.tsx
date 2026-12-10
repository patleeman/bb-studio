// Frontend directive card (`::review{id="rev_…"}`) and plugin app registration for dataset_review.
import { useCallback, useEffect, useState, type MouseEvent } from "react";
import { useBbNavigate, useRpc, type JsonValue, type PluginAppBuilder, type PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../contract";
import { CHAT_CARD, CHAT_CARD_HEAD, Icon, remember } from "../kit/app/index";
import { member, workbenchOf } from "../kit/app/host-sdk";
import { requestThreadTab } from "../kit/app/thread-panel";
import { cn } from "../kit/ui/index";
import { clickModifiers } from "../links/open";
import { howFor, secondPane } from "../links/router";
import { STUDIO_PLUGIN } from "../tab-kinds";
import { requestPageTab } from "../ui/page-tab-requests";
import { itemParams, STUDIO_TAB } from "../ui/studio-tab/model";
import { openStudioTab, pageWorkbenchOf } from "../ui/tab-open";
import {
  computeReviewStats,
  isReviewId,
  reviewHref,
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
export function ReviewCard({ attributes, message }: PluginMessageDirectiveProps) {
  const navigate = useBbNavigate();
  const id = attributes.id ?? "";
  const valid = isReviewId(id);
  const review = useReviewSummary(valid ? id : "");

  const openReview = useCallback(
    async (event?: MouseEvent) => {
      if (!review) return;
      const href = reviewHref(review.id);
      const subPath = `${REVIEWS_SUBPATH}/${encodeURIComponent(review.id)}`;
      const title = review.title.trim() || "Dataset review";
      const how = howFor(clickModifiers(event));

      if (how === "window") {
        const popOut = member(navigate, "experimental_popOut");
        if (typeof popOut === "function") {
          const popped = await Promise.resolve(
            (popOut as (options: { path: string; title?: string }) => Promise<boolean>).call(navigate, { path: href, title }),
          ).catch(() => false);
          if (popped) return;
        }
        navigate.toPluginPanel("studio", { subPath });
        return;
      }

      const threadId = message?.threadId ?? null;
      const wb = threadId ? workbenchOf(navigate, threadId) : null;
      const pane = how === "secondPane" ? secondPane(wb ?? (threadId ? null : pageWorkbenchOf(navigate))) : undefined;
      const opened = await openStudioTab(
        {
          pluginId: STUDIO_PLUGIN,
          tabId: STUDIO_TAB,
          params: itemParams("review", review.id) as JsonValue,
          title,
        },
        { threadId, ...(pane !== undefined ? { pane } : {}) },
        {
          workbench: (tid) => workbenchOf(navigate, tid),
          pageWorkbench: () => pageWorkbenchOf(navigate),
          requestThreadTab,
          requestPageTab,
          noteOpened: () => {},
        },
      );
      if (!opened) {
        navigate.toPluginPanel("studio", { subPath });
      }
    },
    [message?.threadId, navigate, review],
  );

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
          onClick={(event) => {
            void openReview(event);
          }}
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
