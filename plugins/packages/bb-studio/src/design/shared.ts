// Names, paths and rules the server and the app share.
import { DESIGN_SCREEN_ID } from "../kit/design-contract";
import type { Mark } from "./sketch";

/**
 * Designs are built into Studio, but keep the id of the plugin they came
 * from: items stay `design:<id>` in Studio's tables, mentions and links.
 */
export const PLUGIN_ID = "design";
/** Studio's panel sub-path: /plugins/studio/studio/designs/<id> shows one design. */
export const ROUTE_SEGMENT = "designs";
export const DESIGN_ICON = "studio/design";
/** Realtime channel: the server tells open canvases that a design changed. */
export const REALTIME_CHANNEL = "design";
export const DESIGN_UPDATE_TYPE = "design:updated";
/** The question form's renderer: a pendingInteraction slot the design_ask tool opens. */
export const QUESTIONS_RENDERER = "design-questions";

export function designHref(id: string): string {
  return `/plugins/studio/studio/${ROUTE_SEGMENT}/${encodeURIComponent(id)}`;
}

/** Studio's HTTP routes for designs. */
const HTTP = `/api/v1/plugins/studio/http/${ROUTE_SEGMENT}`;

/**
 * Version of the script the screen route adds to every screen. Screens are
 * cached forever per revision, so bump this whenever that script changes, or
 * open canvases keep the old copy.
 */
export const SCREEN_SCRIPT_VERSION = 9;

/** `v` changes with every revision and `s` with the screen script, so frames reload only when either changed. */
export function screenUrl(designId: string, screenId: string, updatedAt: number): string {
  return `${HTTP}/screen?design=${encodeURIComponent(designId)}&screen=${encodeURIComponent(screenId)}&v=${updatedAt}&s=${SCREEN_SCRIPT_VERSION}`;
}

/** One saved version of a screen. Versions never change, so the URL needs no revision. */
export function versionUrl(designId: string, screenId: string, version: number): string {
  return `${HTTP}/screen?design=${encodeURIComponent(designId)}&screen=${encodeURIComponent(screenId)}&version=${version}&s=${SCREEN_SCRIPT_VERSION}`;
}

/** The screen's HTML as the agent wrote it, without the canvas script, as a download. */
export function screenDownloadUrl(designId: string, screenId: string, updatedAt: number): string {
  return `${screenUrl(designId, screenId, updatedAt)}&download=1`;
}

/** Every step of a screen (a deck's slides), a page each, for Save as PDF. */
export function printUrl(designId: string, screenId: string, updatedAt: number): string {
  return `${HTTP}/print?design=${encodeURIComponent(designId)}&screen=${encodeURIComponent(screenId)}&v=${updatedAt}`;
}

export function isDesignId(value: string): boolean {
  return /^dsn_[0-9a-f]{16}$/.test(value);
}

/**
 * A screen id names its round and its option: "1a" is round 1, option a.
 * Ids stay stable so the user can refer to them in chat.
 */
export const SCREEN_ID = DESIGN_SCREEN_ID;

export function parseScreenId(id: string): { round: number; option: string } | null {
  const match = SCREEN_ID.exec(id);
  return match ? { round: Number(match[1]), option: match[2]! } : null;
}

/** Frame sizes the canvas and the reviewer use. */
export const VIEWPORTS = {
  desktop: { width: 1280, height: 800 },
  tablet: { width: 834, height: 1112 },
  mobile: { width: 390, height: 844 },
  /** A 16:9 presentation slide. */
  slide: { width: 1920, height: 1080 },
  /** A square social post. */
  square: { width: 1080, height: 1080 },
  /** A 9:16 story or reel. */
  story: { width: 1080, height: 1920 },
  /** Printed pages at 96 dpi. */
  a4: { width: 794, height: 1123 },
  letter: { width: 816, height: 1056 },
  /** An email body; its height is a first screen. */
  email: { width: 600, height: 900 },
} as const;

export type Preset = keyof typeof VIEWPORTS;
export const VIEWPORT_NAMES = Object.keys(VIEWPORTS) as [Preset, ...Preset[]];
/** A preset name, or any frame size as "WIDTHxHEIGHT" ("1200x630"). */
export type Viewport = Preset | `${number}x${number}`;

/** Bounds on a custom frame's sides, in CSS pixels. */
export const MIN_SIDE = 200;
export const MAX_SIDE = 4000;
/** Matches a preset or a custom "WIDTHxHEIGHT" within the bounds. */
export const VIEWPORT_PATTERN = new RegExp(`^(?:${VIEWPORT_NAMES.join("|")}|\\d{3,4}x\\d{3,4})$`);

/** The viewport as stored, or null when it's neither a preset nor a size within the bounds. */
export function parseViewport(value: string): Viewport | null {
  const text = value.trim().toLowerCase().replace("×", "x");
  if (Object.hasOwn(VIEWPORTS, text)) return text as Preset;
  const match = /^(\d{3,4})x(\d{3,4})$/.exec(text);
  if (!match) return null;
  const [width, height] = [Number(match[1]), Number(match[2])];
  return width >= MIN_SIDE && width <= MAX_SIDE && height >= MIN_SIDE && height <= MAX_SIDE ? `${width}x${height}` : null;
}

/** A frame's size; unknown values fall back to desktop. */
export function frameSize(viewport: string): { width: number; height: number } {
  const parsed = parseViewport(viewport);
  if (!parsed) return VIEWPORTS.desktop;
  if (Object.hasOwn(VIEWPORTS, parsed)) return VIEWPORTS[parsed as Preset];
  const [width, height] = parsed.split("x").map(Number) as [number, number];
  return { width, height };
}

/**
 * A slide deck is one screen at the slide size whose steps are its slides,
 * so the canvas lays the slides out and Play presents them.
 */
export function isDeck(screen: Pick<ScreenView, "viewport" | "steps">): boolean {
  return screen.viewport === "slide" && screen.steps.length > 0;
}

/** A slide index within a deck of `count` slides, kept in range when a playing deck shrinks. */
export function clampSlide(index: number, count: number): number {
  return Math.max(0, Math.min(count - 1, index));
}

/** One step of a prototype: its hash (`#welcome`) and its label. */
export type ScreenStep = { id: string; label: string };

/**
 * The steps a prototype declares, so the canvas can splay it out:
 * `<meta name="bb-design-steps" content="welcome=Welcome; address=Delivery address">`.
 * Each step's id is the URL hash that opens the prototype at it.
 */
export function parseSteps(html: string): ScreenStep[] {
  const tag = /<meta\b[^>]*\bname\s*=\s*["']bb-design-steps["'][^>]*>/i.exec(html)?.[0];
  const content = tag ? /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag) : null;
  const raw = content?.[1] ?? content?.[2] ?? "";
  const steps: ScreenStep[] = [];
  for (const part of raw.split(";")) {
    const [id = "", ...label] = part.split("=");
    const key = id.trim();
    if (/^[A-Za-z0-9_-]{1,40}$/.test(key) && !steps.some((step) => step.id === key))
      steps.push({ id: key, label: label.join("=").trim() || key });
  }
  return steps.slice(0, 24);
}

/** A frame on the canvas: a screen, or one step of it. */
export function frameKey(screenId: string, step: string): string {
  return step ? `${screenId}#${step}` : screenId;
}

export type ScreenView = {
  id: string;
  round: number;
  option: string;
  title: string;
  caption: string;
  viewport: Viewport;
  updatedAt: number;
  /** Declared steps; empty for a single-state screen. */
  steps: ScreenStep[];
  /** Where a frame loads the screen (screenUrl): it changes with each revision and with the canvas script, so apps never show a stale cached copy. */
  url: string;
  /** The screen's newest version: every write keeps the one before (absent from older servers). */
  version?: number;
};

export type RoundView = { round: number; title: string; intro: string; screens: ScreenView[] };

export type CommentView = {
  id: string;
  screenId: string;
  /** The step it was pinned on, or "" for a screen without steps. */
  step: string;
  selector: string;
  elementText: string;
  body: string;
  createdAt: number;
  /** Whether it went to the design's conversation. */
  sent: boolean;
  /** Its number on the design's pins; stays the same as others resolve. */
  pin: number;
  /** Where it was dropped, as a percent of the frame; null for comments from before pins kept a point. */
  x: number | null;
  y: number | null;
  /** The point inside the element's box, 0–1. */
  elementX: number | null;
  elementY: number | null;
  elementRole: string;
  elementName: string;
  /** The element's tag, for naming a plain box. */
  elementTag: string;
  /** Marks drawn with it (src/design/sketch.ts); absent from older servers. */
  marks?: Mark[];
  /** The thread under it, oldest first; absent from older servers. */
  replies?: ReplyView[];
};

/** A reply in a comment's thread, by the user or the agent. */
export type ReplyView = { id: string; author: "user" | "agent"; body: string; createdAt: number };

export type DesignView = {
  id: string;
  name: string;
  projectId: string | null;
  /** The design's conversation, once one is started. */
  threadId: string | null;
  updatedAt: number;
  /** Newest round first, as the canvas shows them. */
  rounds: RoundView[];
  /** Open comments, oldest first. */
  comments: CommentView[];
  /** The number the next comment pin gets. */
  nextPin?: number;
  resolvedComments?: (CommentView & { resolvedAt: number })[];
  /** The latest review, while the server remembers it. */
  review: ReviewView | null;
};

export type ReviewView = {
  state: "reviewing" | "done" | "needs_work" | "failed";
  round: number | null;
  screens: string[];
  at: number;
  summary: string | null;
};
