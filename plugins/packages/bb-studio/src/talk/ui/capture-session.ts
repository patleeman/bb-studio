import { errorMessage as message } from "../../kit/format";
import { audioFileName, type Outbox, type OutboxKey } from "./outbox";
import {
  LevelTracker,
  pickMimeType,
  rmsOf,
  segmentPolicy,
  shouldCut,
  tickGap,
  type SegmentPolicy,
} from "./segmenter";
import {
  BITRATE,
  CHUNK_MS,
  HEARTBEAT_MS,
  StartCancelled,
  downloadAudio,
  keyString,
  randomId,
  stopTracks,
  type Capture,
  type OpenSegment,
} from "./controller-state";

export interface CaptureCallbacks {
  getEpoch: () => number;
  getRecordingId: () => string | null;
  persistRecording: () => boolean;
  onStarted: () => void;
  onStorageError: (key: OutboxKey, error: string) => void;
  onSegmentClosed: () => void;
  onHeartbeat: () => void;
  onTrackEnded: (capture: Capture) => void;
}

/** Manages the live MediaRecorder, AudioContext level meter, segment cutting, and unsaved recovery. */
export class CaptureSession {
  capture: Capture | null = null;
  policy: SegmentPolicy = segmentPolicy(25);
  readonly live = new Set<string>();
  readonly unsaved = new Map<string, OpenSegment>();
  private recoveringAudio = false;

  constructor(
    private readonly outbox: Outbox,
    private readonly callbacks: CaptureCallbacks,
  ) {}

  level(): number {
    return this.capture?.tracker.level ?? 0;
  }

  hasUnsaved(): boolean {
    return this.unsaved.size > 0;
  }

  requestData(): void {
    const recorder = this.capture?.current?.recorder;
    if (recorder?.state === "recording") recorder.requestData();
  }

  openMicrophone(): Promise<MediaStream> {
    if (!navigator.mediaDevices?.getUserMedia) {
      return Promise.reject(new Error("This browser cannot record audio."));
    }
    return navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
  }

  /**
   * Opens the microphone (unless given `stream`) and starts capturing. Throws
   * StartCancelled, having released the microphone, if a stop arrived since
   * `epoch`. On any failure the microphone it opened is released.
   */
  async start(epoch: number, stream?: MediaStream): Promise<Capture> {
    if (typeof MediaRecorder === "undefined") throw new Error("This browser cannot record audio.");
    if (epoch !== this.callbacks.getEpoch()) throw new StartCancelled();
    const media = stream ?? (await this.openMicrophone());
    let audio: AudioContext | null = null;
    let capture: Capture;
    try {
      if (epoch !== this.callbacks.getEpoch()) throw new StartCancelled();
      // A later quota failure may prevent recording that failure itself. Keep
      // a durable, pessimistic marker before there can be memory-only audio.
      if (!this.callbacks.persistRecording()) {
        throw new Error("Talk cannot save recovery information. Free browser storage before recording.");
      }
      audio = new AudioContext();
      void audio.resume().catch(() => {});
      const analyser = audio.createAnalyser();
      analyser.fftSize = 2048;
      audio.createMediaStreamSource(media).connect(analyser);
      capture = {
        stream: media,
        audio,
        analyser,
        samples: new Float32Array(analyser.fftSize),
        sessionId: randomId(),
        nextIndex: 0,
        mimeType: pickMimeType((type) => MediaRecorder.isTypeSupported(type)),
        current: null,
        open: new Set(),
        tracker: new LevelTracker(),
        lastTick: performance.now(),
        timers: [],
        wakeLock: null,
      };
      this.openSegment(capture);
      this.capture = capture;
    } catch (error) {
      stopTracks(media);
      void audio?.close().catch(() => {});
      throw error;
    }
    capture.timers.push(window.setInterval(() => this.tick(capture), 100));
    capture.timers.push(window.setInterval(() => this.callbacks.onHeartbeat(), HEARTBEAT_MS));
    for (const track of media.getAudioTracks()) {
      track.addEventListener("ended", () => this.callbacks.onTrackEnded(capture), { once: true });
    }
    void this.holdWakeLock(capture);
    this.callbacks.onStarted();
    return capture;
  }

  /** Closes the open segment and releases the microphone. Returns true if a capture was active. */
  async stop(): Promise<boolean> {
    const capture = this.capture;
    if (!capture) return false;
    this.capture = null;
    for (const timer of capture.timers) clearInterval(timer);
    this.advance(capture);
    const current = capture.current;
    if (current && current.recorder.state !== "inactive") current.recorder.stop();
    // Every segment, including one a cut is still closing, is sealed before
    // the lock goes: another window seals unfinished segments once it's free.
    await Promise.all([...capture.open].map((segment) => segment.closed));
    stopTracks(capture.stream);
    void capture.audio.close().catch(() => {});
    void capture.wakeLock?.release().catch(() => {});
    return true;
  }

  async holdWakeLock(capture: Capture): Promise<void> {
    try {
      if (document.visibilityState === "visible" && "wakeLock" in navigator) {
        capture.wakeLock = await navigator.wakeLock.request("screen");
      }
    } catch {
      // Optional: some engines refuse without a gesture.
    }
  }

  /** Retry durable storage without discarding the only remaining audio copy. */
  async retryLocalAudio(): Promise<"noop" | "ok" | { error: string }> {
    if (this.recoveringAudio || !this.unsaved.size) return "noop";
    this.recoveringAudio = true;
    try {
      for (const [key, segment] of this.unsaved) {
        await segment.closed;
        const parts = await Promise.all(segment.parts.map((part) => part.arrayBuffer()));
        if (parts.length) {
          await this.outbox.restore({
            ...segment.key,
            startedAt: segment.startedAt,
            mimeType: segment.mimeType,
            lastPartAt: Date.now(),
            durationMs: segment.elapsedMs,
            complete: true,
            parts,
          });
        } else {
          await this.outbox.remove(segment.key);
        }
        this.unsaved.delete(key);
        this.live.delete(key);
      }
      return "ok";
    } catch (error) {
      return { error: message(error) };
    } finally {
      this.recoveringAudio = false;
    }
  }

  /** Download the in-memory copy; leave recovery available until saving succeeds. */
  async downloadLocalAudio(): Promise<void> {
    for (const segment of this.unsaved.values()) {
      await segment.closed;
      downloadAudio(
        new Blob(segment.parts, { type: segment.mimeType }),
        audioFileName({ ...segment.key, startedAt: segment.startedAt, mimeType: segment.mimeType }),
      );
    }
  }

  private openSegment(capture: Capture): void {
    const recorder = new MediaRecorder(capture.stream, {
      ...(capture.mimeType ? { mimeType: capture.mimeType } : {}),
      audioBitsPerSecond: BITRATE,
    });
    const key: OutboxKey = {
      recordingId: this.callbacks.getRecordingId()!,
      sessionId: capture.sessionId,
      index: capture.nextIndex++,
    };
    let markClosed!: () => void;
    const segment: OpenSegment = {
      recorder,
      key,
      startedAt: Date.now(),
      elapsedMs: 0,
      mimeType: recorder.mimeType || capture.mimeType || "audio/webm",
      parts: [],
      failed: false,
      closed: new Promise<void>((resolve) => (markClosed = resolve)),
      writes: this.outbox.begin({
        ...key,
        startedAt: Date.now(),
        mimeType: recorder.mimeType || capture.mimeType || "audio/webm",
      }),
    };
    const report = (error: unknown): void => {
      segment.failed = true;
      this.unsaved.set(keyString(key), segment);
      this.callbacks.onStorageError(key, message(error));
    };
    // begin can fail before the recorder emits its first chunk.
    segment.writes = segment.writes.catch(report);
    recorder.addEventListener("dataavailable", (event) => {
      if (event.data.size === 0) return;
      segment.parts.push(event.data);
      segment.writes = segment.writes
        .then(async () => {
          if (!segment.failed) await this.outbox.appendPart(key, await event.data.arrayBuffer());
        })
        .catch(report);
    });
    recorder.addEventListener("stop", () => {
      const durationMs = segment.elapsedMs;
      segment.writes = segment.writes
        .then(async () => {
          if (!segment.failed) await this.outbox.complete(key, durationMs);
        })
        .catch(report)
        .finally(() => {
          if (!segment.failed) this.live.delete(keyString(key));
          capture.open.delete(segment);
          markClosed();
          this.callbacks.onSegmentClosed();
        });
    });
    this.live.add(keyString(key));
    try {
      recorder.start(CHUNK_MS);
    } catch (error) {
      this.live.delete(keyString(key));
      throw error;
    }
    capture.open.add(segment);
    capture.current = segment;
  }

  /** Adds the time since the last tick to the open segment; returns it. */
  private advance(capture: Capture): number {
    const now = performance.now();
    const dt = tickGap(now - capture.lastTick);
    capture.lastTick = now;
    if (capture.current) capture.current.elapsedMs += dt;
    return dt;
  }

  private tick(capture: Capture): void {
    const dt = this.advance(capture);
    capture.analyser.getFloatTimeDomainData(capture.samples);
    const { quietForMs } = capture.tracker.push(rmsOf(capture.samples), dt);
    const current = capture.current;
    if (current && shouldCut(this.policy, current.elapsedMs, quietForMs)) {
      // Open the next recorder before stopping this one so no audio falls
      // between them; a few milliseconds of overlap is harmless.
      this.openSegment(capture);
      current.recorder.stop();
      capture.tracker.reset();
    }
  }
}
