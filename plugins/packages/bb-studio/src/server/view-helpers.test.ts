import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIGRATIONS } from "../migrations";
import { createViewHelpers, type ViewHelpersDeps } from "./view-helpers";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("createViewHelpers automations overview caching", () => {
  it("skips empty queries and fetches automations_overview once across all bots within the 5s TTL", async () => {
    const db = new Database(":memory:");
    for (const sql of MIGRATIONS.filter(Boolean)) db.exec(sql);
    try {
      const callRpc = vi.fn(async () => ({ schedules: [], triggers: [] }));
      const botList = [
        { id: "bot-1", name: "Alpha", threadId: "thr-1", updatedAt: 10 },
        { id: "bot-2", name: "Beta", threadId: "thr-2", updatedAt: 20 },
        { id: "bot-3", name: "Gamma", threadId: "thr-3", updatedAt: 30 },
      ];
      const helpers = createViewHelpers({
        bb: {
          sdk: { plugins: { callRpc } },
          server: { experimental_dataDir: "/tmp/nonexistent-bb-studio-test" },
        } as unknown as ViewHelpersDeps["bb"],
        db: db as unknown as ViewHelpersDeps["db"],
        hub: {} as ViewHelpersDeps["hub"],
        tabs: {} as ViewHelpersDeps["tabs"],
        stars: {} as ViewHelpersDeps["stars"],
        bots: {
          list: () => botList,
          stored: (id?: string) => botList.find((b) => b.id === (id ?? "bot-1")) ?? null,
          primaryId: () => "bot-1",
        } as unknown as ViewHelpersDeps["bots"],
        botThreads: {} as ViewHelpersDeps["botThreads"],
        automations: {
          builtinEntries: (botId: string) => [
            {
              id: `builtin-${botId}`,
              botId,
              kind: "schedule",
              name: `Digest ${botId}`,
              when: "Daily at 9:00 AM",
              status: "running",
              createdAt: null,
              bbIds: [],
              threadId: null,
              lastRunAt: 100,
              lastRun: "ok",
              instruction: null,
              script: null,
            },
          ],
        } as unknown as ViewHelpersDeps["automations"],
        scheduler: { has: () => false } as unknown as ViewHelpersDeps["scheduler"],
        artifacts: {} as ViewHelpersDeps["artifacts"],
        searchIndex: {} as ViewHelpersDeps["searchIndex"],
        threadTitles: {} as ViewHelpersDeps["threadTitles"],
        importedAt: () => null,
        tagsChanged: () => {},
      });

      // Empty/whitespace query skips automations_overview completely.
      expect(await helpers.newTabSearchSources.entries("", 8)).toEqual([]);
      expect(await helpers.newTabSearchSources.entries("   ", 8)).toEqual([]);
      expect(callRpc).not.toHaveBeenCalled();

      // Non-empty query across 3 bots calls automations_overview only once.
      const rows = await helpers.newTabSearchSources.entries("digest", 8);
      expect(rows.length).toBeGreaterThanOrEqual(3);
      expect(callRpc).toHaveBeenCalledTimes(1);

      // Repeated keystrokes and direct automationTableFor calls within 5s hit the TTL cache.
      await helpers.newTabSearchSources.entries("digest 2", 8);
      await helpers.automationTableFor("bot-2");
      expect(callRpc).toHaveBeenCalledTimes(1);

      // After 5s TTL expires, automations_overview is fetched fresh once.
      await vi.advanceTimersByTimeAsync(5_001);
      await helpers.newTabSearchSources.entries("digest 3", 8);
      expect(callRpc).toHaveBeenCalledTimes(2);
    } finally {
      db.close();
    }
  });
});
