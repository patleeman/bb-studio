import { openAppPath, type OpenTarget } from "../../kit/app/index";
import { errorMessage as message } from "../../kit/format";
// The capture controller: one per browser window, living at module scope so it
// outlives route changes. The app overlay attaches it to RPC and renders it;
// the composer content script and commands drive it.
//
// Durability model:
// - Audio is cut into segments at pauses (segmenter.ts). Each segment is its
//   own MediaRecorder file, so every one is independently decodable.
// - Every MediaRecorder chunk (4s) goes to the IndexedDB outbox at once.
// - The uploader drains the outbox in order; a segment is deleted locally only
//   after the server has it on disk.
// - The active recording is remembered in localStorage. After a reload the
//   controller seals and uploads whatever the previous page left in the
//   outbox. A capture that was live when the page went away comes back as
//   interrupted (the last few seconds may be missing): the user acknowledges
//   that, then resumes in a new capture session (a paragraph break) or stops.
import { toast } from "sonner";
import { useSyncExternalStore } from "react";
import type { BbNavigate, PluginComposerThreadRowStatus, PluginRpcClient } from "@get-bb/plugin-sdk/app";
import type { Recording, RecordingKind, TalkRpcContract } from "../shared/contract";
import { RECORDINGS_ROOT, UNSENT_PATH } from "../shared/format";
import type { MicState } from "./composer-dom";
import { composerSource } from "./composer-source";
import { Outbox, type OutboxKey } from "./outbox";
import type { FieldRef, TalkStatus } from "./fields";
import { PENDING_STORAGE_KEY } from "./pending-inserts";
import { segmentPolicy } from "./segmenter";
import {
  CLEANUP_KEY,
  CaptureLock,
  INITIAL,
  StartCancelled,
  persistState,
  readFlag,
  stopTracks,
  writeFlag,
  type Capture,
  type Persisted,
  type Phase,
  type SetThreadRowStatus,
  type TalkState,
} from "./controller-state";
import { CaptureSession } from "./capture-session";
import { UploadQueue } from "./upload-queue";
import { DictationDelivery } from "./dictation-delivery";
import { RecordingFinisher } from "./recording-finisher";
import { hydrateController } from "./controller-init";

export type { Phase, TalkState } from "./controller-state";

export class TalkController {
  private state: TalkState = INITIAL;
  private readonly listeners = new Set<() => void>();
  private readonly outbox = new Outbox();
  private readonly lock = new CaptureLock();
  private readonly captureSession: CaptureSession;
  private readonly uploads: UploadQueue;
  private readonly delivery: DictationDelivery;
  private readonly finisher: RecordingFinisher;
  private rpc: PluginRpcClient<TalkRpcContract> | null = null;
  private initialized = false;
  private context: { projectId: string | null; threadId: string | null } = { projectId: null, threadId: null };
  /** The recording whose page is on screen. */
  private viewing: string | null = null;
  private navigate: BbNavigate | null = null;
  private openTarget: ((target: OpenTarget) => void) | null = null;
  private insertOnDone = false;
  private restartAttempts = 0;
  /** Bumped by every stop, so a start still in flight backs out. */
  private startEpoch = 0;
  replaceBuiltIn = true;
  /** The KeyboardEvent.code held to dictate, or null when off. */
  holdKey: string | null = "AltRight";
  /** Tidy dictations before inserting them; the pill toggles it. */
  cleanupEnabled = readFlag(CLEANUP_KEY, true);

  private disposed = false;
  private readonly subscriptions = new AbortController();

  constructor(private readonly predecessor: Promise<void> = Promise.resolve()) {
    this.captureSession = new CaptureSession(this.outbox, {
      getEpoch: () => this.startEpoch,
      getRecordingId: () => this.state.recordingId,
      persistRecording: () => this.persistPhase("recording"),
      onStarted: () => {
        this.restartAttempts = 0;
        this.set({ phase: "recording", captureStartedAt: Date.now() });
        this.persistPhase("recording");
      },
      onStorageError: (key, error) => {
        this.insertOnDone = false;
        this.startEpoch++;
        this.set({ phase: "storage-error", localSaveError: error });
        this.persistPhase("paused");
        void this.stopCapture();
        void this.rpc?.call("recordings.recording_state", { id: key.recordingId, status: "paused" }).catch(() => {});
      },
      onSegmentClosed: () => void this.kickUpload(),
      onHeartbeat: () => void this.heartbeat(),
      onTrackEnded: (capture) => void this.onTrackEnded(capture),
    });

    this.uploads = new UploadQueue(this.outbox, {
      isDisposed: () => this.disposed,
      getRpc: () => this.rpc,
      getState: () => this.state,
      setState: (patch) => this.set(patch),
      hasNavigator: () => this.navigate !== null,
      showSetAside: () => this.openPath(`${RECORDINGS_ROOT}/${UNSENT_PATH}`),
      sealOrphans: () => this.lock.sealOrphans(this.outbox, this.captureSession.live),
      hasUnsavedKey: (key) => this.captureSession.unsaved.has(key),
      hasLiveKey: (key) => this.captureSession.live.has(key),
      onDrained: () => this.finisher.maybeFinish(),
    });

    this.delivery = new DictationDelivery({
      isDisposed: () => this.disposed,
      getState: () => this.state,
      setState: (patch) => this.set(patch),
      getContext: () => this.context,
      getRpc: () => this.rpc,
      getNavigate: () => this.navigate,
      getOpenTarget: () => this.openTarget,
      getCleanupEnabled: () => this.cleanupEnabled,
      getViewing: () => this.viewing,
      openThread: (threadId) => this.openThread(threadId),
      openPath: (path) => this.openPath(path),
      announceEmpty: (kind) => this.finisher.announceEmpty(kind),
      finishIdle: () => this.finishIdle(),
      subscribe: (listener) => this.subscribe(listener),
    });

    this.finisher = new RecordingFinisher({
      isDisposed: () => this.disposed,
      outbox: this.outbox,
      getRpc: () => this.rpc,
      getState: () => this.state,
      setState: (patch) => this.set(patch),
      getInsertOnDone: () => this.insertOnDone,
      setInsertOnDone: (value) => { this.insertOnDone = value; },
      getViewing: () => this.viewing,
      hasNavigator: () => this.navigate !== null,
      openPath: (path) => this.openPath(path),
      persistPhase: (phase) => this.persistPhase(phase),
      scheduleUpload: () => this.uploads.schedule(),
      stopCapture: () => this.stopCapture(),
      finishIdle: () => this.finishIdle(),
      deliver: () => this.delivery.deliver(),
    });
  }

  /** Release this bundle's listeners and work before its replacement starts. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.subscriptions.abort();
    const clearTimers = () => {
      this.uploads.clearTimer();
      this.delivery.clearTimer();
      this.finisher.clearTimer();
    };
    clearTimers();
    try {
      await this.stop(false);
      await this.uploads.waitFinished();
    } finally {
      clearTimers();
      this.listeners.clear();
      this.lock.unlock();
    }
  }

  // ── Store plumbing for React ─────────────────────────────────────────────
  getState = (): TalkState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Input level 0..1 for a meter; read it on animation frames. */
  level(): number {
    return this.captureSession.level();
  }

  private set(patch: Partial<TalkState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  // ── Wiring ───────────────────────────────────────────────────────────────
  attach(rpc: PluginRpcClient<TalkRpcContract>): void {
    if (this.disposed) return;
    this.rpc = rpc;
    if (this.initialized) return;
    this.initialized = true;
    const options = { signal: this.subscriptions.signal };
    window.addEventListener("online", () => void this.kickUpload(), options);
    document.addEventListener("visibilitychange", () => void this.onVisible(), options);
    window.addEventListener("pagehide", () => this.captureSession.requestData(), options);
    window.addEventListener("beforeunload", (event) => {
      if (!this.captureSession.hasUnsaved()) return;
      event.preventDefault();
      event.returnValue = "";
    }, options);
    window.addEventListener("storage", (event) => {
      if (event.key === PENDING_STORAGE_KEY) this.delivery.onPendingChanged();
    }, options);
    this.delivery.onPendingChanged();
    void hydrateController({
      predecessor: this.predecessor,
      isDisposed: () => this.disposed,
      outbox: this.outbox,
      lock: this.lock,
      live: this.captureSession.live,
      getRpc: () => this.rpc,
      setState: (patch) => this.set(patch),
      setInsertOnDone: (value) => { this.insertOnDone = value; },
      setComposePath: (path) => { this.delivery.composePath = path; },
      refreshSetAside: () => this.uploads.refreshSetAside(),
      kickUpload: () => this.kickUpload(),
      refresh: () => this.refresh(),
      finalize: () => this.finalize(),
      pollWhileTranscribing: () => this.finisher.pollWhileTranscribing(),
    });
  }

  configure(options: { segmentSeconds: number; replaceBuiltIn: boolean; holdKey: string | null }): void {
    this.captureSession.policy = segmentPolicy(options.segmentSeconds);
    this.holdKey = options.holdKey;
    if (this.replaceBuiltIn !== options.replaceBuiltIn) {
      this.replaceBuiltIn = options.replaceBuiltIn;
      this.set({});
    }
  }

  setCleanup(enabled: boolean): void {
    this.cleanupEnabled = enabled;
    writeFlag(CLEANUP_KEY, enabled);
    this.set({});
  }

  setContext(context: { projectId: string | null; threadId: string | null }): void {
    if (context.projectId === this.context.projectId && context.threadId === this.context.threadId) return;
    this.context = context;
    this.set({});
    this.delivery.onPendingChanged();
  }

  setNavigator(navigate: BbNavigate, openTarget?: (target: OpenTarget) => void): void {
    this.navigate = navigate;
    this.openTarget = openTarget ?? null;
  }

  private openThread(threadId: string): void {
    if (this.openTarget) this.openTarget({ kind: "thread", threadId });
    else this.navigate?.toThread(threadId);
  }

  private openPath(path: string): void {
    if (this.openTarget) this.openTarget({ kind: "path", path });
    else openAppPath(path);
  }

  /** The recording page on screen, or null when it closes. */
  setViewing(recordingId: string | null): void {
    if (this.viewing === recordingId) return;
    this.viewing = recordingId;
    this.set({});
  }

  isDictating(): boolean {
    return this.state.kind === "dictation" && this.state.phase !== "idle";
  }

  isActive(): boolean {
    return this.state.phase !== "idle";
  }

  /** What field owners see on `<html data-bb-talk>`. */
  status(): { status: TalkStatus; field: string | null; phase: Phase } {
    const { phase, field } = this.state;
    if (phase === "idle") return { status: "idle", field: null, phase };
    if (this.isDictating() && field) return { status: "dictating", field: field.key, phase };
    return { status: "busy", field: null, phase };
  }

  dictationComposer = (): HTMLElement | null => this.delivery.sourceComposer();
  isAtSource(): boolean { return this.delivery.isAtSource(); }
  goToSource(): void { this.delivery.goToSource(); }
  micState(promptbox: HTMLElement): MicState { return this.delivery.micState(promptbox, this.isActive(), this.isDictating()); }
  threadRowStatuses(): Map<string, PluginComposerThreadRowStatus> { return this.delivery.threadRowStatuses(this.isDictating()); }
  decorateThreadRows(setStatus: SetThreadRowStatus, signal: AbortSignal): void { this.delivery.decorateThreadRows(() => this.isDictating(), setStatus, signal); }

  // ── Public actions ───────────────────────────────────────────────────────
  async startRecording(
    kind: RecordingKind,
    promptbox: HTMLElement | null = null,
    field: FieldRef | null = null,
    options: { projectId?: string | null } = {},
  ): Promise<void> {
    if (!this.rpc) throw new Error("Talk is still loading.");
    if (this.state.phase !== "idle") {
      this.delivery.showBusy();
      return;
    }
    const source = composerSource(promptbox, this.context);
    if (!(await this.lock.acquire())) {
      toast.info("Talk is recording in another window.");
      return;
    }
    this.delivery.target = promptbox ? new WeakRef(promptbox) : null;
    this.delivery.composePath = source.path;
    this.insertOnDone = kind === "dictation";
    // A field dictation belongs to the field, not to the open thread.
    const threadId = field ? null : source.threadId;
    this.set({ ...INITIAL, phase: "starting", kind, threadId, field });
    const epoch = this.startEpoch;
    let stream: MediaStream;
    try {
      stream = await this.captureSession.openMicrophone();
    } catch (error) {
      if (epoch !== this.startEpoch) return;
      this.set(INITIAL);
      this.lock.unlock();
      toast.error(`Talk could not open the microphone: ${message(error)}`);
      return;
    }
    let created: string | null = null;
    try {
      if (epoch !== this.startEpoch) throw new StartCancelled();
      const recording = await this.rpc.call("recordings.recording_create", {
        kind,
        projectId: options.projectId !== undefined ? options.projectId : source.projectId,
        threadId,
      });
      created = recording.id;
      if (epoch !== this.startEpoch) throw new StartCancelled();
      this.set({ recordingId: recording.id, recording });
      this.persistPhase("recording");
      await this.startCapture(epoch, stream);
    } catch (error) {
      stopTracks(stream);
      if (created) void this.rpc.call("recordings.recording_state", { id: created, status: "finishing" }).catch(() => {});
      if (error instanceof StartCancelled) return;
      this.set(INITIAL);
      persistState(null);
      this.lock.unlock();
      toast.error(`Talk could not start: ${message(error)}`);
    }
  }

  /** Captures more audio into an existing recording, as a new paragraph. */
  async continueRecording(recording: Recording): Promise<void> {
    if (!this.rpc) throw new Error("Talk is still loading.");
    if (this.state.phase !== "idle") {
      this.delivery.showBusy();
      return;
    }
    if (!(await this.lock.acquire())) {
      toast.info("Talk is recording in another window.");
      return;
    }
    this.delivery.target = null;
    this.insertOnDone = false;
    this.set({
      ...INITIAL,
      phase: "starting",
      kind: recording.kind,
      recordingId: recording.id,
      recording,
      recordedMs: recording.durationMs,
      threadId: recording.threadId,
    });
    try {
      await this.startCapture(this.startEpoch);
      void this.refresh();
    } catch (error) {
      if (error instanceof StartCancelled) return;
      this.set(INITIAL);
      persistState(null);
      this.lock.unlock();
      toast.error(`Talk could not open the microphone: ${message(error)}`);
    }
  }

  /** Finishes a paused or interrupted recording that no window is capturing. */
  async finishRecording(id: string): Promise<Recording | null> {
    if (!this.rpc) throw new Error("Talk is still loading.");
    if (this.state.recordingId === id && this.state.phase !== "idle") {
      await this.stop(false);
      return null;
    }
    if ((await this.outbox.all()).some((segment) => segment.recordingId === id)) {
      throw new Error("Some of this recording's audio is still on this device. Let it upload, or retry or discard it under Unsent audio, then finish.");
    }
    return this.rpc.call("recordings.recording_state", { id, status: "finishing" });
  }

  async toggleDictation(promptbox: HTMLElement | null): Promise<void> {
    if (this.isActive()) {
      if (this.isDictating() && promptbox && this.delivery.isSourceComposer(promptbox)) await this.stop(true);
      else this.delivery.showBusy();
      return;
    }
    await this.startRecording("dictation", promptbox);
  }

  async toggleFieldDictation(field: FieldRef): Promise<void> {
    if (this.isActive()) {
      if (this.isDictating() && this.state.field?.key === field.key) await this.stop(true);
      else this.delivery.showBusy();
      return;
    }
    await this.startRecording("dictation", null, field);
  }

  async pause(): Promise<void> {
    if (this.state.phase !== "recording") return;
    await this.stopCapture();
    if (this.state.localSaveError) return;
    this.set({ phase: "paused" });
    this.persistPhase("paused");
    void this.rpc?.call("recordings.recording_state", { id: this.state.recordingId!, status: "paused" }).catch(() => {});
  }

  async resume(): Promise<void> {
    if (this.state.phase !== "paused" && this.state.phase !== "needs-resume") return;
    const epoch = this.startEpoch;
    const locked = await this.lock.acquire();
    if (this.cancelled(epoch, locked)) return;
    if (!locked) {
      toast.info("Talk is recording in another window.");
      return;
    }
    this.set({ phase: "starting" });
    const id = this.state.recordingId;
    const gone = id ? await this.finisher.recordingGone(id) : false;
    if (this.cancelled(epoch, locked)) return;
    if (gone) {
      this.lock.unlock();
      this.finishIdle();
      this.finisher.announceDeleted();
      return;
    }
    try {
      await this.startCapture(epoch);
    } catch (error) {
      if (error instanceof StartCancelled) return;
      this.set({ phase: "needs-resume" });
      toast.error(`Talk could not open the microphone: ${message(error)}`);
    }
  }

  /** Ends capture. A dictation with `insert` types its transcript into the composer when done. */
  async stop(insert = this.state.kind === "dictation"): Promise<void> {
    const { phase } = this.state;
    if (phase !== "recording" && phase !== "paused" && phase !== "needs-resume" && phase !== "starting") return;
    this.insertOnDone = insert && this.state.kind === "dictation";
    this.startEpoch++;
    if (phase === "starting" && !this.captureSession.capture) {
      this.lock.unlock();
      if (!this.state.recordingId) {
        this.finishIdle();
        return;
      }
    }
    await this.finalize();
  }

  private cancelled(epoch: number, locked: boolean): boolean {
    if (epoch === this.startEpoch) return false;
    if (locked) this.lock.unlock();
    return true;
  }

  // ── Capture lifecycle ────────────────────────────────────────────────────
  private async startCapture(epoch: number, stream?: MediaStream): Promise<void> {
    await this.captureSession.start(epoch, stream);
    await this.rpc?.call("recordings.recording_state", { id: this.state.recordingId!, status: "recording" }).catch((error) => {
      if (/No recording/.test(message(error))) void this.stop(false);
    });
  }

  private async stopCapture(): Promise<void> {
    if (!(await this.captureSession.stop())) return;
    const started = this.state.captureStartedAt;
    this.set({
      captureStartedAt: null,
      recordedMs: this.state.recordedMs + (started ? Date.now() - started : 0),
    });
    if (!this.captureSession.hasUnsaved()) this.lock.unlock();
  }

  private async onTrackEnded(capture: Capture): Promise<void> {
    if (this.captureSession.capture !== capture) return;
    await this.stopCapture();
    if (this.state.localSaveError) return;
    this.set({ phase: "starting" });
    const epoch = this.startEpoch;
    while (this.restartAttempts < 3) {
      this.restartAttempts++;
      await new Promise((resolve) => setTimeout(resolve, 1000 * this.restartAttempts));
      if (epoch !== this.startEpoch) return;
      if (document.visibilityState !== "visible") break;
      try {
        const locked = await this.lock.acquire();
        if (this.cancelled(epoch, locked)) return;
        if (!locked) break;
        await this.startCapture(epoch);
        return;
      } catch (error) {
        if (error instanceof StartCancelled) return;
      }
    }
    this.set({ phase: "needs-resume" });
  }

  private async onVisible(): Promise<void> {
    if (document.visibilityState !== "visible") return;
    const capture = this.captureSession.capture;
    if (capture) {
      void this.captureSession.holdWakeLock(capture);
      if (capture.stream.getAudioTracks().some((track) => track.readyState === "ended")) {
        await this.onTrackEnded(capture);
      }
    } else if (this.state.phase === "needs-resume") {
      await this.resume();
    }
    void this.kickUpload();
  }

  private async heartbeat(): Promise<void> {
    const id = this.state.recordingId;
    if (!id || !this.rpc) return;
    try {
      const { status } = await this.rpc.call("recordings.recording_heartbeat", { id });
      if (status === null) {
        await this.stopCapture();
        if (this.state.localSaveError) return;
        persistState(null);
        this.set(INITIAL);
        toast.info("The Talk recording was deleted, so recording stopped.");
      }
    } catch {
      // Offline: outbox keeps audio; next heartbeat reclaims recording.
    }
  }

  private async finalize(): Promise<void> {
    await this.stopCapture();
    if (this.state.localSaveError) return;
    this.set({ phase: "finalizing" });
    this.persistPhase("finalizing");
    await this.kickUpload();
  }

  private finishIdle(): void {
    if (this.captureSession.hasUnsaved() || this.state.localAudioLost) return;
    this.finisher.clearTimer();
    this.delivery.resetTarget();
    this.insertOnDone = false;
    persistState(null);
    this.set({ ...INITIAL, pendingUploads: this.state.pendingUploads, setAside: this.state.setAside });
  }

  refresh(changedId?: string): Promise<void> { return this.finisher.refresh(changedId); }
  retryTranscription(): Promise<void> { return this.finisher.retryTranscription(); }
  dismiss(): void { if (this.state.phase === "transcribing") this.finishIdle(); }

  // ── Recovery & outbox actions ────────────────────────────────────────────
  async retryLocalAudio(): Promise<void> {
    const result = await this.captureSession.retryLocalAudio();
    if (result === "noop") return;
    if (result === "ok") {
      this.set({ localSaveError: null, phase: "paused" });
      this.persistPhase("paused");
      this.lock.unlock();
      await this.kickUpload();
    } else {
      this.set({ localSaveError: result.error });
    }
  }

  acknowledgeAudioLoss(): void {
    if (!this.state.localAudioLost || this.captureSession.hasUnsaved()) return;
    this.insertOnDone = false;
    this.set({ localAudioLost: false, localSaveError: null, phase: "paused" });
    this.persistPhase("paused");
  }

  downloadLocalAudio(): Promise<void> { return this.captureSession.downloadLocalAudio(); }
  kickUpload(): Promise<void> { return this.uploads.kick(); }
  retrySetAside(keys: readonly OutboxKey[]): Promise<void> { return this.uploads.retrySetAside(keys); }
  downloadSetAside(key: OutboxKey): Promise<void> { return this.uploads.downloadSetAside(key); }
  discardSetAside(keys: readonly OutboxKey[]): Promise<void> { return this.uploads.discardSetAside(keys); }

  private persistPhase(phase: Persisted["phase"]): boolean {
    const { recordingId, kind, threadId, field } = this.state;
    if (recordingId) {
      return persistState({
        recordingId,
        kind,
        phase,
        threadId,
        field,
        insert: this.insertOnDone,
        composePath: this.delivery.composePath,
        captureInProgress: phase === "recording" || this.captureSession.hasUnsaved() || this.state.localAudioLost,
        localSaveFailed: this.captureSession.hasUnsaved() || this.state.localAudioLost,
      });
    }
    return false;
  }
}

// A reload of Studio's bundle (e.g. a plugin update) loads this module again
// in the same window. The old controller would keep the microphone and the
// capture lock with no pill left to stop it, so finish its capture here. It
// keeps the transcript as a recording rather than typing it in unseen.
const CURRENT = Symbol.for("bb-studio.talk.controller");
const previous = (window as unknown as Record<symbol, TalkController | undefined>)[CURRENT];
export const talk = new TalkController((previous?.dispose?.() ?? previous?.stop(false))?.catch((error) => {
  toast.error(`Talk couldn't finish its previous capture: ${message(error)}`);
}));
(window as unknown as Record<symbol, TalkController>)[CURRENT] = talk;

export function useTalkState(): TalkState {
  return useSyncExternalStore(talk.subscribe, talk.getState);
}
