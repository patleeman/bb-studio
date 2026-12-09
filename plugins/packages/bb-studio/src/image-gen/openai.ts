import { MAX_ARTIFACT_BYTES, formatBytes } from "../artifacts/shared";
import { guardedFetch, PrivateAddressError, type GuardOptions } from "../guarded-fetch";
import {
  DEFAULT_IMAGE_GEN_TIMEOUT_MS,
  extractApiError,
  isAbortError,
  type FetchFn,
  type GeneratedImage,
  type GenerateImageRequest,
  type ImageGenAspect,
} from "./types";

const OPENAI_GENERATIONS_URL = "https://api.openai.com/v1/images/generations";
const OPENAI_EDITS_URL = "https://api.openai.com/v1/images/edits";
const MAX_DOWNLOAD_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const OPENAI_SIZE_BY_ASPECT: Record<ImageGenAspect, string> = {
  square: "1024x1024",
  landscape: "1536x1024",
  portrait: "1024x1536",
};

interface OpenAiImageEntry {
  b64_json?: string;
  url?: string;
}

interface OpenAiImageResponse {
  data?: OpenAiImageEntry[];
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const lengthHeader = response.headers.get("content-length");
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Downloaded image exceeds the ${formatBytes(maxBytes)} artifact size limit.`);
    }
  }

  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`Downloaded image exceeds the ${formatBytes(maxBytes)} artifact size limit.`);
    }
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Downloaded image exceeds the ${formatBytes(maxBytes)} artifact size limit.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function downloadOpenAiImageUrl(
  rawUrl: string,
  timeoutMs: number,
  maxBytes: number,
  guardOptions?: GuardOptions,
): Promise<GeneratedImage> {
  let currentUrl: URL;
  try {
    currentUrl = new URL(rawUrl);
  } catch {
    throw new Error("OpenAI returned an invalid image URL.");
  }
  if (currentUrl.protocol !== "https:") {
    throw new Error("OpenAI returned a non-HTTPS image URL, which Studio refuses to download.");
  }

  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    let hops = 0;
    for (;;) {
      response = await guardedFetch(
        currentUrl,
        { method: "GET", headers: {}, body: null, signal },
        guardOptions,
      );
      const location = response.headers.get("location");
      if (REDIRECT_STATUSES.has(response.status) && location) {
        await response.body?.cancel().catch(() => {});
        hops += 1;
        if (hops > MAX_DOWNLOAD_REDIRECTS) {
          throw new Error("Too many redirects while downloading generated image from OpenAI.");
        }
        const nextUrl = new URL(location, currentUrl);
        if (nextUrl.protocol !== "https:") {
          throw new Error("Refused redirect to a non-HTTPS URL while downloading generated image from OpenAI.");
        }
        currentUrl = nextUrl;
        continue;
      }
      break;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Failed to download generated image from OpenAI (${response.status}).`);
    }

    const bytes = await readBoundedBytes(response, maxBytes);
    const mime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() || "image/png";
    return { bytes, mime };
  } catch (error) {
    if (isAbortError(error)) {
      throw new Error(`OpenAI image download timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    if (error instanceof PrivateAddressError) {
      throw new Error(`Refused to download generated image: ${error.message}`);
    }
    if (
      error instanceof Error &&
      (error.message.startsWith("Failed to download") ||
        error.message.startsWith("Downloaded image exceeds") ||
        error.message.startsWith("Too many redirects") ||
        error.message.startsWith("Refused redirect") ||
        error.message.startsWith("OpenAI returned"))
    ) {
      throw error;
    }
    throw new Error(`Failed to download generated image from OpenAI: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export interface OpenAiImageOptions {
  fetchFn?: FetchFn;
  guardOptions?: GuardOptions;
  maxDownloadBytes?: number;
}

export async function generateOpenAiImages(
  request: GenerateImageRequest,
  apiKey: string,
  options: OpenAiImageOptions = {},
): Promise<GeneratedImage[]> {
  const fetchFn = options.fetchFn ?? fetch;
  const maxDownloadBytes = options.maxDownloadBytes ?? MAX_ARTIFACT_BYTES;
  const key = apiKey.trim();
  if (!key) {
    throw new Error("OpenAI API key is not configured. Add it in Studio Settings → API keys (or set OPENAI_API_KEY).");
  }

  const size = OPENAI_SIZE_BY_ASPECT[request.aspect];
  const timeoutMs = request.timeoutMs ?? DEFAULT_IMAGE_GEN_TIMEOUT_MS;
  const signal = AbortSignal.timeout(timeoutMs);

  let response: Response;
  try {
    if (request.editFrom) {
      const form = new FormData();
      form.append("model", request.model);
      form.append("prompt", request.prompt);
      form.append("n", String(request.n));
      form.append("size", size);
      form.append("quality", request.quality);
      const copy = new Uint8Array(request.editFrom.bytes.byteLength);
      copy.set(request.editFrom.bytes);
      const blob = new Blob([copy], { type: request.editFrom.mime });
      form.append("image", blob, request.editFrom.name || "image.png");

      response = await fetchFn(OPENAI_EDITS_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}` },
        body: form,
        signal,
      });
    } else {
      response = await fetchFn(OPENAI_GENERATIONS_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: request.model,
          prompt: request.prompt,
          n: request.n,
          size,
          quality: request.quality,
        }),
        signal,
      });
    }
  } catch (error) {
    if (isAbortError(error)) {
      throw new Error(`OpenAI image generation timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    throw new Error(`OpenAI image generation request failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!response.ok) {
    const bodyText = await response.text().catch(() => "");
    throw new Error(`OpenAI image generation failed (${response.status}): ${extractApiError(bodyText, response.status, response.statusText)}`);
  }

  const payload = (await response.json()) as OpenAiImageResponse;
  const items = Array.isArray(payload?.data) ? payload.data : [];
  if (items.length === 0) {
    throw new Error("OpenAI image generation returned no images.");
  }

  const out: GeneratedImage[] = [];
  for (const item of items) {
    if (typeof item.b64_json === "string" && item.b64_json.length > 0) {
      out.push({ bytes: new Uint8Array(Buffer.from(item.b64_json, "base64")), mime: "image/png" });
      continue;
    }
    if (typeof item.url === "string" && item.url.trim().length > 0) {
      out.push(await downloadOpenAiImageUrl(item.url.trim(), timeoutMs, maxDownloadBytes, options.guardOptions));
      continue;
    }
    throw new Error("OpenAI image generation returned an image without image data.");
  }

  return out;
}
