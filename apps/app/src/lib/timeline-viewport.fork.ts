import { useState } from "react";
import type { TimelineViewportStore } from "./timeline-viewport";

export function useThreadTimelineViewportStore(
  threadId: string,
  createStore: () => TimelineViewportStore,
): TimelineViewportStore {
  const [state, setState] = useState(() => ({
    threadId,
    store: createStore(),
  }));
  if (state.threadId !== threadId) {
    const store = createStore();
    setState({ threadId, store });
    return store;
  }
  return state.store;
}
