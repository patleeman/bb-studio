import { useCallback, useRef, useState } from "react";

export function useRefTracker<T>(
  init: () => T,
): [{ current: T }, (updater: (current: T) => T) => void] {
  const [, setVersion] = useState(0);
  const ref = useRef<T | null>(null);
  if (ref.current === null) {
    ref.current = init();
  }
  const update = useCallback((updater: (current: T) => T) => {
    const next = updater(ref.current as T);
    if (next === ref.current) {
      return;
    }
    ref.current = next;
    setVersion((version) => version + 1);
  }, []);
  return [ref as { current: T }, update];
}
