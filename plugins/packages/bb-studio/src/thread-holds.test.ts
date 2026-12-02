import { expect, it } from "vitest";
import { ThreadHolds } from "./thread-holds";

it("a held thread's senders wait and go where it moved; an unheld one goes at once; a hold that never ends times out to the thread itself", async () => {
  const holds = new ThreadHolds();
  expect(await holds.redirect("thr_a")).toBe("thr_a");
  holds.hold("thr_a");
  const waiting = holds.redirect("thr_a");
  holds.release("thr_a", "thr_b");
  expect(await waiting).toBe("thr_b");
  expect(holds.isHeld("thr_a")).toBe(false);
  holds.hold("thr_c");
  const stayed = holds.redirect("thr_c");
  holds.release("thr_c");
  expect(await stayed).toBe("thr_c");
  holds.hold("thr_d");
  expect(await holds.redirect("thr_d", 5)).toBe("thr_d");
  holds.release("thr_d");
});
