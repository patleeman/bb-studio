import { useCallback, useState, useSyncExternalStore } from "react";
import { useLatestRef } from "@bb/shared-ui/hooks/use-latest-ref";
import type { ScrollPositionKeeper } from "./scroll-position-keeper.js";

export function useThreadScrollPositionKeeper(
  threadId: string | undefined,
  createKeeper: () => ScrollPositionKeeper,
): {
  positionKeeper: ScrollPositionKeeper;
  isCurrentThread: (candidateThreadId: string | undefined) => boolean;
} {
  const latestThreadIdRef = useLatestRef(threadId);
  const isCurrentThread = useCallback(
    (candidateThreadId: string | undefined) =>
      latestThreadIdRef.current === candidateThreadId,
    [latestThreadIdRef],
  );
  const [state, setState] = useState(() => ({
    threadId,
    keeper: createKeeper(),
  }));
  if (state.threadId !== threadId) {
    const keeper = createKeeper();
    setState({ threadId, keeper });
    return { positionKeeper: keeper, isCurrentThread };
  }
  return { positionKeeper: state.keeper, isCurrentThread };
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
