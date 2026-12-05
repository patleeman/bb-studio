// A screen's versions, over the canvas: every write keeps the one before
// (src/design/server/store.ts). Pick any two to compare, with a slider over
// one frame or side by side, and restore an older one as the newest version.
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { toast } from "sonner";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { ICON_BUTTON, Icon, cn } from "../../kit/app/index";
import { errorMessage, relativeTime } from "../../kit/format";
import { isTypingTarget } from "../../ui/typing-target";
import type { rpcContract } from "../contract";
import { frameSize, type ScreenView } from "../shared";

const PADDING = 24;

type Version = { version: number; createdAt: number; by: "user" | "agent" | ""; note: string; viewport: string; url: string };

/** "v3 · Agent · 2 min ago · Restored version 1" */
export function versionLabel(version: Version): string {
  return [`v${version.version}`, version.by === "agent" ? "Agent" : version.by === "user" ? "You" : "", relativeTime(version.createdAt), version.note].filter(Boolean).join(" · ");
}

export function VersionsView({ designId, screen, onClose }: { designId: string; screen: ScreenView; onClose(): void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [versions, setVersions] = useState<Version[] | null>(null);
  const [before, setBefore] = useState<number | null>(null);
  const [after, setAfter] = useState<number | null>(null);
  const [mode, setMode] = useState<"slider" | "side">("slider");
  const [restoring, setRestoring] = useState(false);

  // Loaded again when the screen gets a new version (an agent edit, a restore). Picks stay;
  // After follows the newest while it was on the newest.
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const shownNewest = useRef<number | null>(null);
  useEffect(() => {
    let live = true;
    rpcRef.current.call("designs.screenVersions", { designId, screenId: screen.id })
      .then(({ versions: list }) => {
        if (!live) return;
        const newest = list[0]?.version ?? null;
        const known = (version: number | null) => version !== null && list.some((each) => each.version === version);
        setVersions(list);
        setAfter((current) => (known(current) && current !== shownNewest.current ? current : newest));
        setBefore((current) => (known(current) ? current : list[1]?.version ?? newest));
        shownNewest.current = newest;
      })
      .catch((error) => toast.error(errorMessage(error)));
    return () => { live = false; };
  }, [designId, screen.id, screen.version]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !isTypingTarget(event)) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const newest = versions?.[0]?.version ?? null;
  const left = versions?.find((each) => each.version === before) ?? null;
  const right = versions?.find((each) => each.version === after) ?? null;
  const restore = async (version: number) => {
    setRestoring(true);
    try {
      const result = await rpc.call("designs.restoreVersion", { designId, screenId: screen.id, version });
      toast.success(`Restored version ${version} as version ${result.version}`);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setRestoring(false);
    }
  };
  const picker = (label: string, value: number | null, onChange: (version: number) => void) => (
    <label className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      {label}
      <select
        aria-label={`${label} version`}
        value={value ?? ""}
        onChange={(event) => onChange(Number(event.target.value))}
        className="h-7 max-w-56 min-w-0 rounded-md border border-border bg-background px-1.5 text-xs text-foreground"
      >
        {(versions ?? []).map((each) => <option key={each.version} value={each.version}>{versionLabel(each)}</option>)}
      </select>
    </label>
  );

  return (
    <div role="dialog" aria-label={`Versions of ${screen.id}`} className="absolute inset-0 z-20 flex flex-col bg-background">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-2">
        <button type="button" aria-label="Back to the canvas" title="Back to the canvas (Esc)" className={ICON_BUTTON} onClick={onClose}>
          <Icon name="ChevronLeft" className="size-4" />
        </button>
        <span className="shrink-0 text-sm font-medium">{screen.id} versions</span>
        <span className="flex-1" />
        {picker("Before", before, setBefore)}
        {picker("After", after, setAfter)}
        <div role="group" aria-label="Compare" className="flex rounded-md border border-border p-0.5 text-xs">
          {([["slider", "Slider"], ["side", "Side by side"]] as const).map(([each, text]) => (
            <button key={each} type="button" aria-pressed={mode === each} onClick={() => setMode(each)} className={cn("rounded px-2 py-0.5", mode === each ? "bg-state-hover text-foreground" : "text-muted-foreground hover:text-foreground")}>
              {text}
            </button>
          ))}
        </div>
        <button
          type="button"
          disabled={!left || left.version === newest || restoring}
          title={left && left.version !== newest ? `Make version ${left.version} the newest again; the versions after it stay` : "The newest version is already the screen"}
          onClick={() => left && void restore(left.version)}
          className="flex h-7 items-center gap-1.5 rounded-md border border-border px-2 text-xs hover:bg-state-hover disabled:opacity-50"
        >
          <Icon name="RotateCcw" className="size-3.5" />
          {left ? `Restore v${left.version}` : "Restore"}
        </button>
      </div>
      {versions === null ? (
        <p className="p-6 text-sm text-muted-foreground">Loading versions…</p>
      ) : versions.length < 2 ? (
        <p className="p-6 text-sm text-muted-foreground">Only one version so far. Each change to the screen keeps the one before here.</p>
      ) : left && right ? (
        mode === "slider" ? <Slider before={left} after={right} /> : <SideBySide before={left} after={right} />
      ) : null}
    </div>
  );
}

/** The room a stage has, for scaling frames to fit. */
function useRoom() {
  const stage = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setRoom({ width: entry?.contentRect.width ?? 0, height: entry?.contentRect.height ?? 0 }));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { stage, room };
}

function VersionFrame({ version, title, scale, className, style }: { version: Version; title: string; scale: number; className?: string; style?: CSSProperties }) {
  const { width, height } = frameSize(version.viewport);
  return (
    <div className={cn("overflow-hidden bg-white", className)} style={{ width: width * scale, height: height * scale, ...style }}>
      <iframe
        title={title}
        src={version.url}
        sandbox="allow-scripts allow-forms allow-modals allow-popups"
        className="origin-top-left border-0"
        style={{ width, height, transform: `scale(${scale})` }}
      />
    </div>
  );
}

/** One frame, the before version over the after one, cut at the handle; drag it or use the arrow keys. */
function Slider({ before, after }: { before: Version; after: Version }) {
  const { stage, room } = useRoom();
  const [split, setSplit] = useState(50);
  const dragging = useRef(false);
  const box = useRef<HTMLDivElement>(null);
  const frame = frameSize(after.viewport);
  const scale = Math.min(1, Math.max(0, room.width - PADDING * 2) / frame.width, Math.max(0, room.height - PADDING * 2 - 24) / frame.height);
  const move = (event: ReactPointerEvent) => {
    const rect = box.current?.getBoundingClientRect();
    if (!rect?.width) return;
    setSplit(Math.min(100, Math.max(0, ((event.clientX - rect.left) / rect.width) * 100)));
  };
  const onKey = (event: ReactKeyboardEvent) => {
    const by = { ArrowLeft: -5, ArrowRight: 5, Home: -100, End: 100 }[event.key];
    if (by === undefined) return;
    event.preventDefault();
    setSplit((current) => Math.min(100, Math.max(0, current + by)));
  };
  return (
    <div ref={stage} className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2" style={{ padding: PADDING }}>
      {scale > 0 ? (
        <>
          <div className="flex w-full justify-between text-xs text-muted-foreground" style={{ maxWidth: frame.width * scale }}>
            <span>{versionLabel(before)}</span>
            <span>{versionLabel(after)}</span>
          </div>
          <div ref={box} className="relative shrink-0 overflow-hidden rounded-xl shadow-[0_0_0_1px_oklch(1_0_0/0.06),0_16px_48px_oklch(0_0_0/0.35)]" style={{ width: frame.width * scale, height: frame.height * scale }} data-compare="slider">
            <VersionFrame version={after} title={`Version ${after.version}`} scale={scale} className="absolute inset-0" />
            <VersionFrame version={before} title={`Version ${before.version}`} scale={scale} className="absolute inset-0" style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }} />
            {/* Takes the pointer so the frames don't: drag anywhere to move the cut. */}
            <div
              className="absolute inset-0 cursor-ew-resize touch-none"
              onPointerDown={(event) => { dragging.current = true; event.currentTarget.setPointerCapture?.(event.pointerId); move(event); }}
              onPointerMove={(event) => { if (dragging.current) move(event); }}
              onPointerUp={() => { dragging.current = false; }}
            />
            <div
              role="slider"
              tabIndex={0}
              aria-label="Before and after"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(split)}
              aria-valuetext={`${Math.round(split)}% of version ${before.version}`}
              onKeyDown={onKey}
              className="pointer-events-none absolute top-0 bottom-0 w-0.5 -translate-x-1/2 bg-[#facc15] focus-visible:outline-2 focus-visible:outline-[#facc15]"
              style={{ left: `${split}%` }}
            >
              <span aria-hidden className="absolute top-1/2 left-1/2 flex size-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-[#facc15] text-black shadow-lg">
                <Icon name="ArrowUpDown" className="size-3.5 rotate-90" />
              </span>
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}

function SideBySide({ before, after }: { before: Version; after: Version }) {
  const { stage, room } = useRoom();
  const frames = [before, after].map((each) => frameSize(each.viewport));
  const width = frames[0]!.width + frames[1]!.width;
  const height = Math.max(frames[0]!.height, frames[1]!.height);
  const scale = Math.min(1, Math.max(0, room.width - PADDING * 3) / width, Math.max(0, room.height - PADDING * 2 - 24) / height);
  return (
    <div ref={stage} className="flex min-h-0 flex-1 items-center justify-center gap-6" style={{ padding: PADDING }} data-compare="side">
      {scale > 0 ? [before, after].map((each) => (
        <figure key={each.version} className="flex flex-col gap-2">
          <figcaption className="text-xs text-muted-foreground">{versionLabel(each)}</figcaption>
          <VersionFrame version={each} title={`Version ${each.version}`} scale={scale} className="rounded-xl shadow-[0_0_0_1px_oklch(1_0_0/0.06),0_16px_48px_oklch(0_0_0/0.35)]" />
        </figure>
      )) : null}
    </div>
  );
}
