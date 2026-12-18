// One design's canvas, shown in two places: full screen in the main area
// (a Studio tab) and in the Studio tab of a
// thread's workbench, beside the conversation. Rounds stack newest first;
// each round's options sit in a row, each a sandboxed frame of its screen at
// the size it was designed for.
import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { BarTitle, ICON_BUTTON, Icon, ItemHeader, cn } from "../../kit/app/index";
import { frameSize, designHref, screenUrl, frameKey, type DesignView, type RoundView, type ScreenStep, type ScreenView, isDeck } from "../shared";
import { useDesign } from "./use-design";
import { Canvas, type CanvasApi } from "./canvas";
import { DesignCommentsPanel, FramePins, nextPin, useComments, useSaveComment, type Layer } from "./comments";
import { PlayView } from "./play-view";
import { VersionsView } from "./versions-view";
import type { MarkKind } from "../sketch";

/** The main-area view: Studio's item header over the full-screen canvas. */
export function DesignPage({ designId, backLabel, onBack }: { designId: string; backLabel: string; onBack(replace?: boolean): void }) {
  const { design, rename } = useDesign(designId);
  useEffect(() => {
    if (design !== null) return;
    toast.info("This design was deleted.");
    onBack(true);
  }, [design, onBack]);
  const name = design?.name.trim() || "Untitled design";
  const item = { title: name, href: designHref(designId) };
  return (
    <div className="studio-root flex h-full min-h-0 flex-col bg-background text-foreground">
      <ItemHeader
        thread={item}
        item={item}
        backLabel={backLabel}
        onBack={() => onBack()}
        leading={<BarTitle key={`${designId}:${name}`} title={design?.name ?? ""} label="Design name" placeholder="Untitled design" disabled={!design} onRename={rename} />}
      />
      <div className="relative min-h-0 flex-1">
        {design ? <DesignBoard design={design} /> : null}
      </div>
    </div>
  );
}

/** The canvas with its floating controls, comments and the player. */
export function DesignBoard({ design, leftTools, inThread = false }: {
  design: DesignView;
  leftTools?: ReactNode;
  /** Shown beside its conversation, so sends need no "Open chat". */
  inThread?: boolean;
}) {
  const board = useRef<HTMLDivElement>(null);
  const canvas = useRef<CanvasApi>(null);
  /** Bumped to reload every frame. */
  const [reloads, setReloads] = useState(0);
  /** The screen (and step) being played over the canvas, by id so it follows edits. */
  const [played, setPlayed] = useState<{ id: string; step: string } | null>(null);
  const playing = design.rounds.flatMap((round) => round.screens).find((screen) => screen.id === played?.id) ?? null;
  const play = (id: string, step = "") => setPlayed({ id, step });
  /** The screen whose versions are open over the canvas. */
  const [historyOf, setHistoryOf] = useState<string | null>(null);
  const history = design.rounds.flatMap((round) => round.screens).find((screen) => screen.id === historyOf) ?? null;
  const newest = design.rounds[0]?.screens[0];
  /** Changes when rounds or options are added, so the canvas places its view again until the user moves it. */
  const fitKey = design.rounds.map((round) => `${round.round}:${round.screens.length}`).join(",");
  const comments = useComments(design, board, canvas);
  const save = useSaveComment(design, inThread);
  /** The list of every comment, a drawer over the canvas; closed until asked for. */
  const [panelOpen, setPanelOpen] = useState(false);
  const [pulse, setPulse] = useState(0);
  const activeId = comments.open?.id ?? null;
  const focusPin = (id: string) => {
    comments.setOpen({ id });
    const pin = board.current?.querySelector<HTMLElement>(`[data-comment-pin="${CSS.escape(id)}"]`);
    const box = board.current?.getBoundingClientRect();
    if (pin && box) {
      const at = pin.getBoundingClientRect();
      const x = at.left + at.width / 2;
      const y = at.top + at.height / 2;
      canvas.current?.wheel({ deltaX: x - (box.left + box.width / 2), deltaY: y - (box.top + box.height / 2), zoom: false, clientX: x, clientY: y });
    }
    setPulse((count) => count + 1);
  };
  const layer: Layer = {
    design,
    inThread,
    commenting: comments.commenting,
    register: comments.register,
    comments: design.comments,
    rects: comments.rects,
    scrolls: comments.scrolls,
    activeId,
    pulse,
    // A pin opens its thread in a bubble beside it; clicking it again closes it.
    openPin: (id) => comments.setOpen(comments.open?.id === id ? null : { id }),
    closeBubble: () => comments.setOpen(null),
    draft: comments.draft,
    nextPin: nextPin(design),
    saveDraft: async (body) => {
      const draft = comments.draft;
      if (!draft) return;
      await save(draft, body);
      comments.setDraft(null);
      if (draft.marks?.length) {
        comments.clearSketch();
        comments.setSketching(false);
      }
    },
    cancelDraft: () => comments.setDraft(null),
    sketching: comments.sketching,
    tool: comments.tool,
    sketch: comments.sketch,
    addMark: comments.addMark,
  };

  return (
    <div ref={board} className="relative h-full min-h-0 min-w-0">
    <Canvas
      api={canvas}
      fitKey={fitKey}
      viewKey={design.id}
      leftTools={
        <>
          {leftTools}
          <button type="button" aria-label="Reload screens" title="Reload screens" className={ICON_BUTTON} onClick={() => setReloads((count) => count + 1)}>
            <Icon name="ArrowReloadHorizontal" className="size-4" />
          </button>
          <span aria-hidden className="mx-0.5 h-4 w-px bg-border" />
          <div role="group" aria-label="Mode" className="flex items-center gap-0.5">
            <button type="button" aria-pressed={!comments.commenting && !comments.editing} className={cn(MODE_BUTTON, !comments.commenting && !comments.editing && MODE_ON)} onClick={() => { comments.setCommenting(false); comments.setEditing(false); }}>
              Select
            </button>
            <button type="button" aria-pressed={comments.editing} className={cn(MODE_BUTTON, comments.editing && MODE_ON)} onClick={() => comments.setEditing(true)}>
              <Icon name="EditFile" className="size-3.5" /> Edit text
            </button>
            <button type="button" aria-pressed={comments.commenting} title="Comment (C)" className={cn(MODE_BUTTON, comments.commenting && MODE_ON)} onClick={() => comments.setCommenting(true)}>
              <Icon name="MessageSquarePlus" className="size-3.5" /> Comment
            </button>
            <button type="button" aria-pressed={comments.sketching} title="Sketch on a screen" className={cn(MODE_BUTTON, comments.sketching && MODE_ON)} onClick={() => comments.setSketching(!comments.sketching)}>
              <Icon name="Edit" className="size-3.5" /> Sketch
            </button>
          </div>
          <span aria-hidden className="mx-0.5 h-4 w-px bg-border" />
          <button type="button" aria-pressed={panelOpen} aria-label="Comments" title="Comments" className={cn(MODE_BUTTON, panelOpen && MODE_ON)} onClick={() => setPanelOpen((shown) => !shown)}>
            <Icon name="MessageSquare" className="size-3.5" />
            <span className="tabular-nums">{design.comments.length}</span>
          </button>
          <ReviewStatus review={design.review} />
        </>
      }
      rightTools={
        <button
          type="button"
          disabled={!newest}
          aria-label="Present"
          title={newest ? `Present ${newest.id}` : "No screens yet"}
          className={ICON_BUTTON}
          onClick={() => newest && play(newest.id)}
        >
          <Icon name="Play" className="size-3.5" />
        </button>
      }
    >
      {!design.rounds.length ? (
        <p className="p-8 text-2xl text-muted-foreground">No screens yet</p>
      ) : (
        <div className="flex flex-col gap-40">
          {design.rounds.map((round) => <Round key={round.round} designId={design.id} round={round} reloads={reloads} onPlay={play} onHistory={setHistoryOf} layer={layer} />)}
        </div>
      )}
    </Canvas>
    {playing && played ? <PlayView key={`${playing.id}:${played.step}:${playing.updatedAt}:${reloads}`} designId={design.id} screen={playing} step={played.step} layer={layer} onSketch={comments.setSketching} onClose={() => setPlayed(null)} /> : null}
    {history ? <VersionsView key={history.id} designId={design.id} screen={history} onClose={() => setHistoryOf(null)} /> : null}
    {comments.sketching ? (
      <SketchBar
        tool={comments.tool}
        marks={comments.sketch?.marks.length ?? 0}
        saving={Boolean(comments.draft?.marks)}
        onTool={comments.setTool}
        onUndo={comments.undoMark}
        onClear={comments.clearSketch}
        onDone={() => void comments.finishSketch()}
        onClose={() => comments.setSketching(false)}
      />
    ) : null}
    {panelOpen ? (
      <div className="absolute top-14 right-3 bottom-3 z-30 flex" data-comments-drawer="">
        <DesignCommentsPanel
          key={design.id}
          design={design}
          activeId={activeId}
          inThread={inThread}
          onSelect={focusPin}
          onClose={() => setPanelOpen(false)}
          className="rounded-lg border border-border shadow-xl"
        />
      </div>
    ) : null}
    </div>
  );
}

const TOOLS: Array<{ kind: MarkKind; label: string; icon: string }> = [
  { kind: "pen", label: "Pen", icon: "Edit" },
  { kind: "arrow", label: "Arrow", icon: "ArrowUpRight" },
  { kind: "rect", label: "Box", icon: "Square" },
  { kind: "text", label: "Text", icon: "FileText" },
];

/** Sketch mode's tools, floating over the canvas: draw on any screen, then Done names the marks and saves them. */
function SketchBar({ tool, marks, saving, onTool, onUndo, onClear, onDone, onClose }: {
  tool: MarkKind;
  marks: number;
  saving: boolean;
  onTool(kind: MarkKind): void;
  onUndo(): void;
  onClear(): void;
  onDone(): void;
  onClose(): void;
}) {
  return (
    <div role="toolbar" aria-label="Sketch" data-sketch-bar="" className="absolute top-14 left-1/2 z-30 flex -translate-x-1/2 items-center gap-0.5 rounded-lg border border-border bg-background p-1 shadow-xl">
      {TOOLS.map((each) => (
        <button key={each.kind} type="button" aria-pressed={tool === each.kind} className={cn(MODE_BUTTON, tool === each.kind && MODE_ON)} onClick={() => onTool(each.kind)}>
          <Icon name={each.icon} className="size-3.5" /> {each.label}
        </button>
      ))}
      <span aria-hidden className="mx-0.5 h-4 w-px bg-border" />
      <button type="button" disabled={!marks} title="Undo (⌘Z)" className={cn(MODE_BUTTON, "disabled:opacity-50")} onClick={onUndo}>
        <Icon name="RotateCcw" className="size-3.5" /> Undo
      </button>
      <button type="button" disabled={!marks} className={cn(MODE_BUTTON, "disabled:opacity-50")} onClick={onClear}>
        <Icon name="Trash2" className="size-3.5" /> Clear
      </button>
      <span aria-hidden className="mx-0.5 h-4 w-px bg-border" />
      <button type="button" disabled={!marks || saving} title="Name the marks and save them, with a note or without" className="flex h-7 items-center gap-1.5 rounded bg-primary px-2.5 text-xs text-primary-foreground disabled:opacity-50" onClick={onDone}>
        <Icon name="Check" className="size-3.5" /> Done
      </button>
      <button type="button" aria-label="Leave sketch mode" title="Leave sketch mode; the marks stay until you clear them" className={MODE_BUTTON} onClick={onClose}>
        <Icon name="Minus" className="size-3.5" />
      </button>
    </div>
  );
}

/** The latest review of the design, from the reviewer agent. */
function ReviewStatus({ review }: { review: DesignView["review"] }) {
  if (!review) return null;
  const round = review.round ? ` round ${review.round}` : "";
  const status = {
    reviewing: { icon: "Loading", text: `Reviewing${round}…`, title: `A reviewer is checking ${review.screens.join(", ")}.`, tone: "text-muted-foreground" },
    done: { icon: "Check", text: "Reviewed", title: `The reviewer found nothing to fix in ${review.screens.join(", ")}.`, tone: "text-muted-foreground" },
    needs_work: { icon: "MessageSquare", text: "Needs work", title: review.summary ?? "The reviewer sent findings to the design's thread.", tone: "text-amber-500" },
    failed: { icon: "X", text: "Review failed", title: review.summary ?? "The review didn't finish.", tone: "text-destructive" },
  }[review.state];
  return (
    <>
      <span aria-hidden className="mx-0.5 h-4 w-px bg-border" />
      <span role="status" title={status.title} className={cn("flex h-7 items-center gap-1.5 px-2 text-xs", status.tone)}>
        <Icon name={status.icon} className={cn("size-3.5", review.state === "reviewing" && "animate-spin motion-reduce:animate-none")} />
        {status.text}
      </span>
    </>
  );
}

const MODE_BUTTON = "flex h-7 items-center gap-1.5 rounded px-2 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground";
const MODE_ON = "bg-state-hover text-foreground";

type Play = (id: string, step?: string) => void;
type History = (id: string) => void;

function Round({ designId, round, reloads, onPlay, onHistory, layer }: { designId: string; round: RoundView; reloads: number; onPlay: Play; onHistory: History; layer: Layer }) {
  return (
    <section aria-labelledby={`round-${round.round}`} className="flex flex-col gap-16">
      <header className="flex max-w-[1600px] flex-col gap-4">
        <h2 id={`round-${round.round}`} className="text-[88px] font-semibold leading-none tracking-tight [text-wrap:balance]">
          {round.title || `Round ${round.round}`}
        </h2>
        {round.intro ? <p className="text-3xl text-muted-foreground [text-wrap:pretty]">{round.intro}</p> : null}
      </header>
      <div className="flex items-start gap-16">
        {round.screens.map((screen) => <Option key={screen.id} designId={designId} screen={screen} reloads={reloads} onPlay={onPlay} onHistory={onHistory} layer={layer} />)}
      </div>
    </section>
  );
}

/** One option: a single frame, or a row of frames when its prototype declares steps. */
function Option({ designId, screen, reloads, onPlay, onHistory, layer }: { designId: string; screen: ScreenView; reloads: number; onPlay: Play; onHistory: History; layer: Layer }) {
  if (!screen.steps.length) return <Frame designId={designId} screen={screen} step={null} reloads={reloads} onPlay={onPlay} onHistory={onHistory} layer={layer} />;
  const deck = isDeck(screen);
  return (
    <div className="flex shrink-0 flex-col gap-4">
      <div className="flex items-center gap-3 text-2xl text-muted-foreground">
        <span className="font-semibold text-foreground">{screen.id}</span>
        <span aria-hidden>·</span>
        <span className="truncate">{screen.caption || screen.title}</span>
        <span className="text-xl opacity-70">{screen.steps.length} {deck ? "slides" : "steps"}</span>
        <VersionButton screen={screen} onHistory={onHistory} />
      </div>
      {/* A deck reads as a grid of slides, up to four to a row; a flow's steps sit in one row. */}
      <div className={deck ? "grid gap-10" : "flex items-start gap-10"} style={deck ? { gridTemplateColumns: `repeat(${Math.min(4, screen.steps.length)}, max-content)` } : undefined}>
        {screen.steps.map((step, index) => <Frame key={step.id} designId={designId} screen={screen} step={step} index={index} reloads={reloads} onPlay={onPlay} onHistory={onHistory} layer={layer} />)}
      </div>
    </div>
  );
}

/** A live frame of a screen, opened at `step` when it has one. */
/** The screen's version, opening its versions to compare and restore. */
function VersionButton({ screen, onHistory }: { screen: ScreenView; onHistory: History }) {
  if (!screen.version) return null;
  return (
    <button type="button" title={`Versions of ${screen.id}: compare and restore`} aria-label={`Versions of ${screen.id}, now version ${screen.version}`} onClick={() => onHistory(screen.id)} className="flex shrink-0 cursor-pointer items-center gap-2 rounded-lg border-2 border-border px-3 py-1 font-mono text-lg tracking-wide hover:bg-state-hover hover:text-foreground">
      <Icon name="Clock" className="size-5" /> v{screen.version}
    </button>
  );
}

const Frame = memo(function Frame({ designId, screen, step, index = 0, reloads, onPlay, onHistory, layer }: {
  designId: string;
  screen: ScreenView;
  step: ScreenStep | null;
  index?: number;
  reloads: number;
  onPlay: Play;
  onHistory: History;
  layer: Layer;
}) {
  const { width, height } = frameSize(screen.viewport);
  const key = frameKey(screen.id, step?.id ?? "");
  const url = screenUrl(designId, screen.id, screen.updatedAt) + (step ? `#${encodeURIComponent(step.id)}` : "");
  const label = step ? `${index + 1} · ${step.label}` : screen.caption || screen.title;
  return (
    <figure id={key} className="flex shrink-0 flex-col gap-4" style={{ width }}>
      <figcaption className="flex items-center gap-3 text-2xl text-muted-foreground">
        {step ? null : <><span className="font-semibold text-foreground">{screen.id}</span><span aria-hidden>·</span></>}
        <span className={cn("min-w-0 flex-1 truncate", step && "text-foreground")} title={label}>{label}</span>
        {step ? null : <VersionButton screen={screen} onHistory={onHistory} />}
        <button type="button" title={`Play ${step ? `${screen.id} from ${step.label}` : screen.id}`} onClick={() => onPlay(screen.id, step?.id)} className="flex shrink-0 cursor-pointer items-center gap-2 rounded-lg border-2 border-border px-3 py-1 font-mono text-lg uppercase tracking-wide hover:bg-state-hover hover:text-foreground">
          <Icon name="Play" className="size-5" /> Play
        </button>
      </figcaption>
      <div className="relative" style={{ width, height }}>
        <div className="h-full overflow-hidden rounded-[28px] bg-white shadow-[0_0_0_2px_oklch(1_0_0/0.06),0_24px_64px_oklch(0_0_0/0.35)]">
          {/* Live: click and type right on the canvas. Gestures it doesn't use pan the canvas (see the screen script). */}
          <iframe
            ref={layer.register(key)}
            key={reloads}
            loading="lazy"
            title={`Screen ${screen.id}${step ? `, ${step.label}` : ""}`}
            src={url}
            sandbox="allow-scripts allow-forms allow-modals allow-popups"
            className={cn("border-0", layer.commenting && "cursor-crosshair")}
            style={{ width, height }}
          />
        </div>
        <FramePins layer={layer} frameKey={key} screenId={screen.id} step={step?.id ?? ""} frame={{ width, height }} />
      </div>
    </figure>
  );
});
