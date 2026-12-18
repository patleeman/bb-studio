import { useMemo } from "react";

const MAX_RETAINED_THREAD_MEASUREMENT_MAPS = 40;
const measurementsByThreadId = new Map<string, Map<string, number>>();

export function getThreadWindowingMeasurements(
  threadId: string | undefined,
): Map<string, number> {
  if (threadId === undefined || threadId.length === 0) {
    return new Map<string, number>();
  }
  const existing = measurementsByThreadId.get(threadId);
  if (existing !== undefined) {
    measurementsByThreadId.delete(threadId);
    measurementsByThreadId.set(threadId, existing);
    return existing;
  }
  const created = new Map<string, number>();
  measurementsByThreadId.set(threadId, created);
  while (measurementsByThreadId.size > MAX_RETAINED_THREAD_MEASUREMENT_MAPS) {
    const oldestKey = measurementsByThreadId.keys().next().value;
    if (oldestKey === undefined) break;
    measurementsByThreadId.delete(oldestKey);
  }
  return created;
}

export function useThreadWindowingMeasurements(
  threadId: string | undefined,
): Map<string, number> {
  return useMemo(() => getThreadWindowingMeasurements(threadId), [threadId]);
}

export function resetThreadWindowingMeasurementsForTest(): void {
  measurementsByThreadId.clear();
}
