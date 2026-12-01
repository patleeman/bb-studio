import { toast } from "sonner";
import type { PluginRpcClient } from "@get-bb/plugin-sdk/app";
import { errorMessage as message } from "../../kit/format";
import type { Recording, RecordingKind, TalkRpcContract } from "../shared/contract";
import { RECORDINGS_ROOT, UNSENT_PATH, isEmptyRecording, joinTranscript, transcriptionError } from "../shared/format";
import type { Outbox } from "./outbox";
import type { Persisted, TalkState } from "./controller-state";

export interface FinisherHost {
  isDisposed: () => boolean;
  outbox: Outbox;
  getRpc: () => PluginRpcClient<TalkRpcContract> | null;
  getState: () => TalkState;
  setState: (patch: Partial<TalkState>) => void;
  getInsertOnDone: () => boolean;
  setInsertOnDone: (value: boolean) => void;
  getViewing: () => string | null;
  hasNavigator: () => boolean;
  openPath: (path: string) => void;
  persistPhase: (phase: Persisted["phase"]) => boolean;
  scheduleUpload: () => void;
  stopCapture: () => Promise<void>;
  finishIdle: () => void;
  deliver: () => Promise<void>;
}

/** Handles post-upload finalization, transcription polling, settling notifications, and retry. */
export class RecordingFinisher {
  /** Finished captures still transcribing, to report ones discarded as empty. */
  private readonly settling = new Map<string, RecordingKind>();
  private refreshTimer: number | null = null;

  constructor(private readonly host: FinisherHost) {}

  clearTimer(): void {
    if (this.refreshTimer !== null) clearInterval(this.refreshTimer);
    this.refreshTimer = null;
  }

  announceDeleted(): void {
    toast.info("The recording was deleted, so Talk stopped.");
  }

  announceEmpty(kind: RecordingKind): void {
    toast.info(
      kind === "dictation"
        ? "Talk heard no speech, so it didn't keep the dictation."
        : "Talk heard nothing, so it didn't keep the recording.",
    );
  }

  async recordingGone(id: string): Promise<boolean> {
    try {
      await this.host.getRpc()?.call("recordings.recording_get", { id });
      return false;
    } catch (error) {
      return /No recording/.test(message(error));
    }
  }

  /** After the outbox drains: tell the server capture is over. */
  async maybeFinish(): Promise<void> {
    const state = this.host.getState();
    const id = state.recordingId;
    const rpc = this.host.getRpc();
    if (state.localSaveError || state.phase !== "finalizing" || !id || !rpc) return;
    const local = (await this.host.outbox.all()).filter((segment) => segment.recordingId === id);
    if (local.some((segment) => !segment.rejected)) return;
    const { kind } = state;
    if (local.length) {
      // Set-aside audio is still on this device. Finishing could insert a
      // dictation with a hole in it, or let the server discard the recording
      // as empty, so leave it paused until that audio is resolved.
      void rpc.call("recordings.recording_state", { id, status: "paused" }).catch(() => {});
      toast.error(`Part of this ${kind} couldn't be uploaded and is kept on this device. Retry or discard it, then finish it from its page.`, {
        action: this.host.hasNavigator() ? { label: "Review", onClick: () => this.host.openPath(`${RECORDINGS_ROOT}/${UNSENT_PATH}`) } : undefined,
      });
      this.host.setInsertOnDone(false);
      if (this.host.getState().recordingId === id) this.host.finishIdle();
      return;
    }
    let recording: Recording;
    try {
      recording = await rpc.call("recordings.recording_state", { id, status: "finishing" });
      this.host.setState({ recording });
    } catch (error) {
      if (/No recording/.test(message(error))) {
        // Deleted elsewhere: there is nothing left to finish.
        if (this.host.getState().recordingId === id) this.host.finishIdle();
        this.announceDeleted();
        return;
      }
      this.host.setState({ uploadError: message(error) });
      this.host.scheduleUpload();
      return;
    }
    if (isEmptyRecording(recording)) {
      // The server discards it; an open recording page says so itself.
      if (kind === "dictation" || this.host.getViewing() !== id) this.announceEmpty(kind);
      if (this.host.getState().recordingId === id) this.host.finishIdle();
    } else if (this.host.getInsertOnDone()) {
      this.host.setState({ phase: "transcribing" });
      this.host.persistPhase("transcribing");
      this.pollWhileTranscribing();
    } else {
      if (recording.status === "finishing") this.settling.set(id, kind);
      this.host.finishIdle();
    }
  }

  pollWhileTranscribing(): void {
    if (this.host.isDisposed()) return;
    if (this.refreshTimer !== null) return;
    this.refreshTimer = window.setInterval(() => void this.refresh(), 3000);
    void this.refresh();
  }

  /** Re-reads the active recording; called on realtime signals and polls. */
  async refresh(changedId?: string): Promise<void> {
    if (this.host.isDisposed()) return;
    if (changedId) void this.checkSettling(changedId);
    const id = this.host.getState().recordingId;
    const rpc = this.host.getRpc();
    if (!id || !rpc || (changedId && changedId !== id)) return;
    try {
      const { recording, segments } = await rpc.call("recordings.recording_get", { id });
      if (this.host.isDisposed()) return;
      if (this.host.getState().recordingId !== id) return;
      this.host.setState({ recording, transcript: joinTranscript(segments) });
      if (this.host.getState().phase !== "transcribing") return;
      const error = transcriptionError(segments);
      if (error && !this.host.getState().transcribeError) {
        toast.error(`Talk could not transcribe your dictation: ${error}`, {
          action: { label: "Retry", onClick: () => void this.retryTranscription() },
        });
      }
      this.host.setState({ transcribeError: error });
      // A piece that gave up would leave a hole in the text; the user retries
      // or keeps it in recordings instead.
      if (recording.status === "done" && recording.failedCount === 0) void this.host.deliver();
    } catch (error) {
      if (/No recording/.test(message(error))) {
        // A dictation deleted while transcribing was discarded as empty.
        if (this.host.getState().phase === "transcribing") this.announceEmpty(this.host.getState().kind);
        await this.host.stopCapture();
        this.host.finishIdle();
      }
    }
  }

  /** Retries the pieces the voice service failed on, now. */
  async retryTranscription(): Promise<void> {
    const state = this.host.getState();
    const id = state.recordingId;
    const rpc = this.host.getRpc();
    if (state.phase !== "transcribing" || !id || !rpc) return;
    try {
      const recording = await rpc.call("recordings.recording_retry", { id });
      if (this.host.getState().recordingId === id) this.host.setState({ recording, transcribeError: null });
    } catch (error) {
      toast.error(`Talk could not retry: ${message(error)}`);
    }
    await this.refresh();
  }

  /** Reports a finished capture the server discarded once it was transcribed. */
  private async checkSettling(id: string): Promise<void> {
    const kind = this.settling.get(id);
    const rpc = this.host.getRpc();
    if (!kind || !rpc || id === this.host.getState().recordingId) return;
    try {
      const { recording } = await rpc.call("recordings.recording_get", { id });
      if (recording.status !== "finishing") this.settling.delete(id);
    } catch (error) {
      if (!/No recording/.test(message(error)) || !this.settling.delete(id)) return;
      // An open recording page says so itself.
      if (this.host.getViewing() !== id) this.announceEmpty(kind);
    }
  }
}
