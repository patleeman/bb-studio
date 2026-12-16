import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { APNS_TOKEN_PREFIX, isGoneResult, sendApns, type Http2ApnsSender } from "./apns.js";
import type { ApnsConfigLoader, DeviceStore } from "./apns-config.js";
import { computeBadgeCount } from "./badge.js";
import { CLEAR_BATCH, clearPayload, keptWorkers, noteNotified, noteWorkers, partition, type Notified, type NotifiedWorkers, type ThreadReadState } from "./clear.js";
import { redactSecrets } from "./redact.js";
import { createSerialQueue, redactedErrorMessage } from "./utils.js";

/** Threads the app has notifications for; see clear.ts. */
const NOTIFIED_KEY = "notified-threads";
const NOTIFIED_WORKERS_KEY = "notified-workers";
/** Reading a thread has no event, so notified threads are checked this often. */
const CLEAR_INTERVAL_MS = 60_000;
/** Coalesces thread events into one check. */
const CLEAR_DELAY_MS = 3_000;

function isNotFoundError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      (("status" in error && error.status === 404) || ("statusCode" in error && error.statusCode === 404)),
  );
}

export type ClearRunner = {
  rememberNotified: (entries: Array<{ threadId: string; workerId?: string }>) => Promise<void>;
  readState: (threadId: string, workers: readonly string[]) => Promise<ThreadReadState | null | undefined>;
};

export function createClearRunner(deps: {
  bb: BbPluginApi;
  serverId: string;
  apnsConfig: ApnsConfigLoader;
  sender: Http2ApnsSender;
  devices: DeviceStore;
}): ClearRunner {
  const { bb, serverId, apnsConfig, sender, devices: deviceStore } = deps;

  /** Serializes read-modify-write of the notified threads. */
  const enqueueNotified = createSerialQueue();
  function withNotified(fn: (notified: Notified, workers: NotifiedWorkers) => Promise<{ notified: Notified; workers: NotifiedWorkers }>): Promise<void> {
    return enqueueNotified(async () => {
      try {
        const notified = (await bb.storage.kv.get<Notified>(NOTIFIED_KEY)) ?? {};
        const workers = (await bb.storage.kv.get<NotifiedWorkers>(NOTIFIED_WORKERS_KEY)) ?? {};
        const next = await fn(notified, workers);
        await bb.storage.kv.set(NOTIFIED_KEY, next.notified);
        if (Object.keys(workers).length > 0 || Object.keys(next.workers).length > 0) await bb.storage.kv.set(NOTIFIED_WORKERS_KEY, next.workers);
      } catch (error) {
        bb.log.warn(`clearing notifications: ${redactedErrorMessage(error)}`);
      }
    });
  }

  function rememberNotified(entries: Array<{ threadId: string; workerId?: string }>): Promise<void> {
    if (entries.length === 0) return Promise.resolve();
    return withNotified(async (notified, workers) => ({
      notified: noteNotified(notified, entries.map((entry) => entry.threadId), Date.now()),
      workers: noteWorkers(workers, entries),
    }));
  }

  const readWarnings = new Map<string, number>();
  async function readState(threadId: string, workers: readonly string[]): Promise<ThreadReadState | null | undefined> {
    try {
      // Only a missing thread establishes deletion. A failed interactions
      // request must not turn a still-pending approval into a clear push.
      const thread = await bb.sdk.threads.get({ threadId }).catch((error: unknown) => {
        if (isNotFoundError(error)) return null;
        throw error;
      });
      if (!thread) return null;
      const lists = await Promise.all([
        bb.sdk.threads.interactions.list({ threadId }),
        ...workers.map((id) => bb.sdk.threads.interactions.list({ threadId: id }).catch((error: unknown) => {
          if (isNotFoundError(error)) return [];
          throw error;
        })),
      ]);
      readWarnings.delete(threadId);
      return { ...thread, hasPendingInteraction: lists.some((interactions) => interactions.some((interaction) => interaction.status === "pending")) };
    } catch (error) {
      const now = Date.now();
      if (!readWarnings.has(threadId) || now - readWarnings.get(threadId)! >= 5 * CLEAR_INTERVAL_MS) {
        bb.log.warn(`notification read-state lookup failed for ${threadId}: ${redactedErrorMessage(error)}`);
        readWarnings.set(threadId, now);
      }
      return undefined;
    }
  }

  function clearReadNotifications(): Promise<void> {
    return withNotified(async (notified, workers) => {
      const threadIds = Object.keys(notified);
      for (const id of readWarnings.keys()) if (!(id in notified)) readWarnings.delete(id);
      if (threadIds.length === 0) return { notified, workers: {} };
      const apns = await apnsConfig();
      if ("missing" in apns) return { notified, workers };
      const states = Object.fromEntries(await Promise.all(threadIds.map(async (id) => [id, await readState(id, workers[id] ?? [])] as const)));
      const now = Date.now();
      const { clear, keep } = partition(notified, states, now);
      if (clear.length === 0) return { notified: keep, workers: keptWorkers(workers, keep) };
      const observed = await deviceStore.snapshotActiveApnsDevices(now);
      let devices = Object.keys(observed).map((to) => to.slice(APNS_TOKEN_PREFIX.length));
      if (devices.length === 0) return { notified: keep, workers: keptWorkers(workers, keep) };
      const gone = new Set<string>();
      const badge = await computeBadgeCount(bb);
      for (let start = 0; start < clear.length; start += CLEAR_BATCH) {
        const batch = clear.slice(start, start + CLEAR_BATCH);
        const payload = clearPayload(batch, serverId, badge);
        devices = devices.filter((deviceToken) => !gone.has(deviceToken));
        let delivered = devices.length > 0;
        for (const deviceToken of devices) {
          const result = await sendApns({ deviceToken, payload, pushType: "background", priority: 5 }, apns.config, apns.token, sender.send);
          // A token Apple rejects for good is forgotten instead of blocking every clear and retrying it each minute.
          if (isGoneResult(result)) {
            gone.add(deviceToken);
            continue;
          }
          if (result.status !== 200) {
            delivered = false;
            bb.log.warn(`clear push failed: ${redactSecrets(String(result.reason ?? result.status))}`);
          }
        }
        // Clearing twice is harmless; dropping a failed clear is permanent.
        if (!delivered) for (const id of batch) keep[id] = notified[id]!;
      }
      if (gone.size > 0) {
        await deviceStore.updateDevices((current) => {
          for (const deviceToken of gone) {
            const key = `${APNS_TOKEN_PREFIX}${deviceToken}`;
            if (current[key] === observed[key]) delete current[key];
          }
          return current;
        });
      }
      return { notified: keep, workers: keptWorkers(workers, keep) };
    });
  }

  let clearTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleClear() {
    if (clearTimer) return;
    clearTimer = setTimeout(() => {
      clearTimer = null;
      void clearReadNotifications();
    }, CLEAR_DELAY_MS);
    clearTimer.unref?.();
  }
  // Answering a question resumes the thread; archiving or deleting removes it.
  bb.events.on("thread.active", () => scheduleClear());
  bb.events.on("thread.archived", () => scheduleClear());
  bb.events.on("thread.deleted", () => scheduleClear());
  const clearEvery = setInterval(() => void clearReadNotifications(), CLEAR_INTERVAL_MS);
  clearEvery.unref?.();
  bb.onDispose(() => {
    clearInterval(clearEvery);
    if (clearTimer) clearTimeout(clearTimer);
  });

  return { rememberNotified, readState };
}
