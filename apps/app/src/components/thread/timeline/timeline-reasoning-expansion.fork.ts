import { useRef } from "react";

interface ThreadOverridesState {
  threadId: string | undefined;
  map: Map<string, boolean>;
}

export function useThreadReasoningOverrides(
  threadId?: string,
): Map<string, boolean> {
  "use no memo";
  const stateRef = useRef<ThreadOverridesState | null>(null);
  if (stateRef.current === null || stateRef.current.threadId !== threadId) {
    stateRef.current = {
      threadId,
      map: new Map<string, boolean>(),
    };
  }
  return stateRef.current.map;
}
