import { useEffect, useState } from "react";
import type { ThreadResponse } from "@bb/server-contract";

export const THREAD_TRANSITION_HOLD_MS = 250;

export interface TransitionalThreadResult {
  displayThread: ThreadResponse | undefined;
  isTransitioning: boolean;
}

export function useTransitionalThread({
  isLoading,
  thread,
  threadId,
}: {
  isLoading: boolean;
  thread: ThreadResponse | undefined;
  threadId: string;
}): TransitionalThreadResult {
  const [lastThread, setLastThread] = useState<ThreadResponse | null>(
    () => thread ?? null,
  );

  let effectiveLastThread = lastThread;
  if (thread !== undefined && thread !== lastThread) {
    effectiveLastThread = thread;
    setLastThread(thread);
  }

  const canHold =
    thread === undefined &&
    isLoading &&
    effectiveLastThread !== null &&
    effectiveLastThread.id !== threadId;

  const [expiredForThreadId, setExpiredForThreadId] = useState<string | null>(
    null,
  );
  if (!canHold && expiredForThreadId !== null) {
    setExpiredForThreadId(null);
  }

  useEffect(() => {
    if (!canHold) {
      return;
    }
    const timer = window.setTimeout(() => {
      setLastThread(null);
      setExpiredForThreadId(threadId);
    }, THREAD_TRANSITION_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [canHold, threadId]);

  if (canHold && expiredForThreadId !== threadId && effectiveLastThread) {
    return {
      displayThread: effectiveLastThread,
      isTransitioning: true,
    };
  }

  return {
    displayThread: thread,
    isTransitioning: false,
  };
}
