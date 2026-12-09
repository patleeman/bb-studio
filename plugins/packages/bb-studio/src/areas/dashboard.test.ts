import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { ConversationRow, WorkerRow } from "../bot/threads-contract";
import type { FeedItem } from "../feed/contract";
import type { RouterStatusOutput } from "../router/contract";
import type { AreaView } from "./contract";
import { AreasDashboardService, extractNextPillsFromText, extractSummaryBullets, SYSTEMS_AREA_ID } from "./dashboard";
import { AreaStore } from "./store";

const NOW = Date.UTC(2026, 11, 9, 15, 30);

function makeArea(overrides: Partial<AreaView> & { id: string; name: string }): AreaView {
  return {
    covers: "",
    owner: { kind: "bot", botId: "bot_cos" },
    ownerName: "Chief of Staff",
    cadence: null,
    status: "ok",
    reason: null,
    now: null,
    open: [],
    runs: [],
    lastRun: null,
    nextRun: null,
    nextLabel: null,
    paused: false,
    links: [],
    statusFile: null,
    fileError: null,
    updatedAt: NOW - 60_000,
    ...overrides,
  };
}

function makeConv(overrides: Partial<ConversationRow> & { threadId: string; title: string }): ConversationRow {
  return {
    isMain: false,
    forkedFrom: null,
    projectId: null,
    updatedAt: NOW - 30_000,
    latest: null,
    running: false,
    needsYou: null,
    mirrored: false,
    hostName: null,
    modelName: null,
    ...overrides,
  };
}

function makeWorker(overrides: Partial<WorkerRow> & { threadId: string; title: string }): WorkerRow {
  return {
    status: "running",
    ownerConversationId: null,
    ownerTitle: null,
    projectId: null,
    updatedAt: NOW - 10_000,
    tag: null,
    branch: null,
    mirrored: false,
    sameTitle: 1,
    nestUnder: null,
    hostName: null,
    modelName: null,
    ...overrides,
  };
}

function makeFeed(overrides: Partial<FeedItem> & { id: string; title: string }): FeedItem {
  const { id, title, summary, ...rest } = overrides;
  return {
    id,
    botId: "bot_cos",
    kind: "task",
    publisher: { type: "thread", id: "thr_pub", title: "Publisher" },
    key: id,
    title,
    summary: summary ?? title,
    reason: null,
    payload: {},
    actions: [
      { id: "done", label: "Done", type: "close", outcome: "done" },
      { id: "open", label: "Open", type: "link", href: "https://example.com" },
    ],
    finish: "done",
    swipe: ["done"],
    primary: { id: "done", label: "Done", kind: "close" },
    secondary: [],
    doneLabel: "Done",
    priority: "normal",
    state: "new",
    unread: true,
    snoozeUntil: null,
    expiresAt: null,
    edits: {},
    working: null,
    link: null,
    anchor: null,
    tags: [],
    filters: [],
    outcome: null,
    feedback: null,
    createdAt: NOW - 120_000,
    updatedAt: NOW - 120_000,
    ...rest,
  } as FeedItem;
}

function makeRouterStatus(): RouterStatusOutput {
  return {
    checkedAt: NOW,
    disabledTargets: [],
    roles: [
      {
        role: "primary",
        label: "Primary",
        customized: false,
        candidates: [
          {
            key: "agy/neon",
            providerId: "agy",
            liveProviderId: "agy",
            model: "neon",
            liveModel: "neon",
            label: "Neon",
            family: "gemini",
            enabled: true,
            providerEnabled: true,
            state: "ready",
            usagePercent: 24,
            resetAt: null,
            cooldownUntil: null,
            cooldownReason: null,
            capabilities: { permissionModes: ["auto"], fork: true, vision: true, web: true, tools: true, local: false },
          },
          {
            key: "claude/opus",
            providerId: "claude",
            liveProviderId: "claude",
            model: "opus",
            liveModel: "opus",
            label: "Opus",
            family: "claude",
            enabled: true,
            providerEnabled: true,
            state: "high_usage",
            usagePercent: 94,
            resetAt: null,
            cooldownUntil: null,
            cooldownReason: null,
            capabilities: { permissionModes: ["auto"], fork: true, vision: true, web: true, tools: true, local: false },
          },
        ],
      },
    ],
    log: [
      {
        id: 42,
        createdAt: NOW - 5_000,
        caller: "bb-studio",
        role: "primary",
        providerId: "agy",
        model: "neon",
        family: "gemini",
        reason: "headroom ok",
        detail: null,
      },
    ],
  };
}

describe("extractNextPillsFromText & extractSummaryBullets", () => {
  it("parses ::next reply and do pills from assistant messages", () => {
    const text = [
      "- Built the Areas dashboard backend.",
      "- Wired RPCs into Studio.",
      '::next{reply="👍 Looks good|🔁 Try another way" do="📄 Open the diff"}',
    ].join("\n");
    const pills = extractNextPillsFromText(text);
    expect(pills).toEqual([
      { kind: "reply", emoji: "👍", label: "Looks good" },
      { kind: "reply", emoji: "🔁", label: "Try another way" },
      { kind: "do", emoji: "📄", label: "Open the diff" },
    ]);
    expect(extractSummaryBullets(text, null)).toEqual([
      "Built the Areas dashboard backend.",
      "Wired RPCs into Studio.",
    ]);
  });
});

describe("AreasDashboardService", () => {
  it("orders pinned, needs-you, and active areas before quiet areas, and enriches Systems", async () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE areas (id TEXT PRIMARY KEY, record TEXT NOT NULL, updated_at INTEGER NOT NULL);");
    const store = new AreaStore(db);

    const service = new AreasDashboardService({
      areas: () => [
        makeArea({ id: "area_quiet", name: "Taxes", covers: "Annual filings" }),
        makeArea({
          id: "area_studio",
          name: "BB Studio",
          covers: "Desktop app and plugins",
          owner: { kind: "lead", thread: "thr_studio" },
          runs: [{ at: NOW - 15_000, outcome: "ok", line: "Built plugin bundle", taskId: "task_1" }],
        }),
        makeArea({ id: "area_bufo", name: "bufo.cards", covers: "Card site" }),
      ],
      pins: () => store.pins(),
      setPin: (areaId, pinned) => store.setPin(areaId, pinned, NOW),
      machines: async () => [
        { id: "m_lab", name: "homelab", connected: true },
        { id: "m_mac", name: "MacBook", connected: false },
      ],
      routerStatus: async () => makeRouterStatus(),
      threads: async () => ({
        conversations: [
          makeConv({
            threadId: "thr_studio",
            title: "BB Studio",
            running: true,
            needsYou: { reason: "Approve Home tabs?", at: NOW - 20_000 },
            hostName: "homelab",
            modelName: "Neon",
          }),
          makeConv({
            threadId: "thr_main",
            title: "Chief of Staff",
            isMain: true,
            latest: "Checked homelab systems and BB Studio release status",
            updatedAt: NOW - 25_000,
          }),
        ],
        workers: [
          makeWorker({
            threadId: "thr_w1",
            title: "Build Areas Dashboard",
            status: "running",
            ownerConversationId: "thr_studio",
            nestUnder: "thr_studio",
            branch: "bb/areas-dash",
            hostName: "homelab",
          }),
          makeWorker({
            threadId: "thr_w2",
            title: "Fix sidebar icons",
            status: "done",
            ownerConversationId: "thr_studio",
            nestUnder: "thr_studio",
            updatedAt: NOW - 45_000,
          }),
        ],
      }),
      feedItems: () => [
        makeFeed({ id: "fd_bufo", title: "Publish new bufo.cards deck", priority: "high", tags: ["bufo.cards"] }),
        makeFeed({ id: "fd_general", title: "Morning brief", summary: "Daily summary" }),
      ],
      latestAssistantMessage: async (threadId) =>
        threadId === "thr_studio"
          ? { text: "- Ready for review\n::next{reply=\"👍 Ship it\"}", seq: 42 }
          : null,
      now: () => NOW,
    });

    const out = await service.dashboard();

    // Systems is pinned by default and comes first; then BB Studio (needs input) and bufo.cards (open feed); Taxes is quiet at the bottom.
    expect(out.areas.map((a) => a.id)).toEqual([SYSTEMS_AREA_ID, "area_studio", "area_bufo", "area_quiet"]);

    const systems = out.areas[0]!;
    expect(systems.pinned).toBe(true);
    expect(systems.kind).toBe("systems");
    expect(systems.machines).toEqual([
      { id: "m_lab", name: "homelab", status: "healthy", activeCount: 2, note: "2 active" },
      { id: "m_mac", name: "MacBook", status: "offline", activeCount: 0, note: "Offline" },
    ]);
    expect(systems.providers?.map((p) => [p.label, p.usagePercent, p.status])).toEqual([
      ["Neon", 24, "primary"],
      ["Opus", 94, "steered"],
    ]);
    // Shared Main thread appears in both Systems and BB Studio.
    expect(systems.threads.some((t) => t.threadId === "thr_main")).toBe(true);

    const studio = out.areas[1]!;
    expect(studio.kind).toBe("engineering");
    expect(studio.threads.some((t) => t.threadId === "thr_main")).toBe(true);
    const lead = studio.threads.find((t) => t.threadId === "thr_studio")!;
    expect(lead.status).toBe("needs-input");
    expect(lead.messageSeq).toBe(42);
    expect(lead.nextPills).toEqual([{ kind: "reply", emoji: "👍", label: "Ship it" }]);
    expect(lead.subagents.map((s) => s.threadId)).toEqual(["thr_w1"]);
    expect(studio.recentlyFinished.map((f) => f.title)).toEqual(["Built plugin bundle", "Fix sidebar icons"]);

    const bufo = out.areas[2]!;
    expect(bufo.kind).toBe("content");
    expect(bufo.feedItems.map((f) => f.id)).toEqual(["fd_bufo"]);

    const quiet = out.areas[3]!;
    expect(quiet.quiet).toBe(true);

    // Unmatched feed item lands in generalFeed.
    expect(out.generalFeed.map((f) => f.id)).toEqual(["fd_general"]);

    // Pin persistence: unpin Systems, pin Taxes -> Taxes moves to top!
    service.pin({ areaId: SYSTEMS_AREA_ID, pinned: false });
    service.pin({ areaId: "area_quiet", pinned: true });
    const afterPin = await service.dashboard();
    expect(afterPin.areas[0]!.id).toBe("area_quiet");
    expect(afterPin.areas[0]!.pinned).toBe(true);
    expect(afterPin.areas.find((a) => a.id === SYSTEMS_AREA_ID)?.pinned).toBe(false);
  });

  it("handles failing machines/router calls gracefully without throwing", async () => {
    const service = new AreasDashboardService({
      areas: () => [],
      pins: () => new Map(),
      setPin: () => {},
      machines: async () => { throw new Error("hosts offline"); },
      routerStatus: async () => { throw new Error("router unavailable"); },
      threads: async () => { throw new Error("threads unavailable"); },
      feedItems: () => [],
      now: () => NOW,
    });

    const out = await service.dashboard();
    expect(out.areas).toHaveLength(1);
    expect(out.areas[0]!.id).toBe(SYSTEMS_AREA_ID);
    expect(out.areas[0]!.machines).toEqual([]);
    expect(out.areas[0]!.providers).toEqual([]);
    expect(out.generalFeed).toEqual([]);
  });

  it("aggregates, orders, and filters activityLog events with transcript refs", async () => {
    const service = new AreasDashboardService({
      areas: () => [
        makeArea({
          id: "area_studio",
          name: "BB Studio",
          owner: { kind: "lead", thread: "thr_studio" },
          runs: [{ at: NOW - 40_000, outcome: "ok", line: "Tests green", taskId: "task_9" }],
        }),
      ],
      pins: () => new Map(),
      setPin: () => {},
      machines: async () => [],
      routerStatus: async () => makeRouterStatus(),
      threads: async () => ({
        conversations: [
          makeConv({
            threadId: "thr_studio",
            title: "BB Studio",
            running: true,
            needsYou: { reason: "Confirm ship", at: NOW - 10_000 },
            updatedAt: NOW - 20_000,
          }),
        ],
        workers: [
          makeWorker({
            threadId: "thr_w1",
            title: "UI polish",
            status: "done",
            ownerConversationId: "thr_studio",
            updatedAt: NOW - 30_000,
          }),
        ],
      }),
      feedItems: () => [makeFeed({ id: "fd_1", title: "Review PR #42", updatedAt: NOW - 50_000 })],
      now: () => NOW,
    });

    const all = await service.activityLog();
    // Ordered newest-first
    expect(all.events.map((e) => e.type)).toEqual(["ROUT", "NEED", "WORK", "SHIP", "SHIP", "FEED"]);
    expect(all.events.find((e) => e.type === "NEED")?.threadId).toBe("thr_studio");

    const byArea = await service.activityLog({ area: "area_studio" });
    expect(byArea.events.every((e) => e.areaId === "area_studio")).toBe(true);
    expect(byArea.events.length).toBeGreaterThanOrEqual(3);

    const byQuery = await service.activityLog({ query: "headroom" });
    expect(byQuery.events).toHaveLength(1);
    expect(byQuery.events[0]!.type).toBe("ROUT");
    expect(byQuery.areas.map((a) => a.id)).toEqual([SYSTEMS_AREA_ID, "area_studio"]);
  });

  it("caches latestAssistantMessage by threadId:updatedAt and populates messageSeq on finished and log items", async () => {
    let calls = 0;
    const service = new AreasDashboardService({
      areas: () => [
        makeArea({ id: "area_studio", name: "BB Studio", owner: { kind: "lead", thread: "thr_studio" } }),
      ],
      pins: () => new Map(),
      setPin: () => {},
      machines: async () => [],
      routerStatus: async () => null,
      threads: async () => ({
        conversations: [makeConv({ threadId: "thr_studio", title: "BB Studio", updatedAt: NOW - 10_000 })],
        workers: [
          makeWorker({
            threadId: "thr_fin",
            title: "Finished task",
            status: "done",
            ownerConversationId: "thr_studio",
            nestUnder: "thr_studio",
            updatedAt: NOW - 20_000,
          }),
        ],
      }),
      feedItems: () => [],
      latestAssistantMessage: async (threadId) => {
        calls++;
        return { text: `Reply for ${threadId}`, seq: threadId === "thr_fin" ? 91 : 44 };
      },
      now: () => NOW,
    });

    const first = await service.dashboard();
    const second = await service.dashboard();
    expect(calls).toBe(2); // Once per thread across both dashboard polls.
    const studio = first.areas.find((a) => a.id === "area_studio")!;
    expect(studio.recentlyFinished[0]?.messageSeq).toBe(91);
    expect(second.areas.find((a) => a.id === "area_studio")?.threads[0]?.messageSeq).toBe(44);

    const log = await service.activityLog();
    expect(log.events.find((e) => e.threadId === "thr_fin")?.messageSeq).toBe(91);
    expect(calls).toBe(2); // Reused cached entry for thr_fin:updatedAt!
  });

  it("refuses areas.send for locked Instant chats and hidden/archived/deleted/missing threads", async () => {
    const records: Record<string, { id: string; visibility?: string; archivedAt?: number | null; deletedAt?: number | null } | null> = {
      thr_ok: { id: "thr_ok", visibility: "visible", archivedAt: null, deletedAt: null },
      thr_hidden: { id: "thr_hidden", visibility: "hidden", archivedAt: null, deletedAt: null },
      thr_archived: { id: "thr_archived", visibility: "visible", archivedAt: NOW - 1000, deletedAt: null },
      thr_deleted: { id: "thr_deleted", visibility: "visible", archivedAt: null, deletedAt: NOW - 500 },
      thr_ask: { id: "thr_ask", visibility: "visible", archivedAt: null, deletedAt: null },
    };
    const sent: [string, string][] = [];
    const service = new AreasDashboardService({
      areas: () => [],
      pins: () => new Map(),
      setPin: () => {},
      machines: async () => [],
      routerStatus: async () => null,
      threads: async () => ({ conversations: [], workers: [] }),
      feedItems: () => [],
      refuseAsk: async (threadId, what) => {
        if (threadId === "thr_ask") throw new Error(`That's an Instant chat: ${what}. Hand it off to a thread first.`);
      },
      getThread: async (threadId) => records[threadId] ?? null,
      sendThread: async (threadId, text) => {
        sent.push([threadId, text]);
        return { messageSeq: 123 };
      },
      now: () => NOW,
    });

    await expect(service.send({ threadId: "thr_ask", text: "hi" })).rejects.toThrow(/Instant chat/);
    await expect(service.send({ threadId: "thr_hidden", text: "hi" })).rejects.toThrow(/hidden/);
    await expect(service.send({ threadId: "thr_archived", text: "hi" })).rejects.toThrow(/archived/);
    await expect(service.send({ threadId: "thr_deleted", text: "hi" })).rejects.toThrow(/deleted/);
    await expect(service.send({ threadId: "thr_missing", text: "hi" })).rejects.toThrow(/not found/i);
    expect(sent).toEqual([]);

    const res = await service.send({ threadId: "  thr_ok  ", text: "  Ship it  " });
    expect(res).toEqual({ ok: true, threadId: "thr_ok", messageSeq: 123 });
    expect(sent).toEqual([["thr_ok", "Ship it"]]);
  });
});
