import { useCallback, useRef, useSyncExternalStore } from "react";
import { useLatestRef } from "@bb/shared-ui/hooks/use-latest-ref";
import type { ScrollPositionKeeper } from "./scroll-position-keeper.js";

export function useThreadScrollPositionKeeper(
  threadId: string | undefined,
  createKeeper: () => ScrollPositionKeeper,
): {
  positionKeeper: ScrollPositionKeeper;
  isCurrentThread: (candidateThreadId: string | undefined) => boolean;
} {
  "use no memo";
  const latestThreadIdRef = useLatestRef(threadId);
  const isCurrentThread = useCallback(
    (candidateThreadId: string | undefined) =>
      latestThreadIdRef.current === candidateThreadId,
    [latestThreadIdRef],
  );
  const stateRef = useRef<{
    threadId: string | undefined;
    keeper: ScrollPositionKeeper;
  } | null>(null);
  if (stateRef.current === null || stateRef.current.threadId !== threadId) {
    stateRef.current = { threadId, keeper: createKeeper() };
  }
  return { positionKeeper: stateRef.current.keeper, isCurrentThread };
}

export function useScrollPositionKeeperAttached(
  positionKeeper: ScrollPositionKeeper,
): boolean {
  const subscribe = useCallback(
    (listener: () => void) => positionKeeper.subscribe(listener),
    [positionKeeper],
  );
  const getSnapshot = useCallback(
    () => positionKeeper.isAttached(),
    [positionKeeper],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
