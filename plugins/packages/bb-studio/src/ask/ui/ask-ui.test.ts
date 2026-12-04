// @vitest-environment happy-dom
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { MIGRATIONS } from "../../migrations";
import { isAskSession } from "../../server/ask-wiring";
import { askSpawn } from "../hidden";
import { AskStore } from "../store";
import { rowLine, rowTitle } from "./AskField";
import { askOnTheSide, btwMatch, composerMenuOpen, composerOf } from "./Btw";
import { askPlace, askTabParams, isHomePath, openAsk, ASK_TAB, type OpenAskDeps } from "./open";
import { askFocusWaiting, attachAskField, closeHomeAsk, focusAskField, homeAskId, resetAskState, showHomeAsk, takeAskOpened } from "./state";
import { copyText } from "./AskView";

describe("where an ask opens", () => {
  it("knows Home, a thread, and elsewhere", () => {
    expect(isHomePath("/plugins/studio/studio/home")).toBe(true);
    expect(isHomePath("/plugins/studio/studio/home/bot_1")).toBe(true);
    expect(isHomePath("/plugins/studio/studio/homework")).toBe(false);
    expect(askPlace("/plugins/studio/studio/home", "thr_x")).toEqual({ kind: "home" });
    expect(askPlace("/threads/thr_a", null)).toEqual({ kind: "thread", threadId: "thr_a" });
    expect(askPlace("/projects/proj_1/threads/thr_b", null)).toEqual({ kind: "thread", threadId: "thr_b" });
    expect(askPlace("/plugins/studio/studio", "thr_c")).toEqual({ kind: "thread", threadId: "thr_c" });
    expect(askPlace("/plugins/studio/studio", null)).toEqual({ kind: "elsewhere" });
    expect(askTabParams({ id: "thr_ask" })).toEqual({ id: "thr_ask" });
    expect(askTabParams(null)).toBeNull();
  });

  const deps = (opened: boolean): OpenAskDeps & { calls: string[] } => {
    const calls: string[] = [];
    return {
      calls,
      openTab: vi.fn(async (open, place) => { calls.push(`tab:${open.tabId}:${(open.params as { id: string }).id}:${place.threadId ?? "page"}`); return opened; }),
      showHome: (id) => calls.push(`home:${id}`),
      goHome: () => calls.push("goHome"),
      openThread: (id) => calls.push(`thread:${id}`),
    };
  };
  const ask = { id: "thr_ask", title: "18 oz in grams", kept: false };

  it("opens in Home's pane on Home, a tab beside a thread, and Home when nothing else takes it", async () => {
    let d = deps(true);
    await openAsk(ask, { kind: "home" }, d);
    expect(d.calls).toEqual(["home:thr_ask"]);
    d = deps(true);
    await openAsk(ask, { kind: "thread", threadId: "thr_work" }, d);
    expect(d.calls).toEqual([`tab:${ASK_TAB}:thr_ask:thr_work`]);
    d = deps(false);
    await openAsk(ask, { kind: "elsewhere" }, d);
    expect(d.calls).toEqual([`tab:${ASK_TAB}:thr_ask:page`, "home:thr_ask", "goHome"]);
    d = deps(true);
    await openAsk({ ...ask, kept: true }, { kind: "home" }, d);
    expect(d.calls).toEqual(["thread:thr_ask"]);
    // Kept as a fork: the fork opens.
    d = deps(true);
    await openAsk({ ...ask, kept: true, keptThreadId: "thr_fork" }, { kind: "home" }, d);
    expect(d.calls).toEqual(["thread:thr_fork"]);
  });

  it("gives the focus once to an ask the user just opened", async () => {
    resetAskState();
    expect(takeAskOpened("thr_ask")).toBe(false);
    await openAsk(ask, { kind: "home" }, deps(true));
    expect(takeAskOpened("thr_ask")).toBe(true);
    expect(takeAskOpened("thr_ask")).toBe(false);
    // A kept ask opens as a thread: nothing for a view to take.
    await openAsk({ ...ask, kept: true }, { kind: "home" }, deps(true));
    expect(takeAskOpened("thr_ask")).toBe(false);
  });

  it("keeps a newer ⌘J waiting when an older one's time runs out", () => {
    vi.useFakeTimers();
    try {
      resetAskState();
      vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, 0));
      focusAskField(() => true);
      vi.advanceTimersByTime(2_500);
      focusAskField(() => true);
      // The first request's 3 s would have ended here.
      vi.advanceTimersByTime(1_000);
      expect(askFocusWaiting()).toBe(true);
      const focus = vi.fn(() => true);
      attachAskField({ focus });
      expect(askFocusWaiting()).toBe(false);
      vi.advanceTimersByTime(5_000);
      expect(askFocusWaiting()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
      resetAskState();
    }
  });

  it("keeps Home's ask until it is closed", () => {
    resetAskState();
    showHomeAsk("thr_ask");
    expect(homeAskId()).toBe("thr_ask");
    closeHomeAsk();
    expect(homeAskId()).toBeNull();
  });
});

describe("the field's rows", () => {
  const base = { origin: "field" as const, contextTitle: null, kept: false, summary: "510 g", title: "Convert 18 oz to grams" };
  it("shows the answer's line, the thread a /btw ask was asked in, or that it was kept", () => {
    expect(rowLine(base)).toBe("510 g");
    expect(rowLine({ ...base, origin: "btw", contextTitle: "BB Studio" })).toBe("in BB Studio");
    expect(rowLine({ ...base, kept: true })).toBe("Kept as thread →");
    expect(rowLine({ ...base, waiting: "approval" })).toBe("Waiting for approval");
    expect(rowLine({ ...base, waiting: "question" })).toBe("Waiting for your answer");
    expect(rowTitle({ ...base, origin: "btw", title: "force-with-lease" })).toBe("btw: force-with-lease");
    expect(rowTitle(base)).toBe("Convert 18 oz to grams");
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

  it("is an ask's session by its row while not kept, else by the spawn's metadata flag", () => {
    const asks = store();
    expect(isAskSession(asks, "thr_new", { studioAsk: true })).toBe(true);
    expect(isAskSession(asks, "thr_new", null)).toBe(false);
    asks.insert({ threadId: "thr_a", title: "t", question: "q", tier: "fast", providerId: "p", model: "m", contextThreadId: null, contextTitle: null, origin: "field" });
    expect(isAskSession(asks, "thr_a", null)).toBe(true);
    asks.kept("thr_a", "thr_a_fork");
    expect(isAskSession(asks, "thr_a", { studioAsk: true })).toBe(false);
    // The conversation it was kept as gets the Bot's setup, whatever metadata its fork copied.
    expect(isAskSession(asks, "thr_a_fork", { studioAsk: true })).toBe(false);
  });

  it("never takes a fork for an ask, though it copied the flag and Keep hasn't recorded it yet", () => {
    const asks = store();
    asks.insert({ threadId: "thr_b", title: "t", question: "q", tier: "fast", providerId: "p", model: "m", contextThreadId: null, contextTitle: null, origin: "field" });
    // BB sets up the fork's session while threads.fork runs: before Keep records the fork or clears the flag.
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
