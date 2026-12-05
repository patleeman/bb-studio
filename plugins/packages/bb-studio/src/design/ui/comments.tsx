// Comments pinned to spots on a design's screens. Right-click a screen (or
// press C, or choose Comment, then click) and the screen's own script
// (src/design/server/screen-script.ts) reports the point and the element
// under it; a comment box opens right there, and Enter saves it, sent to the
// agent when the design has a conversation. Open comments show as numbered
// pins at their points (src/design/pins.ts places them).
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { toast } from "sonner";
import { Icon, cn } from "../../kit/app/index";
import { errorMessage } from "../../kit/format";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { isTypingTarget, keyInScope } from "../../ui/typing-target";
import type { rpcContract } from "../contract";
import { frameSize, frameKey, type CommentView, type DesignView } from "../shared";
import { describeElement, pinAnchor, pinPosition, type PinAnchor, type Point, type Rect, type Size } from "../pins";
import type { CanvasApi } from "./canvas";
import { CommentAuthor } from "../../ui/comments/CommentAuthor";
import { CommentsPanel, DraftCard, type CommentThread } from "../../ui/comments/CommentsPanel";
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
};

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
  | { type: "not-editable" };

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
  const setCommenting = useCallback((on: boolean) => { setCommentingState(on); if (on) setEditingState(false); }, []);
  const setEditing = useCallback((on: boolean) => { setEditingState(on); if (on) setCommentingState(false); }, []);
  /** Per frame: each commented selector's box, in the frame's own pixels. */
  const [rects, setRects] = useState<Record<string, Record<string, Rect | null>>>({});
  /** Per frame: how far its page is scrolled, for pins placed by their point on the page. */
  const [scrolls, setScrolls] = useState<Record<string, Point>>({});
  const [draft, setDraft] = useState<PickedSpot | null>(null);
  const [open, setOpen] = useState<{ id: string } | null>(null);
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
  const register = useCallback((key: string) => (frame: HTMLIFrameElement | null) => {
    if (!frame) {
      frames.current.delete(key);
      return;
    }
    frames.current.set(key, frame);
    // The same frame under a new key (the player moved to another slide) won't say "ready" again: ask it now.
    if (keys.current.get(frame) !== key) {
      const known = keys.current.has(frame);
      keys.current.set(frame, key);
      if (known) locateRef.current(key);
    }
  }, []);

  /** A frame's page box and its scale (frame pixels to page pixels). */
  const frameBox = useCallback((key: string) => {
    const frame = frames.current.get(key);
    const screen = design.rounds.flatMap((round) => round.screens).find((each) => each.id === parseFrameKey(key).screenId);
    if (!frame || !screen) return null;
    const box = frame.getBoundingClientRect();
    return { box, scale: box.width / frameSize(screen.viewport).width };
  }, [design.rounds]);

  const toggleCommenting = useCallback(() => setCommentingState((on) => { if (!on) setEditingState(false); return !on; }), []);
  /** Escape leaves comment mode; an open comment box handles its own Escape. */
  const escape = useCallback(() => setCommentingState(false), []);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data as ({ bbDesign?: boolean } & ScreenMessage) | null;
      if (!data?.bbDesign) return;
      const key = [...frames.current].find(([, frame]) => frame.contentWindow === event.source)?.[0];
      if (!key) return;
      const { screenId } = parseFrameKey(key);
      if (data.type === "ready") {
        send(key, { type: "mode", on: commenting, edit: editing });
        locate(key);
      } else if (data.type === "rects") {
        setRects((current) => ({ ...current, [key]: { ...current[key], ...data.rects } }));
        const scroll = data.scroll;
        if (scroll) setScrolls((current) => (current[key]?.x === scroll.x && current[key]?.y === scroll.y ? current : { ...current, [key]: scroll }));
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
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event)) return;
      const inBoard = Boolean(board.current && event.target instanceof Node && board.current.contains(event.target));
      if (!inBoard && !(hovered.current && keyInScope(event.target, board.current))) return;
      if (event.key === "c" || event.key === "C") { event.preventDefault(); toggleCommenting(); }
      else if (event.key === "Escape") escape();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [board, escape, toggleCommenting]);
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

  return { commenting, setCommenting, editing, setEditing, rects, scrolls, register, draft, setDraft, open, setOpen };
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
 * opens it in the comments list.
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
        return (
          <Spot key={comment.id} at={at} className={cn("group z-10 hover:z-30", active && "z-20")}>
            <button
              type="button"
              data-comment-pin={comment.id}
              data-active={active ? "true" : undefined}
              aria-label={`Pin ${comment.pin}${comment.sent ? ", sent to the agent" : ""}: ${comment.body}`}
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
            <div
              role="tooltip"
              data-pin-card={comment.id}
              className={cn("pointer-events-none absolute bottom-0 hidden w-64 flex-col gap-1 rounded-lg border border-border bg-card p-2.5 text-sm text-card-foreground shadow-lg group-hover:flex", at.x <= 60 ? "left-10" : "right-2")}
            >
              <span className="truncate text-xs text-muted-foreground">{label}</span>
              <span className="line-clamp-4 whitespace-pre-wrap break-words leading-5">{comment.body}</span>
              {comment.sent ? <span className="text-xs text-muted-foreground">Sent to the agent</span> : null}
            </div>
          </Spot>
        );
      })}
    </>
  );
}

/** The comment box at a picked spot: a new pin and a field. Enter saves, Escape cancels. */
export function PinComposer({ draft, number, onSubmit, onCancel }: {
  draft: PickedSpot;
  /** The number the new pin will get. */
  number: number;
  onSubmit(body: string): Promise<void>;
  onCancel(): void;
}) {
  const at = draft.at;
  const quote = describeElement({ role: draft.role, name: draft.name, text: draft.text, html: draft.html });
  // Opens to the right of the pin and below its point, or toward the frame's middle near an edge.
  const left = at.x <= 60;
  const below = at.y <= 60;
  return (
    <Spot at={at} className="z-40">
      <span aria-hidden className={cn(PIN, "pointer-events-none bg-[#4f7cff] text-white ring-[#facc15]")}>
        <span className="tabular-nums">{number}</span>
      </span>
      <div
        data-canvas-skip=""
        className={cn("pointer-events-auto absolute w-72 rounded-lg shadow-lg", left ? "left-10" : "right-2", below ? "-top-8" : "bottom-10")}
        onPointerDown={(event) => event.stopPropagation()}
        onContextMenu={(event) => event.stopPropagation()}
      >
        <DraftCard draft={{ quote: quote ? quote.charAt(0).toUpperCase() + quote.slice(1) : draft.selector, onSubmit, onCancel }} />
      </div>
    </Spot>
  );
}

/** Saves a picked spot's comment, sent to the agent when the design has a conversation. */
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

export function DesignCommentsPanel({ design, activeId, inThread, onSelect, onClose }: {
  design: DesignView;
  activeId: string | null;
  inThread: boolean;
  onSelect(id: string): void;
  onClose(): void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const sent = useSentToast(design.threadId, inThread);
  const where = (comment: CommentView) => `Pin ${comment.pin} · ${comment.screenId}${comment.step ? ` · ${comment.step}` : ""}${comment.sent ? " · Sent to the agent" : ""}`;
  const threads: CommentThread[] = [
    ...design.comments.map((comment) => ({
      id: comment.id,
      quote: elementLabel(comment),
      resolved: false,
      messages: [{ id: comment.id, authorId: "user", text: comment.body, at: comment.createdAt }],
      note: where(comment),
    })),
    ...(design.resolvedComments ?? []).map((comment) => ({
      id: comment.id,
      quote: elementLabel(comment),
      resolved: true,
      resolvedAt: comment.resolvedAt,
      messages: [{ id: comment.id, authorId: "user", text: comment.body, at: comment.createdAt }],
      note: where(comment),
    })),
  ];
  const open = new Map(design.comments.map((comment) => [comment.id, comment]));
  const act = async (work: () => Promise<unknown>, done?: () => void) => {
    try { await work(); done?.(); }
    catch (error) { toast.error(errorMessage(error)); }
  };
  return (
    <CommentsPanel
      threads={threads}
      activeId={activeId}
      onSelect={onSelect}
      onClose={onClose}
      onResolve={async (id, resolved) => { await rpc.call("designs.resolveComment", { id, resolved }); }}
      Author={CommentAuthor}
      emptyHint="Right-click a screen to comment."
      actions={(thread) => {
        const comment = open.get(thread.id);
        return (
          <>
            <button type="button" aria-label="Delete comment" title="Delete" className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground" onClick={() => void act(() => rpc.call("designs.deleteComment", { id: thread.id }))}>
              <Icon name="Trash2" className="size-3.5" />
            </button>
            {comment && !comment.sent ? (
              <button
                type="button"
                disabled={!design.threadId}
                title={design.threadId ? undefined : "This design has no conversation yet. Start one with Chat first."}
                className="h-7 rounded-md px-2 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:opacity-50"
                onClick={() => void act(() => rpc.call("designs.sendComment", { id: thread.id }), sent)}
              >
                Send to agent
              </button>
            ) : comment?.sent && !inThread && design.threadId ? (
              <button type="button" className="h-7 rounded-md px-2 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground" onClick={() => navigate.toThread(design.threadId!)}>Open chat</button>
            ) : null}
          </>
        );
      }}
    />
  );
}

/** Comment-layer handles each frame needs. */
export type Layer = {
  commenting: boolean;
  register(key: string): (frame: HTMLIFrameElement | null) => void;
  comments: CommentView[];
  rects: Record<string, Record<string, Rect | null>>;
  scrolls: Record<string, Point>;
  activeId: string | null;
  pulse: number;
  openPin(id: string, pin: HTMLElement): void;
  draft: PickedSpot | null;
  /** The number the next pin gets. */
  nextPin: number;
  saveDraft(body: string): Promise<void>;
  cancelDraft(): void;
};

/** A frame's pins and, when the comment box was opened on it, the box. Over the frame, passing clicks through to it. */
export function FramePins({ layer, frameKey: key, screenId, step, frame }: { layer: Layer; frameKey: string; screenId: string; step: string; frame: { width: number; height: number } }) {
  const draft = layer.draft?.key === key ? layer.draft : null;
  return (
    <div className="pointer-events-none absolute inset-0" data-frame-pins={key}>
      <Pins
        comments={layer.comments.filter((comment) => comment.screenId === screenId && comment.step === step)}
        rects={layer.rects[key]}
        scroll={layer.scrolls[key]}
        frame={frame}
        activeId={layer.activeId}
        pulse={layer.pulse}
        onOpen={layer.openPin}
      />
      {draft ? <PinComposer key={`${draft.anchor.x},${draft.anchor.y}`} draft={draft} number={layer.nextPin} onSubmit={layer.saveDraft} onCancel={layer.cancelDraft} /> : null}
    </div>
  );
}
