// Shared Excalidraw scene helpers and dark-mode detection.
import { useEffect, useState } from "react";

export type StoredScene = {
  elements: unknown[];
  appState?: Record<string, unknown>;
  files?: Record<string, unknown>;
};

export function parseScene(data: string): StoredScene | null {
  try {
    const parsed = JSON.parse(data) as StoredScene;
    if (parsed && Array.isArray(parsed.elements)) return parsed;
    return null;
  } catch {
    return null;
  }
}

/**
 * Serialize the live scene for storage, KEEPING deleted elements
 * (`isDeleted: true`) as tombstones. The stock `serializeAsJSON` drops
 * deleted elements, which would silently resurrect deletions during
 * multi-writer merges. The server filters tombstones for rendering and
 * reading, so the stored format stays Excalidraw-compatible.
 */
import { EXPORT_APP_STATE_KEYS, sanitizeAppStateForStorage } from "../shared";
export { sanitizeAppStateForStorage };

/**
 * Cheap structural fingerprint of the persisted parts of a scene. Used in
 * Excalidraw's high-frequency `onChange` callback to skip no-op frames
 * (pointer moves, selection, scroll) without running `JSON.stringify`.
 */
export function sceneFingerprint(
  elements: readonly unknown[],
  appState: unknown,
  files: unknown,
): string {
  let elHash = 0;
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i] as { version?: number; versionNonce?: number; isDeleted?: boolean } | null;
    if (!el) continue;
    const v = (el.version ?? 0) ^ (el.versionNonce ?? 0) ^ (el.isDeleted ? 0x55555555 : 0);
    elHash = (Math.imul(elHash, 31) + v) | 0;
  }
  let fileCount = 0;
  let fileHash = 0;
  if (files && typeof files === "object") {
    for (const key in files as Record<string, unknown>) {
      fileCount++;
      fileHash = (Math.imul(fileHash, 31) + key.length + (key.charCodeAt(0) || 0)) | 0;
    }
  }
  const src = appState && typeof appState === "object" ? (appState as Record<string, unknown>) : null;
  let statePart = "";
  if (src) {
    for (let i = 0; i < EXPORT_APP_STATE_KEYS.length; i++) {
      statePart += `|${String(src[EXPORT_APP_STATE_KEYS[i]!] ?? "")}`;
    }
  }
  return `${elements.length}:${elHash}:${fileCount}:${fileHash}${statePart}`;
}

export function serializeSceneWithTombstones(
  elements: unknown[],
  appState: unknown,
  files: unknown,
): string {
  return JSON.stringify({
    type: "excalidraw",
    version: 2,
    source: "bb-plugin-excalidraw",
    elements,
    appState: sanitizeAppStateForStorage(appState),
    files: files ?? {},
  });
}

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/**
 * Resolve a bb theme CSS variable (--canvas, --ink, --primary, ...) to a
 * concrete `#rrggbb` hex. bb's tokens may be hex, oklch(), or color-mix();
 * a probe element + getComputedStyle resolves them to rgb. Used where
 * Excalidraw needs a concrete scene color (e.g. the canvas background of
 * new drawings) instead of a CSS variable reference.
 */
export function resolveThemeColor(
  varName: string,
  fallback = "#ffffff",
): string {
  if (typeof document === "undefined") return fallback;
  const probe = document.createElement("div");
  probe.style.backgroundColor = `var(${varName})`;
  document.body.appendChild(probe);
  const rgb = getComputedStyle(probe).backgroundColor;
  probe.remove();
  // Unresolvable variables compute to transparent black — use the fallback.
  if (!rgb || rgb === "rgba(0, 0, 0, 0)" || rgb === "transparent") {
    return fallback;
  }
  const match = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(rgb);
  if (!match) return fallback;
  return `#${[1, 2, 3]
    .map((i) => Number(match[i]).toString(16).padStart(2, "0"))
    .join("")}`;
}

/** Reflects the host app's light/dark mode for the Excalidraw theme prop. */
export function useIsDark(): boolean {
  const [isDark, setIsDark] = useState(() => {
    if (typeof document === "undefined") return false;
    return (
      document.documentElement.classList.contains("dark") ||
      (typeof matchMedia === "function" &&
        matchMedia("(prefers-color-scheme: dark)").matches)
    );
  });

  useEffect(() => {
    const el = document.documentElement;
    const update = () =>
      setIsDark(
        el.classList.contains("dark") ||
          (typeof matchMedia === "function" &&
            matchMedia("(prefers-color-scheme: dark)").matches),
      );
    update();
    const observer = new MutationObserver(update);
    observer.observe(el, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);

  return isDark;
}
