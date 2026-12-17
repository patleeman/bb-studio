import type { BbPluginApi, PluginAiServiceStatus } from "@get-bb/plugin-sdk";
import { errorMessage } from "../kit/format";

export interface LocalAiSettings {
  localAiEndpoint?: string;
  localAiTextModel?: string;
  localAiTranscribeModel?: string;
}

const COMPLETE_TIMEOUT_MS = 15_000;
const TRANSCRIBE_TIMEOUT_MS = 65_000;
const TRANSCRIBE_MAX_BYTES = 25 * 1024 * 1024;
const MAX_TEXT_RESPONSE_BYTES = 256 * 1024;

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

/**
 * Validates and normalizes an OpenAI-compatible gateway base URL (e.g.
 * `http://127.0.0.1:4000/v1`). Allows HTTPS anywhere, and plain HTTP only on
 * loopback addresses. Returns null when unset or invalid.
 */
export function parseLocalAiBaseUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) {
    return null;
  }
  return trimmed.replace(/\/+$/u, "");
}

function readSettings(raw: Record<string, unknown> | LocalAiSettings): {
  baseUrl: string | null;
  textModel: string;
  transcribeModel: string;
} {
  return {
    baseUrl: parseLocalAiBaseUrl(raw.localAiEndpoint),
    textModel: typeof raw.localAiTextModel === "string" ? raw.localAiTextModel.trim() : "",
    transcribeModel: typeof raw.localAiTranscribeModel === "string" ? raw.localAiTranscribeModel.trim() : "",
  };
}

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(
    () => controller.abort(new DOMException("Local AI gateway request timed out", "TimeoutError")),
    timeoutMs,
  );
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return (await response.text()).slice(0, maxBytes);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error("Local AI gateway response was too large.");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function extractChatText(payload: unknown): string {
  const choice = (payload as { choices?: Array<{ message?: { content?: unknown }; text?: unknown }> } | null)?.choices?.[0];
  const content = choice?.message?.content ?? choice?.text;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : typeof (part as { text?: unknown })?.text === "string" ? (part as { text: string }).text : ""))
      .join("")
      .trim();
  }
  return "";
}

/**
 * Sends a single-turn prompt to `<baseUrl>/chat/completions` and returns the
 * assistant's text. Throws if unconfigured, unreachable, or empty.
 */
export async function completeViaLocalAi(
  rawSettings: Record<string, unknown> | LocalAiSettings,
  prompt: string,
  options: { signal?: AbortSignal; timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<{ text: string; via: string }> {
  const { baseUrl, textModel } = readSettings(rawSettings);
  if (!baseUrl) throw new Error("Local AI gateway URL is not configured.");
  if (!textModel) throw new Error("Local text model is not configured.");
  const req = withTimeout(options.signal, options.timeoutMs ?? COMPLETE_TIMEOUT_MS);
  const doFetch = options.fetchImpl ?? fetch;
  try {
    const response = await doFetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: textModel,
        messages: [{ role: "user", content: prompt }],
        stream: false,
      }),
      signal: req.signal,
    });
    const raw = await readBoundedText(response, MAX_TEXT_RESPONSE_BYTES);
    if (!response.ok) {
      throw new Error(`Local AI gateway returned HTTP ${response.status}${raw ? `: ${raw.slice(0, 200)}` : ""}`);
    }
    const text = extractChatText(JSON.parse(raw));
    if (!text) throw new Error("Local AI gateway returned an empty completion.");
    return { text, via: `local-gateway/${textModel}` };
  } finally {
    req.dispose();
  }
}

/**
 * Sends recorded audio as multipart form data to `<baseUrl>/audio/transcriptions`
 * (OpenAI Whisper-compatible) and returns the transcribed text.
 */
export async function transcribeViaLocalAi(
  rawSettings: Record<string, unknown> | LocalAiSettings,
  audio: File,
  options: { signal?: AbortSignal; hint?: string | null; timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<string> {
  const { baseUrl, transcribeModel } = readSettings(rawSettings);
  if (!baseUrl) throw new Error("Local AI gateway URL is not configured.");
  if (!transcribeModel) throw new Error("Local transcription model is not configured.");
  if (audio.size > TRANSCRIBE_MAX_BYTES) {
    throw new Error(`Recordings over ${TRANSCRIBE_MAX_BYTES / (1024 * 1024)} MB are too large to transcribe.`);
  }
  const form = new FormData();
  form.append("file", audio, audio.name || "voice-input.webm");
  form.append("model", transcribeModel);
  const hint = options.hint?.trim();
  if (hint) form.append("prompt", hint);

  const req = withTimeout(options.signal, options.timeoutMs ?? TRANSCRIBE_TIMEOUT_MS);
  const doFetch = options.fetchImpl ?? fetch;
  try {
    const response = await doFetch(`${baseUrl}/audio/transcriptions`, {
      method: "POST",
      body: form,
      signal: req.signal,
    });
    const raw = await readBoundedText(response, MAX_TEXT_RESPONSE_BYTES);
    if (!response.ok) {
      throw new Error(`Local AI gateway transcription returned HTTP ${response.status}${raw ? `: ${raw.slice(0, 200)}` : ""}`);
    }
    try {
      const parsed = JSON.parse(raw) as { text?: unknown };
      if (typeof parsed?.text === "string") return parsed.text.trim();
    } catch {
      // Some transcription servers return plain text when response_format=text.
    }
    return raw.trim();
  } finally {
    req.dispose();
  }
}

/** Returns true when direct HTTP completion is configured via Studio Settings. */
export function hasLocalAiText(rawSettings: Record<string, unknown> | LocalAiSettings): boolean {
  const { baseUrl, textModel } = readSettings(rawSettings);
  return Boolean(baseUrl && textModel);
}

/**
 * Registers BB Studio's OpenAI-compatible Local AI Gateway as a BB AI service
 * (`complete` for thread titles & commit messages, `transcribe` for voice/Talk).
 * Safe on hosts without `experimental_aiServices`.
 */
export function registerLocalAiService(
  bb: BbPluginApi,
  getSettings: () => Record<string, unknown> | LocalAiSettings,
  fetchImpl?: typeof fetch,
): void {
  const registry = (bb as { experimental_aiServices?: BbPluginApi["experimental_aiServices"] }).experimental_aiServices;
  if (!registry || typeof registry.register !== "function") return;
  try {
    registry.register({
      id: "local-gateway",
      displayName: "Local AI Gateway",
      async status(): Promise<PluginAiServiceStatus> {
        const { baseUrl, textModel, transcribeModel } = readSettings(getSettings());
        if (!baseUrl) {
          return { ready: false, message: "Set Local AI gateway URL in Studio Settings → Advanced." };
        }
        if (!textModel && !transcribeModel) {
          return { ready: false, message: "Set a Local text or transcription model in Studio Settings → Advanced." };
        }
        return { ready: true };
      },
      async complete(prompt, { signal }) {
        const result = await completeViaLocalAi(getSettings(), prompt, { signal, fetchImpl });
        return result.text;
      },
      async transcribe(audio, { signal, hint }) {
        return transcribeViaLocalAi(getSettings(), audio, { signal, hint, fetchImpl });
      },
    });
  } catch (error) {
    bb.log.warn(`Could not register Local AI Gateway service: ${errorMessage(error)}`);
  }
}
