import { useState } from "react";

interface ThreadOverridesState {
  threadId: string | undefined;
  map: Map<string, boolean>;
}

export function useThreadReasoningOverrides(
  threadId?: string,
): Map<string, boolean> {
  const [state, setState] = useState<ThreadOverridesState>(() => ({
    threadId,
    map: new Map<string, boolean>(),
  }));
  if (state.threadId !== threadId) {
    const next: ThreadOverridesState = {
      threadId,
      map: new Map<string, boolean>(),
    };
    setState(next);
    return next.map;
  }
  return state.map;
}
