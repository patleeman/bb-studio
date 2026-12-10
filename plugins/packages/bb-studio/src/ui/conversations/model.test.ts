import { expect, it } from "vitest";
import type { ConversationRow, WorkerRow } from "../../bot/threads-contract";
import { conversationLines, staleFailure, landingThread, olderBotFromPath, olderPath, secondLine, shortAge, spaceDots, summarySections, swipeStep, switchTarget, SWIPE_IDLE_MS, SWIPE_START, SWIPE_THRESHOLD, workerLines, doneLabel, hiddenThreadTarget, workerNests, foldLevel, subtree, nestLabel, nextRunText, type WorkerNode } from "./model";

const bots = [
  { id: "cos", name: "Chief of Staff", needsYou: false },
  { id: "home", name: "Home", needsYou: true },
  { id: "work", name: "Work", needsYou: false },
];

it("draws one dot per Bot: the shown one active, amber for a Bot that needs the user, a number for the first nine", () => {
  const dots = spaceDots(bots, "cos");
  expect(dots.map((dot) => [dot.id, dot.active, dot.amber, dot.shortcut])).toEqual([["cos", true, false, 1], ["home", false, true, 2], ["work", false, false, 3]]);
  expect(dots[1]!.label).toBe("Home, needs you");
  // The active Bot keeps its amber too; an unknown current one falls back to the first.
  expect(spaceDots([{ ...bots[0]!, needsYou: true }], "gone")[0]).toMatchObject({ active: true, amber: true });
  expect(spaceDots(Array.from({ length: 10 }, (_, n) => ({ id: `b${n}`, name: `B${n}`, needsYou: false })), "b0")[9]!.shortcut).toBeNull();
});

it("switches by number or by a step, without wrapping", () => {
  expect(switchTarget(bots, "cos", { index: 2 })).toBe("home");
  expect(switchTarget(bots, "cos", { index: 9 })).toBeNull();
  expect(switchTarget(bots, "cos", { step: 1 })).toBe("home");
  expect(switchTarget(bots, "cos", { step: -1 })).toBeNull();
  expect(switchTarget(bots, "work", { step: 1 })).toBeNull();
  expect(switchTarget([], null, { step: 1 })).toBeNull();
});

it("turns a two-finger sideways swipe into one switch per gesture, and ignores scrolling", () => {
  let state = SWIPE_START;
  const wheel = (deltaX: number, deltaY: number, at: number) => { const result = swipeStep(state, { deltaX, deltaY, at }); state = result.state; return result.step; };
  // Scrolling down the list is not a swipe.
  expect(wheel(5, 60, 1000)).toBeNull();
  expect(wheel(SWIPE_THRESHOLD / 2, 0, 1010)).toBeNull();
  expect(wheel(SWIPE_THRESHOLD / 2 + 1, 0, 1020)).toBe(1);
  // The rest of the same gesture does nothing more.
  expect(wheel(400, 0, 1030)).toBeNull();
  // A pause ends the gesture; the next one goes the other way.
  expect(wheel(-SWIPE_THRESHOLD - 1, 0, 1030 + SWIPE_IDLE_MS + 1)).toBe(-1);
});

it("lands on the Bot's last-open conversation while it is listed, else its Main", () => {
  expect(landingThread({ mainThreadId: "main" }, "conv", new Set(["conv"]))).toBe("conv");
  expect(landingThread({ mainThreadId: "main" }, "conv", new Set(["other"]))).toBe("main");
  expect(landingThread({ mainThreadId: "main" }, null, null)).toBe("main");
  // Not yet known whether it is listed: trust the last one.
  expect(landingThread({ mainThreadId: "main" }, "conv", null)).toBe("conv");
  expect(landingThread(null, null, null)).toBeNull();
});

const conversation = (over: Partial<ConversationRow> & { threadId: string }): ConversationRow => ({ title: over.threadId, isMain: false, forkedFrom: null, projectId: null, updatedAt: 0, latest: null, running: false, needsYou: null, mirrored: false, ...over });

it("puts BB's live state on the server's rows: running at once, a pending question as the needs-you reason, the row on screen selected", () => {
  const rows = [conversation({ threadId: "main", isMain: true, latest: "Morning brief is out" }), conversation({ threadId: "fork", needsYou: { reason: "Pick a date", at: 5 } }), conversation({ threadId: "asks" })];
  const live = new Map([["main", { id: "main", status: "active" }], ["asks", { id: "asks", status: "idle", hasPendingInteraction: true, updatedAt: 9 }]]);
  const lines = conversationLines(rows, live, "fork");
  expect(lines.map((line) => [line.threadId, line.running, line.needsYou?.reason ?? null, line.selected])).toEqual([
    ["main", true, null, false], ["fork", false, "Pick a date", true], ["asks", false, "Asked you a question", false],
  ]);
  expect(secondLine(lines[0]!)).toEqual({ tone: "running", text: "Morning brief is out" });
  expect(secondLine(lines[1]!)).toEqual({ tone: "needs-you", text: "Needs you: Pick a date" });
  expect(secondLine({ needsYou: null, latest: null, running: true })).toEqual({ tone: "running", text: "Working…" });
  expect(secondLine({ needsYou: null, latest: null, running: false })).toEqual({ tone: "quiet", text: "" });
  expect(secondLine({ needsYou: null, latest: null, running: false })).toEqual({ tone: "quiet", text: "" });
  expect(secondLine({ needsYou: null, latest: "Morning brief is out", running: false })).toEqual({ tone: "quiet", text: "Morning brief is out" });
});

it("marks a conversation whose last turn failed until something runs again", () => {
  const rows = [conversation({ threadId: "failed" }), conversation({ threadId: "retrying" }), conversation({ threadId: "fine" })];
  const live = new Map([["failed", { id: "failed", status: "error" }], ["retrying", { id: "retrying", status: "error", runtimeStatus: "active" }], ["fine", { id: "fine", status: "idle" }]]);
  const lines = conversationLines(rows, live, null);
  expect(lines.map((line) => [line.threadId, line.failed])).toEqual([["failed", true], ["retrying", false], ["fine", false]]);
  expect(secondLine(lines[0]!)).toEqual({ tone: "failed", text: "Last reply failed" });
  expect(secondLine({ ...lines[0]!, needsYou: { reason: "Pick a date", at: 1 } }).tone).toBe("needs-you");
});

const worker = (over: Partial<WorkerRow> & { threadId: string }): WorkerRow => ({ title: over.threadId, status: "done", ownerConversationId: null, ownerTitle: null, projectId: null, updatedAt: 0, tag: null, branch: null, mirrored: false, sameTitle: 1, ...over });

it("updates a worker's glyph from BB's live state, and keeps the server's for a hidden worker BB doesn't list", () => {
  const rows = [worker({ threadId: "w1", status: "running" }), worker({ threadId: "w2" }), worker({ threadId: "w3", status: "failed" }), worker({ threadId: "w4", status: "running" })];
  const live = new Map([["w1", { id: "w1", status: "idle" }], ["w2", { id: "w2", status: "active" }], ["w3", { id: "w3", status: "error" }]]);
  expect(workerLines(rows, live, "w2").map((line) => [line.threadId, line.status, line.selected])).toEqual([["w1", "done", false], ["w2", "running", true], ["w3", "failed", false], ["w4", "running", false]]);
});

it("keeps the server's state for a thread mirrored from bb: the live view only knows the idle copy here", () => {
  const live = new Map([["w", { id: "w", status: "idle" }], ["main", { id: "main", status: "idle" }]]);
  expect(workerLines([worker({ threadId: "w", status: "running", mirrored: true })], live, null)[0]!.status).toBe("running");
  expect(conversationLines([conversation({ threadId: "main", isMain: true, running: true, mirrored: true })], live, null)[0]!.running).toBe(true);
});

it("says how many are done and how old a row is", () => {
  expect(doneLabel(12)).toBe("12 done");
  const now = 10 * 24 * 60 * 60_000;
  expect([now - 10_000, now - 4 * 60_000, now - 2 * 60 * 60_000, now - 3 * 24 * 60 * 60_000, now - 9 * 24 * 60 * 60_000].map((at) => shortAge(at, now))).toEqual(["now", "4m", "2h", "3d", "1w"]);
});

it("splits a finished conversation's summary into its sections for the card", () => {
  expect(summarySections("**Decisions**\n- One mock a day\n- `Outline` at **15** minutes\n\n## Left open\n1. Paid mock?\n\nMade: the [outline](/x).\n\n**Last replies** (Studio saved these)\n\n> First line\n> second\n>\n")).toEqual([
    { heading: "Decisions", items: ["One mock a day", "Outline at 15 minutes"], list: true },
    { heading: "Left open", items: ["Paid mock?", "Made: the outline."], list: true },
    { heading: "Last replies", items: ["First line", "second"], list: false },
  ]);
  expect(summarySections("Just one line.")).toEqual([{ heading: "", items: ["Just one line."], list: false }]);
  const DAY = 24 * 60 * 60_000;
  expect(staleFailure({ status: "failed", updatedAt: 0 }, 70 * DAY)).toBe(true);
  expect(staleFailure({ status: "failed", updatedAt: 69 * DAY }, 70 * DAY)).toBe(false);
  expect(staleFailure({ status: "done", updatedAt: 0 }, 70 * DAY)).toBe(false);
  expect(olderPath("cos")).toBe("conversations/cos");
  expect(olderBotFromPath("conversations/c%20os")).toBe("c os");
  expect(olderBotFromPath("conversations")).toBeNull();
});

it("a thread bb's list hides still gets a menu target, unless its project is unknown", () => {
  expect(hiddenThreadTarget({ threadId: "t1", projectId: "p1" }, "running")).toMatchObject({ id: "t1", projectId: "p1", status: "active", archivedAt: null, parentThreadId: null });
  expect(hiddenThreadTarget({ threadId: "t1", projectId: "p1" }, "failed")?.status).toBe("error");
  expect(hiddenThreadTarget({ threadId: "t1", projectId: null }, "idle")).toBeNull();
});

it("a thread that never started and has nothing queued is not working; one with a queued message is", () => {
  const rows = [conversation({ threadId: "main", isMain: true, running: true })];
  const idle = new Map([["main", { id: "main", status: "pending", runtimeStatus: "pending" }]]);
  expect(conversationLines(rows, idle, null)[0]!.running).toBe(false);
  const queued = new Map([["main", { id: "main", status: "pending", queuedMessageCount: 1 }]]);
  expect(conversationLines(rows, queued, null)[0]!.running).toBe(true);
  const starting = new Map([["main", { id: "main", status: "starting" }]]);
  expect(conversationLines(rows, starting, null)[0]!.running).toBe(true);
});

it("nests workers under the worker that started them and their conversation; a loop or an unlisted spawner leaves a worker at the top", () => {
  const w = (threadId: string, status: WorkerRow["status"], ownerConversationId: string | null, spawnedBy: string | null = null, nestUnder?: string | null) => ({ threadId, status, updatedAt: 0, ownerConversationId, spawnedBy, ...(nestUnder === undefined ? {} : { nestUnder }) });
  const { nests, other } = workerNests([{ threadId: "main" }, { threadId: "conv" }], [
    w("lead", "running", "conv"), w("sub", "done", "conv", "lead"), w("gone_parent", "needs-you", "conv", "not_listed"),
    w("loop_a", "done", "main", "loop_b"), w("loop_b", "done", "main", "loop_a"),
    w("orphan", "running", "old", null, null),
  ]);
  const shape = (nodes: WorkerNode<{ threadId: string }>[]): unknown[] => nodes.map((node) => node.children.length ? [node.row.threadId, shape(node.children)] : node.row.threadId);
  expect(shape(nests.get("conv")!.nodes)).toEqual(["gone_parent", ["lead", ["sub"]]]);
  expect(nests.get("conv")).toMatchObject({ total: 3, running: 1, needsYou: 1 });
  expect(shape(nests.get("main")!.nodes)).toEqual(["loop_a", "loop_b"]);
  expect(shape(other!.nodes)).toEqual(["orphan"]);
  expect(workerNests([{ threadId: "main" }], [w("x", "done", "main")]).other).toBeNull();
});

it("folds a level's finished workers into N done, counting the workers under them, and keeps one with live work under it", () => {
  const node = (threadId: string, status: WorkerRow["status"], children: WorkerNode<{ threadId: string; status: WorkerRow["status"] }>[] = []) => ({ row: { threadId, status }, children });
  const level = foldLevel([node("a", "running"), node("b", "done", [node("c", "running")]), node("d", "failed", [node("e", "done")])]);
  expect([level.shown.map((each) => each.row.threadId), level.done.map((each) => each.row.threadId), level.doneCount]).toEqual([["a", "b"], ["d"], 2]);
  // One finished worker doesn't fold: its fold would take the same row. Order stays.
  const single = foldLevel([node("x", "done"), node("y", "running")]);
  expect([single.shown.map((each) => each.row.threadId), single.done.length, single.doneCount]).toEqual([["x", "y"], 0, 0]);
  expect(subtree(node("b", "done", [node("c", "running")])).map((each) => each.threadId)).toEqual(["b", "c"]);
  expect(nestLabel({ total: 1, running: 0, needsYou: 0 })).toBe("1 worker");
  expect(nestLabel({ total: 4, running: 2, needsYou: 2 })).toBe("4 workers, 2 running, 2 need you");
});

const DAY = 86_400_000;

it("lists every worker of a conversation in one list: needs you, running, then latest activity; a next run never reorders", () => {
  const w = (threadId: string, status: WorkerRow["status"], updatedAt: number, schedule: WorkerRow["schedule"] = null) => ({ threadId, status, updatedAt, schedule, ownerConversationId: "main", spawnedBy: null, nestUnder: "main" });
  const { nests, other } = workerNests([{ threadId: "main" }], [
    w("old_done", "done", 1), w("weekly_runner", "done", 5, { label: "weekly", nextRunAt: 2 }), w("lead", "running", 3),
    w("asks", "needs-you", 2), w("soon", "done", 4, { label: "every 2h", nextRunAt: 1 }), w("worker", "running", 6),
  ]);
  expect(nests.get("main")!.nodes.map((node) => node.row.threadId)).toEqual(["asks", "worker", "lead", "weekly_runner", "soon", "old_done"]);
  expect(other).toBeNull();
});

it("folds only done workers: not running and no next run; a scheduled worker between runs stays in the list", () => {
  const node = (threadId: string, status: WorkerRow["status"], schedule: WorkerRow["schedule"] = null) => ({ row: { threadId, status, schedule }, children: [] });
  const level = foldLevel([node("runner", "done", { label: "daily 1 PM", nextRunAt: 10 }), node("a", "done"), node("b", "failed"), node("paused", "done", null), node("lead", "running")]);
  expect([level.shown.map((each) => each.row.threadId), level.done.map((each) => each.row.threadId), level.doneCount]).toEqual([["runner", "lead"], ["a", "b", "paused"], 3]);
  // A schedule with no known next run doesn't keep a worker out of "N done".
  expect(foldLevel([node("x", "done", { label: "weekly", nextRunAt: null }), node("y", "done")]).doneCount).toBe(2);
});

it("says a scheduled worker's next run for its hover", () => {
  const now = new Date(2026, 10, 30, 10, 0).getTime();
  expect(nextRunText(new Date(2026, 10, 30, 13, 0).getTime(), now)).toBe("Next run today 1:00 PM");
  expect(nextRunText(new Date(2026, 11, 1, 9, 0).getTime(), now)).toBe("Next run tomorrow 9:00 AM");
  expect(nextRunText(new Date(2026, 11, 3, 9, 30).getTime(), now)).toBe("Next run Thu 9:30 AM");
  expect(nextRunText(now + 20 * DAY, now)).toMatch(/^Next run Dec 20, 10:00 AM$/);
  expect(nextRunText(null, now)).toBe("Next run not known yet");
});

it("keeps running true when BB live thread has background agents, commands, workflows, or queuedWork", () => {
  const baseRow = (threadId: string) => ({
    threadId, title: threadId, isMain: false, forkedFrom: null, running: false, needsYou: null, latest: null,
    updatedAt: 1, projectId: "p1", hostName: null, mirrored: false, providerId: null,
  });
  const live = new Map([
    ["t_bg_agent", { id: "t_bg_agent", status: "idle", activity: { backgroundAgents: 2, backgroundCommands: 0, workflows: 0 } }],
    ["t_bg_cmd", { id: "t_bg_cmd", status: "idle", activity: { backgroundAgents: 0, backgroundCommands: 1, workflows: 0 } }],
    ["t_wf", { id: "t_wf", status: "idle", activity: { backgroundAgents: 0, backgroundCommands: 0, workflows: 1 } }],
    ["t_pending_queued", { id: "t_pending_queued", status: "pending", queuedWork: "waiting" }],
    ["t_pending_idle", { id: "t_pending_idle", status: "pending", queuedWork: "none" }],
    ["t_idle", { id: "t_idle", status: "idle", activity: { backgroundAgents: 0, backgroundCommands: 0, workflows: 0 } }],
  ]);
  const lines = conversationLines(
    [baseRow("t_bg_agent"), baseRow("t_bg_cmd"), baseRow("t_wf"), baseRow("t_pending_queued"), baseRow("t_pending_idle"), baseRow("t_idle")],
    live,
    null,
  );
  expect(lines.map((each) => [each.threadId, each.running])).toEqual([
    ["t_bg_agent", true],
    ["t_bg_cmd", true],
    ["t_wf", true],
    ["t_pending_queued", true],
    ["t_pending_idle", false],
    ["t_idle", false],
  ]);
});
