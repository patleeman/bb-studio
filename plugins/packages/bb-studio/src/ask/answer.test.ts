import { describe, expect, it } from "vitest";
import { isBtwDraft, parseAskBlock, parseBtw, readableAnswer, segmentsOf, splitUsed, summaryOf, titleOf, toolLabel } from "./answer";
import { emptyState, exchangesOf, foldEvents, requestText } from "./exchanges";

describe("an ask's answer", () => {
  it("splits off the Used line", () => {
    expect(splitUsed("Used: you prefer packable gear; Paris trip next week\nThe Montbell Versalite.")).toEqual({ used: "you prefer packable gear; Paris trip next week", body: "The Montbell Versalite." });
    expect(splitUsed("**Used:** Memex\n\nAnswer")).toEqual({ used: "Memex", body: "Answer" });
    expect(splitUsed("510 g.")).toEqual({ used: null, body: "510 g." });
  });

  it("summarizes the first sentence after the Used line, without Markdown", () => {
    expect(summaryOf("Used: Memex\n**510 g.** That's 18 oz.")).toBe("510 g.");
    expect(summaryOf("Closed Sun–Mon")).toBe("Closed Sun–Mon");
    expect(summaryOf(`${"word ".repeat(60)}end.`).length).toBeLessThanOrEqual(100);
  });

  it("titles a question on one line", () => {
    expect(titleOf("  Convert\n18 oz to grams ")).toBe("Convert 18 oz to grams");
    expect(titleOf("x".repeat(100))).toHaveLength(80);
    expect(titleOf("  ")).toBe("Ask");
  });

  it("reads ```ask blocks into cards and sources, and leaves an open one for later", () => {
    const body = [
      "The Montbell is the pick.",
      "```ask",
      JSON.stringify({ cards: [{ title: "Montbell Versalite", price: "$219", specs: ["186 g", "waterproof"], url: "https://example.com/versalite", image: "javascript:alert(1)" }, { nope: true }], sources: [{ title: "Review", url: "https://example.org/review" }, { url: "ftp://x" }] }),
      "```",
      "Pack it in its own pocket.",
    ].join("\n");
    const segments = segmentsOf(body);
    expect(segments.map((each) => each.kind)).toEqual(["markdown", "block", "markdown"]);
    const block = segments[1]!.kind === "block" ? segments[1]!.block : null;
    expect(block?.cards).toEqual([{ title: "Montbell Versalite", url: "https://example.com/versalite", price: "$219", specs: ["186 g", "waterproof"] }]);
    expect(block?.sources).toEqual([{ title: "Review", url: "https://example.org/review" }]);
    const open = segmentsOf("Looking…\n```ask\n{\"cards\": [");
    expect(open.at(-1)).toMatchObject({ kind: "block", open: true, block: null });
    expect(parseAskBlock("not json")).toBeNull();
    expect(parseAskBlock("{}")).toBeNull();
  });

  it("labels the tools it called", () => {
    expect(toolLabel({ type: "webSearch" })).toBe("web");
    expect(toolLabel({ type: "search" })).toBe("web");
    expect(toolLabel({ type: "toolCall", tool: "memex_search" })).toBe("Memex");
    expect(toolLabel({ type: "mcpToolCall", server: "bb-bridge", tool: "pages_read" })).toBe("Studio");
    expect(toolLabel({ type: "toolCall", tool: "ToolSearch" })).toBeNull();
    expect(toolLabel({ type: "agentMessage" })).toBeNull();
  });
});

describe("an answer shown elsewhere", () => {
  it("keeps the text and turns each ask block into one line", () => {
    expect(readableAnswer("I can't set reminders.\n\n```ask\n{\"handoff\":\"Set a reminder for 6pm.\"}\n```")).toBe("I can't set reminders.\n\nOffered to hand off: Set a reminder for 6pm.");
    expect(readableAnswer("Two picks:\n```ask\n{\"cards\":[{\"title\":\"A\"},{\"title\":\"B\"}]}\n```\nBoth light.")).toBe("Two picks:\n\nCards: A, B\n\nBoth light.");
    expect(readableAnswer("```ask\nnot json\n```")).toBe("");
  });
});

describe("/btw", () => {
  it("parses the question after /btw", () => {
    expect(parseBtw("/btw what is force-with-lease?")).toBe("what is force-with-lease?");
    expect(parseBtw("  /BTW  two\nlines ")).toBe("two\nlines");
    expect(parseBtw("/btw")).toBeNull();
    expect(parseBtw("/btw   ")).toBeNull();
    expect(parseBtw("/btwx hi")).toBeNull();
    expect(parseBtw("by the way /btw hi")).toBeNull();
    expect(parseBtw("hello")).toBeNull();
  });

  it("knows a /btw draft before its question", () => {
    expect(isBtwDraft("/btw")).toBe(true);
    expect(isBtwDraft("/btw ")).toBe(true);
    expect(isBtwDraft("/btwx")).toBe(false);
    expect(isBtwDraft("/bt")).toBe(false);
  });
});

describe("an ask's exchanges, from its thread's events", () => {
  const turn = (seq: number, text: string, extra: object = {}) => ({ seq, type: "client/turn/requested", data: { input: [{ type: "text", text }, { type: "text", text: "context", visibility: "agent-only" }], ...extra } });

  it("reads the question without agent-only notes", () => {
    expect(requestText(turn(1, "18 oz in grams?").data)).toBe("18 oz in grams?");
  });

  it("streams the answer and drops the words before a tool call once the answer comes", () => {
    const state = emptyState();
    foldEvents(state, [
      turn(1, "Rain jacket under 300 g?"),
      { seq: 2, type: "item/started", data: { item: { id: "m1", type: "agentMessage", text: "" } } },
      { seq: 3, type: "item/agentMessage/delta", data: { itemId: "m1", delta: "Let me look." } },
      { seq: 4, type: "item/started", data: { item: { id: "t1", type: "webSearch" } } },
    ]);
    expect(exchangesOf(state)[0]).toMatchObject({ answer: "Let me look.", running: "web", done: false, tools: ["web"] });
    foldEvents(state, [
      { seq: 5, type: "item/completed", data: { item: { id: "t1", type: "webSearch" } } },
      { seq: 6, type: "item/agentMessage/delta", data: { itemId: "m2", delta: "The Montbell" } },
    ]);
    expect(exchangesOf(state)[0]).toMatchObject({ answer: "The Montbell", running: null, done: false });
    foldEvents(state, [
      { seq: 7, type: "item/completed", data: { item: { id: "m2", type: "agentMessage", text: "The Montbell Versalite." } } },
      { seq: 8, type: "turn/completed", data: { status: "completed" } },
      // Older events are skipped.
      { seq: 3, type: "item/agentMessage/delta", data: { itemId: "m2", delta: "again" } },
    ]);
    expect(exchangesOf(state)).toEqual([{ question: "Rain jacket under 300 g?", answer: "The Montbell Versalite.", tools: ["web"], running: null, done: true, failed: null }]);
    expect(state.seq).toBe(8);
  });

  it("counts a tool that arrives only completed, once (Codex's web search)", () => {
    const state = foldEvents(emptyState(), [
      turn(1, "Current Node LTS?"),
      { seq: 2, type: "item/completed", data: { item: { id: "w1", type: "webSearch", queries: ["node lts"] } } },
      { seq: 3, type: "item/started", data: { item: { id: "t1", type: "toolCall", tool: "memex_search" } } },
      { seq: 4, type: "item/completed", data: { item: { id: "t1", type: "toolCall", tool: "memex_search" } } },
      { seq: 5, type: "item/completed", data: { item: { id: "m1", type: "agentMessage", text: "Node 26." } } },
      { seq: 6, type: "turn/completed", data: { status: "completed" } },
    ]);
    expect(exchangesOf(state)[0]).toMatchObject({ tools: ["web", "Memex"], answer: "Node 26.", done: true });
    expect(state.turns[0]!.toolCount).toBe(2);
  });

  it("keeps follow-ups apart, skips relayed messages, and reports a failed turn", () => {
    const state = foldEvents(emptyState(), [
      turn(1, "First?"),
      { seq: 2, type: "item/completed", data: { item: { id: "a", type: "agentMessage", text: "One." } } },
      { seq: 3, type: "turn/completed", data: { status: "completed" } },
      turn(4, "relayed", { senderThreadId: "thr_other" }),
      turn(5, "Second?"),
      { seq: 6, type: "turn/completed", data: { status: "interrupted" } },
    ]);
    const exchanges = exchangesOf(state);
    expect(exchanges.map((each) => each.question)).toEqual(["First?", "Second?"]);
    expect(exchanges[1]).toMatchObject({ done: true, failed: "Stopped." });
  });
});
