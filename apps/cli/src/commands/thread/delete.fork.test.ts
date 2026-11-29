import { describe, expect, it } from "vitest";
import {
  deleteFailure,
  deletePermanentFlag,
  deletePrompt,
  deletedLine,
} from "./delete.fork.js";

describe("bb thread delete with Recently deleted", () => {
  it("prompts with what the delete does", () => {
    expect(deletePrompt("Fix it", 30)).toBe(
      'Delete thread "Fix it"? It moves to Recently deleted for 30 days.',
    );
    expect(deletePrompt("Fix it", null)).toBe(
      'Delete thread "Fix it" permanently? This cannot be undone.',
    );
  });

  it("says where it went", () => {
    expect(deletedLine("thr_1", { keepDays: 30 })).toBe(
      "Thread thr_1 moved to Recently deleted for 30 days (bbs thread delete thr_1 --permanent deletes it for good)",
    );
    expect(deletedLine("thr_1", undefined)).toBe("Thread thr_1 deleted");
  });

  it("names --permanent when keeping it failed", () => {
    const error = Object.assign(new Error("HTTP 409: It couldn't be moved"), {
      code: "recoverable_delete_failed",
    });
    expect((deleteFailure("thr_1", error) as Error).message).toBe(
      "HTTP 409: It couldn't be moved. Run bbs thread delete thr_1 --permanent to delete it for good.",
    );
    const other = new Error("HTTP 404: gone");
    expect((deleteFailure("thr_1", other) as Error).message).toBe(
      "HTTP 404: gone",
    );
  });

  it("promises Recently deleted to the server only when the prompt did", () => {
    expect(deletePermanentFlag(true, null)).toEqual({ permanent: true });
    expect(deletePermanentFlag(false, 30)).toEqual({ permanent: false });
    expect(deletePermanentFlag(false, null)).toEqual({});
  });
});
