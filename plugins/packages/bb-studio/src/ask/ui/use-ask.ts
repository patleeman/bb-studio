// One chat's record for its view's header and actions (BB's own chat streams
// the answer), the Instant chats for the New page, whether ⌘J opens New, and
// what each thread is to Ask (an Instant chat, handed off, its divider).
import { useRealtime } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { errorMessage } from "../../kit/format";
import { useCall, useLive } from "../../ui/live";
import { ASK_CHANGED_CHANNEL, type AskDetail, type HandoffMark } from "../contract";

/** One chat, read when it opens and again whenever Studio says it changed (started, answered, handed off, added to a thread). */
export function useAsk(id: string | null): { detail: AskDetail | null; error: string | null; refresh(): void } {
  const call = useCall();
  const [detail, setDetail] = useState<AskDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const refresh = useCallback(() => {
    if (!id) return;
    const mine = ++generation.current;
    void call("ask.get", { id }).then((next) => { if (mine === generation.current) { setDetail(next); setError(null); } }, (caught: unknown) => { if (mine === generation.current) setError(errorMessage(caught)); });
  }, [call, id]);
  useEffect(() => { setDetail(null); setError(null); refresh(); }, [refresh]);
  useRealtime(ASK_CHANGED_CHANNEL, useCallback((event: unknown) => {
    if ((event as { id?: string } | null)?.id === id) refresh();
  }, [id, refresh]));
  return { detail, error, refresh };
}

/** The Instant chats, newest first; `query` searches every one. Reloads when any chat changes. */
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
    }, (error: unknown) => { console.warn("Ask: listing Instant chats failed", error); });
  }, [call, query, enabled]);
  useEffect(() => {
    const timer = setTimeout(load, query.trim() ? 120 : 0);
    return () => clearTimeout(timer);
  }, [load, query]);
  useRealtime(ASK_CHANGED_CHANNEL, load);
  return asks?.filter((ask): ask is NonNullable<typeof ask> => !!ask) ?? null;
}

/** Whether ⌘J opens New here (read once a view). */
export function useAskShortcut(): boolean {
  return useLive("ask.shortcut", {}, { pollMs: 0 }).data?.modJ ?? false;
}


/** What a thread is to Ask (ask.isAsk): an Instant chat's, still Instant or handed off, and its divider. */
export type AskInfo = { ask: boolean; instant: boolean; id: string | null; handoff: HandoffMark | null };
const NONE: AskInfo = { ask: false, instant: false, id: null, handoff: null };
type Fetch = (threadId: string) => Promise<AskInfo>;

/**
 * Ask's facts per thread, outside React: asked once a thread, shared by every
 * message's divider and the header, and asked again when Studio says that
 * chat changed (invalidateAskInfo). Commands read it synchronously.
 */
const infos = new Map<string, AskInfo>();
const pending = new Map<string, Promise<AskInfo>>();
const listeners = new Set<() => void>();
let version = 0;
const notify = () => { version += 1; for (const listener of listeners) listener(); };

function fetchInfo(threadId: string, fetch: Fetch): void {
  if (pending.has(threadId)) return;
  const answer = fetch(threadId).catch(() => NONE);
  pending.set(threadId, answer);
  void answer.then((info) => { pending.delete(threadId); if (!infos.has(threadId)) { infos.set(threadId, info); notify(); } });
}

/** A chat changed (ASK_CHANGED_CHANNEL's id): the threads it is are asked again. */
export function invalidateAskInfo(id: string | null | undefined, fetch?: Fetch): void {
  for (const [threadId, info] of infos) {
    if (threadId !== id && info.id !== id) continue;
    infos.delete(threadId);
    if (fetch) fetchInfo(threadId, fetch);
  }
  notify();
}

/** Whether a thread is an Instant chat now, as far as the app has heard (the hand-off command's availability). */
export function knownInstant(threadId: string | null | undefined): boolean {
  return !!threadId && infos.get(threadId)?.instant === true;
}

type Call = ReturnType<typeof useCall>;

/** Asks BB Studio what a thread is to Ask, and remembers it for every view. */
export async function loadAskInfo(call: Call, threadId: string): Promise<AskInfo> {
  const answer = await call("ask.isAsk", { threadId });
  const info: AskInfo = { ask: answer.ask, instant: !!answer.instant, id: answer.id ?? null, handoff: answer.handoff ?? null };
  infos.set(threadId, info);
  notify();
  return info;
}

export function useAskInfo(threadId: string | null): AskInfo | null {
  const call = useCall();
  const fetch = useCallback<Fetch>((id) => loadAskInfo(call, id), [call]);
  useSyncExternalStore(subscribe, getVersion, getVersion);
  useEffect(() => { if (threadId && !infos.has(threadId)) fetchInfo(threadId, fetch); });
  return threadId ? infos.get(threadId) ?? null : null;
}

/** Asks again, on ASK_CHANGED_CHANNEL, about the threads a changed chat is (and runs `then`): mount once (the header's useData). */
export function useAskInfoRefresh(then?: () => void): void {
  const call = useCall();
  useRealtime(ASK_CHANGED_CHANNEL, useCallback((event: unknown) => {
    invalidateAskInfo((event as { id?: string } | null)?.id, (id) => loadAskInfo(call, id));
    then?.();
  }, [call, then]));
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const getVersion = () => version;

/** Whether a thread is an Instant chat's, handed off or not (its ```ask blocks draw as cards only there). */
export function useIsAskThread(threadId: string): boolean {
  return useAskInfo(threadId)?.ask ?? false;
}

/** Forgets what useAskInfo learned (tests). */
export function resetAskThreads(): void { infos.clear(); pending.clear(); notify(); }
