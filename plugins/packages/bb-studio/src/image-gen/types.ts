export type ImageGenProvider = "openai" | "google";
export type ImageGenAspect = "square" | "landscape" | "portrait";
export type ImageGenQuality = "low" | "medium" | "high";

export const DEFAULT_IMAGE_GEN_PROVIDER: ImageGenProvider = "openai";
export const DEFAULT_OPENAI_IMAGE_MODEL = "gpt-image-1";
export const DEFAULT_GOOGLE_IMAGE_MODEL = "gemini-2.5-flash-image";
export const DEFAULT_IMAGE_GEN_TIMEOUT_MS = 90_000;

export interface EditSource {
  bytes: Uint8Array;
  mime: string;
  name: string;
}

export interface GenerateImageRequest {
  prompt: string;
  n: number;
  aspect: ImageGenAspect;
  quality: ImageGenQuality;
  model: string;
  editFrom?: EditSource;
  timeoutMs?: number;
}

export interface GeneratedImage {
  bytes: Uint8Array;
  mime: string;
}

export type FetchFn = typeof fetch;

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

export function extractApiError(bodyText: string, status: number, statusText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { error?: { message?: unknown } | string; message?: unknown };
    const message =
      typeof parsed?.error === "string"
        ? parsed.error
        : typeof parsed?.error?.message === "string"
          ? parsed.error.message
          : typeof parsed?.message === "string"
            ? parsed.message
            : null;
    if (message && message.trim()) return message.trim();
  } catch {
    // Fall through to status text / raw body snippet.
  }
  const snippet = bodyText.trim().slice(0, 200);
  return snippet || `${status} ${statusText}`.trim();
}
