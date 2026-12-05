import { askLock, type RefuseAsk } from "../ask/lock";

/**
 * Ask's real guard over a fake ask store: `asks` are the Instant chats not
 * handed off yet (delete one to hand it off). No thread carries ask metadata.
 */
export function askGuard(...ids: string[]): { asks: Set<string>; refuseAsk: RefuseAsk } {
  const asks = new Set(ids);
  const guard = askLock({ hidden: (threadId) => !!threadId && asks.has(threadId) }, () => ({ threads: { getPluginMetadata: async () => ({}) } }));
  return { asks, refuseAsk: guard.refuse };
}

/** What a refused action throws: Ask's plain message. */
export const INSTANT_CHAT = /^That's an Instant chat: .+\. Hand it off to a thread first\.$/;
