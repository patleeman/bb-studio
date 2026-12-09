import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MIGRATIONS } from "../migrations";
import { latestUserMessageId, recentReactionsContext, setupMessageReactions } from "./badges-server";
import { BUFO_DATA_URL, BUFO_SMOL_BASE_URL, BufoPackService } from "./bufo-pack";
import { BUFO_IMAGE_HTTP_ROUTE, MESSAGE_REACTIONS_CHANNEL, type ReactionPackId } from "./contract";

type RegisteredTool = {
  name: string;
  execute(input: unknown, ctx: { threadId?: string }): Promise<string>;
};

let cleanup: (() => Promise<void>) | null = null;

afterEach(async () => {
  if (cleanup) {
    await cleanup();
    cleanup = null;
  }
});

function createServerFixture(options?: {
  timelineRows?: unknown[];
  resolveActor?: (threadId: string) => string | null | undefined;
  defaultPack?: ReactionPackId;
  bufoPack?: BufoPackService;
  now?: () => number;
}) {
  const timeline = vi.fn(async () => ({ rows: options?.timelineRows ?? [] }));
  const host = createFakePluginHost({
    pluginId: "studio",
    sdk: {
      threads: { timeline },
    },
  } as never);
  cleanup = () => host.harness.lifecycle.dispose();

  const db = host.bb.storage.database();
  host.bb.storage.migrate(db, MIGRATIONS);

  const published: { channel: string; payload: unknown }[] = [];
  const origPublish = host.bb.realtime.publish.bind(host.bb.realtime);
  host.bb.realtime.publish = ((channel: string, payload: unknown) => {
    published.push({ channel, payload });
    return origPublish(channel, payload);
  }) as typeof host.bb.realtime.publish;

  const { store, bufoPack, recentReactionsContext: recentContext } = setupMessageReactions({
    bb: host.bb,
    db,
    resolveActor: options?.resolveActor ?? (() => "bot_main"),
    getDefaultPack: () => options?.defaultPack ?? "bufo",
    bufoPack: options?.bufoPack,
    now: options?.now,
  });

  const tools = (host.harness.registrations as unknown as { agentTools: RegisteredTool[] }).agentTools;
  const reactTool = tools.find((t) => t.name === "message_react")!;
  const callRpc = (method: string, input: unknown) =>
    (host.harness as unknown as { callRpc(m: string, i: unknown): Promise<unknown> }).callRpc(method, input);
  const fetchHttp = (method: string, path: string) =>
    host.harness.behavior.fetchHttp(method, path);

  return { store, bufoPack, recentContext, reactTool, callRpc, fetchHttp, published, timeline };
}

describe("message reactions server RPCs and message_react tool", () => {
  it("extracts the latest user message id including nested turn children", () => {
    expect(
      latestUserMessageId([
        { kind: "conversation", role: "user", id: "m_1" },
        {
          kind: "turn",
          id: "turn_1",
          children: [
            { kind: "conversation", role: "user", id: "m_2" },
            { kind: "conversation", role: "assistant", id: "m_3" },
          ],
        },
        { kind: "conversation", role: "assistant", id: "m_4" },
      ]),
    ).toBe("m_2");
    expect(latestUserMessageId([])).toBeNull();
  });

  it("skips relayed, system, and automation turns when finding the latest user message", () => {
    expect(
      latestUserMessageId([
        { kind: "conversation", role: "user", initiator: "user", id: "m_real", text: "Looks great!" },
        { kind: "conversation", role: "assistant", id: "m_asst", text: "Thanks!" },
        { kind: "conversation", role: "user", initiator: "system", id: "m_sys_init", text: "System prompt" },
        { kind: "conversation", role: "user", initiator: "agent", id: "m_agent_init", text: "Relayed" },
        { kind: "conversation", role: "user", initiator: "user", senderThreadId: "thr_other", id: "m_sender", text: "From worker" },
        { kind: "conversation", role: "user", initiator: "user", id: "m_bb_sys", text: "[bb system] Heartbeat check" },
        { kind: "conversation", role: "user", initiator: "user", id: "m_bb_auto", text: "[bb automation due:aut_1] Daily summary" },
        { kind: "conversation", role: "user", initiator: "user", id: "m_bb_msg", text: "[bb message from thread:thr_2] Done" },
        { kind: "conversation", role: "user", initiator: "user", id: "m_bb_studio", text: "[bb studio] Context update" },
        { kind: "conversation", role: "user", initiator: "user", id: "m_bb_signals", text: "[bb signals] New event" },
        { kind: "conversation", role: "user", initiator: "user", id: "m_bb_feed", text: "[bb feed action] Approved" },
        { kind: "system", role: "user", id: "m_wrong_kind", text: "Hello" },
      ]),
    ).toBe("m_real");

    expect(
      latestUserMessageId([
        { kind: "conversation", role: "user", id: "m_only_sys", text: "[bb system] Boot" },
        { kind: "conversation", role: "user", id: "m_only_auto", text: "[bb automation due:aut_2] Run" },
      ]),
    ).toBeNull();
  });

  it("handles reactions.list and reactions.toggle RPCs and publishes realtime events", async () => {
    const { callRpc, published } = createServerFixture();

    expect(await callRpc("reactions.list", { threadId: "thr_1" })).toEqual({ reactions: {} });

    const toggledOn = await callRpc("reactions.toggle", {
      threadId: "thr_1",
      messageId: "msg_1",
      emoji: "👍",
    });
    expect(toggledOn).toEqual({
      messageId: "msg_1",
      added: true,
      reactions: [{ emoji: "👍", count: 1, actors: ["user"], userReacted: true }],
    });
    expect(published).toEqual([
      { channel: MESSAGE_REACTIONS_CHANNEL, payload: { threadId: "thr_1", messageId: "msg_1" } },
    ]);

    expect(await callRpc("reactions.list", { threadId: "thr_1" })).toEqual({
      reactions: {
        msg_1: [{ emoji: "👍", count: 1, actors: ["user"], userReacted: true }],
      },
    });

    const toggledOff = await callRpc("reactions.toggle", {
      threadId: "thr_1",
      messageId: "msg_1",
      emoji: "👍",
    });
    expect(toggledOff).toEqual({ messageId: "msg_1", added: false, reactions: [] });
    expect(published).toHaveLength(2);
  });

  it("reacts to an explicit messageId and supports remove: true via message_react", async () => {
    const { reactTool, store, published } = createServerFixture();

    const added = await reactTool.execute({ messageId: "msg_42", emoji: "🐸" }, { threadId: "thr_1" });
    expect(added).toContain("🐸");
    expect(added).toContain("msg_42");
    expect(store.listForThread("thr_1")).toEqual({
      msg_42: [{ emoji: "🐸", count: 1, actors: ["bot_main"], userReacted: false }],
    });
    expect(published).toEqual([
      { channel: MESSAGE_REACTIONS_CHANNEL, payload: { threadId: "thr_1", messageId: "msg_42" } },
    ]);

    // Idempotent second add does not republish
    await reactTool.execute({ messageId: "msg_42", emoji: "🐸" }, { threadId: "thr_1" });
    expect(published).toHaveLength(1);

    // Removing removes the badge and publishes
    const removed = await reactTool.execute(
      { messageId: "msg_42", emoji: "🐸", remove: true },
      { threadId: "thr_1" },
    );
    expect(removed).toContain("Removed");
    expect(store.listForThread("thr_1")).toEqual({});
    expect(published).toHaveLength(2);
  });

  it("defaults to the latest user message when messageId is omitted", async () => {
    const { reactTool, store, timeline } = createServerFixture({
      timelineRows: [
        { kind: "conversation", role: "user", id: "msg_old" },
        { kind: "conversation", role: "assistant", id: "msg_reply" },
        { kind: "conversation", role: "user", id: "msg_latest" },
      ],
    });

    const result = await reactTool.execute({ emoji: "✅" }, { threadId: "thr_9" });
    expect(timeline).toHaveBeenCalledWith({ threadId: "thr_9", segmentLimit: "2" });
    expect(result).toContain("msg_latest");
    expect(store.listForThread("thr_9")).toEqual({
      msg_latest: [{ emoji: "✅", count: 1, actors: ["bot_main"], userReacted: false }],
    });
  });

  it("returns a helpful message when no user message exists in the timeline", async () => {
    const { reactTool, published } = createServerFixture({
      timelineRows: [{ kind: "conversation", role: "assistant", id: "msg_only_asst" }],
    });

    const result = await reactTool.execute({ emoji: "👍" }, { threadId: "thr_empty" });
    expect(result).toMatch(/couldn't find a user message/i);
    expect(published).toHaveLength(0);
  });

  it("serves reaction_packs RPC and cached Bufo images over the HTTP route", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "studio-bufo-route-"));
    try {
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]);
      const bufoPack = new BufoPackService({
        cacheDir,
        guardOptions: {
          resolve: async () => ["93.184.216.34"],
          transport: async (url) => {
            if (url.toString() === BUFO_DATA_URL) {
              return new Response(
                JSON.stringify({
                  tags: ["core", "approve"],
                  bufos: [{ id: "bufo-approve", fileType: "png", tags: ["core", "approve"] }],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (url.toString() === `${BUFO_SMOL_BASE_URL}/bufo-approve.png`) {
              return new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } });
            }
            return new Response("Not found", { status: 404 });
          },
        },
      });

      const { callRpc, fetchHttp } = createServerFixture({ defaultPack: "bufo", bufoPack });

      const packs = await callRpc("reaction_packs", {});
      expect(packs).toEqual({
        defaultPack: "bufo",
        packs: [
          {
            id: "bufo",
            label: "Bufos",
            entries: [
              {
                id: "bufo-approve",
                shortcode: ":bufo-approve:",
                tags: ["core", "approve"],
                imageUrl: "/api/v1/plugins/studio/http/emoji-packs/bufo?id=bufo-approve",
              },
            ],
          },
          { id: "emoji", label: "Emojis" },
        ],
      });

      const okRes = await fetchHttp("GET", `${BUFO_IMAGE_HTTP_ROUTE}?id=bufo-approve`);
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("content-type")).toBe("image/png");
      expect(okRes.headers.get("cache-control")).toBe("public, max-age=604800, immutable");
      expect(new Uint8Array(await okRes.arrayBuffer())).toEqual(pngBytes);

      const badRes = await fetchHttp("GET", `${BUFO_IMAGE_HTTP_ROUTE}?id=..%2Fsecret`);
      expect(badRes.status).toBe(404);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("formats recent user reactions context newest-first and returns null when empty", () => {
    let tick = 100;
    const { store, recentContext } = createServerFixture({ now: () => ++tick });

    expect(recentContext("thr_ctx")).toBeNull();
    expect(recentReactionsContext(store, "   ")).toBeNull();

    // Bot reaction alone does not appear in user reaction context
    store.set({ threadId: "thr_ctx", messageId: "msg_bot", actor: "bot_main", emoji: "🐸" });
    expect(recentContext("thr_ctx")).toBeNull();

    store.set({ threadId: "thr_ctx", messageId: "msg_1", actor: "user", emoji: "👍" });
    store.set({ threadId: "thr_ctx", messageId: "msg_2", actor: "user", emoji: ":bufo-approve:" });

    expect(recentContext("thr_ctx")).toBe(
      "Recent user reactions in this thread:\n- :bufo-approve: on message msg_2\n- 👍 on message msg_1",
    );

    // Sanitizes Unicode line/paragraph separators to single line
    const customStore = {
      listRecentUserReactions: () => [
        { messageId: "msg\u2028a\u2029b", emoji: "👍\u2028🔥", createdAt: 1 },
      ],
    };
    expect(recentReactionsContext(customStore, "thr_sep")).toBe(
      "Recent user reactions in this thread:\n- 👍 🔥 on message msg a b",
    );
  });
});
