// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const NOW = new Date("2026-11-10T15:00:00").getTime();
const DAY = 86_400_000;
const state = vi.hoisted(() => ({
  deleted: null as unknown,
  call: vi.fn(async (_method: string, _input: unknown) => ({ ok: true })),
  refresh: vi.fn(),
}));
vi.mock("@get-bb/plugin-sdk/app", () => ({ useBbNavigate: () => ({ toThread: vi.fn() }) }));
vi.mock("../live", () => ({
  useCall: () => state.call,
  useLive: (method: string) => ({ data: method === "bot_deleted_all" ? state.deleted : null, error: null, refresh: state.refresh }),
}));
vi.mock("../../kit/ui/icon", () => ({ Icon: ({ name }: { name: string }) => <i data-icon={name} /> }));
vi.mock("../../kit/app/index", () => ({ Icon: ({ name }: { name: string }) => <i data-icon={name} />, openAppPath: vi.fn(), StudioBar: ({ children }: { children?: ReactNode }) => <div>{children}</div> }));

const { RecentlyDeleted, daysLeft, DELETE_ARM_MS } = await import("./RecentlyDeleted");
const row = (threadId: string, title: string, botId: string | null, extra: Record<string, unknown> = {}) => ({ threadId, title, botId, deletedAt: NOW - 2 * DAY, purgeAt: NOW + 28 * DAY, workers: 0, ...extra });

let root: Root, container: HTMLDivElement;
const onChanged = vi.fn();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] }); vi.setSystemTime(NOW);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.call.mockClear(); state.refresh.mockClear(); onChanged.mockClear();
  state.deleted = { keepDays: 30, threads: [row("thr_prep", "Launch prep", "bot_main", { workers: 2 }), row("thr_loose", "Scratch", null), row("thr_other", "Other Bot's", "bot_other")] };
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.useRealTimers(); });

const render = (words: string[] = []) => act(() => root.render(<RecentlyDeleted botId="bot_main" words={words} onChanged={onChanged} />));
const rows = () => [...container.querySelectorAll<HTMLElement>("[data-testid=conversations-deleted]")];
const click = async (element: Element | null | undefined) => { await act(async () => { (element as HTMLElement).click(); }); };

it("lists this Bot's deletes and threads of no Bot, with the days left", () => {
  render();
  expect(rows().map((each) => each.dataset.threadId)).toEqual(["thr_prep", "thr_loose"]);
  expect(container.textContent).toContain("Recently deleted");
  expect(rows()[0]!.textContent).toContain("2 more with it");
  expect(rows()[0]!.textContent).toContain("28 days left");
  expect(daysLeft(NOW + DAY / 2, NOW)).toBe("1 day left");
  expect(daysLeft(NOW - 1, NOW)).toBe("Deleted today");
});

it("filters by the page's search, and shows nothing when empty", () => {
  render(["scratch"]);
  expect(rows().map((each) => each.dataset.threadId)).toEqual(["thr_loose"]);
  state.deleted = { keepDays: 30, threads: [] };
  render();
  expect(container.textContent).toBe("");
});

it("restores", async () => {
  render();
  await click(rows()[1]!.querySelector("[data-testid=conversations-restore]"));
  expect(state.call).toHaveBeenCalledWith("bot_restore", { threadId: "thr_loose" });
  expect(onChanged).toHaveBeenCalled();
  expect(state.refresh).toHaveBeenCalled();
});

it("deletes permanently only on a second click while armed", async () => {
  render();
  const button = () => rows()[0]!.querySelector<HTMLElement>("[data-testid=conversations-delete-now]");
  await click(button());
  expect(state.call).not.toHaveBeenCalled();
  expect(button()!.textContent).toBe("Delete for good");
  await act(async () => { vi.advanceTimersByTime(DELETE_ARM_MS + 1); });
  expect(button()!.textContent).toBe("Delete permanently");
  await click(button());
  await click(button());
  expect(state.call).toHaveBeenCalledWith("bot_delete_now", { threadId: "thr_prep" });
});

it("says what failed", async () => {
  state.call.mockRejectedValueOnce(new Error("BB didn't bring all of it back. Try Restore again."));
  render();
  await click(rows()[0]!.querySelector("[data-testid=conversations-restore]"));
  expect(container.querySelector("[role=alert]")!.textContent).toBe("BB didn't bring all of it back. Try Restore again.");
});
