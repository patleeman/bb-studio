import { describe, expect, it } from "vitest";
import { threadScope } from "@bb/domain";
import { parseOperationMessage } from "../src/parse-operation-message.js";
import type { EventMeta } from "../src/event-decode.js";

const META: EventMeta = {
  id: "ev_meta",
  seq: 42,
  createdAt: 1_700_000_000_000,
};

describe("parseOperationMessage (thread/provider-move)", () => {
  it("renders a quiet Switched to <model> divider with no detail", () => {
    const parsed = parseOperationMessage(
      {
        type: "system/operation",
        threadId: "thr_1",
        scope: threadScope(),
        operation: "thread/provider-move",
        operationId: "ev_1",
        status: "completed",
        message: "Moved to codex · gpt-6.2-sol",
        metadata: {
          from: { providerId: "claude-code", model: "claude-sonnet-4-6" },
          to: { providerId: "codex", model: "gpt-6.2-sol" },
        },
      },
      META,
      { threadName: "Test thread" },
    );

    expect(parsed).toMatchObject({
      kind: "operation",
      opType: "operation",
      title: "Switched to gpt-6.2-sol",
      detail: undefined,
      status: "completed",
    });
  });

  it("falls back to parsing message or generic title when metadata lacks model", () => {
    const fromMessage = parseOperationMessage(
      {
        type: "system/operation",
        threadId: "thr_1",
        scope: threadScope(),
        operation: "thread/provider-move",
        operationId: "ev_2",
        status: "completed",
        message: "Moved to codex · gpt-6.2-sol",
      },
      META,
      { threadName: "Test thread" },
    );
    expect(fromMessage).toMatchObject({
      title: "Switched to gpt-6.2-sol",
      detail: undefined,
    });

    const fallback = parseOperationMessage(
      {
        type: "system/operation",
        threadId: "thr_1",
        scope: threadScope(),
        operation: "thread/provider-move",
        operationId: "ev_3",
        status: "completed",
        message: "Moved",
      },
      META,
      { threadName: "Test thread" },
    );
    expect(fallback).toMatchObject({
      title: "Switched model",
      detail: undefined,
    });
  });
});
