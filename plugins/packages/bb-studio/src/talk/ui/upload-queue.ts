import { toast } from "sonner";
import type { PluginRpcClient } from "@get-bb/plugin-sdk/app";
import { errorMessage as message } from "../../kit/format";
import type { TalkRpcContract } from "../shared/contract";
import {
  audioFileName,
  isPermanentRejection,
  isUploadable,
  setAsideOf,
  toBase64,
  type Outbox,
  type OutboxKey,
  type SetAsideSegment,
} from "./outbox";
import { uploadDuration } from "./segmenter";
import { downloadAudio, keyString, type TalkState } from "./controller-state";

export interface UploadQueueCallbacks {
  isDisposed: () => boolean;
  getRpc: () => PluginRpcClient<TalkRpcContract> | null;
  getState: () => TalkState;
  setState: (patch: Partial<TalkState>) => void;
  hasNavigator: () => boolean;
  showSetAside: () => void;
  sealOrphans: () => Promise<void>;
  hasUnsavedKey: (key: string) => boolean;
  hasLiveKey: (key: string) => boolean;
  onDrained: () => Promise<void>;
}

/** Drains the IndexedDB audio outbox in order with exponential backoff and set-aside recovery. */
export class UploadQueue {
  private uploading = false;
  private uploadAgain = false;
  private uploadBackoffMs = 2000;
  private uploadRetry: number | null = null;
  private uploadFinished: Promise<void> = Promise.resolve();

  constructor(
    private readonly outbox: Outbox,
    private readonly callbacks: UploadQueueCallbacks,
  ) {}

  clearTimer(): void {
    if (this.uploadRetry !== null) clearTimeout(this.uploadRetry);
    this.uploadRetry = null;
  }

  waitFinished(): Promise<void> {
    return this.uploadFinished;
  }

  async kick(): Promise<void> {
    if (this.callbacks.isDisposed()) return;
    if (this.uploading) {
      this.uploadAgain = true;
      return;
    }
    this.uploading = true;
    let finished!: () => void;
    this.uploadFinished = new Promise<void>((resolve) => { finished = resolve; });
    try {
      do {
        this.uploadAgain = false;
        await this.drain();
      } while (this.uploadAgain && !this.callbacks.isDisposed());
    } catch (error) {
      this.callbacks.setState({ uploadError: message(error) });
      this.schedule();
    } finally {
      this.uploading = false;
      try {
        if (!this.callbacks.isDisposed()) await this.refreshSetAside();
      } finally {
        finished();
      }
    }
  }

  schedule(): void {
    if (this.callbacks.isDisposed()) return;
    if (this.uploadRetry !== null) return;
    const delay = this.uploadBackoffMs;
    this.uploadBackoffMs = Math.min(60_000, this.uploadBackoffMs * 2);
    this.uploadRetry = window.setTimeout(() => {
      this.uploadRetry = null;
      void this.kick();
    }, delay);
  }

  async refreshSetAside(): Promise<void> {
    try {
      const setAside = setAsideOf(await this.outbox.all());
      const signature = (list: readonly SetAsideSegment[]) => list.map((s) => `${keyString(s)} ${s.reason}`).join("\n");
      const current = this.callbacks.getState().setAside;
      if (!current || signature(setAside) !== signature(current)) this.callbacks.setState({ setAside });
    } catch (error) {
      this.callbacks.setState({ uploadError: message(error) });
      this.schedule();
    }
  }

  /** Sends set-aside segments again, e.g. after a Talk update. */
  async retrySetAside(keys: readonly OutboxKey[]): Promise<void> {
    for (const key of keys) await this.outbox.retry(key);
    await this.kick();
  }

  /** Saves a set-aside segment's audio as a file. */
  async downloadSetAside(key: OutboxKey): Promise<void> {
    const segment = await this.outbox.get(key);
    if (!segment) return;
    downloadAudio(new Blob(segment.parts, { type: segment.mimeType }), audioFileName(segment));
  }

  /** Deletes a set-aside segment's audio from this device. */
  async discardSetAside(keys: readonly OutboxKey[]): Promise<void> {
    for (const key of keys) await this.outbox.remove(key);
    await this.refreshSetAside();
  }

  private async drain(): Promise<void> {
    const rpc = this.callbacks.getRpc();
    if (!rpc) return;
    // A segment a closed window left open never uploads until it's sealed;
    // seal it here too, not only at startup, so it can't hang the count.
    await this.callbacks.sealOrphans();
    const all = (await this.outbox.all()).filter((s) => !s.rejected && !this.callbacks.hasUnsavedKey(keyString(s)));
    // Open segments still being recorded (here or in another window) aren't
    // waiting to upload yet; check back once they could count as orphans.
    const open = all.filter((s) => !isUploadable(s) && !this.callbacks.hasLiveKey(keyString(s)));
    let segments = all.filter(isUploadable);
    for (const segment of [...segments]) {
      if (this.callbacks.isDisposed()) return;
      this.callbacks.setState({ pendingUploads: segments.length });
      try {
        await rpc.call("recordings.segment_put", {
          recordingId: segment.recordingId,
          sessionId: segment.sessionId,
          index: segment.index,
          startedAt: segment.startedAt,
          durationMs: uploadDuration(segment.durationMs),
          mimeType: segment.mimeType,
          audioBase64: toBase64(segment.parts),
        });
      } catch (error) {
        if (isPermanentRejection(error)) {
          // Retrying can't help, and would hold up every segment behind it.
          // Keep the audio locally, set aside, and move on.
          console.warn(`Talk set aside a segment the server refused: ${message(error)}`, segment);
          toast.error(`Talk couldn't upload part of a recording and kept it on this device: ${message(error)}`, {
            action: this.callbacks.hasNavigator() ? { label: "Review", onClick: () => this.callbacks.showSetAside() } : undefined,
          });
          await this.outbox.reject(segment, message(error));
          segments = segments.filter((s) => s !== segment);
          continue;
        }
        if (!/No recording/.test(message(error))) {
          this.callbacks.setState({ uploadError: message(error) });
          this.schedule();
          return;
        }
        if (segment.retried) {
          // Sent again by hand: keep it, so the audio can still be downloaded.
          await this.outbox.reject(segment, "Its recording was deleted.");
          segments = segments.filter((s) => s !== segment);
          continue;
        }
        // The recording was deleted: its audio has nowhere to go.
      }
      await this.outbox.remove(segment);
      segments = segments.filter((s) => s !== segment);
    }
    this.uploadBackoffMs = 2000;
    this.callbacks.setState({ pendingUploads: segments.length, uploadError: null });
    if (open.length > 0) this.schedule();
    await this.callbacks.onDrained();
  }
}
