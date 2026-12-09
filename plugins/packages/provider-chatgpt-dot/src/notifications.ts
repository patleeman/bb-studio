import { z } from "zod";
import type { ProactivePushPayload } from "./mcp-server.js";
import { type DotBridgeStore, iso8601 } from "./store.js";

export const EXPIRY_WARNING_WINDOW_MS = 2 * 60 * 60 * 1000; // 2h before expiry
export const JUST_EXPIRED_WINDOW_MS = 2 * 60 * 60 * 1000; // 2h after expiry
export const EXPIRY_CHECK_INTERVAL_MS = 15 * 60 * 1000; // 15m
export const DEFAULT_PERSONAL_PROJECT_ID = "proj_personal";

export type PluginRpcCaller = <T = unknown>(args: {
  pluginId: string;
  method: string;
  input: unknown;
  outputSchema?: unknown;
}) => Promise<T>;

export interface DotBotInfo {
  id: string;
  name: string;
  threadId: string | null;
}

const botListOutputSchema = z.object({
  bots: z.array(
    z.object({
      id: z.string(),
      name: z.string().optional(),
      threadId: z.string().nullable().optional(),
      providerId: z.string().nullable().optional(),
      defaultModel: z
        .object({
          providerId: z.string().nullable().optional(),
        })
        .nullable()
        .optional(),
    }),
  ),
});

export async function findDotBot(
  callRpc: PluginRpcCaller,
): Promise<DotBotInfo | null> {
  try {
    const res = await callRpc<z.infer<typeof botListOutputSchema>>({
      pluginId: "studio",
      method: "bot_list",
      input: {},
      outputSchema: botListOutputSchema,
    });
    const bots = Array.isArray(res?.bots) ? res.bots : [];
    const match =
      bots.find((b) => b.providerId === "chatgpt-dot") ??
      bots.find((b) => b.defaultModel?.providerId === "chatgpt-dot");
    if (!match) return null;
    return {
      id: match.id,
      name: match.name?.trim() || "ChatGPT Dot",
      threadId: match.threadId ?? null,
    };
  } catch {
    return null;
  }
}

function deriveTitle(
  text: string,
  metadata: Record<string, unknown>,
  fallback: string,
): string {
  const metaTitle =
    typeof metadata.title === "string"
      ? metadata.title.replace(/[\r\n]+/gu, " ").trim()
      : "";
  if (metaTitle.length > 0) {
    return metaTitle.slice(0, 120);
  }
  const firstLine = text
    .split(/\r?\n/u)
    .map((line) => line.replace(/^\s*#{1,6}\s+/u, "").trim())
    .find((line) => line.length > 0);
  if (!firstLine) return fallback;
  return firstLine.length > 100
    ? `${firstLine.slice(0, 99).trimEnd()}…`
    : firstLine;
}

function deriveSummary(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= 1000) return trimmed;
  return `${trimmed.slice(0, 999).trimEnd()}…`;
}

export interface DeliveryDeps {
  callRpc: PluginRpcCaller;
  logWarn: (message: string) => void;
}

/**
 * Deliver a proactive message from ChatGPT Dot (`send_to_app`) to BB Studio's
 * Feed and mobile push relay. Never sends a prompt into the Dot's own thread,
 * preventing any echo loop back through acp-bridge.
 */
export async function deliverProactivePush(
  deps: DeliveryDeps,
  push: ProactivePushPayload,
): Promise<{ feedDelivered: boolean; mobileDelivered: boolean }> {
  const dotBot = await findDotBot(deps.callRpc);
  const botName = dotBot?.name ?? "ChatGPT Dot";
  const title = deriveTitle(push.text, push.metadata, `Message from ${botName}`);
  const summary = deriveSummary(push.text);
  const markdown = push.text.trim().slice(0, 20_000);
  const priority =
    push.metadata.priority === "high" || push.metadata.priority === "low"
      ? push.metadata.priority
      : "normal";

  let feedDelivered = false;
  let mobileDelivered = false;
  const errors: string[] = [];

  try {
    await deps.callRpc({
      pluginId: "studio",
      method: "feed.publish",
      input: {
        item: {
          key: `dot-push:${push.id}`,
          kind: "text",
          title,
          summary,
          payload: { markdown },
          priority,
        },
        ...(dotBot?.id ? { botId: dotBot.id } : {}),
        callback: "dot.feedCallback",
      },
      outputSchema: z.unknown(),
    });
    feedDelivered = true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    errors.push(`feed.publish: ${message}`);
    deps.logWarn(
      `ChatGPT Dot proactive push (${push.id}) feed delivery failed: ${message}`,
    );
  }

  try {
    await deps.callRpc({
      pluginId: "mobile",
      method: "notify",
      input: {
        title: botName,
        body: summary.slice(0, 4000),
        kind: "turn-finished",
        threadId: dotBot?.threadId ?? null,
        projectId: DEFAULT_PERSONAL_PROJECT_ID,
        coalesceKey: `dot-push:${push.id}`,
        ...(dotBot?.id ? { botId: dotBot.id } : {}),
        ...(dotBot?.id && dotBot.threadId
          ? { conversationId: dotBot.threadId }
          : {}),
      },
      outputSchema: z.unknown(),
    });
    mobileDelivered = true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    errors.push(`mobile.notify: ${message}`);
    deps.logWarn(
      `ChatGPT Dot proactive push (${push.id}) mobile notification failed: ${message}`,
    );
  }

  if (!feedDelivered && !mobileDelivered) {
    throw new Error(
      `Failed to deliver proactive push via Feed or mobile: ${errors.join("; ")}`,
    );
  }

  return { feedDelivered, mobileDelivered };
}

export interface SubscriptionExpiryMonitorOptions {
  store: DotBridgeStore;
  callRpc: PluginRpcCaller;
  logWarn: (message: string) => void;
  warningWindowMs?: number;
  justExpiredWindowMs?: number;
  intervalMs?: number;
  runOnStart?: boolean;
  now?: () => number;
}

export interface SubscriptionExpiryMonitor {
  checkNow: (nowMs?: number) => Promise<number>;
  stop: () => void;
}

/**
 * Periodically inspects ChatGPT Dot subscriptions and fires a one-shot heads-up
 * (deduplicated per subscription ID and expiry timestamp) when a subscription is
 * within 2 hours of expiring or has just expired.
 */
export function createSubscriptionExpiryMonitor(
  options: SubscriptionExpiryMonitorOptions,
): SubscriptionExpiryMonitor {
  const warningWindowMs = options.warningWindowMs ?? EXPIRY_WARNING_WINDOW_MS;
  const justExpiredWindowMs =
    options.justExpiredWindowMs ?? JUST_EXPIRED_WINDOW_MS;
  const intervalMs = options.intervalMs ?? EXPIRY_CHECK_INTERVAL_MS;
  const getNow = options.now ?? (() => Date.now());
  const notifiedExpiryBySubId = new Map<string, number>();

  const checkNow = async (nowMs?: number): Promise<number> => {
    const now = nowMs ?? getNow();
    const subscriptions = options.store.listSubscriptions();
    let notifiedCount = 0;

    for (const sub of subscriptions) {
      const remainingMs = sub.expiresAt - now;
      if (remainingMs > warningWindowMs) {
        // Re-arm if subscription was renewed with a later expiry
        notifiedExpiryBySubId.delete(sub.id);
        continue;
      }
      if (remainingMs < -justExpiredWindowMs) {
        continue;
      }
      if (notifiedExpiryBySubId.get(sub.id) === sub.expiresAt) {
        continue;
      }

      notifiedExpiryBySubId.set(sub.id, sub.expiresAt);
      notifiedCount += 1;

      const expired = remainingMs <= 0;
      const minutesLeft = Math.max(1, Math.round(remainingMs / 60_000));
      const expiresAtIso = iso8601(sub.expiresAt);
      const title = expired
        ? "ChatGPT Dot subscription expired"
        : `ChatGPT Dot subscription expires in ~${minutesLeft}m`;
      const message = expired
        ? `ChatGPT Dot subscription for channel "${sub.channel}" expired at ${expiresAtIso}. Ask your ChatGPT Dot to re-subscribe to app.message.created so BB Studio can keep reaching it.`
        : `ChatGPT Dot subscription for channel "${sub.channel}" expires in about ${minutesLeft} minutes (${expiresAtIso}). Ask your ChatGPT Dot to re-subscribe to app.message.created before it goes silent.`;

      options.logWarn(message);

      const dotBot = await findDotBot(options.callRpc);
      const botName = dotBot?.name ?? "ChatGPT Dot";

      try {
        await options.callRpc({
          pluginId: "studio",
          method: "feed.publish",
          input: {
            item: {
              key: `dot-expiry:${sub.id}:${sub.expiresAt}`,
              kind: "text",
              title,
              summary: message,
              payload: { markdown: message },
              priority: "high",
            },
            ...(dotBot?.id ? { botId: dotBot.id } : {}),
            callback: "dot.feedCallback",
          },
          outputSchema: z.unknown(),
        });
      } catch (error) {
        options.logWarn(
          `ChatGPT Dot expiry heads-up feed delivery failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      try {
        await options.callRpc({
          pluginId: "mobile",
          method: "notify",
          input: {
            title: botName,
            body: message.slice(0, 4000),
            kind: "turn-finished",
            threadId: dotBot?.threadId ?? null,
            projectId: DEFAULT_PERSONAL_PROJECT_ID,
            coalesceKey: `dot-expiry:${sub.id}`,
            ...(dotBot?.id ? { botId: dotBot.id } : {}),
            ...(dotBot?.id && dotBot.threadId
              ? { conversationId: dotBot.threadId }
              : {}),
          },
          outputSchema: z.unknown(),
        });
      } catch (error) {
        options.logWarn(
          `ChatGPT Dot expiry heads-up mobile notification failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return notifiedCount;
  };

  let timer: ReturnType<typeof setInterval> | null = null;
  if (intervalMs > 0) {
    timer = setInterval(() => {
      void checkNow().catch((error) => {
        options.logWarn(
          `ChatGPT Dot subscription expiry check failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }, intervalMs);
    timer.unref?.();
  }

  if (options.runOnStart !== false) {
    void checkNow().catch((error) => {
      options.logWarn(
        `ChatGPT Dot initial subscription expiry check failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  return {
    checkNow,
    stop: () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
