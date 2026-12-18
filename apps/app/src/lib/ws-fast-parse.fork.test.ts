import { describe, expect, it } from "vitest";
import {
  changedMessageLenientSchema,
  pongMessageLenientSchema,
  threadTimelineSignalLenientSchema,
} from "@bb/server-contract";
import { fastParseRealtimeMessage } from "./ws-fast-parse.fork";

describe("fastParseRealtimeMessage", () => {
  it("matches pongMessageLenientSchema", () => {
    const input = { type: "pong", extra: 123 };
    expect(fastParseRealtimeMessage(input)).toEqual(
      pongMessageLenientSchema.safeParse(input),
    );
  });

  it("matches threadTimelineSignalLenientSchema for full, delta, null, and caught-invalid timelines", () => {
    const target = {
      kind: "thread-timeline",
      threadId: "thr_1",
      segmentLimit: 50,
      deferContent: true,
    };
    const cases = [
      { type: "thread-timeline", target, timeline: { tag: "t1", rows: [] } },
      {
        type: "thread-timeline",
        target: { ...target, segmentLimit: null },
        timeline: { tag: "t2", delta: { afterTag: "t1" }, extra: true },
      },
      { type: "thread-timeline", target, timeline: null },
      { type: "thread-timeline", target, timeline: { broken: true } },
    ];
    for (const input of cases) {
      expect(fastParseRealtimeMessage(input)).toEqual(
        threadTimelineSignalLenientSchema.safeParse(input),
      );
    }
  });

  it("falls through (returns undefined) for malformed thread-timeline targets", () => {
    const malformed = [
      { type: "thread-timeline" },
      {
        type: "thread-timeline",
        target: {
          kind: "thread-timeline",
          threadId: "thr_1",
          segmentLimit: 50,
          deferContent: true,
          extra: 1,
        },
        timeline: null,
      },
      {
        type: "thread-timeline",
        target: {
          kind: "thread-timeline",
          threadId: "",
          segmentLimit: 50,
          deferContent: true,
        },
        timeline: null,
      },
    ];
    for (const input of malformed) {
      expect(fastParseRealtimeMessage(input)).toBeUndefined();
    }
  });

  it("matches changedMessageLenientSchema across all entities and lenient filtering", () => {
    const cases = [
      {
        type: "changed",
        entity: "thread",
        id: "thr_1",
        changes: ["events-appended", "future-unknown-kind"],
        metadata: {
          timelineSequence: 42,
          backgroundActivityChanged: false,
          eventTypes: ["message", "future-event-type"],
          hasPendingInteraction: false,
          projectId: "proj_1",
          unknownField: "stripped",
        },
        extra: "stripped",
      },
      {
        type: "changed",
        entity: "thread",
        id: "thr_1",
        changes: ["status-changed"],
        metadata: { statusChange: { invalid: true } },
      },
      {
        type: "changed",
        entity: "project",
        id: "proj_1",
        changes: ["threads-changed"],
      },
      {
        type: "changed",
        entity: "environment",
        id: "env_1",
        changes: ["status-changed"],
      },
      {
        type: "changed",
        entity: "host",
        id: "host_1",
        changes: ["host-connected"],
      },
      {
        type: "changed",
        entity: "system",
        changes: ["ui-preferences-changed"],
      },
      {
        type: "changed",
        entity: "plugin",
        pluginId: "studio",
        tags: ["tag-a"],
      },
      {
        type: "changed",
        entity: "plugin",
        pluginId: "studio",
        tags: null,
      },
    ];
    for (const input of cases) {
      expect(fastParseRealtimeMessage(input)).toEqual(
        changedMessageLenientSchema.safeParse(input),
      );
    }
  });

  it("falls through (returns undefined) for malformed changed messages and other types", () => {
    const cases = [
      { type: "changed" },
      { type: "changed", entity: "thread", changes: [123] },
      { type: "changed", entity: "plugin", pluginId: "studio", tags: [] },
      { type: "thread-open", projectId: "p", threadId: "t" },
    ];
    for (const input of cases) {
      expect(fastParseRealtimeMessage(input)).toBeUndefined();
    }
  });
});
