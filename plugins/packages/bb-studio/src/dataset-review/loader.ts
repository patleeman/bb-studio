// Dataset loader, stage/mode inference, and strict local asset containment.
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, resolve, sep } from "node:path";
import {
  datasetReviewAssetUrl,
  type CandidateView,
  type ContentKind,
  type DatasetRow,
  type DatasetStage,
  type GradingMode,
  type JudgeInfo,
  type TranscriptStep,
} from "./shared";

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;
export const MAX_DATASET_FILE_BYTES = 50 * 1024 * 1024; // 50 MB

export interface AssetEntry {
  path: string;
  mime: string;
  kind: "image" | "html";
}

export type AssetMap = Record<string, AssetEntry>;

export interface LoadDatasetInput {
  reviewId: string;
  path?: string;
  rows?: unknown[];
  title?: string;
  stage?: DatasetStage;
  gradingMode?: GradingMode;
  limit?: number;
  rendererHtml?: string;
  /** Additional explicitly allowed root directories for local assets (optional). */
  allowedRoots?: string[];
}

export interface LoadedDataset {
  title: string;
  stage: DatasetStage;
  gradingMode: GradingMode;
  sourcePath: string | null;
  rootDir: string | null;
  rows: DatasetRow[];
  assetMap: AssetMap;
}

const IMAGE_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const HTML_EXTS = new Set([".html", ".htm"]);
const BLOCKED_ASSET_EXTS = new Set([".svg", ".svgz", ".js", ".mjs", ".cjs"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function clampLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit)));
}

/** Checks if `resolvedPath` is inside `rootDir` (exact match or descendant). */
export function isPathInside(resolvedPath: string, rootDir: string): boolean {
  const normalizedRoot = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;
  return resolvedPath === rootDir || resolvedPath.startsWith(normalizedRoot);
}

function looksLikeLocalAssetPath(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes("\n") || trimmed.length > 1024) return false;
  if (/^(?:https?:|data:|blob:|\/api\/)/i.test(trimmed)) return false;
  const ext = extname(trimmed).toLowerCase();
  return Object.hasOwn(IMAGE_MIME, ext) || HTML_EXTS.has(ext) || BLOCKED_ASSET_EXTS.has(ext);
}

function looksLikeRemoteImageUrl(text: string): boolean {
  const trimmed = text.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  const withoutQuery = trimmed.split(/[?#]/)[0] ?? "";
  const ext = extname(withoutQuery).toLowerCase();
  return Object.hasOwn(IMAGE_MIME, ext);
}

function inferTextKind(text: string): ContentKind {
  const trimmed = text.trim();
  if (/^```/m.test(trimmed) || /^#{1,6}\s/m.test(trimmed) || /^\s*[-*]\s+.+\n/m.test(trimmed)) {
    return "markdown";
  }
  if (
    /^(?:import |export |const |let |function |class |def |async def |fn |pub fn |package |#include |SELECT |CREATE TABLE |\{[\s\n]*"|\[\s*\{)/m.test(trimmed)
    && trimmed.includes("\n")
  ) {
    return "code";
  }
  return "text";
}

function createAssetRegistry(reviewId: string, rootDir: string | null, allowedRoots: string[] = []) {
  const assetMap: AssetMap = {};
  const byRealPath = new Map<string, string>();
  const roots = [rootDir, ...allowedRoots]
    .filter((entry): entry is string => Boolean(entry))
    .map((entry) => realpathSync(entry));

  const registerLocalAsset = (rawPath: string): { url: string; kind: "image" | "html" } => {
    const trimmed = rawPath.trim();
    const ext = extname(trimmed).toLowerCase();
    if (BLOCKED_ASSET_EXTS.has(ext)) {
      throw new Error(`Unsupported or blocked asset type "${ext}" for "${trimmed}".`);
    }
    const isImage = Object.hasOwn(IMAGE_MIME, ext);
    const isHtml = HTML_EXTS.has(ext);
    if (!isImage && !isHtml) {
      throw new Error(`Unsupported local asset extension "${ext}" for "${trimmed}".`);
    }
    if (roots.length === 0) {
      throw new Error(`Local asset "${trimmed}" cannot be loaded without a dataset root directory.`);
    }

    const baseDir = roots[0]!;
    const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseDir, trimmed);
    if (!existsSync(candidate)) {
      throw new Error(`Local asset not found: "${trimmed}".`);
    }
    const real = realpathSync(candidate);
    const stat = statSync(real);
    if (!stat.isFile()) {
      throw new Error(`Local asset is not a file: "${trimmed}".`);
    }
    const realExt = extname(real).toLowerCase();
    if (BLOCKED_ASSET_EXTS.has(realExt)) {
      throw new Error(`Unsupported or blocked asset type "${realExt}" for "${trimmed}".`);
    }
    const realIsImage = Object.hasOwn(IMAGE_MIME, realExt);
    const realIsHtml = HTML_EXTS.has(realExt);
    if (!realIsImage && !realIsHtml) {
      throw new Error(`Unsupported local asset extension "${realExt}" for "${trimmed}".`);
    }
    if (!roots.some((root) => isPathInside(real, root))) {
      throw new Error(`Asset path escapes dataset root directory: "${trimmed}".`);
    }

    const existing = byRealPath.get(real);
    if (existing) {
      return { url: datasetReviewAssetUrl(reviewId, existing), kind: realIsImage ? "image" : "html" };
    }

    const token = randomBytes(16).toString("hex");
    assetMap[token] = {
      path: real,
      mime: realIsImage ? IMAGE_MIME[realExt]! : "text/html; charset=utf-8",
      kind: realIsImage ? "image" : "html",
    };
    byRealPath.set(real, token);
    return { url: datasetReviewAssetUrl(reviewId, token), kind: realIsImage ? "image" : "html" };
  };

  return { assetMap, registerLocalAsset };
}

function normalizeCandidate(
  value: unknown,
  fallbackLabel: string | undefined,
  registerLocalAsset: (rawPath: string) => { url: string; kind: "image" | "html" },
): CandidateView | undefined {
  if (value === undefined || value === null) return undefined;

  if (typeof value === "string") {
    if (looksLikeLocalAssetPath(value)) {
      const asset = registerLocalAsset(value);
      return { label: fallbackLabel, kind: asset.kind, assetUrl: asset.url };
    }
    if (looksLikeRemoteImageUrl(value)) {
      return { label: fallbackLabel, kind: "image", assetUrl: value.trim() };
    }
    return { label: fallbackLabel, kind: inferTextKind(value), text: value };
  }

  if (isRecord(value)) {
    const label = asString(value.label ?? value.model ?? value.name ?? value.source) ?? fallbackLabel;
    const explicitKind = asString(value.kind ?? value.type) as ContentKind | undefined;
    const meta = isRecord(value.meta) ? value.meta : undefined;

    const localPath = asString(value.path ?? value.file ?? value.image ?? value.imagePath ?? value.image_path ?? value.htmlPath ?? value.html_path);
    if (localPath && looksLikeLocalAssetPath(localPath)) {
      const asset = registerLocalAsset(localPath);
      return { label, kind: asset.kind, assetUrl: asset.url, meta };
    }
    if (localPath && looksLikeRemoteImageUrl(localPath)) {
      return { label, kind: "image", assetUrl: localPath.trim(), meta };
    }
    if (typeof value.html === "string") {
      if (looksLikeLocalAssetPath(value.html)) {
        const asset = registerLocalAsset(value.html);
        return { label, kind: "html", assetUrl: asset.url, meta };
      }
      return { label, kind: "html", html: value.html, meta };
    }
    const url = asString(value.url ?? value.assetUrl);
    if (url && /^https?:\/\//i.test(url)) {
      const kind: ContentKind = explicitKind === "html" || explicitKind === "image" ? explicitKind : looksLikeRemoteImageUrl(url) ? "image" : "text";
      if (kind === "image") return { label, kind: "image", assetUrl: url, meta };
    }
    const text = asString(value.text ?? value.content ?? value.output ?? value.response ?? value.code ?? value.markdown) ?? JSON.stringify(value, null, 2);
    const kind: ContentKind =
      explicitKind && ["image", "html", "markdown", "code", "text"].includes(explicitKind)
        ? explicitKind
        : typeof value.code === "string"
          ? "code"
          : typeof value.markdown === "string"
            ? "markdown"
            : inferTextKind(text);
    return { label, kind, text, meta };
  }

  return { label: fallbackLabel, kind: "text", text: String(value) };
}

function hasPairFields(row: Record<string, unknown>): boolean {
  return (
    ("a" in row && "b" in row)
    || ("imageA" in row && "imageB" in row)
    || ("image_a" in row && "image_b" in row)
    || ("chosen" in row && "rejected" in row)
    || ("candidateA" in row && "candidateB" in row)
    || ("candidate_a" in row && "candidate_b" in row)
    || ("left" in row && "right" in row)
  );
}

function hasTranscriptFields(row: Record<string, unknown>): boolean {
  return Array.isArray(row.messages) || Array.isArray(row.steps) || Array.isArray(row.turns);
}

export function inferStage(rawRows: readonly unknown[], explicit?: DatasetStage, rendererHtml?: string): DatasetStage {
  if (explicit) return explicit;
  if (rendererHtml && rendererHtml.trim().length > 0) return "custom";
  for (const raw of rawRows) {
    if (!isRecord(raw)) continue;
    if (hasPairFields(raw)) return "pair";
  }
  for (const raw of rawRows) {
    if (!isRecord(raw)) continue;
    if (hasTranscriptFields(raw)) return "transcript";
  }
  return "single";
}

export function inferGradingMode(stage: DatasetStage, explicit?: GradingMode): GradingMode {
  if (explicit) return explicit;
  return stage === "pair" ? "pairwise" : "binary";
}

function extractJudge(row: Record<string, unknown>): JudgeInfo | undefined {
  const nested = isRecord(row.judge) ? row.judge : null;
  const verdict = asString(nested?.verdict ?? nested?.winner ?? nested?.decision ?? row.judgeVerdict ?? row.judge_verdict);
  const score = asNumber(nested?.score ?? row.judgeScore ?? row.judge_score);
  const rationale = asString(nested?.rationale ?? nested?.reason ?? nested?.explanation ?? row.judgeRationale ?? row.judge_rationale);
  const label = asString(nested?.label ?? nested?.model ?? row.judgeLabel ?? row.judge_label);
  if (verdict === undefined && score === undefined && rationale === undefined && label === undefined) {
    return undefined;
  }
  return { verdict, score, rationale, label };
}

function extractTranscriptSteps(row: Record<string, unknown>): TranscriptStep[] {
  const source = Array.isArray(row.messages)
    ? row.messages
    : Array.isArray(row.steps)
      ? row.steps
      : Array.isArray(row.turns)
        ? row.turns
        : [];

  return source.map((entry, index): TranscriptStep => {
    if (!isRecord(entry)) {
      return { index, role: "assistant", text: String(entry) };
    }
    const role = asString(entry.role ?? entry.type ?? entry.kind) ?? "assistant";
    const name = asString(entry.name ?? entry.tool ?? entry.toolName ?? entry.tool_name);
    const text = asString(entry.text ?? entry.content ?? entry.message);
    const args = entry.args !== undefined
      ? typeof entry.args === "string" ? entry.args : JSON.stringify(entry.args, null, 2)
      : entry.input !== undefined
        ? typeof entry.input === "string" ? entry.input : JSON.stringify(entry.input, null, 2)
        : undefined;
    const output = entry.output !== undefined
      ? typeof entry.output === "string" ? entry.output : JSON.stringify(entry.output, null, 2)
      : entry.result !== undefined
        ? typeof entry.result === "string" ? entry.result : JSON.stringify(entry.result, null, 2)
        : undefined;
    const error = asString(entry.error)
      ?? (entry.isError === true || entry.status === "error" ? output ?? text ?? "Step failed" : undefined);
    const latencyMs = asNumber(entry.latencyMs ?? entry.latency_ms ?? entry.durationMs ?? entry.duration_ms);
    return { index, role, name, text, args, output, error, latencyMs };
  });
}

function shortLabel(raw: Record<string, unknown>, id: string): string {
  const candidate = asString(raw.label ?? raw.title ?? raw.name ?? raw.prompt ?? raw.input ?? raw.question);
  if (!candidate) return id;
  const clean = candidate.replace(/\s+/g, " ").trim();
  if (!clean) return id;
  return clean.length > 56 ? `${clean.slice(0, 55)}…` : clean;
}

function loadRawRowsFromPath(rawPath: string, limit: number): { rawRows: unknown[]; sourcePath: string; rootDir: string; defaultTitle: string } {
  const resolved = resolve(rawPath);
  if (!existsSync(resolved)) {
    throw new Error(`Dataset path does not exist: "${rawPath}".`);
  }
  const real = realpathSync(resolved);
  const stat = statSync(real);

  if (stat.isDirectory()) {
    const entries = readdirSync(real).sort((a, b) => a.localeCompare(b));
    const jsonlFile = entries.find((name) => name.toLowerCase().endsWith(".jsonl"));
    if (jsonlFile) {
      const filePath = resolve(real, jsonlFile);
      return loadRawRowsFromPath(filePath, limit);
    }
    const jsonFile = entries.find((name) => name.toLowerCase().endsWith(".json"));
    if (jsonFile) {
      const filePath = resolve(real, jsonFile);
      return loadRawRowsFromPath(filePath, limit);
    }
    const images = entries.filter((name) => Object.hasOwn(IMAGE_MIME, extname(name).toLowerCase())).slice(0, limit);
    if (images.length === 0) {
      throw new Error(`Directory "${rawPath}" contains no .jsonl, .json, or supported image files.`);
    }
    return {
      rawRows: images.map((name, index) => ({
        id: `img-${index + 1}`,
        label: name,
        output: { path: name, kind: "image", label: name },
      })),
      sourcePath: real,
      rootDir: real,
      defaultTitle: basename(real) || "Dataset Review",
    };
  }

  if (!stat.isFile()) {
    throw new Error(`Dataset path is neither a file nor a directory: "${rawPath}".`);
  }
  if (stat.size > MAX_DATASET_FILE_BYTES) {
    throw new Error(`Dataset file "${basename(real)}" exceeds maximum size of ${MAX_DATASET_FILE_BYTES} bytes.`);
  }

  const ext = extname(real).toLowerCase();
  const rootDir = dirname(real);
  const defaultTitle = basename(real, ext) || "Dataset Review";
  const content = readFileSync(real, "utf8");

  if (ext === ".jsonl") {
    const lines = content.split(/\r?\n/);
    const rows: unknown[] = [];
    for (let i = 0; i < lines.length && rows.length < limit; i++) {
      const line = lines[i]!.trim();
      if (!line) continue;
      try {
        rows.push(JSON.parse(line));
      } catch (error) {
        throw new Error(`Invalid JSON on line ${i + 1} of "${basename(real)}": ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { rawRows: rows, sourcePath: real, rootDir, defaultTitle };
  }

  if (ext === ".json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (error) {
      throw new Error(`Invalid JSON in "${basename(real)}": ${error instanceof Error ? error.message : String(error)}`);
    }
    const list = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.rows)
        ? parsed.rows
        : isRecord(parsed) && Array.isArray(parsed.items)
          ? parsed.items
          : isRecord(parsed) && Array.isArray(parsed.data)
            ? parsed.data
            : null;
    if (!list) {
      throw new Error(`JSON dataset "${basename(real)}" must be an array or an object with a rows/items/data array.`);
    }
    return { rawRows: list.slice(0, limit), sourcePath: real, rootDir, defaultTitle };
  }

  throw new Error(`Unsupported dataset file extension "${ext}". Use .jsonl, .json, or a directory.`);
}

export function loadDataset(input: LoadDatasetInput): LoadedDataset {
  const limit = clampLimit(input.limit);
  let rawRows: unknown[];
  let sourcePath: string | null = null;
  let rootDir: string | null = null;
  let defaultTitle = "Dataset Review";

  if (input.path && input.path.trim().length > 0) {
    const loaded = loadRawRowsFromPath(input.path.trim(), limit);
    rawRows = loaded.rawRows;
    sourcePath = loaded.sourcePath;
    rootDir = loaded.rootDir;
    defaultTitle = loaded.defaultTitle;
  } else if (Array.isArray(input.rows)) {
    rawRows = input.rows.slice(0, limit);
  } else {
    throw new Error("Provide either a dataset `path` or an inline `rows` array.");
  }

  if (rawRows.length === 0) {
    throw new Error("Dataset contains no rows to review.");
  }

  const stage = inferStage(rawRows, input.stage, input.rendererHtml);
  const gradingMode = inferGradingMode(stage, input.gradingMode);
  const { assetMap, registerLocalAsset } = createAssetRegistry(input.reviewId, rootDir, input.allowedRoots);

  const seenIds = new Set<string>();
  const rows: DatasetRow[] = rawRows.map((entry, index) => {
    const raw: Record<string, unknown> = isRecord(entry) ? entry : { output: entry };
    let id = asString(raw.id ?? raw.rowId ?? raw.row_id ?? raw.key)?.trim() || `row-${index + 1}`;
    if (seenIds.has(id)) id = `${id}-${index + 1}`;
    seenIds.add(id);

    const prompt = asString(raw.prompt ?? raw.input ?? raw.question ?? raw.instruction);
    const judge = extractJudge(raw);
    const meta = isRecord(raw.meta) ? raw.meta : undefined;
    const label = shortLabel(raw, id);

    if (stage === "pair") {
      const rawA = raw.a ?? raw.imageA ?? raw.image_a ?? raw.chosen ?? raw.candidateA ?? raw.candidate_a ?? raw.left;
      const rawB = raw.b ?? raw.imageB ?? raw.image_b ?? raw.rejected ?? raw.candidateB ?? raw.candidate_b ?? raw.right;
      const labelA = asString(raw.modelA ?? raw.model_a ?? raw.labelA ?? raw.label_a) ?? ("chosen" in raw ? "Chosen" : undefined);
      const labelB = asString(raw.modelB ?? raw.model_b ?? raw.labelB ?? raw.label_b) ?? ("rejected" in raw ? "Rejected" : undefined);
      return {
        id,
        label,
        prompt,
        a: normalizeCandidate(rawA, labelA, registerLocalAsset),
        b: normalizeCandidate(rawB, labelB, registerLocalAsset),
        judge,
        meta,
      };
    }

    if (stage === "transcript") {
      return {
        id,
        label,
        prompt,
        steps: extractTranscriptSteps(raw),
        judge,
        meta,
      };
    }

    if (stage === "custom") {
      return {
        id,
        label,
        prompt,
        raw,
        judge,
        meta,
      };
    }

    // stage === "single"
    const rawOutput = raw.output ?? raw.response ?? raw.completion ?? raw.answer ?? raw.image ?? raw.content ?? raw.text;
    const rawReference = raw.reference ?? raw.expected ?? raw.groundTruth ?? raw.ground_truth ?? raw.target;
    const outputLabel = asString(raw.model ?? raw.source);
    return {
      id,
      label,
      prompt,
      output: normalizeCandidate(rawOutput, outputLabel, registerLocalAsset),
      reference: normalizeCandidate(rawReference, "Reference", registerLocalAsset),
      judge,
      meta,
    };
  });

  return {
    title: input.title?.trim() || defaultTitle,
    stage,
    gradingMode,
    sourcePath,
    rootDir,
    rows,
    assetMap,
  };
}
