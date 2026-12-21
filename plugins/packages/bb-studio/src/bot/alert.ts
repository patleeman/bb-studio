import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { markStudioLine } from "../kit/relayed";
import { PERSONAL_PROJECT_ID } from "../project-lead";
import { threadHolds } from "../thread-holds";

type Sdk = BbPluginApi["sdk"];

/**
 * The agent-only note on an urgent line: the Bot is the triage layer. The
 * user hears about it from the Bot, in its own words, only when they must act.
 */
export const TRIAGE_NOTE =
  "Urgent report. You decide what the user sees: if you can handle it yourself, do. If the user must act, tell them in one or two short lines what happened and what to do, and call bot_needs_you with a short reason: your reply to a report doesn't reach their phone, the mark shows on this conversation and pushes once. If it needs nothing from them, reply exactly [PASS].";

/**
 * One line in a Bot's thread the user reads as is (Studio's own alerts),
 * with an agent-only note so the Bot doesn't answer it; with `push`, also a
 * phone push (Studio Mobile's notify) whose Reply goes to the Bot.
 */
export async function alertBot(
  sdk: Sdk,
  input: {
    botThreadId: string;
    senderThreadId?: string | null;
    line: string;
    note?: string;
    push?: { botId: string; title: string; body: string; coalesceKey: string } | null;
  },
): Promise<void> {
  await sdk.threads.send({
    threadId: await threadHolds.redirect(input.botThreadId),
    mode: "auto",
    ...(input.senderThreadId ? { senderThreadId: input.senderThreadId } : {}),
    input: [
      { type: "text", text: input.senderThreadId ? input.line : markStudioLine(input.line), mentions: [] },
      {
        type: "text",
        text:
          input.note ??
          "Studio notice, already shown to the user as is. Don't reply or acknowledge it; reply exactly [PASS] unless it asks you to act on something.",
        mentions: [],
        visibility: "agent-only",
      },
    ],
  } as never);
  if (input.push) {
    await sdk.plugins
      .callRpc({
        pluginId: "mobile",
        method: "notify",
        outputSchema: z.unknown(),
        // turn-finished on the Bot's thread: the phone shows its Reply action, and a reply goes to the Bot.
        input: {
          title: input.push.title,
          body: input.push.body.slice(0, 4000),
          kind: "turn-finished",
          threadId: input.botThreadId,
          projectId: PERSONAL_PROJECT_ID,
          coalesceKey: input.push.coalesceKey,
          botId: input.push.botId,
          conversationId: input.botThreadId,
        } as never,
      })
      .catch((error) => {
        console.warn("[studio] Bot push delivery failed", error);
        throw new PushFailed(error);
      });
  }
}

/**
 * The line reached the Bot's chat but the phone push didn't: callers that
 * retry (auto-resume) count the line as delivered, so it isn't posted again.
 */
export class PushFailed extends Error {
  override readonly name = "PushFailed";
  constructor(cause: unknown) {
    super(`The phone push failed: ${String((cause as Error)?.message ?? cause)}`);
  }
}

/** Whether an error is PushFailed (by name, so it survives being passed through other modules). */
export const pushFailed = (error: unknown): boolean => (error as Error)?.name === "PushFailed";
