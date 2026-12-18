import { useCallback, useRef, useState } from "react";

export function useRefTracker<T>(
  init: () => T,
): [T, (updater: (current: T) => T) => void, (next: T) => void] {
  "use no memo";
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
  const sync = useCallback((next: T) => {
    ref.current = next;
  }, []);
  return [ref.current, update, sync];
}
