import type { PluginContentScriptContext } from "@get-bb/plugin-sdk/app";
import type { Recording, RecordingKind } from "../shared/contract";
import type { FieldRef } from "./fields";
import { isOrphan, type Outbox, type OutboxKey, type SetAsideSegment } from "./outbox";
import type { LevelTracker } from "./segmenter";

export type Phase =
  | "idle"
  | "starting"
  | "recording"
  | "paused"
  /** Capture stopped; uploading what is left in the outbox. */
  | "finalizing"
  /** Dictation only: waiting for the last segments to transcribe. */
  | "transcribing"
  /** Capture stopped because audio could not be saved on this device. */
  | "storage-error"
  /** The microphone could not be reopened without a user gesture. */
  | "needs-resume";

export interface TalkState {
  phase: Phase;
  recordingId: string | null;
  kind: RecordingKind;
  /** The thread a dictation inserts into; null for the new-thread composer. */
  threadId: string | null;
  /** Another plugin's field a dictation inserts into, instead of a composer. */
  field: FieldRef | null;
  /** Recorded time from finished capture sessions. */
  recordedMs: number;
  /** When the live capture session started, for the running clock. */
  captureStartedAt: number | null;
  /** Segments not yet confirmed by the server. */
  pendingUploads: number;
  uploadError: string | null;
  localSaveError: string | null;
  /** A prior window closed while some audio existed only in memory. */
  localAudioLost: boolean;
  /** Segments the server refused for good, kept on this device; null until read. */
  setAside: SetAsideSegment[] | null;
  recording: Recording | null;
  transcript: string;
  /** Dictation only: the transcript is being tidied before it goes in. */
  cleaning: boolean;
  /** Dictation only: why the voice service failed on a piece; null while it works. */
  transcribeError: string | null;
}

export interface Persisted {
  recordingId: string;
  kind: RecordingKind;
  phase: "recording" | "paused" | "finalizing" | "transcribing";
  threadId: string | null;
  field?: FieldRef | null;
  /** Type the transcript into the composer when it is done. */
  insert: boolean;
  composePath?: string | null;
  localSaveFailed?: boolean;
  /** Written before the recorder starts; cleared only after its audio is durable. */
  captureInProgress?: boolean;
}

export interface OpenSegment {
  recorder: MediaRecorder;
  key: OutboxKey;
  startedAt: number;
  /** Recorded time, summed from level ticks so a sleep doesn't count. */
  elapsedMs: number;
  writes: Promise<void>;
  /** Settles once the segment is sealed in the outbox. */
  closed: Promise<void>;
  mimeType: string;
  /** Retained until the entire segment is durably sealed. */
  parts: Blob[];
  failed: boolean;
}

export interface Capture {
  stream: MediaStream;
  audio: AudioContext;
  analyser: AnalyserNode;
  samples: Float32Array<ArrayBuffer>;
  sessionId: string;
  nextIndex: number;
  mimeType: string;
  current: OpenSegment | null;
  /** Segments not yet sealed, including one a cut is still closing. */
  open: Set<OpenSegment>;
  tracker: LevelTracker;
  lastTick: number;
  timers: number[];
  wakeLock: WakeLockSentinel | null;
}

export type SetThreadRowStatus = NonNullable<PluginContentScriptContext["experimental_setThreadRowStatus"]>;

export const STORAGE_KEY = "bb-plugin-talk:active";
export const CLEANUP_KEY = "bb-plugin-talk:cleanup";
export const LOCK_NAME = "bb-plugin-talk-capture";
export const CHUNK_MS = 4000;
export const HEARTBEAT_MS = 20_000;
export const BITRATE = 32_000;
/** How often a waiting dictation looks for its thread's composer. */
export const PENDING_POLL_MS = 700;

export const INITIAL: TalkState = {
  phase: "idle",
  recordingId: null,
  kind: "recording",
  threadId: null,
  field: null,
  recordedMs: 0,
  captureStartedAt: null,
  pendingUploads: 0,
  uploadError: null,
  localSaveError: null,
  localAudioLost: false,
  setAside: null,
  recording: null,
  transcript: "",
  cleaning: false,
  transcribeError: null,
};

/** A start that a stop cancelled while it waited on the microphone or server. */
export class StartCancelled extends Error {
  constructor() {
    super("Talk stopped before it started.");
  }
}

export function randomId(length = 12): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (byte) => (byte % 36).toString(36)).join("");
}

export function readFlag(key: string, fallback: boolean): boolean {
  try {
    const value = localStorage.getItem(key);
    return value === null ? fallback : value === "1";
  } catch {
    return fallback;
  }
}

export function writeFlag(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {
    // Storage can be unavailable; the choice then lasts for this window.
  }
}

export function keyString(key: OutboxKey): string {
  return `${key.recordingId}/${key.sessionId}/${key.index}`;
}

export function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

export function downloadAudio(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function readPersisted(): Persisted | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const value = raw ? (JSON.parse(raw) as Partial<Persisted>) : null;
    return value && typeof value.recordingId === "string" && typeof value.phase === "string"
      ? (value as Persisted)
      : null;
  } catch {
    return null;
  }
}

export function persistState(value: Persisted | null): boolean {
  try {
    if (value) {
      const serialized = JSON.stringify(value);
      localStorage.setItem(STORAGE_KEY, serialized);
      return localStorage.getItem(STORAGE_KEY) === serialized;
    }
    localStorage.removeItem(STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

/** Cross-window capture lock and orphan-sealing helper. */
export class CaptureLock {
  private releaseLock: (() => void) | null = null;

  /** Only one window captures at a time; the lock is held while capturing. */
  acquire(): Promise<boolean> {
    if (this.releaseLock) return Promise.resolve(true);
    if (!navigator.locks) return Promise.resolve(true);
    return new Promise((resolve) => {
      void navigator.locks.request(LOCK_NAME, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(false);
          return null;
        }
        resolve(true);
        return new Promise<void>((release) => {
          this.releaseLock = release;
        });
      });
    });
  }

  unlock(): void {
    this.releaseLock?.();
    this.releaseLock = null;
  }

  /**
   * Seals segments a closed or crashed page left open. Another window's live
   * segments are left alone: only the window holding the capture lock
   * records, so they are orphans only while the lock is free (or ours).
   */
  async sealOrphans(outbox: Outbox, live: ReadonlySet<string>): Promise<void> {
    const seal = (lockFree: boolean | null) =>
      outbox.sealOrphans((segment) =>
        isOrphan(segment, live.has(keyString(segment)), lockFree, Date.now()),
      );
    if (this.releaseLock) {
      await seal(true);
    } else if (!navigator.locks) {
      await seal(null);
    } else {
      await navigator.locks.request(LOCK_NAME, { ifAvailable: true }, (lock) => seal(lock !== null));
    }
  }
}
