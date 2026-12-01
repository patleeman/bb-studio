import { toast } from "sonner";
import type { BbNavigate, PluginComposerThreadRowStatus, PluginRpcClient } from "@get-bb/plugin-sdk/app";
import type { OpenTarget } from "../../kit/app/index";
import { errorMessage as message } from "../../kit/format";
import type { Recording, RecordingKind, TalkRpcContract } from "../shared/contract";
import { isLongDictation, recordingHref } from "../shared/format";
import { insertDictationIntoComposer, type MicState } from "./composer-dom";
import { COMPOSE_PENDING_PREFIX, composerPendingKey, composerSource, visibleComposers } from "./composer-source";
import { textWithRecordings, type RecordingReference } from "./recording-reference";
import { FIELD_PENDING_PREFIX, findField, insertIntoField, requestOpenField, type FieldRef } from "./fields";
import {
  claimPending,
  holdPending,
  pendingRecordings,
  pendingText,
  readPending,
  readTimes,
  staleFields,
  withPendingLock,
  withoutPending,
  writePending,
  writeTimes,
} from "./pending-inserts";
import { PENDING_POLL_MS, type SetThreadRowStatus, type TalkState } from "./controller-state";

export interface DeliveryHost {
  isDisposed: () => boolean;
  getState: () => TalkState;
  setState: (patch: Partial<TalkState>) => void;
  getContext: () => { projectId: string | null; threadId: string | null };
  getRpc: () => PluginRpcClient<TalkRpcContract> | null;
  getNavigate: () => BbNavigate | null;
  getOpenTarget: () => ((target: OpenTarget) => void) | null;
  getCleanupEnabled: () => boolean;
  getViewing: () => string | null;
  openThread: (threadId: string) => void;
  openPath: (path: string) => void;
  announceEmpty: (kind: RecordingKind) => void;
  finishIdle: () => void;
  subscribe: (listener: () => void) => () => void;
}

/** Composer/field targeting, dictation delivery, pending insertion polling, and sidebar row statuses. */
export class DictationDelivery {
  target: WeakRef<HTMLElement> | null = null;
  /** The new-thread composer's page, for a dictation started there. */
  composePath: string | null = null;
  private pendingTimer: number | null = null;
  private pendingComposers = new Map<HTMLElement, string>();
  private fieldsOnScreen = new Set<string>();
  private delivering = false;

  constructor(private readonly host: DeliveryHost) {}

  clearTimer(): void {
    if (this.pendingTimer !== null) clearInterval(this.pendingTimer);
    this.pendingTimer = null;
  }

  resetTarget(): void {
    this.target = null;
    this.composePath = null;
  }

  /**
   * The composer a dictation types into, when it is on screen. Thread
   * dictations match by thread, since BB can reuse one composer element
   * across threads; new-thread dictations match the composer page.
   */
  sourceComposer(): HTMLElement | null {
    const { kind, phase, threadId, field } = this.host.getState();
    if (field || kind !== "dictation" || phase === "idle") return null;
    const context = this.host.getContext();
    const matches = (element: HTMLElement) => {
      const source = composerSource(element, context);
      return source.threadId === threadId && (threadId !== null || source.path === this.composePath);
    };
    const visible = visibleComposers();
    const target = this.target?.deref();
    if (target && visible.includes(target) && matches(target)) return target;
    const found = visible.find(matches) ?? null;
    if (found) this.target = new WeakRef(found);
    return found;
  }

  isSourceComposer(promptbox: HTMLElement): boolean {
    const source = this.sourceComposer();
    if (source === promptbox) return true;
    // Another composer in the same thread (BB may remount it) also counts,
    // unless the one the dictation started in is still on screen.
    return source !== null && this.host.getState().threadId !== null && !this.target?.deref()?.isConnected;
  }

  isAtSource(): boolean {
    const { kind, phase, recordingId, field } = this.host.getState();
    if (phase === "idle") return true;
    if (kind === "recording") return this.host.getViewing() === recordingId;
    if (field) return findField(field.key) !== null;
    return this.sourceComposer() !== null;
  }

  goToSource(): void {
    const { kind, threadId, recordingId, field } = this.host.getState();
    if (kind === "dictation" && field) {
      requestOpenField(field.key);
      return;
    }
    const navigate = this.host.getNavigate();
    if (!navigate) return;
    const openTarget = this.host.getOpenTarget();
    if (kind === "recording") {
      if (recordingId) this.host.openPath(recordingHref(recordingId));
    } else if (threadId !== null) {
      this.host.openThread(threadId);
    } else if (this.composePath?.startsWith("/plugins/") && openTarget) {
      openTarget({ kind: "path", path: this.composePath });
    } else {
      navigate.toCompose({ focusPrompt: true });
    }
  }

  busyMessage(): string {
    const { localSaveError, kind, threadId, field } = this.host.getState();
    if (localSaveError) return "Talk has unsaved audio. Retry saving it before starting another recording.";
    if (kind === "recording") return "Talk is recording. Stop it first.";
    if (field) return `Talk is already dictating into ${field.label}.`;
    return threadId !== null
      ? "Talk is already dictating in another thread."
      : "Talk is already dictating in the new-thread composer.";
  }

  micState(promptbox: HTMLElement, isActive: boolean, isDictating: boolean): MicState {
    if (!isActive) return { mode: "idle", title: "Dictate with Talk" };
    if (this.host.getState().localSaveError) return { mode: "busy", title: this.busyMessage() };
    if (isDictating && this.isSourceComposer(promptbox)) {
      return { mode: "active", title: "Stop Talk dictation and insert" };
    }
    return { mode: "busy", title: this.busyMessage() };
  }

  showBusy(): void {
    toast.error(this.busyMessage(), {
      action: this.host.getNavigate() ? { label: "Go back", onClick: () => this.goToSource() } : undefined,
    });
  }

  /**
   * Types a finished dictation into the composer it started in. Away from
   * that thread, the text waits and goes in when the thread is next open.
   */
  async deliver(): Promise<void> {
    // Polls and realtime signals keep arriving while the cleanup runs.
    if (this.delivering) return;
    this.delivering = true;
    try {
      await this.deliverText();
    } finally {
      this.delivering = false;
    }
  }

  private async deliverText(): Promise<void> {
    const state = this.host.getState();
    const id = state.recordingId;
    const raw = state.transcript.trim();
    const rpc = this.host.getRpc();
    let text = raw;
    if (raw !== "" && id && rpc && this.host.getCleanupEnabled()) {
      this.host.setState({ cleaning: true });
      const cleaned = await rpc.call("recordings.dictation_cleanup", { id }).then((result) => result.text, () => null);
      // Dismissed while it ran; the dictation is in recordings.
      const current = this.host.getState();
      if (current.recordingId !== id || current.phase !== "transcribing") return;
      this.host.setState({ cleaning: false });
      if (cleaned) text = cleaned;
    }
    const { threadId, field, recording, kind } = this.host.getState();
    const references: RecordingReference[] = recording ? [{ id: recording.id, title: recording.title, kind: recording.kind }] : [];
    const openTarget = this.host.getOpenTarget();
    if (text === "") {
      this.host.announceEmpty(kind);
    } else if (field) {
      if (!insertIntoField(field.key, text)) {
        await holdPending(`${FIELD_PENDING_PREFIX}${field.key}`, text);
        toast.success(`Dictation ready. It goes into ${field.label} when you go back.`, {
          action: { label: "Go back", onClick: () => void this.openField(field) },
        });
        this.onPendingChanged();
      }
    } else if (await insertDictationIntoComposer(this.sourceComposer(), text, references)) {
      // Typed where it started.
    } else if (threadId !== null) {
      await holdPending(threadId, text, references);
      toast.success("Dictation ready. It goes into the thread's composer when you go back.", {
        action: this.host.getNavigate() ? { label: "Go back", onClick: () => this.host.openThread(threadId) } : undefined,
      });
      this.onPendingChanged();
    } else if (this.composePath?.startsWith("/plugins/") && openTarget) {
      const path = this.composePath;
      await holdPending(`${COMPOSE_PENDING_PREFIX}${path}`, text, references);
      toast.success("Dictation ready. It goes into its conversation draft when you go back.", {
        action: { label: "Go back", onClick: () => openTarget({ kind: "path", path }) },
      });
      this.onPendingChanged();
    } else {
      void navigator.clipboard?.writeText(textWithRecordings(text, references)).then(
        () => toast.success("Dictation copied. Paste it into the composer."),
        () => toast.info("Dictation saved in Talk recordings."),
      );
    }
    if (text !== "" && recording && isLongDictation(recording)) this.offerToKeep(recording);
    this.host.finishIdle();
  }

  /** A long dictation is probably a session: offer to keep it with the recordings. */
  private offerToKeep(recording: Recording): void {
    toast("That was a long dictation. Keep it as a recording?", {
      duration: 15_000,
      action: { label: "Keep", onClick: () => void this.keepAsRecording(recording.id) },
    });
  }

  private async keepAsRecording(id: string): Promise<void> {
    const rpc = this.host.getRpc();
    if (!rpc) return;
    try {
      await rpc.call("recordings.recording_keep", { id });
      toast.success("Kept as a recording.", {
        action: this.host.getNavigate() ? { label: "Open", onClick: () => this.host.openPath(recordingHref(id)) } : undefined,
      });
    } catch (error) {
      toast.error(`Talk could not keep it: ${message(error)}`);
    }
  }

  /**
   * "Go back" to a field. If its owner is gone, say because the plugin was
   * disabled, the waiting text is copied instead of stranded.
   */
  private async openField(field: FieldRef): Promise<void> {
    if (requestOpenField(field.key)) return;
    const pending = await claimPending(`${FIELD_PENDING_PREFIX}${field.key}`);
    if (!pending) return;
    const text = pendingText(pending);
    this.onPendingChanged();
    void navigator.clipboard?.writeText(text).then(
      () => toast.info(`Talk couldn't open ${field.label}. Dictation copied.`),
      () => toast.info(`Talk couldn't open ${field.label}. Your dictation is in Talk recordings.`),
    );
  }

  onPendingChanged(): void {
    if (this.host.isDisposed()) return;
    const waiting = Object.keys(readPending()).length > 0;
    if (waiting && this.pendingTimer === null) {
      this.pendingTimer = window.setInterval(() => void this.flushPending(), PENDING_POLL_MS);
    } else if (!waiting && this.pendingTimer !== null) {
      clearInterval(this.pendingTimer);
      this.pendingTimer = null;
    }
    this.host.setState({});
  }

  /**
   * Types a waiting dictation into the open thread's composer. The composer
   * must be on screen for a full poll first, so BB has restored the thread's
   * own unsent text before Talk adds to it.
   */
  private async flushPending(): Promise<void> {
    await this.flushPendingFields();
    const candidates = new Map<HTMLElement, string>();
    const context = this.host.getContext();
    if (document.visibilityState === "visible") {
      for (const composer of visibleComposers()) {
        const key = composerPendingKey(composerSource(composer, context));
        if (key) candidates.set(composer, key);
      }
    }
    const previous = this.pendingComposers;
    this.pendingComposers = candidates;
    for (const [composer, key] of candidates) {
      if (previous.get(composer) !== key) continue;
      const insertion = await claimPending(key);
      if (!insertion) continue;
      const text = pendingText(insertion);
      const references = pendingRecordings(insertion);
      if (await insertDictationIntoComposer(composer, text, references)) {
        toast.success("Added your dictation to the composer.");
      } else {
        await holdPending(key, text, references);
      }
    }
    this.onPendingChanged();
  }

  /**
   * Hands waiting dictations to their fields. Like composers, a field must be
   * on screen for a full poll first, so its owner has loaded its content.
   */
  private async flushPendingFields(): Promise<void> {
    await this.expirePendingFields();
    const visible = document.visibilityState === "visible";
    const seen = new Set<string>();
    for (const pendingKey of Object.keys(readPending())) {
      if (!pendingKey.startsWith(FIELD_PENDING_PREFIX)) continue;
      const key = pendingKey.slice(FIELD_PENDING_PREFIX.length);
      if (!visible || !findField(key)) continue;
      seen.add(key);
      if (!this.fieldsOnScreen.has(key)) continue;
      // Claim it before inserting, so a second window skips it.
      const claimed = await claimPending(pendingKey);
      if (!claimed) continue;
      const text = pendingText(claimed);
      if (insertIntoField(key, text)) toast.success("Added your dictation.");
      else await holdPending(pendingKey, text);
      this.onPendingChanged();
    }
    this.fieldsOnScreen = seen;
  }

  /** Drops field dictations whose owner hasn't shown the field for days. */
  private async expirePendingFields(): Promise<void> {
    const stale = await withPendingLock(() => {
      const pending = readPending();
      const keys = Object.keys(pending).filter((key) => key.startsWith(FIELD_PENDING_PREFIX));
      const before = readTimes();
      const result = staleFields(keys, before, Date.now());
      if (JSON.stringify(result.times) !== JSON.stringify(before)) writeTimes(result.times);
      if (result.stale.length) writePending(result.stale.reduce(withoutPending, pending));
      return result.stale;
    });
    if (stale.length === 0) return;
    toast.info(
      stale.length === 1
        ? "A dictation's field is gone. It's in Talk recordings."
        : `${stale.length} dictations' fields are gone. They're in Talk recordings.`,
    );
    this.onPendingChanged();
  }

  /** Sidebar decorations: where Talk is dictating, and waiting dictations. */
  threadRowStatuses(isDictating: boolean): Map<string, PluginComposerThreadRowStatus> {
    const statuses = new Map<string, PluginComposerThreadRowStatus>();
    for (const threadId of Object.keys(readPending())) {
      if (threadId.startsWith(FIELD_PENDING_PREFIX) || threadId.startsWith(COMPOSE_PENDING_PREFIX)) continue;
      statuses.set(threadId, { icon: "Mic", label: "Talk dictation ready to insert", tone: "success" });
    }
    const { phase, threadId } = this.host.getState();
    if (isDictating && threadId !== null) {
      statuses.set(threadId, {
        icon: "Mic",
        label:
          phase === "storage-error"
            ? "Talk audio needs saving"
            : phase === "transcribing"
              ? "Talk is transcribing a dictation"
              : "Talk is dictating here",
        tone: phase === "paused" || phase === "needs-resume" || phase === "storage-error" ? "default" : "running",
      });
    }
    return statuses;
  }

  /** Keeps thread rows decorated until `signal` aborts. */
  decorateThreadRows(getIsDictating: () => boolean, setStatus: SetThreadRowStatus, signal: AbortSignal): void {
    let applied = new Map<string, string>();
    const sync = () => {
      const next = new Map<string, string>();
      for (const [threadId, status] of this.threadRowStatuses(getIsDictating())) {
        const key = JSON.stringify(status);
        next.set(threadId, key);
        if (applied.get(threadId) !== key) setStatus(threadId, status);
      }
      for (const threadId of applied.keys()) if (!next.has(threadId)) setStatus(threadId, null);
      applied = next;
    };
    const unsubscribe = this.host.subscribe(sync);
    sync();
    signal.addEventListener("abort", unsubscribe, { once: true });
  }
}
