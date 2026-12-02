// No double alert: once a needs-you push about a conversation came in (Studio's
// Needs you, src/needs-you in bb-studio), reply pushes about that
// conversation, BB's own and Studio's Main pushes, stay quiet for a few
// minutes. The needs-you push already says what the user must do there.
import type { ExpoMessage } from "./apns.js";
import { windowKey } from "./push-window.js";

export const NEEDS_YOU_QUIET_MS = 3 * 60_000;

const conversationOf = (message: ExpoMessage): string | null => {
  const data = message.data ?? {};
  const key = typeof data.conversationId === "string" ? data.conversationId : data.threadId;
  return typeof key === "string" && key !== "" ? key : null;
};

export class NeedsYouQuiet {
  private readonly at = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now, private readonly quietMs = NEEDS_YOU_QUIET_MS) {}

  /** Notes the needs-you pushes in a batch, before anything in it is sent. */
  note(messages: readonly ExpoMessage[]): void {
    const now = this.now();
    for (const [key, at] of this.at) if (now - at >= this.quietMs) this.at.delete(key);
    for (const message of messages) {
      const key = message.data?.kind === "needs-you" ? conversationOf(message) : null;
      if (key) this.at.set(key, now);
    }
  }

  /** A plain reply push (not a loop, an approval or a keyed alert) about a conversation that had a needs-you push in the last few minutes. */
  quiets(message: ExpoMessage): boolean {
    if (message.data?.kind !== "turn-finished" || windowKey(message) === null) return false;
    const key = conversationOf(message);
    const at = key ? this.at.get(key) : undefined;
    return at !== undefined && this.now() - at < this.quietMs;
  }
}
