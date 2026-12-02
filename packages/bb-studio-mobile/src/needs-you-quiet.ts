// No double alert: when Studio's needs-you push for the agent's own mark
// (`quietsReply`) comes in, the reply of the turn that was running then says
// the same thing, so BB's push of that reply stays quiet (for a few minutes at
// most). A turn that starts after it (the user's answer) pushes its reply as
// usual, and so does a reply the needs-you push didn't speak for (a BB
// question or approval: its reply is what the user waited for).
import type { ExpoMessage } from "./apns.js";

export const NEEDS_YOU_QUIET_MS = 3 * 60_000;

const conversationOf = (message: ExpoMessage): string | null => {
  const data = message.data ?? {};
  const key = typeof data.conversationId === "string" ? data.conversationId : data.threadId;
  return typeof key === "string" && key !== "" ? key : null;
};

export class NeedsYouQuiet {
  private readonly at = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now, private readonly quietMs = NEEDS_YOU_QUIET_MS) {}

  /** Notes the needs-you pushes in a batch that speak for the running turn's reply, before anything in it is sent. */
  note(messages: readonly ExpoMessage[]): void {
    const now = this.now();
    for (const [key, at] of this.at) if (now - at >= this.quietMs) this.at.delete(key);
    for (const message of messages) {
      const key = message.data?.kind === "needs-you" && message.data.quietsReply === true ? conversationOf(message) : null;
      if (key) this.at.set(key, now);
    }
  }

  /** The reply of a turn that started (`turnStartedAt`) before such a needs-you push about its conversation, a few minutes ago at most. */
  quiets(message: ExpoMessage, turnStartedAt: number | null): boolean {
    if (message.data?.kind !== "turn-finished" || turnStartedAt === null) return false;
    const key = conversationOf(message);
    const at = key ? this.at.get(key) : undefined;
    return at !== undefined && this.now() - at < this.quietMs && turnStartedAt <= at;
  }
}
