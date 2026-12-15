// Whiteboards: a Studio drawing sketched on inline in a page. Pages reads
// the drawing's Excalidraw scene through Studio's `drawings.*` RPC, draws it
// as plain SVG (no Excalidraw bundle in Pages), and saves pen strokes and
// erasures back as ordinary Excalidraw elements. Studio merges them by element version,
// so the full Draw editor and agents keep working on the same drawing.
import { finiteNum, renderSceneSvg } from "../draw/scene-svg";
import type { WhiteboardStroke } from "../kit/pages-contract";

export { WHITEBOARD_COLORS, type WhiteboardStroke, type WhiteboardView } from "../kit/pages-contract";
const PADDING = 24;

export type SceneElement = Record<string, unknown> & { id: string; type: string };
export type Scene = { elements: SceneElement[]; appState: Record<string, unknown>; files: Record<string, unknown> };

export function parseScene(data: string): Scene {
  try {
    const parsed = JSON.parse(data) as Partial<Scene>;
    return {
      elements: Array.isArray(parsed.elements) ? parsed.elements.filter((el): el is SceneElement => !!el && typeof el === "object" && typeof (el as SceneElement).id === "string") : [],
      appState: parsed.appState && typeof parsed.appState === "object" ? parsed.appState : {},
      files: parsed.files && typeof parsed.files === "object" ? parsed.files : {},
    };
  } catch {
    return { elements: [], appState: {}, files: {} };
  }
}

const live = (scene: Scene) => scene.elements.filter((el) => el.isDeleted !== true);

/** The scene as SVG markup in scene coordinates, one group per element. */
export function renderWhiteboard(scene: Scene): { viewBox: [number, number, number, number] | null; markup: string } {
  const elements = live(scene).sort(compareIndex);
  const rendered = renderSceneSvg(elements, scene.files, {
    padding: PADDING,
    allowSinglePointLine: true,
    wrapWithDataId: true,
  });
  return { viewBox: rendered.viewBox, markup: rendered.parts.join("") };
}

function compareIndex(a: SceneElement, b: SceneElement): number {
  const ia = typeof a.index === "string" ? a.index : "";
  const ib = typeof b.index === "string" ? b.index : "";
  return ia === ib ? 0 : ia < ib ? -1 : 1;
}

const nonce = () => Math.floor(Math.random() * 2_147_483_647);
const elementId = () => `pg_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

/**
 * The elements to merge into the drawing: new freedraw strokes on top, and
 * tombstones (a bumped version) for erased elements. Draw's saveDrawing
 * merges by id and version, so everything else in the drawing is kept.
 */
export function whiteboardChanges(scene: Scene, add: WhiteboardStroke[], erase: string[], now = Date.now()): SceneElement[] {
  const out: SceneElement[] = [];
  const byId = new Map(scene.elements.map((el) => [el.id, el]));
  for (const id of new Set(erase)) {
    const existing = byId.get(id);
    if (!existing || existing.isDeleted === true) continue;
    out.push({ ...existing, isDeleted: true, version: finiteNum(existing.version, 1) + 1, versionNonce: nonce(), updated: now });
  }
  let index = live(scene).reduce<string | null>((max, el) => (typeof el.index === "string" && el.index && (max === null || el.index > max) ? el.index : max), null);
  for (const stroke of add) {
    const [x0, y0] = stroke.points[0]!;
    const relative = stroke.points.map(([px, py]) => [px - x0, py - y0] as [number, number]);
    const xs = relative.map(([px]) => px);
    const ys = relative.map(([, py]) => py);
    index = nextIndex(index);
    out.push({
      id: stroke.id ?? elementId(), type: "freedraw", x: x0, y: y0,
      width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys),
      angle: 0, strokeColor: stroke.color, backgroundColor: "transparent", fillStyle: "solid",
      strokeWidth: stroke.width, strokeStyle: "solid", roughness: 1, opacity: 100,
      groupIds: [], frameId: null, roundness: null, index, seed: nonce(), version: 1, versionNonce: nonce(),
      isDeleted: false, boundElements: null, updated: now, link: null, locked: false,
      points: relative, pressures: [], simulatePressure: true, lastCommittedPoint: relative[relative.length - 1] ?? null,
    });
  }
  return out;
}

/** The scene JSON Draw's saveDrawing merges. */
export function changesData(elements: SceneElement[]): string {
  return JSON.stringify({ type: "excalidraw", version: 2, source: "bb-studio-pages", elements, appState: {}, files: {} });
}

// Fractional indexing (z-order for new elements), from `fractional-indexing`
// (CC0) as Studio Draw uses it.
const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function midpoint(a: string, b: string | null): string {
  const zero = DIGITS[0]!;
  if (b) {
    let n = 0;
    while ((a[n] || zero) === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const digitA = a ? DIGITS.indexOf(a[0]!) : 0;
  const digitB = b != null ? DIGITS.indexOf(b[0]!) : DIGITS.length;
  if (digitB - digitA > 1) return DIGITS[Math.round(0.5 * (digitA + digitB))]!;
  if (b && b.length > 1) return b.slice(0, 1);
  return DIGITS[digitA]! + midpoint(a.slice(1), null);
}

function integerLength(head: string): number {
  if (head >= "a" && head <= "z") return head.charCodeAt(0) - 97 + 2;
  if (head >= "A" && head <= "Z") return 90 - head.charCodeAt(0) + 2;
  throw new Error("invalid order key head: " + head);
}

function incrementInteger(x: string): string | null {
  const [head, ...digs] = x.split("");
  let carry = true;
  for (let i = digs.length - 1; carry && i >= 0; i--) {
    const d = DIGITS.indexOf(digs[i]!) + 1;
    if (d === DIGITS.length) digs[i] = DIGITS[0]!;
    else { digs[i] = DIGITS[d]!; carry = false; }
  }
  if (carry) {
    if (head === "Z") return "a" + DIGITS[0];
    if (head === "z") return null;
    const h = String.fromCharCode(head!.charCodeAt(0) + 1);
    if (h > "a") digs.push(DIGITS[0]!);
    else digs.pop();
    return h + digs.join("");
  }
  return head + digs.join("");
}

/** A key after `a` (or the first key). */
export function nextIndex(a: string | null): string {
  if (a === null) return "a" + DIGITS[0];
  try {
    const integer = a.slice(0, integerLength(a[0]!));
    const fraction = a.slice(integer.length);
    const next = incrementInteger(integer);
    return next === null ? integer + midpoint(fraction, null) : next;
  } catch {
    return `${a}V`;
  }
}
