import { mkdtempSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GuardOptions } from "../guarded-fetch";
import {
  BUFO_DATA_URL,
  BUFO_FULL_BASE_URL,
  BUFO_REFRESH_INTERVAL_MS,
  BUFO_SMOL_BASE_URL,
  BufoPackService,
  FALLBACK_BUFO_ENTRIES,
  MAX_BUFO_IMAGE_BYTES,
  bufoImageCachePath,
} from "./bufo-pack";

const tempDirs: string[] = [];

function makeTempDir(prefix = "studio-bufo-pack-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);

function makeGuard(
  handler: (url: URL) => Promise<Response> | Response,
): { guardOptions: GuardOptions; calls: string[] } {
  const calls: string[] = [];
  const guardOptions: GuardOptions = {
    resolve: async () => ["93.184.216.34"],
    transport: async (url) => {
      calls.push(url.toString());
      return handler(url);
    },
  };
  return { guardOptions, calls };
}

describe("BufoPackService", () => {
  it("fetches bufo-data.json, caches it on disk for 24h, and refreshes after 24h", async () => {
    const cacheDir = makeTempDir();
    let now = 1_700_000_000_000;
    let version = 1;

    const { guardOptions, calls } = makeGuard(async (url) => {
      expect(url.toString()).toBe(BUFO_DATA_URL);
      return new Response(
        JSON.stringify({
          tags: ["core", "approve"],
          bufos: [
            { id: "bufo-approve", fileType: "png", tags: ["core", "approve"] },
            { id: `bufo-v${version}`, fileType: "gif", tags: ["animated"] },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const service1 = new BufoPackService({
      cacheDir,
      now: () => now,
      guardOptions,
    });

    const first = await service1.getManifest();
    expect(calls).toEqual([BUFO_DATA_URL]);
    expect(first.bufos.map((b) => b.id)).toEqual(["bufo-approve", "bufo-v1"]);

    // Disk cache written
    const diskJson = JSON.parse(readFileSync(join(cacheDir, "bufo-data.json"), "utf8"));
    expect(diskJson.bufos).toHaveLength(2);
    // Align file mtime with our fake clock
    const mtimeSec = now / 1000;
    utimesSync(join(cacheDir, "bufo-data.json"), mtimeSec, mtimeSec);

    // Fresh service instance within 24h reads disk cache without network fetch
    now += 60 * 60 * 1000; // +1h
    const service2 = new BufoPackService({
      cacheDir,
      now: () => now,
      guardOptions,
    });
    const second = await service2.getManifest();
    expect(calls).toHaveLength(1);
    expect(second.bufos.map((b) => b.id)).toEqual(["bufo-approve", "bufo-v1"]);

    // After 24h, refreshes from network
    version = 2;
    now += BUFO_REFRESH_INTERVAL_MS + 1000;
    const third = await service2.getManifest();
    expect(calls).toHaveLength(2);
    expect(third.bufos.map((b) => b.id)).toEqual(["bufo-approve", "bufo-v2"]);
  });

  it("falls back to the built-in 12 core entries when offline on first boot", async () => {
    const cacheDir = makeTempDir();
    const warn = vi.fn();
    const { guardOptions } = makeGuard(async () => {
      throw new Error("network unreachable");
    });

    const service = new BufoPackService({
      cacheDir,
      guardOptions,
      log: { warn },
    });

    const entries = await service.listPackEntries();
    expect(entries).toHaveLength(FALLBACK_BUFO_ENTRIES.length);
    expect(entries.map((e) => e.id)).toContain("bufo-approve");
    expect(entries.map((e) => e.id)).toContain("bufo+1");
    expect(entries[0]).toMatchObject({
      id: "bufo+1",
      shortcode: ":bufo+1:",
      imageUrl: "/api/v1/plugins/studio/http/emoji-packs/bufo?id=bufo%2B1",
    });
    expect(warn).toHaveBeenCalled();
  });

  it("rejects unknown IDs and path-traversal attempts with 404 and zero image fetches", async () => {
    const cacheDir = makeTempDir();
    const { guardOptions, calls } = makeGuard(async (url) => {
      if (url.toString() === BUFO_DATA_URL) {
        return new Response(
          JSON.stringify({
            tags: ["core"],
            bufos: [{ id: "bufo-approve", fileType: "png", tags: ["core"] }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected fetch: ${url.toString()}`);
    });

    const service = new BufoPackService({ cacheDir, guardOptions });

    for (const badId of [
      "",
      "not-in-manifest",
      "../etc/passwd",
      "../../bufo-data.json",
      "bufo-approve/../../secret",
      "bufo-approve\0.png",
    ]) {
      const res = await service.getImage(badId);
      expect(res).toMatchObject({ ok: false, status: 404 });
    }
    expect(calls).toEqual([BUFO_DATA_URL]);
  });

  it("downloads image via guardedFetch, caches on disk, serves cache hit, and falls back from smolBufos 404 to bufos", async () => {
    const cacheDir = makeTempDir();
    const { guardOptions, calls } = makeGuard(async (url) => {
      const href = url.toString();
      if (href === BUFO_DATA_URL) {
        return new Response(
          JSON.stringify({
            tags: ["core"],
            bufos: [
              { id: "bufo+1", fileType: "png", tags: ["core"] },
              { id: "bufo-full-only", fileType: "gif", tags: ["animated"] },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (href === `${BUFO_SMOL_BASE_URL}/bufo%2B1.png`) {
        return new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (href === `${BUFO_SMOL_BASE_URL}/bufo-full-only.gif`) {
        return new Response("Not found", { status: 404 });
      }
      if (href === `${BUFO_FULL_BASE_URL}/bufo-full-only.gif`) {
        return new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/gif" } });
      }
      return new Response("Unexpected", { status: 500 });
    });

    const service = new BufoPackService({ cacheDir, guardOptions });

    // First fetch -> cache miss, downloads from smolBufos and writes disk cache
    const miss = await service.getImage("bufo+1");
    expect(miss).toEqual({
      ok: true,
      bytes: PNG_BYTES,
      contentType: "image/png",
      cacheHit: false,
    });
    expect(readFileSync(bufoImageCachePath(cacheDir, "bufo+1", "png"))).toEqual(Buffer.from(PNG_BYTES));

    // Second fetch -> cache hit, no extra network call
    const hit = await service.getImage("bufo+1");
    expect(hit).toEqual({
      ok: true,
      bytes: PNG_BYTES,
      contentType: "image/png",
      cacheHit: true,
    });
    expect(calls).toEqual([BUFO_DATA_URL, `${BUFO_SMOL_BASE_URL}/bufo%2B1.png`]);

    // smolBufos 404 -> falls back to bufos/
    const fallbackRes = await service.getImage("bufo-full-only");
    expect(fallbackRes).toEqual({
      ok: true,
      bytes: PNG_BYTES,
      contentType: "image/gif",
      cacheHit: false,
    });
    expect(calls).toContain(`${BUFO_SMOL_BASE_URL}/bufo-full-only.gif`);
    expect(calls).toContain(`${BUFO_FULL_BASE_URL}/bufo-full-only.gif`);
  });

  it("rejects non-image Content-Type, SVG responses, and images exceeding 2 MB", async () => {
    const cacheDir = makeTempDir();
    const oversized = new Uint8Array(MAX_BUFO_IMAGE_BYTES + 1);
    const { guardOptions } = makeGuard(async (url) => {
      const href = url.toString();
      if (href === BUFO_DATA_URL) {
        return new Response(
          JSON.stringify({
            tags: ["core"],
            bufos: [
              { id: "bufo-html", fileType: "png", tags: ["core"] },
              { id: "bufo-svg", fileType: "png", tags: ["core"] },
              { id: "bufo-huge", fileType: "png", tags: ["core"] },
              { id: "bufo-huge-header", fileType: "png", tags: ["core"] },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (href.includes("bufo-html")) {
        return new Response("<html>not an image</html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (href.includes("bufo-svg")) {
        return new Response("<svg></svg>", {
          status: 200,
          headers: { "content-type": "image/svg+xml" },
        });
      }
      if (href.includes("bufo-huge-header")) {
        return new Response(PNG_BYTES, {
          status: 200,
          headers: {
            "content-type": "image/png",
            "content-length": String(MAX_BUFO_IMAGE_BYTES + 100),
          },
        });
      }
      if (href.includes("bufo-huge")) {
        return new Response(oversized, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      return new Response("Not found", { status: 404 });
    });

    const service = new BufoPackService({ cacheDir, guardOptions });

    expect(await service.getImage("bufo-html")).toMatchObject({ ok: false, status: 502 });
    expect(await service.getImage("bufo-svg")).toMatchObject({ ok: false, status: 502 });
    expect(await service.getImage("bufo-huge")).toMatchObject({ ok: false, status: 502 });
    expect(await service.getImage("bufo-huge-header")).toMatchObject({ ok: false, status: 502 });
  });
});
