// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const { HIDE_MS, hideNeedsYou, markHandledAction, needsYouHidden, resetNeedsYouHidden } = await import("./dismiss");

afterEach(() => resetNeedsYouHidden());

const data = (needs: Record<string, string>, hidden: string[] = []) => {
  const actions = { handled: vi.fn(async () => {}) };
  return { actions, data: { needs: new Map(Object.entries(needs)), isHidden: (id: string) => hidden.includes(id), actions } };
};
const itemOf = (action: typeof markHandledAction, threadId: string, input: ReturnType<typeof data>["data"]) => action.item({ thread: { id: threadId } as never, data: input } as never);

it("offers Mark handled in a thread's menu only while it needs the user and wasn't just cleared", () => {
  const { data: input } = data({ thr_conv: "Which hotel?" }, ["thr_gone"]);
  expect(itemOf(markHandledAction, "thr_conv", input)).toMatchObject({ label: "Mark handled", detail: "Needs you: Which hotel?", icon: "Check" });
  expect(itemOf(markHandledAction, "thr_other", input)).toBeNull();
  const { data: cleared } = data({ thr_gone: "Old question" }, ["thr_gone"]);
  expect(itemOf(markHandledAction, "thr_gone", cleared)).toBeNull();
});

it("runs Mark handled", async () => {
  const { actions, data: input } = data({ thr_conv: "Which hotel?" });
  await itemOf(markHandledAction, "thr_conv", input)!.run({ requestRename: () => {} });
  expect(actions.handled).toHaveBeenCalledWith("thr_conv");
});

it("hides a cleared conversation for a few seconds only", () => {
  const now = 1_000_000;
  hideNeedsYou("thr_conv", now);
  expect(needsYouHidden("thr_conv", now + HIDE_MS - 1)).toBe(true);
  expect(needsYouHidden("thr_conv", now + HIDE_MS)).toBe(false);
  expect(needsYouHidden("thr_other", now)).toBe(false);
});
