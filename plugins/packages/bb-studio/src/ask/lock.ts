// Studio's side of BB Studio's thread-run-lock seam: whether a thread is an
// Instant chat that hasn't been handed off. BB Studio's server already
// refuses most changes to such a chat from anyone, Studio included (another
// model or reasoning, un-hiding, a parent, a fork); the owner's own moves and
// metadata are left to Studio, and a copy of the chat into a new thread is
// Studio's alone to refuse. So every Studio path that moves, adopts, releases,
// forks or copies a thread a caller names asks here first; only Ask's own
// Hand off acts on a locked chat.
//
// A chat is locked when its row says so (AskStore.hidden: not handed off, or
// handed off as a new conversation, so its own thread stays a chat) or, in
// the moment between the spawn and the row, when the thread carries the ask
// flag or the lock in Studio's metadata (both are set at the spawn). Studio
// metadata BB can't read (corrupt) counts as locked, as BB Studio's server
// counts it, and so does a read that fails.
import { rpcErrorStatus } from "../kit/server/core";
import type { AskStore } from "./store";

/** The ask flag (service.ts ASK_METADATA_KEY), here so this file has no import cycle with the service. */
const ASK_FLAG = "studioAsk";
/** BB Studio's thread-run-lock key (service.ts RUN_LOCK_METADATA_KEY). */
const RUN_LOCK_KEY = "experimental_lockedRunSettings";
/** The most thread ids BB takes in one plugin-metadata list. */
const LIST_MAX = 200;

/** Whether Studio's metadata on a thread is a locked chat's. */
export function lockedAskMetadata(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== "object") return false;
  const record = metadata as Record<string, unknown>;
  return record[ASK_FLAG] === true || record[RUN_LOCK_KEY] === true;
}

/** What a refused action says. */
export function instantChatRefusal(what: string): string {
  return `That's an Instant chat: ${what}. Hand it off to a thread first.`;
}

export class InstantChatLockedError extends Error {
  readonly code = "instant_chat_locked";
}

interface LockSdk {
  threads: {
    getPluginMetadata(args: { threadId: string }): Promise<unknown>;
    experimental_listPluginMetadata?(args: { threadIds: string[] }): Promise<unknown>;
  };
}

interface MetadataList {
  threads?: { threadId: string; metadata: unknown }[];
  /** BB Studio's server: the threads whose Studio metadata can't be read (left out of `threads`). */
  experimental_corruptThreadIds?: string[];
}

/** Throws InstantChatLockedError when `threadId` is a locked Instant chat: the guard each Studio path that changes a thread it's given takes. */
export type RefuseAsk = (threadId: string, what: string) => Promise<void>;

export interface AskLock {
  /** Whether the thread is a locked Instant chat. Unreadable metadata, or a read that fails (not a missing thread), counts as locked. */
  locked(threadId: string): Promise<boolean>;
  /** The locked chats among `threadIds`. */
  lockedOf(threadIds: readonly string[]): Promise<Set<string>>;
  /** Throws InstantChatLockedError when the thread is a locked chat. */
  refuse(threadId: string, what: string): Promise<void>;
}

/** `sdk` is read when a check runs: bb.sdk exists only once BB is listening. */
export function askLock(asks: Pick<AskStore, "hidden">, sdkOf: () => LockSdk): AskLock {
  /** The locked among at most LIST_MAX threads without a row, by Studio's metadata. */
  const byMetadata = async (threadIds: string[]): Promise<Set<string>> => {
    const sdk = sdkOf();
    if (sdk.threads.experimental_listPluginMetadata) {
      // The list tells unreadable metadata from none; a list that fails locks them all.
      let page: MetadataList | null = null;
      try { page = await sdk.threads.experimental_listPluginMetadata({ threadIds }) as MetadataList; } catch { page = null; }
      if (!page?.threads) return new Set(threadIds);
      const out = new Set((page.experimental_corruptThreadIds ?? []).filter((id) => threadIds.includes(id)));
      for (const each of page.threads) if (lockedAskMetadata(each.metadata)) out.add(each.threadId);
      return out;
    }
    // A BB without the list: each thread's metadata. A thread that isn't there isn't a chat (the action fails on its own); any other failure can't be ruled out.
    const out = new Set<string>();
    for (const threadId of threadIds) {
      try {
        if (lockedAskMetadata(await sdk.threads.getPluginMetadata({ threadId }))) out.add(threadId);
      } catch (error) {
        if (rpcErrorStatus(error) !== 404) out.add(threadId);
      }
    }
    return out;
  };
  const lockedOf = async (threadIds: readonly string[]): Promise<Set<string>> => {
    const out = new Set(threadIds.filter((id) => asks.hidden(id)));
    const rest = [...new Set(threadIds.filter((id) => !out.has(id)))];
    for (let at = 0; at < rest.length; at += LIST_MAX) {
      for (const id of await byMetadata(rest.slice(at, at + LIST_MAX))) out.add(id);
    }
    return out;
  };
  const locked = async (threadId: string): Promise<boolean> => (await lockedOf([threadId])).has(threadId);
  return {
    locked,
    lockedOf,
    async refuse(threadId, what) {
      if (await locked(threadId)) throw new InstantChatLockedError(instantChatRefusal(what));
    },
  };
}
