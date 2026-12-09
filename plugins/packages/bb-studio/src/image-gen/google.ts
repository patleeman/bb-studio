import {
  DEFAULT_IMAGE_GEN_TIMEOUT_MS,
  extractApiError,
  isAbortError,
  type FetchFn,
  type GeneratedImage,
  type GenerateImageRequest,
  type ImageGenAspect,
} from "./types";

const GOOGLE_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const GOOGLE_MODEL_RE = /^[A-Za-z0-9._-]+$/;

const GOOGLE_ASPECT_RATIO: Record<ImageGenAspect, string> = {
  square: "1:1",
  landscape: "4:3",
  portrait: "3:4",
};

interface GeminiPart {
  text?: string;
  inlineData?: { mimeType?: string; data?: string };
  inline_data?: { mime_type?: string; data?: string };
}

interface GeminiResponse {
  candidates?: Array<{
    finishReason?: string;
    content?: { parts?: GeminiPart[] };
  }>;
  promptFeedback?: { blockReason?: string };
}

interface ImagenResponse {
  predictions?: Array<{
    bytesBase64Encoded?: string;
    mimeType?: string;
  }>;
}

async function generateGeminiOnce(
  model: string,
  request: GenerateImageRequest,
  apiKey: string,
  aspectRatio: string,
  timeoutMs: number,
  fetchFn: FetchFn,
): Promise<GeneratedImage> {
  const url = `${GOOGLE_API_BASE}/${encodeURIComponent(model)}:generateContent`;
  const parts: Record<string, unknown>[] = [];
  if (request.editFrom) {
    parts.push({
      inlineData: {
        mimeType: request.editFrom.mime,
        data: Buffer.from(request.editFrom.bytes).toString("base64"),
      },
    });
  }
  parts.push({ text: request.prompt });

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: {
          responseModalities: ["IMAGE"],
          imageConfig: { aspectRatio },
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (isAbortError(error)) {
      throw new Error(`Google image generation timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    throw new Error(`Google image generation request failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!response.ok) {
    const bodyText = await response.text().catch(() => "");
    throw new Error(`Google image generation failed (${response.status}): ${extractApiError(bodyText, response.status, response.statusText)}`);
  }

  const payload = (await response.json()) as GeminiResponse;
  const candidate = payload?.candidates?.[0];
  const responseParts = candidate?.content?.parts ?? [];
  for (const part of responseParts) {
    const data = part.inlineData?.data ?? part.inline_data?.data;
    if (typeof data === "string" && data.length > 0) {
      const mime = part.inlineData?.mimeType ?? part.inline_data?.mime_type ?? "image/png";
      return { bytes: new Uint8Array(Buffer.from(data, "base64")), mime };
    }
  }

  const reason = payload?.promptFeedback?.blockReason || candidate?.finishReason;
  throw new Error(reason ? `Google image generation returned no image (${reason}).` : "Google image generation returned no image.");
}

async function generateImagen(
  model: string,
  request: GenerateImageRequest,
  apiKey: string,
  aspectRatio: string,
  timeoutMs: number,
  fetchFn: FetchFn,
): Promise<GeneratedImage[]> {
  if (request.editFrom) {
    throw new Error("Image editing (`editFrom`) requires a Gemini image model (such as gemini-2.5-flash-image); Imagen models only support text-to-image.");
  }

  const url = `${GOOGLE_API_BASE}/${encodeURIComponent(model)}:predict`;
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        instances: [{ prompt: request.prompt }],
        parameters: {
          sampleCount: request.n,
          aspectRatio,
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (isAbortError(error)) {
      throw new Error(`Google Imagen request timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    throw new Error(`Google Imagen request failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!response.ok) {
    const bodyText = await response.text().catch(() => "");
    throw new Error(`Google Imagen failed (${response.status}): ${extractApiError(bodyText, response.status, response.statusText)}`);
  }

  const payload = (await response.json()) as ImagenResponse;
  const predictions = Array.isArray(payload?.predictions) ? payload.predictions : [];
  if (predictions.length === 0) {
    throw new Error("Google Imagen returned no images.");
  }

  const out: GeneratedImage[] = [];
  for (const pred of predictions) {
    if (typeof pred.bytesBase64Encoded === "string" && pred.bytesBase64Encoded.length > 0) {
      out.push({
        bytes: new Uint8Array(Buffer.from(pred.bytesBase64Encoded, "base64")),
        mime: pred.mimeType || "image/png",
      });
    }
  }
  if (out.length === 0) {
    throw new Error("Google Imagen returned predictions without image data.");
  }
  return out;
}

export async function generateGoogleImages(
  request: GenerateImageRequest,
  apiKey: string,
  fetchFn: FetchFn = fetch,
): Promise<GeneratedImage[]> {
  const key = apiKey.trim();
  if (!key) {
    throw new Error("Gemini API key is not configured. Add it in Studio Settings → API keys (or set GEMINI_API_KEY).");
  }

  const model = request.model.trim();
  if (!GOOGLE_MODEL_RE.test(model)) {
    throw new Error(`Invalid Google image model name "${request.model}". Use letters, digits, dots, hyphens, or underscores.`);
  }

  const aspectRatio = GOOGLE_ASPECT_RATIO[request.aspect];
  const timeoutMs = request.timeoutMs ?? DEFAULT_IMAGE_GEN_TIMEOUT_MS;

  if (/^imagen-/i.test(model)) {
    return generateImagen(model, request, key, aspectRatio, timeoutMs, fetchFn);
  }

  return Promise.all(
    Array.from({ length: request.n }, () => generateGeminiOnce(model, request, key, aspectRatio, timeoutMs, fetchFn)),
  );
}
