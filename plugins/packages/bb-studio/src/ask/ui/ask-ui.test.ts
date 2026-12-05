// @vitest-environment happy-dom
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { MIGRATIONS } from "../../migrations";
import { isAskSession } from "../../server/ask-wiring";
import { askSpawn } from "../hidden";
import { AskStore } from "../store";
import { askOnTheSide, btwMatch, composerMenuOpen, composerOf } from "./Btw";
import { askTabParams, ASK_TAB } from "./open";
import { closeHomeAsk, homeAskId, markAskOpened, resetAskState, showHomeAsk, takeAskOpened } from "./state";
import { copyText } from "./AskView";

describe("Ask's window state", () => {
  it("reads the /btw tab's params", () => {
    expect(askTabParams({ id: "thr_ask" })).toEqual({ id: "thr_ask" });
    expect(askTabParams(null)).toBeNull();
    expect(askTabParams({ id: "" })).toBeNull();
  });

  it("gives the focus once to a chat the user just opened", () => {
    resetAskState();
    expect(takeAskOpened("thr_ask")).toBe(false);
    markAskOpened("thr_ask");
    expect(takeAskOpened("thr_ask")).toBe(true);
    expect(takeAskOpened("thr_ask")).toBe(false);
  });

  it("keeps Home's chat until it is closed", () => {
    resetAskState();
    showHomeAsk("thr_ask");
    expect(homeAskId()).toBe("thr_ask");
    closeHomeAsk();
    expect(homeAskId()).toBeNull();
  });
});

describe("/btw in a composer", () => {
  it("paints the /btw itself", () => {
    expect(btwMatch("/btw what is it")).toEqual([{ from: 0, to: 4 }]);
    expect(btwMatch("  /btw")).toEqual([{ from: 2, to: 6 }]);
    expect(btwMatch("/btwx")).toEqual([]);
    expect(btwMatch("hello /btw")).toEqual([]);
  });

  it("finds its own composer's editor and not another's", () => {
    document.body.innerHTML = `<div id="a"><div><span id="banner-a"></span></div><div contenteditable="true" id="editor-a"></div></div><div id="b"><div contenteditable="true" id="editor-b"></div></div>`;
    const root = composerOf(document.getElementById("banner-a"));
    expect(root?.id).toBe("a");
    expect(root?.contains(document.getElementById("editor-a"))).toBe(true);
    expect(root?.contains(document.getElementById("editor-b"))).toBe(false);
    expect(composerOf(null)).toBeNull();
  });

  it("leaves Enter to the composer while its menu is open", () => {
    document.body.innerHTML = `<div id="a"><div contenteditable="true"></div></div>`;
    const root = document.getElementById("a");
    expect(composerMenuOpen(root)).toBe(false);
    root!.insertAdjacentHTML("beforeend", `<div data-promptbox-typeahead-menu=""></div>`);
    expect(composerMenuOpen(root)).toBe(true);
    // On a small screen the menu is a drawer outside the composer.
    document.body.innerHTML = `<div id="b"><div contenteditable="true"></div></div><div role="dialog"><div data-promptbox-typeahead-menu=""></div></div>`;
    expect(composerMenuOpen(document.getElementById("b"))).toBe(true);
  });

  it("asks beside the thread and opens the tab there", async () => {
    const start = vi.fn(async () => ({ ask: { id: "thr_ask", title: "force-with-lease?" }, threadId: "thr_ask" }));
    const open = vi.fn(async () => true);
    expect(await askOnTheSide(start, "thr_work", "force-with-lease?", open)).toBe("thr_ask");
    expect(start).toHaveBeenCalledWith({ text: "force-with-lease?", contextThreadId: "thr_work", origin: "btw" });
    expect(open).toHaveBeenCalledWith({ pluginId: "studio", tabId: ASK_TAB, params: { id: "thr_ask" }, title: "force-with-lease?" }, { threadId: "thr_work" });
  });
});

describe("the answer's actions", () => {
  it("copies the latest finished answer without its Used line", () => {
    const done = { tools: [], running: null, done: true, failed: null };
    expect(copyText([{ ...done, question: "a", answer: "One." }, { ...done, question: "b", answer: "Used: Memex\nTwo." }])).toBe("Two.");
    expect(copyText([{ ...done, question: "a", answer: "One." }, { ...done, done: false, question: "b", answer: "Tw" }])).toBe("One.");
    expect(copyText([])).toBe("");
  });


});

describe("an ask's session and spawn", () => {
  const store = () => {
    const db = new Database(":memory:");
    for (const sql of MIGRATIONS.filter(Boolean)) db.exec(sql);
    return new AskStore(db);
  };

  it("is an ask's session by its row (read-only) unless it is what a chat became, else by the spawn's metadata flag", () => {
    const asks = store();
    expect(isAskSession(asks, "thr_new", { studioAsk: true })).toBe(true);
    expect(isAskSession(asks, "thr_new", null)).toBe(false);
    asks.insert({ threadId: "thr_a", title: "t", question: "q", tier: "fast", providerId: "p", model: "m", contextThreadId: null, contextTitle: null, origin: "new" });
    expect(isAskSession(asks, "thr_a", null)).toBe(true);
    asks.handedOff("thr_a", "thr_a_fork", "work");
    // Handed off as a new conversation, the chat itself stays a read-only chat.
    expect(isAskSession(asks, "thr_a", null)).toBe(true);
    // The conversation it was handed off as gets the Bot's setup.
    expect(isAskSession(asks, "thr_a_fork", { studioAsk: true })).toBe(false);
    // In place: locked while it moves, a Work thread once unlocked, whatever flag a stale read still shows.
    asks.insert({ threadId: "thr_c", title: "t", question: "q", tier: "fast", providerId: "p", model: "m", contextThreadId: null, contextTitle: null, origin: "new" });
    asks.moved("thr_c", "work");
    expect(isAskSession(asks, "thr_c", null)).toBe(true);
    asks.unlocked("thr_c");
    expect(isAskSession(asks, "thr_c", { studioAsk: true })).toBe(false);
    asks.handedOff("thr_c", "thr_c", "work");
    expect(isAskSession(asks, "thr_c", { studioAsk: true })).toBe(false);
    // Kept in place by an earlier version (no thread recorded): a thread.
    asks.insert({ threadId: "thr_d", title: "t", question: "q", tier: "fast", providerId: "p", model: "m", contextThreadId: null, contextTitle: null, origin: "home" });
    asks.handedOff("thr_d", null as never, null);
    expect(isAskSession(asks, "thr_d", null)).toBe(false);
  });

  it("never takes a fork of an ask for an ask, though it copied the flag", () => {
    const asks = store();
    asks.insert({ threadId: "thr_b", title: "t", question: "q", tier: "fast", providerId: "p", model: "m", contextThreadId: null, contextTitle: null, origin: "new" });
    expect(isAskSession(asks, "thr_b_fork", { studioAsk: true }, { sourceThreadId: "thr_b", originKind: "fork" })).toBe(false);
    expect(isAskSession(asks, "thr_b_fork", { studioAsk: true }, { sourceThreadId: null, originKind: "fork" })).toBe(false);
    expect(isAskSession(asks, "thr_new", { studioAsk: true }, { sourceThreadId: null, originKind: null })).toBe(true);
  });

  it("recognizes an ask's hidden spawn by its title and provider, not a fork, a child, another plugin's or a runner's", () => {
    const spawns = [{ title: "18 oz in grams", providerId: "antigravity" }];
    const ask = { visibility: "hidden", originPluginId: "studio", title: "18 oz in grams", providerId: "antigravity" };
    expect(askSpawn(ask, spawns)).toBe(true);
    expect(askSpawn(ask, [])).toBe(false);
    expect(askSpawn({ ...ask, visibility: "visible" }, spawns)).toBe(false);
    expect(askSpawn({ ...ask, originKind: "fork" }, spawns)).toBe(false);
    expect(askSpawn({ ...ask, parentThreadId: "p" }, spawns)).toBe(false);
    expect(askSpawn({ ...ask, originPluginId: "automations" }, spawns)).toBe(false);
    expect(askSpawn({ ...ask, title: "Inbox sweep" }, spawns)).toBe(false);
    expect(askSpawn({ ...ask, providerId: "codex" }, spawns)).toBe(false);
  });
;
});
