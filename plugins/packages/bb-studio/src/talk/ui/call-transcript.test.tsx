// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Segment } from "../shared/contract";

vi.mock("@get-bb/plugin-sdk/app", () => ({ experimental_Icon: () => null }));

const { CallTranscript, callTurns } = await import("./call-transcript");

const seg = (id: string, speaker: "me" | "them", startedAt: number, status: Segment["status"], text: string | null, extra: Partial<Segment> = {}): Segment => ({
  id, sessionId: speaker, startedAt, offsetMs: startedAt - 1000, durationMs: 4000, mimeType: "audio/wav", bytes: 1, status, text, error: null, attempts: 0, speaker, ...extra,
});

describe("a saved call's transcript", () => {
  it("merges both sides by time into turns, and leaves echoes and silence out", () => {
    const turns = callTurns([
      seg("them-0", "them", 1000, "done", "Shall we start?"),
      seg("me-0", "me", 1500, "done", "shall we start", { echo: true }),
      seg("them-1", "them", 5000, "done", "The launch date first."),
      seg("me-1", "me", 9000, "done", "Yes."),
      seg("me-2", "me", 12_000, "empty", null),
    ]);
    expect(turns.map((turn) => [turn.speaker, turn.text, turn.offsetMs])).toEqual([
      ["them", "Shall we start? The launch date first.", 0],
      ["me", "Yes.", 8000],
    ]);
  });

  it("marks a turn with a piece still waiting or failed", () => {
    const turns = callTurns([seg("them-0", "them", 1000, "done", "Hello."), seg("them-1", "them", 2000, "pending", null), seg("me-0", "me", 5000, "failed", null)]);
    expect(turns.map((turn) => [turn.speaker, turn.text, turn.pending, turn.failed])).toEqual([
      ["them", "Hello.", true, false],
      ["me", "", false, true],
    ]);
  });
});

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("shows Me and Them turns, and plays from a turn", () => {
  const onPlay = vi.fn();
  const segments = [seg("them-0", "them", 1000, "done", "Shall we start?"), seg("me-0", "me", 5500, "done", "Yes, let's."), seg("me-1", "me", 6000, "done", "yes", { echo: true })];
  act(() => root.render(<CallTranscript segments={segments} onPlay={onPlay} />));
  expect([...host.querySelectorAll("section")].map((section) => section.textContent)).toEqual(["Them0:00Shall we start?", "Me0:04Yes, let's."]);
  expect(host.textContent).toContain("Hid 1 piece where your mic picked up the others.");
  act(() => host.querySelectorAll("button")[1]!.click());
  expect(onPlay).toHaveBeenCalledWith(4500);
});
