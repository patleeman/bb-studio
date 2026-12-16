import { useEffect, useState } from "react";
import type { TimelineRow } from "@bb/server-contract";

export const TIMELINE_TRANSITION_HOLD_MS = 200;

export const TIMELINE_TRANSITION_CLASSNAME =
  "flex-1 pointer-events-none opacity-60 transition-opacity duration-150";

export interface RetainedTimelineState {
  didHoldExpire: boolean;
  retainedRows: TimelineRow[];
  retainedThreadId: string | null;
  showRetained: boolean;
}

interface LastLoadedTimeline {
  threadId: string;
  rows: TimelineRow[];
}

export function useRetainedTimelineRows({
  hasCustomLoading,
  isPending,
  rows,
  threadId,
}: {
  hasCustomLoading: boolean;
  isPending: boolean;
  rows: TimelineRow[];
  threadId: string;
}): RetainedTimelineState {
  const [lastLoaded, setLastLoaded] = useState<LastLoadedTimeline | null>(() =>
    !isPending && rows.length > 0 ? { threadId, rows } : null,
  );

  let effectiveLastLoaded = lastLoaded;
  if (!isPending) {
    const next = rows.length > 0 ? { threadId, rows } : null;
    const nextThreadId = next !== null ? next.threadId : null;
    const prevThreadId = lastLoaded !== null ? lastLoaded.threadId : null;
    const nextRows = next !== null ? next.rows : null;
    const prevRows = lastLoaded !== null ? lastLoaded.rows : null;
    if (nextThreadId !== prevThreadId || nextRows !== prevRows) {
      effectiveLastLoaded = next;
      setLastLoaded(next);
    }
  }

  const canHold =
    isPending &&
    !hasCustomLoading &&
    effectiveLastLoaded !== null &&
    effectiveLastLoaded.threadId !== threadId;

  const [expiredForThreadId, setExpiredForThreadId] = useState<string | null>(
    null,
  );
  if (!isPending && expiredForThreadId !== null) {
    setExpiredForThreadId(null);
  }

  useEffect(() => {
    if (!canHold) {
      return;
    }
    const timer = window.setTimeout(() => {
      setLastLoaded(null);
      setExpiredForThreadId(threadId);
    }, TIMELINE_TRANSITION_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [canHold, threadId]);

  const didHoldExpire = isPending && expiredForThreadId === threadId;
  const showRetained = canHold && !didHoldExpire;
  return {
    didHoldExpire,
    retainedRows: showRetained ? (effectiveLastLoaded?.rows ?? []) : [],
    retainedThreadId: showRetained
      ? (effectiveLastLoaded?.threadId ?? null)
      : null,
    showRetained,
  };
}
