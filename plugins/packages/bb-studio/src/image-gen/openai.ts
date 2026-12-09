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

export async function generateOpenAiImages(
  request: GenerateImageRequest,
  apiKey: string,
  fetchFn: FetchFn = fetch,
): Promise<GeneratedImage[]> {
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
    if (typeof item.url === "string" && item.url.startsWith("https://")) {
      const downloaded = await fetchFn(item.url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!downloaded.ok) {
        throw new Error(`Failed to download generated image from OpenAI (${downloaded.status}).`);
      }
      const bytes = new Uint8Array(await downloaded.arrayBuffer());
      const mime = downloaded.headers.get("content-type")?.split(";")[0]?.trim() || "image/png";
      out.push({ bytes, mime });
      continue;
    }
    throw new Error("OpenAI image generation returned an image without image data.");
  }

  return out;
}
