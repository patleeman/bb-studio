import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { BuiltinArtifacts } from "../artifacts/server";
import { displayTitle } from "../artifacts/server/store";
import { geminiKey } from "../gemini-key";
import type { GuardOptions } from "../guarded-fetch";
import { errorMessage } from "../kit/format";
import { openaiKey } from "../openai-key";
import { generateGoogleImages } from "./google";
import { generateOpenAiImages } from "./openai";
import {
  DEFAULT_GOOGLE_IMAGE_MODEL,
  DEFAULT_IMAGE_GEN_PROVIDER,
  DEFAULT_IMAGE_GEN_TIMEOUT_MS,
  DEFAULT_OPENAI_IMAGE_MODEL,
  type EditSource,
  type FetchFn,
  type ImageGenProvider,
} from "./types";

export const MAKE_IMAGE_TOOL = "make_image";
export const IMAGE_GEN_TOOLS = [MAKE_IMAGE_TOOL] as const;

export const ASK_IMAGE_CAP = 8;

const ARTIFACT_ID_RE = /^art_[A-Za-z0-9_-]+$/;
const ALLOWED_EDIT_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

export const makeImageInputSchema = z.object({
  prompt: z.string().trim().min(1).max(4000).describe("Detailed description of the image to generate or edit."),
  n: z.number().int().min(1).max(4).optional().describe("Number of images to generate (1 to 4, default 1)."),
  aspect: z.enum(["square", "landscape", "portrait"]).optional().describe("Aspect ratio: square (default), landscape, or portrait."),
  quality: z.enum(["low", "medium", "high"]).optional().describe("Image quality: low, medium (default), or high."),
  editFrom: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(ARTIFACT_ID_RE, "editFrom must be a Studio artifact ID (art_...).")
    .optional()
    .describe("Optional Studio artifact ID (art_...) of an existing PNG, JPEG, or WebP image to edit."),
  provider: z.enum(["openai", "google"]).optional().describe("Optional provider override: openai or google. Uses Studio Settings when omitted."),
  title: z.string().trim().min(1).max(120).optional().describe("Optional title for the saved Studio artifact(s)."),
});

export type MakeImageInput = z.input<typeof makeImageInputSchema>;

export interface MakeImageResult {
  provider: ImageGenProvider;
  model: string;
  artifacts: Array<{
    id: string;
    title: string;
    directive: string;
  }>;
  note: string;
}

export interface MakeImageDeps {
  artifacts: Pick<BuiltinArtifacts, "store" | "saveBytes">;
  getSettings: () => Record<string, unknown>;
  isAskThread?: (threadId: string) => boolean;
  /** In-flight reservation count per Ask thread (combined with persisted SQLite image artifacts). */
  askInFlight?: Map<string, number>;
  env?: NodeJS.ProcessEnv;
  fetchFn?: FetchFn;
  guardOptions?: GuardOptions;
  maxDownloadBytes?: number;
  timeoutMs?: number;
}

function normalizeMime(mime: string | undefined | null): string {
  return (mime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

function countThreadImageArtifacts(artifacts: MakeImageDeps["artifacts"], threadId: string): number {
  return artifacts.store
    .list({ threadId, includeArchived: true })
    .filter((artifact) => ALLOWED_EDIT_MIMES.has(normalizeMime(artifact.version.mime))).length;
}

function defaultTitleFromPrompt(prompt: string): string {
  const collapsed = prompt.replace(/\s+/g, " ").trim();
  if (collapsed.length <= 60) return collapsed;
  return `${collapsed.slice(0, 59).trimEnd()}…`;
}

function slugFileName(title: string, ext: string, index: number, total: number): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "generated-image";
  const suffix = total > 1 ? `-${index + 1}` : "";
  return `${base}${suffix}.${ext}`;
}

function resolveEditSource(artifacts: MakeImageDeps["artifacts"], editFrom: string): EditSource {
  if (!ARTIFACT_ID_RE.test(editFrom)) {
    throw new Error("editFrom must be a Studio artifact ID (art_...). Filesystem paths are not accepted.");
  }
  const artifact = artifacts.store.get(editFrom);
  if (!artifact) {
    throw new Error(`Artifact ${editFrom} not found.`);
  }
  const mime = normalizeMime(artifact.version.mime);
  if (!ALLOWED_EDIT_MIMES.has(mime)) {
    throw new Error(`Artifact ${editFrom} is ${artifact.version.mime || "not an image"}; editFrom only supports PNG, JPEG, or WebP image artifacts.`);
  }
  const bytes = artifacts.store.bytes(artifact.version.sha256);
  if (!bytes) {
    throw new Error(`Artifact ${editFrom} image data is missing.`);
  }
  return {
    bytes: new Uint8Array(bytes),
    mime,
    name: artifact.version.name || `image.${EXT_BY_MIME[mime] ?? "png"}`,
  };
}

function resolveProvider(override: ImageGenProvider | undefined, settings: Record<string, unknown>): ImageGenProvider {
  if (override) return override;
  const configured = settings.imageGenProvider;
  return configured === "google" || configured === "openai" ? configured : DEFAULT_IMAGE_GEN_PROVIDER;
}

function resolveModel(provider: ImageGenProvider, settings: Record<string, unknown>): string {
  if (provider === "google") {
    const configured = typeof settings.imageGenGoogleModel === "string" ? settings.imageGenGoogleModel.trim() : "";
    return configured || DEFAULT_GOOGLE_IMAGE_MODEL;
  }
  const configured = typeof settings.imageGenOpenaiModel === "string" ? settings.imageGenOpenaiModel.trim() : "";
  return configured || DEFAULT_OPENAI_IMAGE_MODEL;
}

export async function runMakeImage(
  deps: MakeImageDeps,
  rawInput: MakeImageInput,
  context: { threadId?: string | null; projectId?: string | null } = {},
): Promise<MakeImageResult> {
  if (rawInput && typeof rawInput.editFrom === "string" && !ARTIFACT_ID_RE.test(rawInput.editFrom.trim())) {
    throw new Error("editFrom must be a Studio artifact ID (art_...). Filesystem paths are not accepted.");
  }
  const input = makeImageInputSchema.parse(rawInput);
  const n = input.n ?? 1;
  const aspect = input.aspect ?? "square";
  const quality = input.quality ?? "medium";
  const settings = deps.getSettings();
  const env = deps.env ?? process.env;
  const provider = resolveProvider(input.provider, settings);
  const model = resolveModel(provider, settings);

  const editSource = input.editFrom ? resolveEditSource(deps.artifacts, input.editFrom) : undefined;

  const threadId = context.threadId ?? null;
  const isAsk = !!threadId && !!deps.isAskThread?.(threadId);
  const askInFlight = deps.askInFlight;
  let reserved = 0;

  if (isAsk && threadId) {
    const persisted = countThreadImageArtifacts(deps.artifacts, threadId);
    const pending = askInFlight?.get(threadId) ?? 0;
    const used = persisted + pending;
    if (used + n > ASK_IMAGE_CAP) {
      throw new Error(
        `Instant chats can generate at most ${ASK_IMAGE_CAP} images per thread (${used} already generated, requested ${n}). Hand off to a thread to generate more.`,
      );
    }
    if (askInFlight) {
      askInFlight.set(threadId, pending + n);
      reserved = n;
    }
  }

  try {
    const request = {
      prompt: input.prompt,
      n,
      aspect,
      quality,
      model,
      editFrom: editSource,
      timeoutMs: deps.timeoutMs ?? DEFAULT_IMAGE_GEN_TIMEOUT_MS,
    };
    const images =
      provider === "google"
        ? await generateGoogleImages(request, geminiKey(settings, env), deps.fetchFn)
        : await generateOpenAiImages(request, openaiKey(settings, env), {
            fetchFn: deps.fetchFn,
            guardOptions: deps.guardOptions,
            maxDownloadBytes: deps.maxDownloadBytes,
          });

    const baseTitle = input.title?.trim() || defaultTitleFromPrompt(input.prompt);
    const saved: MakeImageResult["artifacts"] = [];
    for (let i = 0; i < images.length; i++) {
      const img = images[i]!;
      const normalizedMime = normalizeMime(img.mime);
      const mime = ALLOWED_EDIT_MIMES.has(normalizedMime) ? normalizedMime : "image/png";
      const ext = EXT_BY_MIME[mime] ?? "png";
      const itemTitle = images.length > 1 ? `${baseTitle} (${i + 1})` : baseTitle;
      const fileName = slugFileName(baseTitle, ext, i, images.length);
      const description = `Generated with ${provider} (${model}): ${input.prompt.slice(0, 300)}`;
      const result = deps.artifacts.saveBytes({
        bytes: img.bytes,
        name: fileName,
        mime,
        title: itemTitle,
        description,
        projectId: context.projectId ?? null,
        threadId,
        by: "agent",
      });
      saved.push({
        id: result.artifact.id,
        title: displayTitle(result.artifact),
        directive: `::artifact{id="${result.artifact.id}"}`,
      });
    }

    return {
      provider,
      model,
      artifacts: saved,
      note: 'Put each ::artifact{id="..."} on its own line in your reply so the image renders inline.',
    };
  } finally {
    if (reserved > 0 && threadId && askInFlight) {
      const next = (askInFlight.get(threadId) ?? 0) - reserved;
      if (next <= 0) askInFlight.delete(threadId);
      else askInFlight.set(threadId, next);
    }
  }
}

export function registerImageGenTool(
  bb: BbPluginApi,
  deps: Omit<MakeImageDeps, "askInFlight">,
) {
  const askInFlight = new Map<string, number>();

  bb.agents.registerTool({
    name: MAKE_IMAGE_TOOL,
    description:
      "Generate or edit images and save them as Studio Artifacts. Uses OpenAI (gpt-image-1) or Google (gemini-2.5-flash-image / Imagen) per Studio Settings. " +
      "Pass `editFrom` with an existing Studio artifact ID (`art_...`) to edit an image. " +
      'Returns artifact IDs and `::artifact{id="..."}` directives to put on their own lines in your reply.',
    parameters: makeImageInputSchema,
    async execute(input, context) {
      try {
        const result = await runMakeImage(
          { ...deps, askInFlight },
          input,
          { threadId: context.threadId, projectId: context.projectId ?? null },
        );
        return JSON.stringify(result);
      } catch (error) {
        return { content: [{ type: "text", text: errorMessage(error) }], isError: true };
      }
    },
  });

  return { askInFlight };
}
