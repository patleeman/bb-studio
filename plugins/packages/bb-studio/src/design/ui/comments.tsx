// Comments pinned to spots on a design's screens. Right-click a screen (or
// press C, or choose Comment, then click) and the screen's own script
// (src/design/server/screen-script.ts) reports the point and the element
// under it; a comment bubble opens right there, and Enter saves it, sent to
// the agent when the design has a conversation. Open comments show as
// numbered pins at their points (src/design/pins.ts places them); a pin opens
// its thread in the same bubble, to reply, resolve or delete it there.
// Sketch mode draws marks over a screen (src/design/sketch.ts); Done names
// what's under them and saves them with a note, or alone.
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";
import { toast } from "sonner";
import { Icon, cn } from "../../kit/app/index";
import { errorMessage } from "../../kit/format";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { isTypingTarget, keyInScope } from "../../ui/typing-target";
import type { rpcContract } from "../contract";
import { frameSize, frameKey, type CommentView, type DesignView } from "../shared";
import { describeElement, pinAnchor, pinPosition, type PinAnchor, type Point, type Rect, type Size } from "../pins";
import { MARK_COLOR, describeMark, markShape, markWords, pagePercent, pagePixels, thinStroke, type Mark, type MarkHits, type MarkKind } from "../sketch";
import type { CanvasApi } from "./canvas";
import { CommentAuthor } from "../../ui/comments/CommentAuthor";
import { CommentsPanel, DraftCard, ThreadCard, type CommentThread } from "../../ui/comments/CommentsPanel";
import { createEditGate } from "./edit-gate";

export type { Rect };

/** A spot the user chose on a screen, waiting for its comment. */
export type PickedSpot = {
  /** The frame it was chosen in (see `playKey`). */
  key: string;
  screenId: string;
  step: string;
  selector: string;
  html: string;
  text: string;
  role: string;
  name: string;
  anchor: PinAnchor;
  /** Where it shows in the frame now, as a percent of the frame: where the comment box opens. */
  at: Point;
  /** A sketch's marks, each with its words. */
  marks?: Mark[];
};

/** What the screen found under a sketch's marks (the "describe" request). */
type Described = { id: string; hits: Array<MarkHits | null>; anchor: { selector: string; html: string; text: string; role: string; name: string; rect: Rect } | null; frame?: Size; scroll?: Point };

/** The marks being drawn, on one frame at a time. */
export type SketchDraft = { key: string; marks: Mark[] };

type ScreenMessage =
  | { type: "ready" }
  | { type: "pick"; selector: string; html: string; text: string; role?: string; name?: string; point: Point; rect: Rect; frame: Size; scroll?: Point }
  | { type: "rects"; rects: Record<string, Rect | null>; scroll?: Point }
  | { type: "wheel"; deltaX: number; deltaY: number; zoom: boolean; x: number; y: number }
  | { type: "space"; down: boolean }
  | { type: "comment-key" }
  | { type: "escape" }
  | { type: "edit-start"; before: string }
  | { type: "text"; before: string; text: string }
  | { type: "not-editable" }
  | ({ type: "described" } & Described);

/** The player's frame of a screen, keyed apart from the canvas's frame of the same screen and step. */
export const playKey = (screenId: string, step: string) => `play:${frameKey(screenId, step)}`;

/** The screen and step a frame key names. */
export function parseFrameKey(key: string): { screenId: string; step: string } {
  const [screenId = "", step = ""] = key.replace(/^play:/, "").split("#");
  return { screenId, step };
}

/** What a screen's pick becomes: the spot as anchors, and what's under it. */
export function pickFrom(key: string, message: Extract<ScreenMessage, { type: "pick" }>): PickedSpot {
  return {
    key,
    ...parseFrameKey(key),
    selector: message.selector,
    html: message.html,
    text: message.text,
    role: message.role ?? "",
    name: message.name ?? "",
    anchor: pinAnchor(message.point, message.rect, message.frame, message.scroll),
    at: {
      x: message.frame.width ? (message.point.x / message.frame.width) * 100 : 0,
      y: message.frame.height ? (message.point.y / message.frame.height) * 100 : 0,
    },
  };
}

/** A comment's element as the list and the pins name it. */
export function elementLabel(comment: Pick<CommentView, "elementRole" | "elementName" | "elementText" | "elementTag" | "selector">): string {
  const said = describeElement({ role: comment.elementRole, name: comment.elementName, text: comment.elementText, html: comment.elementTag ? `<${comment.elementTag}>` : "" });
  return said ? said.charAt(0).toUpperCase() + said.slice(1) : comment.selector;
}

/**
 * The comment layer's state for one board: the frames, comment mode, where
 * each comment's element is, the open comment box and the open pin. It also
 * relays the gestures screens hand back to the canvas.
 * Frames are keyed by `frameKey(screenId, step)`: a splayed prototype has one per step.
 */
export function useComments(design: DesignView, board: RefObject<HTMLDivElement | null>, canvas: RefObject<CanvasApi | null>) {
  const frames = useRef(new Map<string, HTMLIFrameElement>());
  const rpc = useRpc<typeof rpcContract>();
  /** Comment mode: the next click on a screen opens a comment box there. Right-click needs no mode. */
  const [commenting, setCommentingState] = useState(false);
  /** Edit mode: click text on a screen to type over it. Comment and edit modes exclude each other. */
  const [editing, setEditingState] = useState(false);
  /** The edit the user started; a screen's script can't post one of its own. */
  const editGate = useRef(createEditGate());
  /** Sketch mode: drag over a screen to draw; the screen itself takes no clicks then. */
  const [sketching, setSketchingState] = useState(false);
  const [tool, setTool] = useState<MarkKind>("pen");
  const [sketch, setSketch] = useState<SketchDraft | null>(null);
  const sketchRef = useRef(sketch);
  sketchRef.current = sketch;
  const setCommenting = useCallback((on: boolean) => { setCommentingState(on); if (on) { setEditingState(false); setSketchingState(false); } }, []);
  const setEditing = useCallback((on: boolean) => { setEditingState(on); if (on) { setCommentingState(false); setSketchingState(false); } }, []);
  const setSketching = useCallback((on: boolean) => { setSketchingState(on); if (on) { setCommentingState(false); setEditingState(false); } }, []);
  /** Per frame: each commented selector's box, in the frame's own pixels. */
  const [rects, setRects] = useState<Record<string, Record<string, Rect | null>>>({});
  /** Per frame: how far its page is scrolled, for pins placed by their point on the page. */
  const [scrolls, setScrolls] = useState<Record<string, Point>>({});
  const [draft, setDraft] = useState<PickedSpot | null>(null);
  /** The comment whose bubble is open. */
  const [open, setOpen] = useState<{ id: string } | null>(null);
  const scrollsRef = useRef(scrolls);
  scrollsRef.current = scrolls;
  /** Answers to "describe" requests, by request id. */
  const described = useRef(new Map<string, (answer: Described) => void>());
  /** The pointer is over the board: C toggles comment mode only then, or with focus inside it. */
  const hovered = useRef(false);

  const send = useCallback((key: string, message: Record<string, unknown>) => {
    frames.current.get(key)?.contentWindow?.postMessage({ bbDesign: true, ...message }, "*");
  }, []);

  /** Asks a frame where its commented elements are now; it answers again as it scrolls. */
  const locate = useCallback((key: string) => {
    const { screenId, step } = parseFrameKey(key);
    const selectors = [...new Set(design.comments.filter((comment) => comment.screenId === screenId && comment.step === step).map((comment) => comment.selector))];
    send(key, { type: "locate", selectors });
  }, [design.comments, send]);

  const locateRef = useRef(locate);
  locateRef.current = locate;
  /** The key each frame was last registered under. */
  const keys = useRef(new WeakMap<HTMLIFrameElement, string>());
  /** Fast O(1) lookup from an iframe's contentWindow to its frame key. */
  const windowKeys = useRef(new WeakMap<Window, string>());
  /** Stable per-key ref callbacks so React doesn't detach/reattach iframe refs on every render. */
  const registerCallbacks = useRef(new Map<string, (frame: HTMLIFrameElement | null) => void>());
  const register = useCallback((key: string) => {
    let cb = registerCallbacks.current.get(key);
    if (!cb) {
      cb = (frame: HTMLIFrameElement | null) => {
        if (!frame) {
          frames.current.delete(key);
          return;
        }
        frames.current.set(key, frame);
        if (frame.contentWindow) windowKeys.current.set(frame.contentWindow, key);
        // The same frame under a new key (the player moved to another slide) won't say "ready" again: ask it now.
        if (keys.current.get(frame) !== key) {
          const known = keys.current.has(frame);
          keys.current.set(frame, key);
          if (known) locateRef.current(key);
        }
      };
      registerCallbacks.current.set(key, cb);
    }
    return cb;
  }, []);

  /** A frame's page box and its scale (frame pixels to page pixels). */
  const frameBox = useCallback((key: string) => {
    const frame = frames.current.get(key);
    const screen = design.rounds.flatMap((round) => round.screens).find((each) => each.id === parseFrameKey(key).screenId);
    if (!frame || !screen) return null;
    const box = frame.getBoundingClientRect();
    return { box, scale: box.width / frameSize(screen.viewport).width };
  }, [design.rounds]);

  const toggleCommenting = useCallback(() => setCommentingState((on) => { if (!on) { setEditingState(false); setSketchingState(false); } return !on; }), []);
  /** Escape closes an open bubble, else leaves comment mode; a comment box handles its own Escape. */
  const openRef = useRef(open);
  openRef.current = open;
  const escape = useCallback(() => {
    if (openRef.current) setOpen(null);
    else setCommentingState(false);
  }, []);

  /** Adds a mark to the sketch. A sketch stays on one frame: finish or clear it before drawing on another. */
  const addMark = useCallback((key: string, mark: Mark) => {
    const current = sketchRef.current;
    if (current?.marks.length && current.key !== key) {
      toast.info("Finish this sketch first: Done, or Clear.");
      return false;
    }
    setSketch({ key, marks: [...(current?.key === key ? current.marks : []), mark] });
    return true;
  }, []);
  const undoMark = useCallback(() => setSketch((current) => (current && current.marks.length ? { ...current, marks: current.marks.slice(0, -1) } : current)), []);
  const clearSketch = useCallback(() => setSketch(null), []);

  /** Asks the frame what's under each mark, words the marks, and opens the bubble to save them. */
  const finishSketch = useCallback(async () => {
    const current = sketchRef.current;
    const first = current?.marks[0]?.points[0];
    if (!current || !first) return;
    const { key } = current;
    const screen = design.rounds.flatMap((round) => round.screens).find((each) => each.id === parseFrameKey(key).screenId);
    if (!screen) return;
    const frame = frameSize(screen.viewport);
    const scroll = scrollsRef.current[key] ?? { x: 0, y: 0 };
    const inFrame = (point: Point) => {
      const pixels = pagePixels(point, frame);
      return { x: pixels.x - scroll.x, y: pixels.y - scroll.y };
    };
    const id = Math.random().toString(36).slice(2);
    const answer = await new Promise<Described | null>((resolve) => {
      described.current.set(id, resolve);
      send(key, { type: "describe", id, marks: current.marks.map((mark) => ({ kind: mark.kind, points: mark.points.map(inFrame) })) });
      // A screen that doesn't answer (an old script, a busy page) still gets plain words.
      setTimeout(() => resolve(null), 1500);
    });
    described.current.delete(id);
    const marks = current.marks.map((mark, index) => {
      const said = describeMark(mark, answer?.hits[index] ?? {}, frame);
      return { ...mark, said: said.charAt(0).toUpperCase() + said.slice(1) };
    });
    const point = inFrame(first);
    const element = answer?.anchor;
    setOpen(null);
    setDraft({
      key,
      ...parseFrameKey(key),
      selector: element?.selector ?? "body",
      html: element?.html ?? "<body>",
      text: element?.text ?? "",
      role: element?.role ?? "",
      name: element?.name ?? "",
      anchor: element ? pinAnchor(point, element.rect, frame, scroll) : { x: Math.min(100, first.x), y: first.y, elementX: 0.5, elementY: 0.5 },
      at: { x: (point.x / frame.width) * 100, y: (point.y / frame.height) * 100 },
      marks,
    });
  }, [design.rounds, send]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data as ({ bbDesign?: boolean } & ScreenMessage) | null;
      if (!data?.bbDesign) return;
      const source = event.source as Window | null;
      let key = source ? windowKeys.current.get(source) : undefined;
      if (!key || frames.current.get(key)?.contentWindow !== source) {
        key = undefined;
        for (const [candidate, frame] of frames.current) {
          if (frame.contentWindow === source) {
            if (source) windowKeys.current.set(source, candidate);
            key = candidate;
            break;
          }
        }
      }
      if (!key) return;
      const { screenId } = parseFrameKey(key);
      if (data.type === "ready") {
        send(key, { type: "mode", on: commenting, edit: editing });
        locate(key);
      } else if (data.type === "rects") {
        if (Object.keys(data.rects ?? {}).length) setRects((current) => ({ ...current, [key]: { ...current[key], ...data.rects } }));
        const scroll = data.scroll;
        if (scroll) setScrolls((current) => (current[key]?.x === scroll.x && current[key]?.y === scroll.y ? current : { ...current, [key]: scroll }));
      } else if (data.type === "described") {
        described.current.get(data.id)?.(data);
      } else if (data.type === "pick") {
        if (!data.point || !data.rect || !data.frame) return;
        setOpen(null);
        setDraft(pickFrom(key, data));
        // Comment mode takes one comment; right-click works in any mode.
        setCommentingState(false);
      } else if (data.type === "comment-key") {
        toggleCommenting();
      } else if (data.type === "escape") {
        escape();
      } else if (key.startsWith("play:") && (data.type === "wheel" || data.type === "space")) {
        // The player covers the canvas; its gestures don't move it.
      } else if (data.type === "wheel") {
        const frame = frameBox(key);
        if (!frame) return;
        // Deltas and the point are in screen pixels; the canvas works in page pixels.
        canvas.current?.wheel({
          deltaX: data.deltaX * (data.zoom ? 1 : frame.scale),
          deltaY: data.deltaY * (data.zoom ? 1 : frame.scale),
          zoom: data.zoom,
          clientX: frame.box.left + data.x * frame.scale,
          clientY: frame.box.top + data.y * frame.scale,
        });
      } else if (data.type === "space") {
        canvas.current?.setSpace(data.down);
      } else if (data.type === "edit-start") {
        // The user's click in the frame activates the canvas too; a script alone can't.
        editGate.current.start(key, data.before, { editing, activated: navigator.userActivation?.isActive ?? false });
      } else if (data.type === "text") {
        if (!editGate.current.take(key, data.before, editing)) return;
        rpc.call("designs.editText", { designId: design.id, screenId, before: data.before, after: data.text })
          .then((result) => {
            if (result.ok) return;
            // The live text no longer matches the source exactly once; reload the frame to undo the typing.
            toast.error({
              ambiguous: "That text appears more than once in the screen. Comment on it instead.",
              missing: "Couldn't find that text in the screen's source. Comment on it instead.",
              markup: "Only text and simple formatting can be edited here. Comment on it instead.",
            }[result.reason ?? "missing"]);
            const frame = frames.current.get(key);
            if (frame) frame.src = frame.src;
          })
          .catch((error) => toast.error(errorMessage(error)));
      } else if (data.type === "not-editable") {
        toast.info("Only text can be edited here. Comment on the element instead.");
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [canvas, commenting, design.id, editing, escape, frameBox, locate, rpc, send, toggleCommenting]);

  // C toggles comment mode and Escape leaves it, from the board (keys typed in a screen come as messages).
  // While sketching, ⌘Z / Ctrl+Z takes back the last mark.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.altKey || isTypingTarget(event)) return;
      const inBoard = Boolean(board.current && event.target instanceof Node && board.current.contains(event.target));
      if (!inBoard && !(hovered.current && keyInScope(event.target, board.current))) return;
      if (sketching && (event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === "z") { event.preventDefault(); undoMark(); return; }
      if (event.metaKey || event.ctrlKey) return;
      if (event.key === "c" || event.key === "C") { event.preventDefault(); toggleCommenting(); }
      else if (event.key === "Escape") escape();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [board, escape, sketching, toggleCommenting, undoMark]);
  useEffect(() => {
    const element = board.current;
    if (!element) return;
    const enter = () => { hovered.current = true; };
    const leave = () => { hovered.current = false; };
    element.addEventListener("pointerenter", enter);
    element.addEventListener("pointerleave", leave);
    return () => { element.removeEventListener("pointerenter", enter); element.removeEventListener("pointerleave", leave); };
  }, [board]);

  // Every screen follows the mode.
  useEffect(() => {
    for (const key of frames.current.keys()) send(key, { type: "mode", on: commenting, edit: editing });
    if (!editing) editGate.current.reset();
  }, [commenting, editing, send]);

  // Re-place pins when comments change.
  useEffect(() => {
    for (const key of frames.current.keys()) locate(key);
  }, [locate]);

  return {
    commenting, setCommenting, editing, setEditing, rects, scrolls, register, draft, setDraft, open, setOpen,
    sketching, setSketching, tool, setTool, sketch, addMark, undoMark, clearSketch, finishSketch,
  };
}

/** A zero-size spot at a percent of its frame that keeps its contents at one size however the canvas zooms. */
function Spot({ at, className, children }: { at: Point; className?: string; children: ReactNode }) {
  return (
    <div
      className={cn("pointer-events-none absolute size-0 origin-top-left", className)}
      style={{ left: `${at.x}%`, top: `${at.y}%`, transform: "scale(var(--pin-scale, 1))" }}
    >
      {children}
    </div>
  );
}

const PIN = "pointer-events-auto absolute bottom-0 left-0 flex size-8 items-center justify-center rounded-full rounded-bl-none text-sm font-semibold shadow-lg ring-2";

/**
 * Numbered pins over one frame, each at its point (the canvas scales the
 * frame; pins keep their size). Hovering one shows its comment; clicking it
 * opens its bubble.
 */
export function Pins({ comments, rects, scroll, frame, activeId, pulse, onOpen }: {
  comments: CommentView[];
  rects: Record<string, Rect | null> | undefined;
  /** How far the frame's page is scrolled. */
  scroll?: Point;
  /** The frame's size in its own pixels. */
  frame: Size;
  activeId?: string | null;
  pulse?: number;
  onOpen(id: string, pin: HTMLElement): void;
}) {
  return (
    <>
      {comments.map((comment) => {
        const at = pinPosition(comment, rects?.[comment.selector], frame, scroll);
        if (!at) return null;
        const active = comment.id === activeId;
        const label = elementLabel(comment);
        const summary = comment.body || sketchSummary(comment.marks);
        return (
          <Spot key={comment.id} at={at} className={cn("group z-10 hover:z-30", active && "z-20")}>
            <button
              type="button"
              data-comment-pin={comment.id}
              data-active={active ? "true" : undefined}
              aria-expanded={active}
              aria-label={`Pin ${comment.pin}${comment.sent ? ", sent to the agent" : ""}: ${summary}`}
              onClick={(event) => onOpen(comment.id, event.currentTarget)}
              className={cn(
                PIN,
                "transition-transform",
                comment.sent ? "bg-white text-[#4f7cff] ring-[#4f7cff]" : "bg-[#4f7cff] text-white ring-white/70",
                active && "scale-125 ring-[#facc15]",
              )}
            >
              {active && pulse ? <span key={pulse} aria-hidden className="absolute inset-0 rounded-full rounded-bl-none bg-[#facc15]/60 motion-safe:animate-ping [animation-iteration-count:2]" /> : null}
              <span className="relative tabular-nums">{comment.pin}</span>
            </button>
            {active ? null : (
              <div
                role="tooltip"
                data-pin-card={comment.id}
                className={cn("pointer-events-none absolute bottom-0 hidden w-64 flex-col gap-1 rounded-lg border border-border bg-card p-2.5 text-sm text-card-foreground shadow-lg group-hover:flex", at.x <= 60 ? "left-10" : "right-2")}
              >
                <span className="truncate text-xs text-muted-foreground">{label}</span>
                <span className="line-clamp-4 whitespace-pre-wrap break-words leading-5">{summary}</span>
                {comment.replies?.length ? <span className="text-xs text-muted-foreground">{comment.replies.length === 1 ? "1 reply" : `${comment.replies.length} replies`}</span> : null}
                {comment.sent ? <span className="text-xs text-muted-foreground">Sent to the agent</span> : null}
              </div>
            )}
          </Spot>
        );
      })}
    </>
  );
}

/** "Sketch, 2 marks" for a comment without a note. */
function sketchSummary(marks: Mark[] | undefined): string {
  const count = marks?.length ?? 0;
  return count ? `Sketch, ${count === 1 ? "1 mark" : `${count} marks`}` : "";
}

/** Opens a bubble to the right of its point and below it, or toward the frame's middle near an edge. */
function Bubble({ at, children, label, onEscape, testId }: { at: Point; children: ReactNode; label: string; onEscape?: () => void; testId?: string }) {
  const left = at.x <= 60;
  const below = at.y <= 60;
  return (
    <div
      role="dialog"
      aria-label={label}
      data-canvas-skip=""
      data-comment-bubble={testId}
      className={cn("pointer-events-auto absolute w-80 rounded-lg shadow-xl", left ? "left-10" : "right-2", below ? "-top-8" : "bottom-10")}
      onPointerDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || !onEscape) return;
        event.preventDefault();
        onEscape();
      }}
    >
      {children}
    </div>
  );
}

/** The comment box at a picked spot (or at a finished sketch): a new pin and a field. Enter saves, Escape cancels. */
export function PinComposer({ draft, number, onSubmit, onCancel }: {
  draft: PickedSpot;
  /** The number the new pin will get. */
  number: number;
  onSubmit(body: string): Promise<void>;
  onCancel(): void;
}) {
  const quote = describeElement({ role: draft.role, name: draft.name, text: draft.text, html: draft.html });
  const sketch = Boolean(draft.marks?.length);
  return (
    <Spot at={draft.at} className="z-40">
      <span aria-hidden className={cn(PIN, "pointer-events-none bg-[#4f7cff] text-white ring-[#facc15]")}>
        <span className="tabular-nums">{number}</span>
      </span>
      <Bubble at={draft.at} label={sketch ? "Save sketch" : "New comment"}>
        <DraftCard
          draft={{
            quote: sketch ? "" : quote ? quote.charAt(0).toUpperCase() + quote.slice(1) : draft.selector,
            details: draft.marks?.map((mark) => mark.said ?? ""),
            allowEmpty: sketch,
            placeholder: sketch ? "Add a note (optional)…" : undefined,
            submitLabel: sketch ? "Save" : undefined,
            onSubmit,
            onCancel,
          }}
        />
      </Bubble>
    </Spot>
  );
}

/** Saves a picked spot's comment (or a sketch), sent to the agent when the design has a conversation. */
export function useSaveComment(design: DesignView, inThread: boolean) {
  const rpc = useRpc<typeof rpcContract>();
  const sent = useSentToast(design.threadId, inThread);
  return async (draft: PickedSpot, body: string) => {
    const send = Boolean(design.threadId);
    const result = await rpc.call("designs.addComment", {
      designId: design.id,
      screenId: draft.screenId,
      step: draft.step,
      selector: draft.selector,
      elementHtml: draft.html,
      elementText: draft.text,
      elementRole: draft.role,
      elementName: draft.name,
      anchor: draft.anchor,
      body,
      send,
      ...(draft.marks?.length ? { marks: draft.marks } : {}),
    });
    if (result.sent) sent();
    else if (send) toast.error("Saved the comment, but couldn't send it to the agent", { description: "Choose Send to agent on it to try again." });
    return result.id;
  };
}

/** The number the next pin gets, as the server keeps it; one past the pins shown for an older server. */
export function nextPin(design: Pick<DesignView, "comments" | "resolvedComments" | "nextPin">): number {
  if (design.nextPin) return design.nextPin;
  return Math.max(0, ...design.comments.map((comment) => comment.pin), ...(design.resolvedComments ?? []).map((comment) => comment.pin)) + 1;
}

/** Confirms a send; off the conversation's own view, offers to open it. */
function useSentToast(threadId: string | null, inThread: boolean) {
  const navigate = useBbNavigate();
  return () => toast.success("Sent to the agent", !inThread && threadId ? { action: { label: "Open chat", onClick: () => navigate.toThread(threadId) } } : undefined);
}

/** Where a comment sits, for its thread's note: "Pin 4 · 1a · step · Sent to the agent". */
const whereOf = (comment: CommentView) => `Pin ${comment.pin} · ${comment.screenId}${comment.step ? ` · ${comment.step}` : ""}${comment.sent ? " · Sent to the agent" : ""}`;

/** A comment as a thread: its note, then the replies, the agent's under the design's conversation. */
export function commentThread(design: Pick<DesignView, "threadId">, comment: CommentView & { resolvedAt?: number }): CommentThread {
  const sketch = comment.marks ?? [];
  return {
    id: comment.id,
    quote: sketch.length && !comment.body ? sketchSummary(sketch) : elementLabel(comment),
    resolved: comment.resolvedAt !== undefined,
    resolvedAt: comment.resolvedAt,
    messages: [
      ...(comment.body ? [{ id: comment.id, authorId: "user", text: comment.body, at: comment.createdAt }] : []),
      ...(comment.replies ?? []).map((reply) => ({ id: reply.id, authorId: reply.author === "agent" ? (design.threadId ? `agent:${design.threadId}` : "agent") : "user", text: reply.body, at: reply.createdAt })),
    ],
    details: sketch.map((mark) => markWords(mark, null)),
    note: whereOf(comment),
  };
}

/** Delete, Send to agent and Open chat, for a comment's thread in the bubble and in the list. */
function useCommentActions(design: DesignView, inThread: boolean) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const sent = useSentToast(design.threadId, inThread);
  const act = async (work: () => Promise<unknown>, done?: () => void) => {
    try { await work(); done?.(); }
    catch (error) { toast.error(errorMessage(error)); }
  };
  const reply = async (id: string, body: string) => {
    const result = await rpc.call("designs.replyComment", { id, body });
    if (result.sent) sent();
  };
  const resolve = async (id: string, resolved: boolean) => { await rpc.call("designs.resolveComment", { id, resolved }); };
  const actions = (comment: CommentView | undefined, id: string, onDeleted?: () => void) => (
    <>
      <button type="button" aria-label="Delete comment" title="Delete" className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground" onClick={() => void act(() => rpc.call("designs.deleteComment", { id }), onDeleted)}>
        <Icon name="Trash2" className="size-3.5" />
      </button>
      {comment && !comment.sent ? (
        <button
          type="button"
          disabled={!design.threadId}
          title={design.threadId ? undefined : "This design has no conversation yet. Start one with Chat first."}
          className="h-7 rounded-md px-2 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:opacity-50"
          onClick={() => void act(() => rpc.call("designs.sendComment", { id }), sent)}
        >
          Send to agent
        </button>
      ) : comment?.sent && !inThread && design.threadId ? (
        <button type="button" className="h-7 rounded-md px-2 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground" onClick={() => navigate.toThread(design.threadId!)}>Open chat</button>
      ) : null}
    </>
  );
  return { reply, resolve, actions };
}

/** The list of every comment: a drawer over the canvas, closed until the toolbar's Comments button opens it. */
export function DesignCommentsPanel({ design, activeId, inThread, onSelect, onClose, className }: {
  design: DesignView;
  activeId: string | null;
  inThread: boolean;
  onSelect(id: string): void;
  onClose(): void;
  className?: string;
}) {
  const { reply, resolve, actions } = useCommentActions(design, inThread);
  const threads: CommentThread[] = [
    ...design.comments.map((comment) => commentThread(design, comment)),
    ...(design.resolvedComments ?? []).map((comment) => commentThread(design, comment)),
  ];
  const open = new Map(design.comments.map((comment) => [comment.id, comment]));
  return (
    <CommentsPanel
      threads={threads}
      activeId={activeId}
      onSelect={onSelect}
      onClose={onClose}
      onResolve={resolve}
      onReply={reply}
      Author={CommentAuthor}
      emptyHint="Right-click a screen to comment."
      className={className}
      actions={(thread) => actions(open.get(thread.id), thread.id)}
    />
  );
}

/** An open comment's thread, in a bubble beside its pin: reply, resolve and delete right there. */
export function CommentBubble({ design, comment, inThread, at, onClose }: { design: DesignView; comment: CommentView; inThread: boolean; at: Point; onClose(): void }) {
  const { reply, resolve, actions } = useCommentActions(design, inThread);
  return (
    <Spot at={at} className="z-40">
      <Bubble at={at} label={`Pin ${comment.pin}`} onEscape={onClose} testId={comment.id}>
        <div className="relative">
          <ThreadCard
            thread={commentThread(design, comment)}
            active
            onSelect={() => undefined}
            onResolve={async (id, resolved) => { await resolve(id, resolved); if (resolved) onClose(); }}
            onReply={reply}
            Author={CommentAuthor}
            className="max-h-[60vh] cursor-default overflow-y-auto pr-9"
            actions={actions(comment, comment.id, onClose)}
          />
          <button type="button" aria-label="Close" title="Close (Esc)" onClick={onClose} className="absolute top-2 right-2 flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground">
            <Icon name="Minus" className="size-3.5" />
          </button>
        </div>
      </Bubble>
    </Spot>
  );
}

/** Marks over a frame, at the frame's scroll. Strokes keep one width however the canvas zooms. */
export function MarksSvg({ marks, frame, scroll, faded = false, label }: { marks: Mark[]; frame: Size; scroll?: Point; faded?: boolean; label?: string }) {
  if (!marks.length) return null;
  return (
    <svg
      aria-hidden={label ? undefined : true}
      aria-label={label}
      role={label ? "img" : undefined}
      data-sketch-marks=""
      className="pointer-events-none absolute inset-0 size-full"
      viewBox={`0 0 ${frame.width} ${frame.height}`}
      preserveAspectRatio="none"
      style={{ opacity: faded ? 0.5 : 1 }}
    >
      {marks.map((mark, index) => {
        const shape = markShape(mark, frame, scroll);
        if (shape.text) {
          return (
            <text key={index} x={shape.text.x} y={shape.text.y} fontSize={shape.text.size} fontWeight={600} fontFamily="system-ui, sans-serif" fill={MARK_COLOR} stroke="#fff" strokeWidth={4} paintOrder="stroke" dominantBaseline="hanging">
              {shape.text.value}
            </text>
          );
        }
        return <path key={index} d={shape.d} fill="none" stroke={MARK_COLOR} strokeWidth={3} vectorEffect="non-scaling-stroke" strokeLinecap="round" strokeLinejoin="round" />;
      })}
    </svg>
  );
}

/** Where a pointer is on a frame's page, from the overlay's box on screen. */
function pointOnPage(event: { clientX: number; clientY: number }, element: HTMLElement, frame: Size, scroll: Point): Point {
  const box = element.getBoundingClientRect();
  const x = box.width ? ((event.clientX - box.left) * frame.width) / box.width : 0;
  const y = box.height ? ((event.clientY - box.top) * frame.height) / box.height : 0;
  return pagePercent({ x, y }, frame, scroll);
}

/** Below this size (frame pixels) an arrow or a box is a stray click. */
const SMALLEST_MARK = 6;

/** Takes the pointer over a frame while sketching: drag to draw with the tool; the text tool asks for words where it's clicked. */
function SketchCapture({ layer, frameKey: key, frame }: { layer: Layer; frameKey: string; frame: Size }) {
  const ref = useRef<HTMLDivElement>(null);
  const [drawing, setDrawing] = useState<Mark | null>(null);
  const [writing, setWriting] = useState<Point | null>(null);
  const [words, setWords] = useState("");
  const scroll = layer.scrolls[key] ?? { x: 0, y: 0 };
  const at = (event: ReactPointerEvent) => pointOnPage(event, ref.current!, frame, scroll);
  const commitText = () => {
    const text = words.trim();
    if (writing && text) layer.addMark(key, { kind: "text", points: [writing], text: text.slice(0, 200) });
    setWriting(null);
    setWords("");
  };
  return (
    <div
      ref={ref}
      data-canvas-skip=""
      data-sketch-layer={key}
      className="pointer-events-auto absolute inset-0 cursor-crosshair touch-none"
      onContextMenu={(event) => event.preventDefault()}
      onPointerDown={(event) => {
        if (event.button !== 0 || !ref.current) return;
        event.stopPropagation();
        event.preventDefault();
        if (writing) { commitText(); return; }
        const point = at(event);
        if (layer.tool === "text") { setWriting(point); return; }
        event.currentTarget.setPointerCapture?.(event.pointerId);
        setDrawing({ kind: layer.tool, points: layer.tool === "pen" ? [point] : [point, point] });
      }}
      onPointerMove={(event) => {
        if (!drawing) return;
        const point = at(event);
        setDrawing((current) => current && (current.kind === "pen" ? { ...current, points: [...current.points, point] } : { ...current, points: [current.points[0]!, point] }));
      }}
      onPointerUp={() => {
        if (!drawing) return;
        setDrawing(null);
        const [a, b] = [pagePixels(drawing.points[0]!, frame), pagePixels(drawing.points.at(-1)!, frame)];
        if (drawing.kind !== "pen" && Math.abs(a.x - b.x) < SMALLEST_MARK && Math.abs(a.y - b.y) < SMALLEST_MARK) return;
        layer.addMark(key, drawing.kind === "pen" ? { ...drawing, points: thinStroke(drawing.points, frame) } : drawing);
      }}
    >
      {drawing ? <MarksSvg marks={[drawing]} frame={frame} scroll={scroll} /> : null}
      {writing ? (
        <Spot at={{ x: writing.x, y: ((writing.y / 100) * frame.height - scroll.y) / frame.height * 100 }} className="z-50">
          <input
            autoFocus
            aria-label="Text to write on the screen"
            placeholder="Type, then Enter"
            value={words}
            maxLength={200}
            onChange={(event) => setWords(event.target.value)}
            onPointerDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key === "Enter") { event.preventDefault(); commitText(); }
              else if (event.key === "Escape") { event.preventDefault(); setWriting(null); setWords(""); }
            }}
            onBlur={commitText}
            className="pointer-events-auto absolute top-0 left-0 w-56 rounded border-2 border-[#ef4444] bg-white px-2 py-1 text-sm text-black shadow-lg outline-none"
          />
        </Spot>
      ) : null}
    </div>
  );
}

/** Comment-layer handles each frame needs. */
export type Layer = {
  design: DesignView;
  inThread: boolean;
  commenting: boolean;
  register(key: string): (frame: HTMLIFrameElement | null) => void;
  comments: CommentView[];
  rects: Record<string, Record<string, Rect | null>>;
  scrolls: Record<string, Point>;
  /** The comment whose bubble is open. */
  activeId: string | null;
  pulse: number;
  openPin(id: string, pin: HTMLElement): void;
  closeBubble(): void;
  draft: PickedSpot | null;
  /** The number the next pin gets. */
  nextPin: number;
  saveDraft(body: string): Promise<void>;
  cancelDraft(): void;
  sketching: boolean;
  tool: MarkKind;
  sketch: SketchDraft | null;
  addMark(key: string, mark: Mark): boolean;
};

/**
 * A frame's pins, marks and bubbles: the open comment's thread beside its
 * pin, the new comment's box where it was opened, and while sketching the
 * layer that takes the pointer. Over the frame, passing other clicks through to it.
 */
export function FramePins({ layer, frameKey: key, screenId, step, frame }: { layer: Layer; frameKey: string; screenId: string; step: string; frame: { width: number; height: number } }) {
  const draft = layer.draft?.key === key ? layer.draft : null;
  const comments = layer.comments.filter((comment) => comment.screenId === screenId && comment.step === step);
  const scroll = layer.scrolls[key];
  const open = comments.find((comment) => comment.id === layer.activeId) ?? null;
  const openAt = open ? pinPosition(open, layer.rects[key]?.[open.selector], frame, scroll) : null;
  const sketch = layer.sketch?.key === key ? layer.sketch.marks : [];
  const saved = comments.flatMap((comment) => (comment.marks ?? []).map((mark) => ({ mark, active: comment.id === layer.activeId })));
  return (
    <div className="pointer-events-none absolute inset-0" data-frame-pins={key}>
      <MarksSvg marks={saved.filter((each) => !each.active).map((each) => each.mark)} frame={frame} scroll={scroll} faded={layer.activeId !== null || layer.sketching} />
      <MarksSvg marks={saved.filter((each) => each.active).map((each) => each.mark)} frame={frame} scroll={scroll} />
      <MarksSvg marks={draft?.marks ?? sketch} frame={frame} scroll={scroll} label={sketch.length ? `Sketch, ${sketch.length === 1 ? "1 mark" : `${sketch.length} marks`}` : undefined} />
      {layer.sketching && !draft ? <SketchCapture layer={layer} frameKey={key} frame={frame} /> : null}
      <Pins comments={comments} rects={layer.rects[key]} scroll={scroll} frame={frame} activeId={layer.activeId} pulse={layer.pulse} onOpen={layer.openPin} />
      {open && openAt && !draft ? <CommentBubble key={open.id} design={layer.design} comment={open} inThread={layer.inThread} at={openAt} onClose={layer.closeBubble} /> : null}
      {draft ? <PinComposer key={`${draft.anchor.x},${draft.anchor.y}`} draft={draft} number={layer.nextPin} onSubmit={layer.saveDraft} onCancel={layer.cancelDraft} /> : null}
    </div>
  );
}
