// Bufo emoji pack service (bufo.fun):
// - Fetches and caches `bufo-data.json` on disk (refreshed at most once per 24h)
//   with a built-in 12-entry core fallback when offline on first boot.
// - Serves Bufo images through a local disk cache (`images/<sha256(id)>.<ext>`)
//   with strict manifest-ID validation, `guardedFetch` SSRF protection,
//   Content-Type validation, and a 2 MB size cap.
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { guardedFetch, type GuardOptions } from "../guarded-fetch";
import { bufoImageUrl, type BufoPackEntry } from "./contract";

export const BUFO_DATA_URL = "https://bufo.fun/bufo-data.json";
export const BUFO_SMOL_BASE_URL = "https://bufo.fun/smolBufos";
export const BUFO_FULL_BASE_URL = "https://bufo.fun/bufos";

export const BUFO_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const BUFO_FAILURE_BACKOFF_MS = 5 * 60 * 1000;
export const MAX_BUFO_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_BUFO_MANIFEST_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;

const ALLOWED_FILE_TYPES = new Set(["png", "gif", "webp", "jpg", "jpeg", "avif"]);
const INVALID_ID_CHARS = /[\x00-\x1f\x7f\s:/\\]/;

export interface BufoManifestEntry {
  readonly id: string;
  readonly fileType: string;
  readonly tags: readonly string[];
}

export interface BufoManifest {
  readonly tags: readonly string[];
  readonly bufos: readonly BufoManifestEntry[];
  readonly byId: ReadonlyMap<string, BufoManifestEntry>;
}

export const FALLBACK_BUFO_ENTRIES: readonly BufoManifestEntry[] = [
  { id: "bufo+1", fileType: "png", tags: ["core", "approve", "happy"] },
  { id: "bufo-approve", fileType: "png", tags: ["core", "approve"] },
  { id: "bufo-ack", fileType: "png", tags: ["core", "approve"] },
  { id: "bufo-all-warm-and-fuzzy-inside", fileType: "png", tags: ["core", "happy"] },
  { id: "bufo-all-good", fileType: "png", tags: ["core", "happy", "approve"] },
  { id: "bufo-amaze", fileType: "png", tags: ["core", "happy"] },
  { id: "bufo-alarma", fileType: "gif", tags: ["core", "panic", "animated"] },
  { id: "bufo-awkward-smile", fileType: "png", tags: ["core", "happy"] },
  { id: "bufo-back-pat", fileType: "png", tags: ["core", "happy"] },
  { id: "bufo-angry", fileType: "png", tags: ["core", "panic"] },
  { id: "bufo-cool", fileType: "png", tags: ["core", "happy"] },
  { id: "bufo-cry", fileType: "png", tags: ["core", "sad"] },
] as const;

export type BufoImageFetchResult =
  | { ok: true; bytes: Uint8Array; contentType: string; cacheHit: boolean }
  | { ok: false; status: 404 | 502; reason: string };

export interface BufoPackServiceOptions {
  /** Directory where `bufo-data.json` and `images/` are cached. */
  cacheDir: string;
  now?: () => number;
  refreshIntervalMs?: number;
  failureBackoffMs?: number;
  guardOptions?: GuardOptions;
  log?: { warn(message: string): void };
}

function mimeForFileType(fileType: string): string {
  switch (fileType.toLowerCase()) {
    case "png":
      return "image/png";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "avif":
      return "image/avif";
    default:
      return "application/octet-stream";
  }
}

function isAllowedImageContentType(raw: string | null): string | null {
  if (!raw) return null;
  const mime = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!mime.startsWith("image/") || mime === "image/svg+xml") return null;
  return mime;
}

function buildManifest(tags: readonly string[], entries: readonly BufoManifestEntry[]): BufoManifest {
  const byId = new Map<string, BufoManifestEntry>();
  const deduped: BufoManifestEntry[] = [];
  for (const entry of entries) {
    if (byId.has(entry.id)) continue;
    byId.set(entry.id, entry);
    deduped.push(entry);
  }
  return { tags, bufos: deduped, byId };
}

export function parseBufoManifest(raw: unknown): BufoManifest | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as { tags?: unknown; bufos?: unknown };
  if (!Array.isArray(obj.bufos)) return null;

  const parsedEntries: BufoManifestEntry[] = [];
  const seenTags = new Set<string>();
  const tags: string[] = [];

  if (Array.isArray(obj.tags)) {
    for (const tag of obj.tags) {
      if (typeof tag !== "string") continue;
      const clean = tag.trim();
      if (clean && !seenTags.has(clean)) {
        seenTags.add(clean);
        tags.push(clean);
      }
    }
  }

  for (const item of obj.bufos) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { id?: unknown; fileType?: unknown; tags?: unknown };
    if (typeof rec.id !== "string" || typeof rec.fileType !== "string") continue;
    const id = rec.id.trim();
    if (!id || id.length > 126 || INVALID_ID_CHARS.test(id) || id.includes("..")) continue;
    const fileType = rec.fileType.trim().toLowerCase();
    if (!ALLOWED_FILE_TYPES.has(fileType)) continue;
    const entryTags: string[] = [];
    if (Array.isArray(rec.tags)) {
      for (const tag of rec.tags) {
        if (typeof tag !== "string") continue;
        const clean = tag.trim();
        if (clean) {
          entryTags.push(clean);
          if (!seenTags.has(clean)) {
            seenTags.add(clean);
            tags.push(clean);
          }
        }
      }
    }
    parsedEntries.push({ id, fileType, tags: entryTags });
  }

  if (parsedEntries.length === 0) return null;
  return buildManifest(tags, parsedEntries);
}

const FALLBACK_MANIFEST: BufoManifest = buildManifest(
  ["core", "approve", "happy", "panic", "animated", "sad"],
  FALLBACK_BUFO_ENTRIES,
);

async function writeFileAtomic(targetPath: string, data: Uint8Array | string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(tmpPath, data);
    await rename(tmpPath, targetPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

async function readResponseBytesWithLimit(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    return buf.byteLength <= maxBytes ? buf : null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function fetchWithRedirects(
  initialUrl: URL,
  accept: string,
  guardOptions?: GuardOptions,
): Promise<Response> {
  let url = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await guardedFetch(
      url,
      {
        method: "GET",
        headers: { accept },
        body: null,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      },
      guardOptions,
    );
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location || hop === MAX_REDIRECTS) return response;
      await response.body?.cancel().catch(() => {});
      url = new URL(location, url);
      if (url.protocol !== "https:") {
        throw new Error(`Refusing non-HTTPS redirect to ${url.protocol}`);
      }
      continue;
    }
    return response;
  }
  throw new Error("Too many redirects");
}

export function bufoImageCachePath(cacheDir: string, id: string, fileType: string): string {
  const hash = createHash("sha256").update(id).digest("hex");
  return join(cacheDir, "images", `${hash}.${fileType.toLowerCase()}`);
}

export class BufoPackService {
  private readonly cacheDir: string;
  private readonly manifestPath: string;
  private readonly now: () => number;
  private readonly refreshIntervalMs: number;
  private readonly failureBackoffMs: number;
  private readonly guardOptions?: GuardOptions;
  private readonly log?: { warn(message: string): void };

  private manifest: BufoManifest | null = null;
  private manifestExpiresAt = 0;
  private inflightManifest: Promise<BufoManifest> | null = null;
  private inflightImages = new Map<string, Promise<BufoImageFetchResult>>();

  constructor(options: BufoPackServiceOptions) {
    this.cacheDir = options.cacheDir;
    this.manifestPath = join(options.cacheDir, "bufo-data.json");
    this.now = options.now ?? Date.now;
    this.refreshIntervalMs = options.refreshIntervalMs ?? BUFO_REFRESH_INTERVAL_MS;
    this.failureBackoffMs = options.failureBackoffMs ?? BUFO_FAILURE_BACKOFF_MS;
    this.guardOptions = options.guardOptions;
    this.log = options.log;
  }

  /** Load the Bufo manifest from memory, disk cache (<24h), network, or built-in fallback. */
  async getManifest(): Promise<BufoManifest> {
    if (this.manifest && this.now() < this.manifestExpiresAt) {
      return this.manifest;
    }
    if (this.inflightManifest) {
      return this.inflightManifest;
    }
    this.inflightManifest = this.loadManifest().finally(() => {
      this.inflightManifest = null;
    });
    return this.inflightManifest;
  }

  /** Return Bufo entries formatted for the `reaction_packs` RPC. */
  async listPackEntries(): Promise<BufoPackEntry[]> {
    const manifest = await this.getManifest();
    return manifest.bufos.map((entry) => ({
      id: entry.id,
      shortcode: `:${entry.id}:`,
      tags: [...entry.tags],
      imageUrl: bufoImageUrl(entry.id),
    }));
  }

  /** Serve a Bufo image by exact manifest ID, downloading and caching on disk on cache miss. */
  async getImage(id: string): Promise<BufoImageFetchResult> {
    if (!id) return { ok: false, status: 404, reason: "Missing Bufo id." };
    const manifest = await this.getManifest();
    const entry = manifest.byId.get(id);
    if (!entry) {
      return { ok: false, status: 404, reason: "Unknown Bufo id." };
    }

    const cachePath = bufoImageCachePath(this.cacheDir, entry.id, entry.fileType);
    try {
      const cached = await readFile(cachePath);
      return {
        ok: true,
        bytes: new Uint8Array(cached.buffer, cached.byteOffset, cached.byteLength),
        contentType: mimeForFileType(entry.fileType),
        cacheHit: true,
      };
    } catch {
      // Cache miss — download below.
    }

    const inflight = this.inflightImages.get(entry.id);
    if (inflight) return inflight;

    const promise = this.downloadAndCacheImage(entry, cachePath).finally(() => {
      this.inflightImages.delete(entry.id);
    });
    this.inflightImages.set(entry.id, promise);
    return promise;
  }

  private async readDiskManifest(): Promise<{ manifest: BufoManifest; mtimeMs: number } | null> {
    try {
      const [info, rawText] = await Promise.all([
        stat(this.manifestPath),
        readFile(this.manifestPath, "utf8"),
      ]);
      const parsed = parseBufoManifest(JSON.parse(rawText));
      if (!parsed) return null;
      return { manifest: parsed, mtimeMs: info.mtimeMs };
    } catch {
      return null;
    }
  }

  private async loadManifest(): Promise<BufoManifest> {
    const disk = await this.readDiskManifest();
    const currentNow = this.now();
    if (disk && currentNow - disk.mtimeMs < this.refreshIntervalMs) {
      this.manifest = disk.manifest;
      this.manifestExpiresAt = disk.mtimeMs + this.refreshIntervalMs;
      return disk.manifest;
    }

    try {
      const response = await fetchWithRedirects(
        new URL(BUFO_DATA_URL),
        "application/json",
        this.guardOptions,
      );
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const bytes = await readResponseBytesWithLimit(response, MAX_BUFO_MANIFEST_BYTES);
      if (!bytes) {
        throw new Error("Bufo manifest exceeded size limit.");
      }
      const text = new TextDecoder().decode(bytes);
      const parsed = parseBufoManifest(JSON.parse(text));
      if (!parsed) {
        throw new Error("Bufo manifest JSON was invalid or empty.");
      }
      await writeFileAtomic(this.manifestPath, text).catch((err) => {
        this.log?.warn(`Failed to write Bufo manifest cache: ${err instanceof Error ? err.message : String(err)}`);
      });
      this.manifest = parsed;
      this.manifestExpiresAt = this.now() + this.refreshIntervalMs;
      return parsed;
    } catch (error) {
      this.log?.warn(`Failed to refresh Bufo manifest: ${error instanceof Error ? error.message : String(error)}`);
      const fallback = disk?.manifest ?? this.manifest ?? FALLBACK_MANIFEST;
      this.manifest = fallback;
      this.manifestExpiresAt = this.now() + this.failureBackoffMs;
      return fallback;
    }
  }

  private async downloadAndCacheImage(
    entry: BufoManifestEntry,
    cachePath: string,
  ): Promise<BufoImageFetchResult> {
    const encoded = `${encodeURIComponent(entry.id)}.${entry.fileType}`;
    const smolUrl = new URL(`${BUFO_SMOL_BASE_URL}/${encoded}`);
    const fullUrl = new URL(`${BUFO_FULL_BASE_URL}/${encoded}`);

    let response: Response;
    try {
      response = await fetchWithRedirects(smolUrl, "image/*", this.guardOptions);
      if (response.status === 404) {
        await response.body?.cancel().catch(() => {});
        response = await fetchWithRedirects(fullUrl, "image/*", this.guardOptions);
      }
    } catch (error) {
      this.log?.warn(`Failed to fetch Bufo image "${entry.id}": ${error instanceof Error ? error.message : String(error)}`);
      return { ok: false, status: 502, reason: "Failed to fetch Bufo image." };
    }

    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, status: 404, reason: "Bufo image not found upstream." };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, status: 502, reason: `Upstream returned HTTP ${response.status}.` };
    }

    const contentType = isAllowedImageContentType(response.headers.get("content-type"));
    if (!contentType) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, status: 502, reason: "Upstream response was not an image." };
    }

    const bytes = await readResponseBytesWithLimit(response, MAX_BUFO_IMAGE_BYTES);
    if (!bytes || bytes.byteLength === 0) {
      return { ok: false, status: 502, reason: "Bufo image was empty or exceeded 2 MB." };
    }

    await writeFileAtomic(cachePath, bytes).catch((err) => {
      this.log?.warn(`Failed to cache Bufo image "${entry.id}": ${err instanceof Error ? err.message : String(err)}`);
    });

    return { ok: true, bytes, contentType, cacheHit: false };
  }
}
