// Shared Excalidraw-to-SVG geometry renderer used by both drawing thumbnails /
// exports (`draw/server/thumbnail.ts`) and inline page whiteboards
// (`pages/whiteboard.ts`). Renders elements as clean SVG without requiring a DOM.
import { escapeHtml } from "../kit/format";

export type SvgSceneElement = Record<string, unknown>;

export const DEFAULT_MAX_ELEMENTS = 2000;
const MAX_IMAGE_CHARS = 1_500_000;
/** All embedded image data together when deduplicating; past this, images draw as placeholders. */
const MAX_TOTAL_IMAGE_CHARS = 4_000_000;
const DEFAULT_STROKE = "#1e1e1e";

type Box = { minX: number; minY: number; maxX: number; maxY: number };
/** Each image file is embedded once, as a symbol its elements reuse. */
type ImageDefs = { ids: Map<string, string>; markup: string[]; chars: number };

export interface RenderSceneSvgOptions {
  padding: number;
  full?: boolean;
  maxElements?: number;
  /** Prefer export-bundled font names (Cascadia Code, Virgil, Excalifont, Liberation Sans). */
  exportFonts?: boolean;
  /** Deduplicate raster images into `<symbol>` defs with `<use>` references. */
  dedupImages?: boolean;
  /** Promote single-point strokes to a tiny segment instead of skipping them. */
  allowSinglePointLine?: boolean;
  /** Always wrap each element in `<g data-id="...">`. */
  wrapWithDataId?: boolean;
}

export interface RenderedSceneSvg {
  viewBox: [number, number, number, number] | null;
  defs: string[];
  parts: string[];
}

export function finiteNum(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** A color Excalidraw wrote, or the fallback; never raw text into markup. */
function color(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  if (value === "transparent") return "none";
  return /^(#[0-9a-f]{3,8}|[a-z]{3,20}|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%deg]+\))$/i.test(value) ? value : fallback;
}

function points(element: SvgSceneElement): [number, number][] {
  const raw = Array.isArray(element.points) ? element.points : [];
  const out: [number, number][] = [];
  for (const point of raw) {
    if (Array.isArray(point) && point.length >= 2) out.push([finiteNum(point[0]), finiteNum(point[1])]);
  }
  return out;
}

function bounds(element: SvgSceneElement): Box {
  const x = finiteNum(element.x);
  const y = finiteNum(element.y);
  if (element.type === "line" || element.type === "arrow" || element.type === "freedraw") {
    const list = points(element);
    if (list.length) {
      const xs = list.map(([px]) => x + px);
      const ys = list.map(([, py]) => y + py);
      return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
    }
  }
  const width = finiteNum(element.width);
  const height = finiteNum(element.height);
  return {
    minX: Math.min(x, x + width),
    minY: Math.min(y, y + height),
    maxX: Math.max(x, x + width),
    maxY: Math.max(y, y + height),
  };
}

function strokeAttributes(element: SvgSceneElement): string {
  const width = Math.max(0.5, finiteNum(element.strokeWidth, 2));
  const dash =
    element.strokeStyle === "dashed" ? ` stroke-dasharray="${width * 4} ${width * 3}"` :
    element.strokeStyle === "dotted" ? ` stroke-dasharray="${width} ${width * 2}"` : "";
  return `stroke="${color(element.strokeColor, DEFAULT_STROKE)}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"${dash}`;
}

function fill(element: SvgSceneElement): string {
  return color(element.backgroundColor, "none");
}

function arrowhead(from: [number, number], to: [number, number], stroke: string): string {
  const angle = Math.atan2(to[1] - from[1], to[0] - from[0]);
  const length = Math.min(20, Math.hypot(to[0] - from[0], to[1] - from[1]) * 0.5);
  if (length < 2) return "";
  const wing = (offset: number) =>
    `${to[0] - length * Math.cos(angle + offset)},${to[1] - length * Math.sin(angle + offset)}`;
  return `<polyline points="${wing(0.45)} ${to[0]},${to[1]} ${wing(-0.45)}" fill="none" ${stroke}/>`;
}

function fontFamily(value: unknown, exportFonts: boolean): string {
  if (exportFonts) {
    // Excalidraw's families: 3 and 8 are monospace; 2, 6 and 7 sans; the rest handwritten.
    // The first family in each list is a font PNG export loads (studio.ts).
    if (value === 3 || value === 8) return "'Cascadia Code', ui-monospace, Menlo, monospace";
    if (value === 1) return "Virgil, 'Comic Sans MS', 'Segoe Print', cursive";
    if (value === 5) return "Excalifont, 'Comic Sans MS', 'Segoe Print', cursive";
    return "'Liberation Sans', system-ui, -apple-system, 'Segoe UI', sans-serif";
  }
  if (value === 3 || value === 8) return "ui-monospace, Menlo, monospace";
  if (value === 1 || value === 5) return "'Comic Sans MS', 'Segoe Print', cursive";
  return "system-ui, -apple-system, 'Segoe UI', sans-serif";
}

function renderText(element: SvgSceneElement, full: boolean, exportFonts: boolean): string {
  const content = typeof element.text === "string" ? element.text : "";
  if (!content.trim()) return "";
  const size = Math.max(1, finiteNum(element.fontSize, 20));
  const lineHeight = size * finiteNum(element.lineHeight, 1.25);
  const x = finiteNum(element.x);
  const y = finiteNum(element.y);
  const width = finiteNum(element.width);
  const align = element.textAlign === "center" ? "middle" : element.textAlign === "right" ? "end" : "start";
  const anchorX = align === "middle" ? x + width / 2 : align === "end" ? x + width : x;
  const lines = full ? content.split("\n") : content.split("\n").slice(0, 200);
  const spans = lines
    .map((line, index) => `<tspan x="${anchorX}" y="${y + index * lineHeight + size}">${escapeHtml(full ? line : line.slice(0, 500))}</tspan>`)
    .join("");
  return `<text font-family="${escapeHtml(fontFamily(element.fontFamily, exportFonts))}" font-size="${size}" text-anchor="${align}" fill="${color(element.strokeColor, DEFAULT_STROKE)}">${spans}</text>`;
}

function renderShape(
  element: SvgSceneElement,
  files: Record<string, unknown> | undefined,
  images: ImageDefs,
  options: { full: boolean; exportFonts: boolean; dedupImages: boolean; allowSinglePointLine: boolean },
): string {
  const x = finiteNum(element.x);
  const y = finiteNum(element.y);
  const width = finiteNum(element.width);
  const height = finiteNum(element.height);
  const stroke = strokeAttributes(element);
  switch (element.type) {
    case "rectangle": {
      const rounded = element.roundness ? Math.min(Math.abs(width), Math.abs(height)) * 0.1 : 0;
      return `<rect x="${Math.min(x, x + width)}" y="${Math.min(y, y + height)}" width="${Math.abs(width)}" height="${Math.abs(height)}" rx="${rounded}" fill="${fill(element)}" ${stroke}/>`;
    }
    case "diamond":
      return `<polygon points="${x + width / 2},${y} ${x + width},${y + height / 2} ${x + width / 2},${y + height} ${x},${y + height / 2}" fill="${fill(element)}" ${stroke}/>`;
    case "ellipse":
      return `<ellipse cx="${x + width / 2}" cy="${y + height / 2}" rx="${Math.abs(width) / 2}" ry="${Math.abs(height) / 2}" fill="${fill(element)}" ${stroke}/>`;
    case "line":
    case "arrow":
    case "freedraw": {
      const list = points(element).map(([px, py]) => [x + px, y + py] as [number, number]);
      if (options.allowSinglePointLine && list.length === 1) list.push([list[0]![0] + 0.01, list[0]![1]]);
      if (list.length < 2) {
        if (options.full) throw new Error("Cannot export a line without at least two points. Download the Excalidraw file instead.");
        return "";
      }
      const closed = element.type === "line" && fill(element) !== "none";
      const path = `<polyline points="${list.map(([px, py]) => `${px},${py}`).join(" ")}" fill="${closed ? fill(element) : "none"}" ${stroke}/>`;
      if (element.type !== "arrow") return path;
      const end = element.endArrowhead === undefined ? "arrow" : element.endArrowhead;
      return (
        path +
        (end ? arrowhead(list[list.length - 2]!, list[list.length - 1]!, stroke) : "") +
        (element.startArrowhead ? arrowhead(list[1]!, list[0]!, stroke) : "")
      );
    }
    case "text":
      return renderText(element, options.full, options.exportFonts);
    case "frame":
    case "magicframe":
      return `<rect x="${x}" y="${y}" width="${Math.abs(width)}" height="${Math.abs(height)}" rx="6" fill="none" stroke="#bbb" stroke-width="1.5"/>`;
    case "image": {
      const fileId = typeof element.fileId === "string" ? element.fileId : "";
      const file = files?.[fileId] as { dataURL?: unknown } | undefined;
      const url = typeof file?.dataURL === "string" ? file.dataURL : "";
      const validDataUrl = /^data:image\/(png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(url);
      if (!options.dedupImages) {
        if (!validDataUrl || url.length > MAX_IMAGE_CHARS) {
          return `<rect x="${x}" y="${y}" width="${Math.abs(width)}" height="${Math.abs(height)}" fill="#eee"/>`;
        }
        return `<image x="${x}" y="${y}" width="${Math.abs(width)}" height="${Math.abs(height)}" preserveAspectRatio="none" href="${url}"/>`;
      }
      let symbol = images.ids.get(fileId);
      if (
        !symbol &&
        validDataUrl &&
        (options.full || (url.length <= MAX_IMAGE_CHARS && images.chars + url.length <= MAX_TOTAL_IMAGE_CHARS))
      ) {
        symbol = `img${images.ids.size}`;
        images.ids.set(fileId, symbol);
        images.chars += url.length;
        images.markup.push(`<symbol id="${symbol}" viewBox="0 0 1 1" preserveAspectRatio="none"><image width="1" height="1" preserveAspectRatio="none" href="${url}"/></symbol>`);
      }
      if (!symbol && options.full) throw new Error(`Cannot export image ${fileId || "without a file"}: embedded PNG, JPEG, GIF or WebP data is required. Download the Excalidraw file instead.`);
      if (!symbol) return `<rect x="${x}" y="${y}" width="${Math.abs(width)}" height="${Math.abs(height)}" fill="#eee"/>`;
      return `<use href="#${symbol}" x="${x}" y="${y}" width="${Math.abs(width)}" height="${Math.abs(height)}"/>`;
    }
    default:
      if (options.full) throw new Error(`Cannot export element type ${String(element.type)}. Download the Excalidraw file instead.`);
      return "";
  }
}

export function renderSceneSvg(
  visibleElements: readonly SvgSceneElement[],
  files: Record<string, unknown> | undefined,
  options: RenderSceneSvgOptions,
): RenderedSceneSvg {
  const full = options.full ?? false;
  const maxElements = options.maxElements ?? DEFAULT_MAX_ELEMENTS;
  const elements = full ? visibleElements : visibleElements.slice(0, maxElements);
  if (!elements.length) return { viewBox: null, defs: [], parts: [] };

  const box: Box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  const parts: string[] = [];
  const images: ImageDefs = { ids: new Map(), markup: [], chars: 0 };
  const shapeOptions = {
    full,
    exportFonts: options.exportFonts ?? false,
    dedupImages: options.dedupImages ?? false,
    allowSinglePointLine: options.allowSinglePointLine ?? false,
  };

  for (const element of elements) {
    if (full && element.type === "arrow" && (element.elbowed || [element.startArrowhead, element.endArrowhead].some((head) => head && head !== "arrow"))) {
      throw new Error("Cannot export this arrow style. Download the Excalidraw file instead.");
    }
    if (full && element.type === "image" && (element.crop || (Array.isArray(element.scale) && element.scale.some((scale) => scale !== 1)))) {
      throw new Error("Cannot export cropped or flipped images. Download the Excalidraw file instead.");
    }
    const markup = renderShape(element, files, images, shapeOptions);
    if (!markup) continue;

    const b = bounds(element);
    const angle = finiteNum(element.angle);
    const cx = (b.minX + b.maxX) / 2;
    const cy = (b.minY + b.maxY) / 2;
    if (full && angle) {
      for (const [px, py] of [[b.minX, b.minY], [b.maxX, b.minY], [b.minX, b.maxY], [b.maxX, b.maxY]] as [number, number][]) {
        const x = cx + (px - cx) * Math.cos(angle) - (py - cy) * Math.sin(angle);
        const y = cy + (px - cx) * Math.sin(angle) + (py - cy) * Math.cos(angle);
        box.minX = Math.min(box.minX, x);
        box.minY = Math.min(box.minY, y);
        box.maxX = Math.max(box.maxX, x);
        box.maxY = Math.max(box.maxY, y);
      }
    } else {
      box.minX = Math.min(box.minX, b.minX);
      box.minY = Math.min(box.minY, b.minY);
      box.maxX = Math.max(box.maxX, b.maxX);
      box.maxY = Math.max(box.maxY, b.maxY);
    }

    const opacity = Math.min(100, Math.max(0, finiteNum(element.opacity, 100))) / 100;
    const transform = angle ? ` transform="rotate(${(angle * 180) / Math.PI} ${cx} ${cy})"` : "";
    if (options.wrapWithDataId) {
      parts.push(`<g data-id="${escapeHtml(String(element.id ?? ""))}"${opacity < 1 ? ` opacity="${opacity}"` : ""}${transform}>${markup}</g>`);
    } else {
      parts.push(opacity < 1 || transform ? `<g opacity="${opacity}"${transform}>${markup}</g>` : markup);
    }
  }

  if (!parts.length) return { viewBox: null, defs: [], parts: [] };
  const p = options.padding;
  return {
    viewBox: [
      box.minX - p,
      box.minY - p,
      Math.max(1, box.maxX - box.minX + p * 2),
      Math.max(1, box.maxY - box.minY + p * 2),
    ],
    defs: images.markup,
    parts,
  };
}
