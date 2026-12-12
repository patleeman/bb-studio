// Clearing read notifications. The relay remembers which threads it notified
// the app about; once a thread is read, answered, archived, or deleted (on any
// device), a silent push tells the app to remove that thread's notifications.

/** Thread ids the app has notifications for, with when the latest was sent. */
export type Notified = Record<string, number>;

/** Stop tracking a thread after this long; iOS has usually dropped it by then. */
export const NOTIFIED_TTL_MS = 3 * 86_400_000;
/** Thread ids per clear push, well under APNs' 4 KB payload limit. */
export const CLEAR_BATCH = 100;

export type ThreadReadState = {
  hasPendingInteraction: boolean;
  lastReadAt: number | null;
  latestAttentionAt: number;
  archivedAt: number | null;
  deletedAt: number | null;
};

/** null confirms deletion; undefined means the lookup failed and needs retrying. */
export function settled(thread: ThreadReadState | null | undefined): boolean {
  if (thread === undefined) return false;
  if (!thread || thread.archivedAt !== null || thread.deletedAt !== null) return true;
  return !thread.hasPendingInteraction && (thread.lastReadAt ?? 0) >= thread.latestAttentionAt;
}

/** Adds the threads just notified about. */
export function noteNotified(notified: Notified, threadIds: string[], now: number): Notified {
  const next = { ...notified };
  for (const threadId of threadIds) next[threadId] = now;
  return next;
}

/** Splits tracked threads into those to clear now and those to keep watching. */
export function partition(
  notified: Notified,
  states: Record<string, ThreadReadState | null | undefined>,
  now: number,
): { clear: string[]; keep: Notified } {
  const clear: string[] = [];
  const keep: Notified = {};
  for (const [threadId, sentAt] of Object.entries(notified)) {
    if (now - sentAt > NOTIFIED_TTL_MS) continue;
    if (settled(states[threadId])) clear.push(threadId);
    else keep[threadId] = sentAt;
  }
  return { clear, keep };
}

/** A silent push: the app removes delivered notifications for these threads and updates the icon badge. */
export function clearPayload(threadIds: string[], serverId?: string, badge?: number): string {
  return JSON.stringify({
    aps: {
      "content-available": 1,
      ...(typeof badge === "number" ? { badge } : {}),
    },
    clearThreadIds: threadIds,
    ...(serverId ? { serverId } : {}),
  });
}

export type NotifiedWorkers = Record<string, string[]>;

export function noteWorkers(workers: NotifiedWorkers, entries: ReadonlyArray<{ threadId: string; workerId?: string }>): NotifiedWorkers {
  const next = { ...workers };
  for (const { threadId, workerId } of entries) {
    if (!workerId) continue;
    const known = next[threadId] ?? [];
    if (!known.includes(workerId)) next[threadId] = [...known, workerId];
  }
  return next;
}

export function keptWorkers(workers: NotifiedWorkers, keep: Notified): NotifiedWorkers {
  return Object.fromEntries(Object.entries(workers).filter(([threadId]) => threadId in keep));
}
