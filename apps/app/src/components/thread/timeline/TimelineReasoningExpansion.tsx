import { useThreadReasoningOverrides } from "./timeline-reasoning-expansion.fork";
import {
  createContext,
  useCallback,
  useContext,
  useState,
  type ReactNode,
} from "react";

const ReasoningExpansionContext = createContext<Map<string, boolean> | null>(
  null,
);

export function TimelineReasoningExpansionProvider({
  children,
  threadId,
}: {
  children: ReactNode;
  threadId?: string;
}) {
  const overrides = useThreadReasoningOverrides(threadId);
  return (
    <ReasoningExpansionContext.Provider value={overrides}>
      {children}
    </ReasoningExpansionContext.Provider>
  );
}

export function useTimelineReasoningExpansion(key: string | undefined) {
  const overrides = useContext(ReasoningExpansionContext);
  const [state, setState] = useState<{
    overrides: Map<string, boolean> | null;
    key: string | undefined;
    expanded: boolean | null;
  }>(() => ({
    overrides,
    key,
    expanded: key === undefined ? null : (overrides?.get(key) ?? null),
  }));
  let expanded = state.expanded;
  if (state.overrides !== overrides || state.key !== key) {
    expanded = key === undefined ? null : (overrides?.get(key) ?? null);
    setState({ overrides, key, expanded });
  }
  const setOverride = useCallback(
    (value: boolean) => {
      if (key !== undefined) overrides?.set(key, value);
      setState({ overrides, key, expanded: value });
    },
    [key, overrides],
  );
  return [expanded, setOverride] as const;
}
