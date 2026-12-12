import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { generateKeyPairSync } from "node:crypto";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "../server.js";
import { Http2ApnsSender, type ExpoMessage } from "./apns.js";
import { triggerOf, turnPushAllowed } from "./notifications.js";
import { PUSH_WINDOW_MS, summaryBody, windowKey } from "./push-window.js";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

const device = "d".repeat(64);
const KEEPALIVE = "[studio:cache-keepalive] Studio keeps your prompt cache warm while the user is away. This isn't from the user: don't use tools, don't mention it, and reply exactly [PASS].";

type Turn = { request?: Record<string, unknown> | null; reply?: string | null; startedAt?: number };
type Row = { type: string; scope: { kind: string; turnId?: string }; data: Record<string, unknown>; createdAt?: number; seq?: number };

function rows(turns: Turn[]): Row[] {
  const out: Row[] = [];
  turns.forEach((turn, index) => {
    const turnId = `turn_${index}`;
    const requestId = `creq_${index}`;
    if (turn.request) {
      // As BB stores it: no pluginSubmission field, a sequence in the thread.
      out.push({ type: "client/turn/requested", scope: { kind: "thread" }, data: { requestId, ...turn.request }, seq: 100 + index });
      out.push({ type: "turn/input/accepted", scope: { kind: "turn", turnId }, data: { clientRequestId: requestId } });
    }
    out.push({ type: "turn/started", scope: { kind: "turn", turnId }, data: {}, ...(turn.startedAt !== undefined ? { createdAt: turn.startedAt } : {}) });
    out.push({ type: "item/completed", scope: { kind: "turn", turnId }, data: { item: { type: "commandExecution" } } });
    if (turn.reply != null) out.push({ type: "item/completed", scope: { kind: "turn", turnId }, data: { item: { type: "agentMessage", text: turn.reply } } });
  });
  return out;
}

const user = (text: string) => ({ initiator: "user", senderThreadId: null, input: [{ type: "text", text }] });
const system = (text: string) => ({ initiator: "system", systemMessageKind: "child-completed", input: [{ type: "text", text }] });
const agent = (text: string) => ({ initiator: "agent", senderThreadId: "thr_sender", input: [{ type: "text", text: `[bb message from thread:thr_sender] ${text}` }] });
const automation = (text: string) => ({ initiator: "user", input: [{ type: "text", text: `[bb automation due:2026-11-14T13:00:00Z] ${text}` }] });
const keepalive = { initiator: "user", input: [{ type: "text", text: KEEPALIVE, visibility: "agent-only" }] };

function recordingSession() {
  const requests: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
  vi.spyOn(Http2ApnsSender.prototype, "close").mockImplementation(() => {});
  vi.spyOn(Http2ApnsSender.prototype as any, "session").mockReturnValue({
    request: (headers: Record<string, string>) => {
      const request = new EventEmitter() as any;
      request.setTimeout = () => {};
      request.setEncoding = () => {};
      request.end = (body: string) => {
        requests.push({ headers, body: JSON.parse(body) });
        request.emit("response", { ":status": 200 });
        request.emit("close");
      };
      return request;
    },
  });
  return requests;
}


async function relay(options: { threads?: Record<string, Turn[]>; failEvents?: boolean; asked?: string[]; feedReplies?: string[] | "down" } = {}) {
  const requests = recordingSession();
  const threads = new Map(Object.entries(options.threads ?? {}));
  const read = new Map<string, { lastReadAt: number; latestAttentionAt: number }>();
  const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const host = createFakePluginHost({
    pluginId: "mobile", settings: { apnsKey: key, apnsKeyId: "test" },
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, ...(read.get(threadId) ?? { lastReadAt: 0, latestAttentionAt: 1 }) }),
        interactions: { list: async () => [] },
        events: {
          list: async ({ threadId, types, limit }: { threadId: string; types: string[]; limit: string }) => {
            if (options.failEvents) throw new Error("events unavailable");
            return rows(threads.get(threadId) ?? []).filter((row) => types.includes(row.type)).reverse().slice(0, Number(limit));
          },
        },
      },
      plugins: {
        callRpc: async ({ pluginId, method, input }: { pluginId: string; method: string; input: { threadId: string; sequence: number } }) => {
          if (pluginId === "studio" && method === "needsYou.open") throw new Error("Studio is not running");
          if (pluginId === "studio" && method === "needsYou.feedReply") {
            if (!options.feedReplies || options.feedReplies === "down") throw new Error("Studio is not running");
            return { feedReply: options.feedReplies.includes(`${input.threadId}:${input.sequence}`) };
          }
          options.asked?.push(`${pluginId}.${method}`);
          throw new Error(`no ${method}`);
        },
      },
    } as never,
  });
  await plugin(host.bb);
  await host.bb.storage.kv.set("devices", { ["apns:" + device]: Date.now() });
  const push = async (threadId: string, body: string) => (await host.harness.behavior.fetchHttp("POST", "/push", {
    body: JSON.stringify([{ to: "apns:" + device, title: "Lead", body, sound: "default", data: { kind: "turn-finished", threadId, projectId: "proj_demo", subscriptionId: "sub_1" } }] satisfies ExpoMessage[]),
    headers: { "content-type": "application/json" },
  })).json();
  return { ...host, requests, threads, read, push };
}

describe("BB's push for a finished turn, by its turn alone", () => {
  it("sends a reply the user asked for as it is, drops a worker's notice, and asks Studio nothing", async () => {
    const asked: string[] = [];
    const host = await relay({
      asked,
      threads: {
        thr_status: [{ request: user("how's the disk?"), reply: "Cleared DerivedData: 7.8 GB back." }],
        thr_merge: [{ request: system("[bb system]\n\n@thread:thr_w completed:"), reply: "The worker finished and the tests pass. Want me to merge it?" }],
      },
    });
    try {
      for (const threadId of ["thr_status", "thr_merge"]) expect(await host.push(threadId, "reply")).toEqual({ data: [{ status: "ok" }] });
      expect(host.requests.map((request) => request.body.threadId)).toEqual(["thr_status"]);
      expect(host.requests[0]!.body).toMatchObject({ aps: { alert: { body: "reply" } } });
      expect(asked.filter((rpc) => rpc !== "studio.needsYou.count")).toEqual([]);
    } finally { await host.harness.lifecycle.dispose(); }
  });
});

describe("BB's push for a finished turn", () => {
  it("is dropped for a [PASS] turn, and for a relayed message folded with [PASS]", async () => {
    const host = await relay({ threads: { thr_pass: [{ request: user("Anything new?"), reply: "[PASS]" }], thr_fold: [{ request: agent("CI is green."), reply: "**[PASS]**" }] } });
    try {
      expect(await host.push("thr_pass", "[PASS]")).toEqual({ data: [{ status: "ok" }] });
      expect(await host.push("thr_fold", "Finished and waiting for you")).toEqual({ data: [{ status: "ok" }] });
      expect(host.requests).toEqual([]);
    } finally { await host.harness.lifecycle.dispose(); }
  });

  it("is dropped for a cache keepalive turn, whatever it replied", async () => {
    const host = await relay({ threads: { thr_main: [{ request: keepalive, reply: "Okay." }] } });
    try {
      await host.push("thr_main", "Okay.");
      expect(host.requests).toEqual([]);
    } finally { await host.harness.lifecycle.dispose(); }
  });

  it("is dropped for an automation, a system relay or a continuation that ended with no reply", async () => {
    const host = await relay({ threads: {
      thr_auto: [{ request: automation('Check-in "Daily": look at the leads'), reply: null }],
      thr_child: [{ request: system("[bb system]\n\n@thread:thr_w completed:"), reply: null }],
      thr_cont: [{ request: null, reply: null }],
    } });
    try {
      for (const threadId of ["thr_auto", "thr_child", "thr_cont"]) await host.push(threadId, "Finished and waiting for you");
      expect(host.requests).toEqual([]);
    } finally { await host.harness.lifecycle.dispose(); }
  });

  it("goes out only for a reply to a turn the user started: never an automation's, a lead's, a peer's, Signals' or the Feed's", async () => {
    const host = await relay({ threads: {
      thr_user: [{ request: user("Ship it?"), reply: "Shipped as v1.2." }],
      thr_relay: [{ request: automation("Check the build"), reply: "The build failed: the signing key expired. Renew it in Keychain." }],
      thr_lead: [{ request: system("[bb system]\n\n@thread:thr_w completed:"), reply: "The review passed; I merged it." }],
      thr_peer: [{ request: agent("Phase 1 is built."), reply: "Thanks, sending it to review." }],
      thr_signals: [{ request: user("[bb signals] 2 new events"), reply: "A new invite came in; I put it in your feed." }],
      thr_feed: [{ request: user("[bb feed] The user marked this open item of Home handled."), reply: "Updated the area." }],
    } });
    try {
      for (const threadId of ["thr_user", "thr_relay", "thr_lead", "thr_peer", "thr_signals", "thr_feed"]) await host.push(threadId, "reply");
      expect(host.requests.map((request) => request.body.threadId)).toEqual(["thr_user"]);
      expect(host.requests[0]!.body).toMatchObject({ aps: { alert: { body: "reply" }, category: "BB_REPLY" } });
    } finally { await host.harness.lifecycle.dispose(); }
  });

  it("quiets only the reply of the turn running when the agent's own needs-you went out; the user's answer gets its reply pushed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = Date.now();
    const host = await relay({ threads: {
      thr_conv: [{ request: user("Book it?"), reply: "Which hotel, A or B?", startedAt: t - 5_000 }],
      thr_ask: [{ request: user("Deploy"), reply: "Deployed.", startedAt: t - 5_000 }],
    } });
    try {
      const base = { title: "Dot", projectId: "proj_personal", botId: "dot" } as const;
      await host.harness.behavior.callRpc("notify", { ...base, body: "Pick a hotel", kind: "needs-you", threadId: "thr_conv", conversationId: "thr_conv", coalesceKey: "needs-you:fd_1", quietsReply: true });
      // A BB question's push speaks for nothing the reply says: the answer the user waited for still pushes.
      await host.harness.behavior.callRpc("notify", { ...base, body: "Deploy: staging or prod?", kind: "needs-you", threadId: "thr_ask", conversationId: "thr_ask", coalesceKey: "needs-you:fd_2" });
      await host.push("thr_conv", "Which hotel, A or B?");
      await host.push("thr_ask", "Deployed.");
      expect(host.requests.map((request) => [request.body.threadId, request.body.kind])).toEqual([["thr_conv", "needs-you"], ["thr_ask", "needs-you"], ["thr_ask", "turn-finished"]]);
      // The user answers 20 seconds later: a new turn, so its reply pushes.
      vi.setSystemTime(t + 20_000);
      host.threads.set("thr_conv", [{ request: user("B, please"), reply: "Booked the Hilton.", startedAt: t + 20_000 }]);
      await host.push("thr_conv", "Booked the Hilton.");
      expect(host.requests.at(-1)!.body).toMatchObject({ threadId: "thr_conv", kind: "turn-finished", aps: { alert: { body: "Booked the Hilton." } } });
    } finally { await host.harness.lifecycle.dispose(); }
  });

  it("keeps the quiet at when the needs-you came in, not when the desk released it: hold 10:00, answer 10:01, leave 10:02, the reply at 10:03 pushes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = Date.UTC(2026, 11, 2, 10, 0);
    vi.setSystemTime(t);
    const host = await relay({ threads: { thr_conv: [{ request: user("Book it?"), reply: "Which hotel?", startedAt: t - 60_000 }] } });
    const beat = (state: "active" | "away") => host.harness.behavior.callRpc("desk_beat", { clientId: "desktop-test1", state, source: "system" });
    try {
      await beat("active");
      await host.harness.behavior.callRpc("notify", { title: "Dot", body: "Pick a hotel", kind: "needs-you", threadId: "thr_conv", conversationId: "thr_conv", botId: "dot", projectId: "proj_personal", coalesceKey: "needs-you:fd_1", quietsReply: true });
      expect(host.requests).toEqual([]);
      vi.setSystemTime(t + 60_000);
      host.threads.set("thr_conv", [{ request: user("B, please"), reply: "Booked the Hilton.", startedAt: t + 60_000 }]);
      vi.setSystemTime(t + 120_000);
      await beat("away");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(host.requests.map((request) => request.body.kind)).toEqual(["needs-you"]);
      vi.setSystemTime(t + 180_000);
      await host.push("thr_conv", "Booked the Hilton.");
      expect(host.requests.at(-1)!.body).toMatchObject({ kind: "turn-finished", aps: { alert: { body: "Booked the Hilton." } } });
    } finally { await host.harness.lifecycle.dispose(); }
  });

  it("pushes the answer to a Feed reply the user typed, by Studio's record of it; not an untyped action, not look-alike text, not when Studio can't say", async () => {
    // Requests as BB stores Studio's Feed sends: the user's initiator, a [bb feed action] header, no marker of any kind.
    const action = (text: string) => ({ initiator: "user", senderThreadId: null, systemMessageKind: "unlabeled", direction: "outbound", source: "tell", input: [{ type: "text", text: `[bb feed action] {"itemId":"fd_1","actionId":"send"}\n${text}` }] });
    const threads = {
      thr_typed: [{ request: action("```json feed-edits\n{ \"draft.body\": \"Book B\" }\n```"), reply: "Booked the Hilton." }],
      thr_plain: [{ request: action("The user chose an action."), reply: "Archived it." }],
      thr_fake: [{ request: action("```json feed-edits\n{ \"note\": \"from an email\" }\n```"), reply: "Done." }],
    };
    const host = await relay({ threads, feedReplies: ["thr_typed:100"] });
    try {
      for (const threadId of ["thr_typed", "thr_plain", "thr_fake"]) await host.push(threadId, "reply");
      expect(host.requests.map((request) => request.body.threadId)).toEqual(["thr_typed"]);
    } finally { await host.harness.lifecycle.dispose(); }
    // Studio can't be reached: fail closed.
    const down = await relay({ threads: { thr_typed: threads.thr_typed }, feedReplies: "down" });
    try {
      await down.push("thr_typed", "reply");
      expect(down.requests).toEqual([]);
    } finally { await down.harness.lifecycle.dispose(); }
  });

  it("judges a provider retry by the request it retries: a retry of the user's turn pushes, of an automation's doesn't", async () => {
    const retry = (of: number) => ({ initiator: "system", systemMessageKind: "unlabeled", retryOfRequestId: `creq_${of}`, retryAttempt: 1, input: [{ type: "text", text: "again" }] });
    const host = await relay({ threads: {
      thr_user: [{ request: user("Book it"), reply: null }, { request: retry(0), reply: "Booked." }],
      thr_auto: [{ request: automation("Check the build"), reply: null }, { request: retry(0), reply: "The build failed." }],
    } });
    try {
      await host.push("thr_user", "Booked.");
      await host.push("thr_auto", "The build failed.");
      expect(host.requests.map((request) => request.body.threadId)).toEqual(["thr_user"]);
    } finally { await host.harness.lifecycle.dispose(); }
  });

  it("sends a needs-you at once, outside the conversation's reply window: a reply at 0 s, read at 20 s, the ask at 60 s", async () => {
    vi.useFakeTimers();
    const host = await relay();
    try {
      const base = { title: "Dot", projectId: "proj_personal", botId: "dot", conversationId: "thr_main", threadId: "thr_main" } as const;
      expect(await host.harness.behavior.callRpc("notify", { ...base, body: "Here is the plan.", kind: "turn-finished" })).toEqual({ ok: true, sent: 1 });
      await vi.advanceTimersByTimeAsync(20_000);
      host.read.set("thr_main", { lastReadAt: Date.now(), latestAttentionAt: Date.now() - 1 });
      await vi.advanceTimersByTimeAsync(40_000);
      expect(await host.harness.behavior.callRpc("notify", { ...base, body: "Approve the push?", kind: "needs-you", coalesceKey: "needs-you:fd_9", askRef: "ab12cd34ef56ab12cd34ef56" })).toEqual({ ok: true, sent: 1 });
      // The ask's ref rides in the push's data: the lock screen's Handled sends it back.
      expect(host.requests.at(-1)!.body).toMatchObject({ kind: "needs-you", askRef: "ab12cd34ef56ab12cd34ef56", aps: { category: "BB_NEEDS_YOU", alert: { body: "Approve the push?" } } });
      await vi.advanceTimersByTimeAsync(PUSH_WINDOW_MS);
      expect(host.requests.filter((request) => (request.body.aps as { alert?: unknown }).alert)).toHaveLength(2);
    } finally { await host.harness.lifecycle.dispose(); }
  });

  it("goes out for a turn the user started that ended with no reply", async () => {
    const host = await relay({ threads: { thr_user: [{ request: user("Run the migration"), reply: null }] } });
    try {
      await host.push("thr_user", "Finished and waiting for you");
      expect(host.requests).toHaveLength(1);
    } finally { await host.harness.lifecycle.dispose(); }
  });

  it("goes out when BB's events can't be read", async () => {
    const host = await relay({ failEvents: true });
    try {
      await host.push("thr_any", "A reply");
      expect(host.requests).toHaveLength(1);
    } finally { await host.harness.lifecycle.dispose(); }
  });
});

describe("one push per conversation per window", () => {
  it("sends the first reply at once, holds the rest, then sends the latest as one 'N new' push that replaces it", async () => {
    vi.useFakeTimers();
    const host = await relay({ threads: { thr_lead: [{ request: user("Status?"), reply: "Third." }] } });
    try {
      await host.push("thr_lead", "First.");
      await host.push("thr_lead", "Second.");
      await host.push("thr_lead", "Third.");
      expect(host.requests).toHaveLength(1);
      expect(host.requests[0]!.headers["apns-collapse-id"]).toBe("conversation:thr_lead");
      await vi.advanceTimersByTimeAsync(PUSH_WINDOW_MS);
      expect(host.requests.filter((request) => (request.body.aps as { alert?: unknown }).alert)).toHaveLength(2);
      expect(host.requests[1]!.headers["apns-collapse-id"]).toBe("conversation:thr_lead");
      expect(host.requests[1]!.body).toMatchObject({ aps: { alert: { body: "3 new · Third." } } });
      await vi.advanceTimersByTimeAsync(PUSH_WINDOW_MS);
      expect(host.requests.filter((request) => (request.body.aps as { alert?: unknown }).alert)).toHaveLength(2);
      await host.push("thr_lead", "Fourth.");
      expect(host.requests).toHaveLength(3);
    } finally { await host.harness.lifecycle.dispose(); }
  });

  it("drops the held push when the conversation was read before the window ended", async () => {
    vi.useFakeTimers();
    const host = await relay({ threads: { thr_lead: [{ request: user("Status?"), reply: "Second." }] } });
    try {
      await host.push("thr_lead", "First.");
      await host.push("thr_lead", "Second.");
      host.read.set("thr_lead", { lastReadAt: Date.now() + 1, latestAttentionAt: Date.now() });
      await vi.advanceTimersByTimeAsync(PUSH_WINDOW_MS);
      expect(host.requests.filter((request) => request.headers["apns-push-type"] === "alert")).toHaveLength(1);
    } finally { await host.harness.lifecycle.dispose(); }
  });

  it("windows Studio's reply pushes by conversation, but never loops, keyed alerts or a needs-you", async () => {
    vi.useFakeTimers();
    const host = await relay();
    try {
      const base = { title: "Dot", projectId: "proj_personal", botId: "dot", conversationId: "thr_main" } as const;
      expect(await host.harness.behavior.callRpc("notify", { ...base, body: "Morning card", kind: "turn-finished", threadId: "thr_main" })).toEqual({ ok: true, sent: 1 });
      expect(await host.harness.behavior.callRpc("notify", { ...base, body: "Second reply", kind: "turn-finished", threadId: "thr_main" })).toEqual({ ok: true, sent: 0 });
      expect(await host.harness.behavior.callRpc("notify", { ...base, body: "Pick a hotel", kind: "needs-you", threadId: "thr_main", coalesceKey: "needs-you:fd_1" })).toEqual({ ok: true, sent: 1 });
      await host.harness.behavior.callRpc("notify", { ...base, body: "Renew the key", kind: "turn-finished", threadId: "thr_main", category: "BB_LOOP", loopId: "loop_1", actions: ["done"] });
      await host.harness.behavior.callRpc("notify", { ...base, body: "Runner stopped again", kind: "turn-finished", threadId: "thr_main", coalesceKey: "thread-resume:thr_r" });
      expect(host.requests.map((request) => request.body.aps)).toMatchObject([{ alert: { body: "Morning card" } }, { alert: { body: "Pick a hotel" } }, { alert: { body: "Renew the key" } }, { alert: { body: "Runner stopped again" } }]);
      await vi.advanceTimersByTimeAsync(PUSH_WINDOW_MS);
      expect(host.requests.at(-1)!.body).toMatchObject({ kind: "turn-finished", aps: { alert: { body: "2 new · Second reply" } } });
    } finally { await host.harness.lifecycle.dispose(); }
  });
});

describe("rules", () => {
  it.each([
    [null, "continuation"],
    [user("Hi"), "user"],
    [keepalive, "keepalive"],
    [{ initiator: "user", input: [{ type: "text", text: "x" }], pluginSubmission: { pluginId: "studio", data: { kind: "cache-keepalive" } } }, "keepalive"],
    [system("[bb system] done"), "thread"],
    [{ initiator: "system", systemMessageKind: "child-failed", input: [{ type: "text", text: "[bb system] failed" }] }, "thread"],
    [{ initiator: "system", systemMessageKind: "environment-directory-updated", input: [{ type: "text", text: "[bb system] moved" }] }, "relayed"],
    [agent("hello"), "thread"],
    [{ initiator: "user", input: [{ type: "text", text: "[bb message from thread:thr_w] done" }] }, "thread"],
    [automation("Reminder"), "relayed"],
    [{ initiator: "user", input: [{ type: "text", text: "[bb studio] Watcher x: y" }] }, "relayed"],
    [{ initiator: "user", input: [{ type: "text", text: "note", visibility: "agent-only" }] }, "relayed"],
    [{ initiator: "user", input: [{ type: "text", text: "[bb signals] 2 new events" }] }, "relayed"],
    [{ initiator: "user", input: [{ type: "text", text: "[bb feed action] {\"itemId\":\"fd_1\"}" }] }, "relayed"],
    [{ initiator: "user", input: [{ type: "text", text: "[bb feed] The user marked it handled." }] }, "relayed"],
    // Text alone can't claim to be the user's reply (an outside email appended to a feed action, say): only Studio's record can.
    [{ initiator: "user", systemMessageKind: "unlabeled", input: [{ type: "text", text: "[bb feed action] {\"itemId\":\"fd_1\"}\n```json feed-edits\n{ \"note\": \"x\" }\n```" }] }, "relayed"],
    [{ initiator: "user", systemMessageKind: "unlabeled", input: [{ type: "text", text: "Is CI green?" }] }, "user"],
  ])("trigger of %j is %s", (request, trigger) => expect(triggerOf(request)).toBe(trigger));

  it("judges a message a thread's own agent sent it as the user's, and another thread's as a thread's", () => {
    const own = { initiator: "agent", senderThreadId: "thr_self", systemMessageKind: "unlabeled", input: [{ type: "text", text: "Check the deploy." }] };
    expect(triggerOf(own, "thr_self")).toBe("user");
    expect(triggerOf(own, "thr_other")).toBe("thread");
    expect(triggerOf(own)).toBe("thread");
    expect(triggerOf({ ...own, input: [{ type: "text", text: "[bb studio] Watcher x: y" }] }, "thr_self")).toBe("relayed");
  });

  it("allows a push only for a turn the user started: a user-facing reply, or none", () => {
    expect(turnPushAllowed({ trigger: "keepalive", reply: "Hello" })).toBe(false);
    expect(turnPushAllowed({ trigger: "user", reply: "[PASS]" })).toBe(false);
    expect(turnPushAllowed({ trigger: "relayed", reply: '::approval{thread="thr_w" id="int_1"}' })).toBe(false);
    expect(turnPushAllowed({ trigger: "relayed", reply: null })).toBe(false);
    expect(turnPushAllowed({ trigger: "continuation", reply: null })).toBe(false);
    expect(turnPushAllowed({ trigger: "user", reply: null })).toBe(true);
    expect(turnPushAllowed({ trigger: "relayed", reply: '::loop{id="loop_1"}' })).toBe(false);
    expect(turnPushAllowed({ trigger: "relayed", reply: "The build failed." })).toBe(false);
    expect(turnPushAllowed({ trigger: "continuation", reply: "CI is green." })).toBe(false);
    expect(turnPushAllowed({ trigger: "user", reply: "CI is green." })).toBe(true);
  });

  it("never pushes a turn another thread started: a lead's answer to its worker", () => {
    expect(turnPushAllowed({ trigger: "thread", reply: "The build is done; I merged it." })).toBe(false);
    expect(turnPushAllowed({ trigger: "thread", reply: null })).toBe(false);
  });

  it("keys only plain replies, and summarises a window", () => {
    expect(windowKey({ to: "x", data: { kind: "turn-finished", threadId: "thr_a" } })).toBe("thr_a");
    expect(windowKey({ to: "x", data: { kind: "turn-finished", threadId: "thr_w", conversationId: "thr_c" } })).toBe("thr_c");
    expect(windowKey({ to: "x", data: { kind: "pending-interaction", threadId: "thr_a" } })).toBeNull();
    expect(windowKey({ to: "x", data: { kind: "thread-error", threadId: "thr_a" } })).toBeNull();
    expect(windowKey({ to: "x", collapseId: "k", data: { kind: "turn-finished", threadId: "thr_a" } })).toBeNull();
    expect(summaryBody("Hi", 1)).toBe("Hi");
    expect(summaryBody("Hi", 4)).toBe("4 new · Hi");
    expect(summaryBody("", 2)).toBe("2 new");
  });
});
