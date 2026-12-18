import { useRef } from "react";
import type { TimelineViewportStore } from "./timeline-viewport";

export function useThreadTimelineViewportStore(
  threadId: string,
  createStore: () => TimelineViewportStore,
): TimelineViewportStore {
  "use no memo";
  const stateRef = useRef<{
    threadId: string;
    store: TimelineViewportStore;
  } | null>(null);
  if (stateRef.current === null || stateRef.current.threadId !== threadId) {
    stateRef.current = { threadId, store: createStore() };
  }
  return stateRef.current.store;
}

export function useStableStringSet(
  next: ReadonlySet<string>,
): ReadonlySet<string> {
  "use no memo";
  const prevRef = useRef<ReadonlySet<string> | null>(null);
  const prev = prevRef.current;
  if (prev !== null && prev.size === next.size) {
    let equal = true;
    for (const id of next) {
      if (!prev.has(id)) {
        equal = false;
        break;
      }
    }
    if (equal) {
      return prev;
    }
  }
  prevRef.current = next;
  return next;
}
