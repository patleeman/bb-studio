// One ask, live: ask.get, then ask.get again with the returned seq, which
// waits on the server until anything newer (a delta, a tool, the turn's
// end) so the first words show as they come. Also the models for the Quick
// picker, and the ask history for the field's dropdown.
import { useRealtime } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage } from "../../kit/format";
import { useCall, useLive } from "../../ui/live";
import { ASK_CHANGED_CHANNEL, type AskDetail } from "../contract";

const WAIT_MS = 12_000;
const RETRY_MS = 1_500;

export function useAskDetail(id: string | null): { detail: AskDetail | null; error: string | null; refresh(): void } {
  const call = useCall();
  const [detail, setDetail] = useState<AskDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setDetail(null); setError(null);
    if (!id) return;
    let live = true;
    let seq: number | undefined;
    void (async () => {
      while (live) {
        try {
          const next = await call("ask.get", seq == null ? { id } : { id, afterSeq: seq, waitMs: WAIT_MS });
          if (!live) return;
          setError(null);
          setDetail(next);
          seq = next.seq;
        } catch (caught) {
          if (!live) return;
          setError(errorMessage(caught));
          await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
        }
      }
    })();
    return () => { live = false; };
  }, [call, id]);
  // Kept, added to a thread, a follow-up sent, an approval answered: the record changed without a new event yet.
  const refresh = useCallback(() => {
    if (!id) return;
    void call("ask.get", { id }).then((next) => setDetail((current) => (current && current.seq > next.seq ? { ...current, ask: next.ask, waiting: next.waiting } : next)), () => {});
  }, [call, id]);
  useRealtime(ASK_CHANGED_CHANNEL, useCallback((event: unknown) => {
    if ((event as { id?: string } | null)?.id === id) refresh();
  }, [id, refresh]));
  return { detail, error, refresh };
}

/** The ask history, newest first; `query` searches every ask. Reloads when any ask changes. */
export function useAskList(query: string, enabled: boolean) {
  const call = useCall();
  const [asks, setAsks] = useState<AskDetail["ask"][] | null>(null);
  const generation = useRef(0);
  const load = useCallback(() => {
    if (!enabled) return;
    const mine = ++generation.current;
    // The RPC client refuses an undefined field: no query, no key.
    const words = query.trim();
    void call("ask.list", words ? { query: words, limit: 30 } : { limit: 8 }).then((result) => {
      if (mine === generation.current) setAsks(result.asks);
    }, (error: unknown) => { console.warn("Ask: listing asks failed", error); });
  }, [call, query, enabled]);
  useEffect(() => {
    const timer = setTimeout(load, query.trim() ? 120 : 0);
    return () => clearTimeout(timer);
  }, [load, query]);
  useRealtime(ASK_CHANGED_CHANNEL, load);
  return asks?.filter((ask): ask is NonNullable<typeof ask> => !!ask) ?? null;
}

/** Whether ⌘J is the field's here (read once a view). */
export function useAskShortcut(): boolean {
  return useLive("ask.shortcut", {}, { pollMs: 0 }).data?.modJ ?? false;
}

export function useAskModels() {
  return useLive("ask.models", {}, { pollMs: 0 }).data;
}

/** Whether threads are asks' (kept or not), per thread; asked once each. */
const askThreads = new Map<string, boolean | Promise<boolean>>();

export function useIsAskThread(threadId: string): boolean {
  const call = useCall();
  const known = askThreads.get(threadId);
  const [isAsk, setIsAsk] = useState(known === true);
  useEffect(() => {
    let live = true;
    const cached = askThreads.get(threadId);
    if (typeof cached === "boolean") { setIsAsk(cached); return; }
    const pending = cached ?? call("ask.isAsk", { threadId }).then((result) => result.ask, () => false);
    if (!cached) {
      askThreads.set(threadId, pending);
      void pending.then((value) => { askThreads.set(threadId, value); });
    }
    void pending.then((value) => { if (live) setIsAsk(value); });
    return () => { live = false; };
  }, [call, threadId]);
  return isAsk;
}

/** Forgets what useIsAskThread learned (tests). */
export function resetAskThreads(): void { askThreads.clear(); }
