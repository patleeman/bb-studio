// A small SVG sketch of a scene for Studio's cards. Rendering the real
// Excalidraw export needs a DOM, so this draws each element's geometry
// cleanly instead of hand-drawn. It stays current after agent edits without
// anyone opening the editor.
//
// The background is transparent and colors stay as drawn in light mode;
// Studio inverts thumbnails in dark mode.
import { getNonDeletedElements, type StoredScene } from "../merge";
import { renderSceneSvg } from "../scene-svg";

const PADDING = 16;

/** The scene as a standalone SVG document, or null when it's empty. */
export function sceneThumbnail(scene: StoredScene | null): string | null {
  return renderScene(scene, false);
}

/** Full exports keep every element and text line, or report unsupported content. */
export function sceneExport(scene: StoredScene | null): string {
  const svg = renderScene(scene, true);
  if (!svg) throw new Error("The drawing has no visible content to export. Download the Excalidraw file instead.");
  return svg;
}

function renderScene(scene: StoredScene | null, full: boolean): string | null {
  if (!scene) return null;
  const rendered = renderSceneSvg(getNonDeletedElements(scene), scene.files, {
    padding: PADDING,
    full,
    exportFonts: true,
    dedupImages: true,
  });
  if (!rendered.viewBox) return null;
  const [x, y, width, height] = rendered.viewBox;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x} ${y} ${width} ${height}" width="${Math.round(width)}" height="${Math.round(height)}">`,
    ...(rendered.defs.length ? [`<defs>${rendered.defs.join("")}</defs>`] : []),
    ...rendered.parts,
    `</svg>`,
  ].join("");
}
