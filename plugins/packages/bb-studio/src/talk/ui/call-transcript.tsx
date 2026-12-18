// A call recorded before Studio dropped call capture: its transcript as
// Me / Them turns. Studio no longer records calls; this only reads the ones
// already saved.
import { useMemo } from "react";
import { cn, Icon } from "../../kit/ui/index";
import type { Segment, Speaker } from "../shared/contract";
import { formatClock, speakerLabel } from "../shared/format";

export interface CallTurn {
  key: string;
  speaker: Speaker;
  /** Where the turn starts in the call, for the play button. */
  offsetMs: number;
  /** The first piece, to play from. */
  segmentId: string;
  text: string;
  /** A piece still waiting for its text. */
  pending: boolean;
  failed: boolean;
}

/**
 * The call as turns: consecutive pieces from one side joined, both sides in
 * time order. Echoes and silent pieces are left out.
 */
export function callTurns(segments: readonly Segment[]): CallTurn[] {
  const pieces = segments
    .filter((segment): segment is Segment & { speaker: Speaker } => Boolean(segment.speaker) && !segment.echo && segment.status !== "empty")
    .sort((a, b) => a.startedAt - b.startedAt);
  const turns: CallTurn[] = [];
  for (const segment of pieces) {
    const text = segment.status === "done" ? (segment.text ?? "").trim() : "";
    const pending = segment.status === "pending";
    const failed = segment.status === "failed";
    const last = turns.at(-1);
    if (last && last.speaker === segment.speaker) {
      if (text) last.text = last.text ? `${last.text} ${text}` : text;
      last.pending ||= pending;
      last.failed ||= failed;
      continue;
    }
    turns.push({ key: `${segment.speaker}:${segment.id}`, speaker: segment.speaker, offsetMs: segment.offsetMs, segmentId: segment.id, text, pending, failed });
  }
  return turns;
}

export function CallTranscript({ segments, onPlay }: { segments: readonly Segment[]; onPlay?: (offsetMs: number) => void }) {
  const turns = useMemo(() => callTurns(segments), [segments]);
  const echoes = useMemo(() => segments.reduce((count, segment) => count + (segment.echo ? 1 : 0), 0), [segments]);
  if (!turns.length) return <p className="mt-4 text-sm text-muted-foreground">No transcript</p>;
  return (
    <div className="mt-4 flex flex-col gap-3" aria-label="Call transcript">
      {turns.map((turn) => (
        <section key={turn.key} className="flex gap-3 rounded px-2 py-1.5">
          <div className="flex w-14 shrink-0 flex-col items-start gap-0.5 pt-0.5">
            <span className={cn("rounded-full px-2 py-0.5 text-xs font-semibold", turn.speaker === "me" ? "bg-sky-500/15 text-sky-700 dark:text-sky-300" : "bg-violet-500/15 text-violet-700 dark:text-violet-300")}>
              {speakerLabel(turn.speaker)}
            </span>
            {onPlay ? (
              <button type="button" onClick={() => onPlay(turn.offsetMs)} className="rounded px-1 font-mono text-xs tabular-nums text-muted-foreground hover:bg-state-hover hover:text-foreground" aria-label={`Play from ${formatClock(turn.offsetMs)}`} title="Play from here">
                {formatClock(turn.offsetMs)}
              </button>
            ) : (
              <span className="px-1 font-mono text-xs tabular-nums text-muted-foreground">{formatClock(turn.offsetMs)}</span>
            )}
          </div>
          <p className={cn("min-w-0 flex-1 whitespace-pre-wrap break-words text-[15px] leading-relaxed", turn.pending && !turn.text && "text-muted-foreground")}>
            {turn.text}
            {turn.pending ? <span className="ml-1 inline-flex translate-y-0.5 items-center text-muted-foreground" title="Transcribing"><Icon name="Loading" className="size-3.5 animate-spin motion-reduce:animate-none" /></span> : null}
            {turn.failed ? <span className="ml-1 text-sm text-destructive">Part of this couldn't be transcribed.</span> : null}
          </p>
        </section>
      ))}
      {echoes ? <p className="text-xs text-muted-foreground">Hid {echoes === 1 ? "1 piece" : `${echoes} pieces`} where your mic picked up the others.</p> : null}
    </div>
  );
}
