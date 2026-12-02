// Studio no longer records calls. Calls recorded before stay readable: their
// Me / Them transcript, their app, and any piece still waiting to transcribe.
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { knownCallInfo } from "../shared/contract";
import { joinTranscript } from "../shared/format";
import { memoryStore } from "../test/db";

const call = { app: "zoom.us", bundleIds: ["us.zoom.xos"], mic: true, stt: "whisperkit" as const };
const HELD = 8_640_000_000_000_000;

/** A call as the old capture saved it. */
function savedCall(db: Database.Database, id: string, status: string, pieces: [string, "me" | "them", number, string | null, { echo?: boolean; held?: boolean }?][]) {
  db.prepare(`INSERT INTO recordings (id, title, title_source, kind, status, created_at, updated_at, heartbeat_at, call)
    VALUES (?, 'Call · zoom.us', 'pending', 'recording', ?, 1, 1, 1, ?)`).run(id, status, JSON.stringify(call));
  for (const [segmentId, speaker, startedAt, text, extra] of pieces) {
    const [sessionId, idx] = segmentId.split("-");
    db.prepare(`INSERT INTO segments (recording_id, id, session_id, idx, started_at, duration_ms, mime_type, bytes, file, status, text, created_at, speaker, echo, next_attempt_at)
      VALUES (?, ?, ?, ?, ?, 1000, 'audio/wav', 1, ?, ?, ?, 1, ?, ?, ?)`)
      .run(id, segmentId, sessionId, Number(idx), startedAt, `${id}/${segmentId}.wav`, text === null ? "pending" : "done", text, speaker, extra?.echo ? 1 : 0, extra?.held ? HELD : 0);
  }
}

describe("saved calls", () => {
  it("labels turns when pieces have a side, and leaves other recordings alone", () => {
    expect(joinTranscript([
      { sessionId: "them", speaker: "them", text: "Hi." },
      { sessionId: "them", speaker: "them", text: "How are you?" },
      { sessionId: "me", speaker: "me", text: "Good." },
    ])).toBe("Them: Hi. How are you?\n\nMe: Good.");
    expect(joinTranscript([{ sessionId: "a", text: "One" }, { sessionId: "a", text: "two" }, { sessionId: "b", text: "Three" }])).toBe("One two\n\nThree");
  });

  it("reads a saved call: its app, its sides by time, and its transcript without echoes", () => {
    const { db, store } = memoryStore();
    savedCall(db, "rec_callold001", "done", [["them-0", "them", 1000, "Hello."], ["me-0", "me", 1200, "hello", { echo: true }], ["me-1", "me", 3000, "Hi there."]]);
    expect(store.recording("rec_callold001")).toMatchObject({ call, status: "done" });
    expect(store.segments("rec_callold001").map((segment) => [segment.speaker, segment.offsetMs, segment.echo])).toEqual([["them", 0, false], ["me", 200, true], ["me", 2000, false]]);
    expect(store.transcript("rec_callold001")).toBe("Them: Hello.\n\nMe: Hi there.");
  });

  it("finds calls left capturing, and sends pieces held for local transcription to the queue", () => {
    const { db, store } = memoryStore(() => 5_000);
    savedCall(db, "rec_callcap001", "recording", [["them-0", "them", 1000, "Hello."], ["me-0", "me", 1200, null, { held: true }]]);
    savedCall(db, "rec_calldone01", "done", [["them-0", "them", 1000, "Done."]]);
    expect(store.capturingCalls()).toEqual(["rec_callcap001"]);
    expect(store.releaseHeld()).toBe(1);
    expect(store.due(10).map((piece) => piece.id)).toEqual(["me-0"]);
    store.setStatus("rec_callcap001", "finishing");
    expect(store.capturingCalls()).toEqual([]);
  });

  it("deletes the transcript with the recording", () => {
    const { db, store } = memoryStore();
    savedCall(db, "rec_calldel001", "done", [["me-0", "me", 1, "Bye."]]);
    expect(store.delete("rec_calldel001")).toBe(true);
    expect(store.segments("rec_calldel001")).toEqual([]);
  });

  it("reads a call saved under an earlier home-server name as the home server", () => {
    expect(knownCallInfo({ ...call, stt: "old-name" }).stt).toBe("home-server");
    expect(knownCallInfo(call)).toBe(call);
  });
});
