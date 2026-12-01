import { toast } from "sonner";
import type { PluginRpcClient } from "@get-bb/plugin-sdk/app";
import { errorMessage as message } from "../../kit/format";
import type { Recording, TalkRpcContract } from "../shared/contract";
import { parseField } from "./fields";
import type { Outbox } from "./outbox";
import { readPersisted, type CaptureLock, type TalkState } from "./controller-state";

export interface HydrateHost {
  predecessor: Promise<void>;
  isDisposed: () => boolean;
  outbox: Outbox;
  lock: CaptureLock;
  live: ReadonlySet<string>;
  getRpc: () => PluginRpcClient<TalkRpcContract> | null;
  setState: (patch: Partial<TalkState>) => void;
  setInsertOnDone: (value: boolean) => void;
  setComposePath: (path: string | null) => void;
  refreshSetAside: () => Promise<void>;
  kickUpload: () => Promise<void>;
  refresh: () => Promise<void>;
  finalize: () => Promise<void>;
  pollWhileTranscribing: () => void;
}

/** Restores persisted recording state and seals orphaned outbox segments on startup. */
export async function hydrateController(host: HydrateHost): Promise<void> {
  await host.predecessor;
  if (host.isDisposed()) return;
  try {
    await host.lock.sealOrphans(host.outbox, host.live);
  } catch (error) {
    toast.error(`Talk cannot use local storage: ${message(error)}`);
  }
  if (host.isDisposed()) return;
  await host.refreshSetAside();
  if (host.isDisposed()) return;
  void host.kickUpload();
  const saved = readPersisted();
  if (!saved) return;
  // Every capture writes this marker first; an older record without it
  // that still says "recording" was live too.
  const capturing = saved.captureInProgress === true || saved.phase === "recording";
  if (capturing) {
    // A second tab must not mistake a live recorder for a crashed one.
    if (!(await host.lock.acquire())) return;
    host.lock.unlock();
  }
  const interrupted = saved.localSaveFailed === true || capturing;
  const recoveryMessage = saved.localSaveFailed
    ? "This window closed after local audio saving failed."
    : "Capture was interrupted. The last unsaved audio may be missing.";
  if (interrupted) {
    host.setInsertOnDone(false);
    host.setState({
      recordingId: saved.recordingId,
      kind: saved.kind,
      threadId: saved.threadId,
      field: parseField(saved.field),
      phase: "storage-error",
      localAudioLost: true,
      localSaveError: recoveryMessage,
    });
  }
  let recording: Recording;
  try {
    recording = (await host.getRpc()!.call("recordings.recording_get", { id: saved.recordingId })).recording;
  } catch {
    // navigator.onLine only describes the network, not this server. Retain
    // recovery metadata through transient RPC failures, including while online.
    return;
  }
  if (host.isDisposed()) return;
  host.setInsertOnDone(saved.insert === true && !interrupted);
  host.setComposePath(typeof saved.composePath === "string" ? saved.composePath : null);
  host.setState({
    recordingId: recording.id,
    kind: saved.kind,
    threadId: saved.threadId,
    field: parseField(saved.field),
    recording,
    recordedMs: recording.durationMs,
    phase: interrupted ? "storage-error" : saved.phase,
    localAudioLost: interrupted,
    localSaveError: interrupted ? recoveryMessage : null,
  });
  void host.refresh();
  if (interrupted) return;
  if (saved.phase === "finalizing") {
    void host.finalize();
  } else if (saved.phase === "transcribing") {
    host.pollWhileTranscribing();
  }
}
