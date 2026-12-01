// The number on the sidebar's Home row: the Bot's open feed items (held ones
// don't count). Reloads on feed-changed.
import { useCallback } from "react";
import { useRealtime } from "@get-bb/plugin-sdk/app";
import { useLive } from "../../ui/live";
import { FEED_CHANGED_CHANNEL, type FeedChanged } from "../contract";

export function useFeedCount(botId: string | null): number {
  const overview = useLive("feed.overview", botId ? { botId } : {}, { enabled: !!botId, pollMs: 5 * 60_000 });
  const { refresh } = overview;
  useRealtime(FEED_CHANGED_CHANNEL, useCallback((event: unknown) => {
    if (!botId || (event as FeedChanged | null)?.botId === botId) refresh();
  }, [botId, refresh]));
  return overview.data?.items.length ?? 0;
}
