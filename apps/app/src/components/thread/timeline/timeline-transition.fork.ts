import { useEffect, useRef, useState } from "react";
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
  "use no memo";
  const lastLoadedRef = useRef<LastLoadedTimeline | null>(
    !isPending && rows.length > 0 ? { threadId, rows } : null,
  );

  if (!isPending) {
    lastLoadedRef.current = rows.length > 0 ? { threadId, rows } : null;
  }

  const effectiveLastLoaded = lastLoadedRef.current;
  const canHold =
    isPending &&
    !hasCustomLoading &&
    effectiveLastLoaded !== null &&
    effectiveLastLoaded.threadId !== threadId;

  const [expiredForThreadId, setExpiredForThreadId] = useState<string | null>(
    null,
  );

  useEffect(() => {
    if (!isPending && expiredForThreadId !== null) {
      setExpiredForThreadId(null);
    }
  }, [expiredForThreadId, isPending]);

  useEffect(() => {
    if (!canHold) {
      return;
    }
    const timer = window.setTimeout(() => {
      lastLoadedRef.current = null;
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
