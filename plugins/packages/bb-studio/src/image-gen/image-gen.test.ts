import { describe, expect, it, vi } from "vitest";
import { memoryStore } from "../artifacts/test/db";
import type { BuiltinArtifacts } from "../artifacts/server";
import { ASK_READS, ON_DEMAND_EXTRAS, scopeTools, type ScopeKind } from "../tool-scope";
import { ASK_IMAGE_CAP, MAKE_IMAGE_TOOL, runMakeImage, type FetchFn } from "./index";

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const PNG_B64 = Buffer.from(PNG_BYTES).toString("base64");

function makeArtifactsHarness(): {
  artifacts: Pick<BuiltinArtifacts, "store" | "saveBytes">;
  savedIds: string[];
} {
  const { store } = memoryStore();
  const savedIds: string[] = [];
  const artifacts: Pick<BuiltinArtifacts, "store" | "saveBytes"> = {
    store,
    saveBytes(input) {
      const result = store.save({
        title: input.title,
        description: input.description,
        name: input.name,
        mime: input.mime,
        bytes: input.bytes,
        projectId: input.projectId,
        sourceThreadId: input.threadId,
        by: input.by,
      });
      savedIds.push(result.artifact.id);
      return result;
    },
  };
  return { artifacts, savedIds };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("make_image — OpenAI provider", () => {
  it("generates an image via OpenAI generations endpoint and saves a PNG artifact", async () => {
    const { artifacts } = makeArtifactsHarness();
    const fetchMock = vi.fn<FetchFn>(async () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }));

    const result = await runMakeImage(
      {
        artifacts,
        getSettings: () => ({ openaiApiKey: "sk-test-openai", imageGenProvider: "openai", imageGenOpenaiModel: "gpt-image-1" }),
        env: {},
        fetchFn: fetchMock,
      },
      { prompt: "A cozy reading nook", aspect: "landscape", quality: "high", title: "Reading Nook" },
      { threadId: "thr_1", projectId: "proj_1" },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/images/generations");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer sk-test-openai");
    expect(JSON.parse(String(init?.body))).toEqual({
      model: "gpt-image-1",
      prompt: "A cozy reading nook",
      n: 1,
      size: "1536x1024",
      quality: "high",
    });

    expect(result.provider).toBe("openai");
    expect(result.model).toBe("gpt-image-1");
    expect(result.artifacts).toHaveLength(1);
    const item = result.artifacts[0]!;
    expect(item.id).toMatch(/^art_/);
    expect(item.title).toBe("Reading Nook");
    expect(item.directive).toBe(`::artifact{id="${item.id}"}`);
    expect(result.note).toContain('::artifact{id="..."}');

    const stored = artifacts.store.get(item.id);
    expect(stored).not.toBeNull();
    expect(stored?.version.mime).toBe("image/png");
    expect(stored?.project_id).toBe("proj_1");
    expect(stored?.source_thread_id).toBe("thr_1");
    expect(new Uint8Array(artifacts.store.bytes(stored!.version.sha256)!)).toEqual(PNG_BYTES);
  });

  it("falls back to downloading when OpenAI returns a URL instead of b64_json", async () => {
    const { artifacts } = makeArtifactsHarness();
    const fetchMock = vi.fn<FetchFn>(async (input) => {
      if (String(input).includes("/v1/images/generations")) {
        return jsonResponse({ data: [{ url: "https://cdn.openai.test/img.png" }] });
      }
      return new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } });
    });

    const result = await runMakeImage(
      {
        artifacts,
        getSettings: () => ({ openaiApiKey: "sk-test" }),
        env: {},
        fetchFn: fetchMock,
      },
      { prompt: "Minimal icon", aspect: "portrait" },
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)).size).toBe("1024x1536");
    const stored = artifacts.store.get(result.artifacts[0]!.id)!;
    expect(new Uint8Array(artifacts.store.bytes(stored.version.sha256)!)).toEqual(PNG_BYTES);
  });

  it("edits an existing image artifact via OpenAI multipart edits endpoint", async () => {
    const { artifacts } = makeArtifactsHarness();
    const source = artifacts.saveBytes({
      bytes: PNG_BYTES,
      name: "base.png",
      mime: "image/png",
      title: "Base",
      projectId: "proj_1",
      threadId: "thr_1",
      by: "agent",
    });

    const fetchMock = vi.fn<FetchFn>(async () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }));
    const result = await runMakeImage(
      {
        artifacts,
        getSettings: () => ({ openaiApiKey: "sk-test" }),
        env: {},
        fetchFn: fetchMock,
      },
      { prompt: "Add warm sunlight", editFrom: source.artifact.id, aspect: "square", quality: "medium" },
      { threadId: "thr_1", projectId: "proj_1" },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/images/edits");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer sk-test");
    expect(init?.body).toBeInstanceOf(FormData);
    const form = init?.body as FormData;
    expect(form.get("model")).toBe("gpt-image-1");
    expect(form.get("prompt")).toBe("Add warm sunlight");
    expect(form.get("size")).toBe("1024x1024");
    expect(form.get("quality")).toBe("medium");
    const uploaded = form.get("image");
    expect(uploaded).toBeInstanceOf(Blob);
    expect(new Uint8Array(await (uploaded as Blob).arrayBuffer())).toEqual(PNG_BYTES);
    expect(result.artifacts).toHaveLength(1);
  });
});

describe("make_image — Google provider", () => {
  it("generates multiple images with Gemini generateContent and maps aspect ratio", async () => {
    const { artifacts } = makeArtifactsHarness();
    const fetchMock = vi.fn<FetchFn>(async () =>
      jsonResponse({
        candidates: [
          { content: { parts: [{ inlineData: { mimeType: "image/png", data: PNG_B64 } }] } },
        ],
      }),
    );

    const result = await runMakeImage(
      {
        artifacts,
        getSettings: () => ({
          geminiApiKey: "gem-key-123",
          imageGenProvider: "google",
          imageGenGoogleModel: "gemini-2.5-flash-image",
        }),
        env: {},
        fetchFn: fetchMock,
      },
      { prompt: "Mountain lake at dawn", n: 2, aspect: "landscape", title: "Lake" },
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent");
    expect((init?.headers as Record<string, string>)["x-goog-api-key"]).toBe("gem-key-123");
    expect(JSON.parse(String(init?.body))).toEqual({
      contents: [{ parts: [{ text: "Mountain lake at dawn" }] }],
      generationConfig: {
        responseModalities: ["IMAGE"],
        imageConfig: { aspectRatio: "3:2" },
      },
    });
    expect(result.provider).toBe("google");
    expect(result.model).toBe("gemini-2.5-flash-image");
    expect(result.artifacts).toHaveLength(2);
    expect(result.artifacts.map((a) => a.title)).toEqual(["Lake (1)", "Lake (2)"]);
  });

  it("edits an image artifact with Gemini by passing inlineData", async () => {
    const { artifacts } = makeArtifactsHarness();
    const source = artifacts.saveBytes({
      bytes: PNG_BYTES,
      name: "photo.png",
      mime: "image/png",
      title: "Photo",
      projectId: null,
      threadId: null,
      by: "agent",
    });

    const fetchMock = vi.fn<FetchFn>(async () =>
      jsonResponse({
        candidates: [
          { content: { parts: [{ inlineData: { mimeType: "image/png", data: PNG_B64 } }] } },
        ],
      }),
    );

    await runMakeImage(
      {
        artifacts,
        getSettings: () => ({ geminiApiKey: "gem-key-123" }),
        env: {},
        fetchFn: fetchMock,
      },
      { prompt: "Make it watercolor", provider: "google", editFrom: source.artifact.id, aspect: "portrait" },
    );

    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    expect(body.contents[0].parts).toEqual([
      { inlineData: { mimeType: "image/png", data: PNG_B64 } },
      { text: "Make it watercolor" },
    ]);
    expect(body.generationConfig.imageConfig.aspectRatio).toBe("2:3");
  });

  it("uses Imagen predict endpoint for imagen-* models and rejects editFrom", async () => {
    const { artifacts } = makeArtifactsHarness();
    const fetchMock = vi.fn<FetchFn>(async () =>
      jsonResponse({
        predictions: [
          { bytesBase64Encoded: PNG_B64, mimeType: "image/png" },
          { bytesBase64Encoded: PNG_B64, mimeType: "image/png" },
        ],
      }),
    );

    const result = await runMakeImage(
      {
        artifacts,
        getSettings: () => ({
          geminiApiKey: "gem-key-123",
          imageGenProvider: "google",
          imageGenGoogleModel: "imagen-3.0-generate-002",
        }),
        env: {},
        fetchFn: fetchMock,
      },
      { prompt: "Ceramic mug on wood table", n: 2, aspect: "square" },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/imagen-3.0-generate-002:predict");
    expect((init?.headers as Record<string, string>)["x-goog-api-key"]).toBe("gem-key-123");
    expect(JSON.parse(String(init?.body))).toEqual({
      instances: [{ prompt: "Ceramic mug on wood table" }],
      parameters: { sampleCount: 2, aspectRatio: "1:1" },
    });
    expect(result.artifacts).toHaveLength(2);

    // Rejects editFrom when an Imagen model is selected.
    await expect(
      runMakeImage(
        {
          artifacts,
          getSettings: () => ({
            geminiApiKey: "gem-key-123",
            imageGenProvider: "google",
            imageGenGoogleModel: "imagen-3.0-generate-002",
          }),
          env: {},
          fetchFn: fetchMock,
        },
        { prompt: "Change background", editFrom: result.artifacts[0]!.id },
      ),
    ).rejects.toThrow(/Gemini image model/i);
  });
});

describe("make_image — validation, keys, and Ask cap", () => {
  it("throws clear missing API key errors for both providers", async () => {
    const { artifacts } = makeArtifactsHarness();
    const fetchMock = vi.fn<FetchFn>();

    await expect(
      runMakeImage(
        { artifacts, getSettings: () => ({ imageGenProvider: "openai" }), env: {}, fetchFn: fetchMock },
        { prompt: "A cat" },
      ),
    ).rejects.toThrow(/Studio Settings → API keys/);

    await expect(
      runMakeImage(
        { artifacts, getSettings: () => ({ imageGenProvider: "google" }), env: {}, fetchFn: fetchMock },
        { prompt: "A cat" },
      ),
    ).rejects.toThrow(/Studio Settings → API keys/);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects filesystem paths and non-image artifacts in editFrom", async () => {
    const { artifacts } = makeArtifactsHarness();
    const fetchMock = vi.fn<FetchFn>();

    for (const badPath of ["/etc/passwd", "../secret.png", "./local.png", "image.png", "pg_123"]) {
      await expect(
        runMakeImage(
          { artifacts, getSettings: () => ({ openaiApiKey: "sk-test" }), env: {}, fetchFn: fetchMock },
          { prompt: "Edit this", editFrom: badPath },
        ),
      ).rejects.toThrow(/art_/);
    }

    const md = artifacts.saveBytes({
      bytes: new Uint8Array(Buffer.from("# Hello")),
      name: "notes.md",
      mime: "text/markdown",
      title: "Notes",
      projectId: null,
      threadId: null,
      by: "agent",
    });

    await expect(
      runMakeImage(
        { artifacts, getSettings: () => ({ openaiApiKey: "sk-test" }), env: {}, fetchFn: fetchMock },
        { prompt: "Edit this", editFrom: md.artifact.id },
      ),
    ).rejects.toThrow(/PNG, JPEG, or WebP/);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("enforces the per-thread 8-image cap in Ask threads without capping normal threads", async () => {
    const { artifacts } = makeArtifactsHarness();
    const askCounts = new Map<string, number>();
    const fetchMock = vi.fn<FetchFn>(async (_url, init) => {
      const n = JSON.parse(String(init?.body)).n as number;
      return jsonResponse({ data: Array.from({ length: n }, () => ({ b64_json: PNG_B64 })) });
    });

    const deps = {
      artifacts,
      getSettings: () => ({ openaiApiKey: "sk-test" }),
      isAskThread: (id: string) => id.startsWith("thr_ask"),
      askCounts,
      env: {},
      fetchFn: fetchMock,
    };

    // 4 + 4 = 8 succeeds in Ask thread
    await runMakeImage(deps, { prompt: "Batch 1", n: 4 }, { threadId: "thr_ask_1" });
    await runMakeImage(deps, { prompt: "Batch 2", n: 4 }, { threadId: "thr_ask_1" });
    expect(askCounts.get("thr_ask_1")).toBe(ASK_IMAGE_CAP);

    // 9th image is rejected before calling fetch
    const callsBefore = fetchMock.mock.calls.length;
    await expect(
      runMakeImage(deps, { prompt: "Batch 3", n: 1 }, { threadId: "thr_ask_1" }),
    ).rejects.toThrow(/at most 8 images per thread/);
    expect(fetchMock.mock.calls.length).toBe(callsBefore);

    // A separate Ask thread has its own cap
    await runMakeImage(deps, { prompt: "Other ask", n: 2 }, { threadId: "thr_ask_2" });
    expect(askCounts.get("thr_ask_2")).toBe(2);

    // Failed calls release reserved slots
    const failingFetch = vi.fn<FetchFn>(async () => new Response("server error", { status: 500 }));
    await expect(
      runMakeImage({ ...deps, fetchFn: failingFetch }, { prompt: "Will fail", n: 4 }, { threadId: "thr_ask_2" }),
    ).rejects.toThrow(/500/);
    expect(askCounts.get("thr_ask_2")).toBe(2);

    // Normal threads are not subject to the Ask cap
    for (let i = 0; i < 3; i++) {
      await runMakeImage(deps, { prompt: `Normal ${i}`, n: 4 }, { threadId: "thr_normal" });
    }
    expect(askCounts.has("thr_normal")).toBe(false);
  });

  it("scopes make_image as on-demand in normal threads and in Ask", () => {
    const full = ["pages_read", "pages_create", "studio_list_items", MAKE_IMAGE_TOOL];
    for (const kind of ["main", "conversation", "lead", "worker", "runner", "ask"] as ScopeKind[]) {
      const scope = scopeTools({
        kind,
        full,
        providerId: "acp-opencode",
        lean: false,
        deferSupported: false,
        extras: ON_DEMAND_EXTRAS,
      });
      expect(scope.loaded, kind).not.toContain(MAKE_IMAGE_TOOL);
      expect(scope.onDemand, kind).toContain(MAKE_IMAGE_TOOL);
    }
    expect(ASK_READS).toContain(MAKE_IMAGE_TOOL);
    const classifier = scopeTools({ kind: "classifier", full, providerId: "codex", lean: false, deferSupported: true });
    expect(classifier.onDemand).not.toContain(MAKE_IMAGE_TOOL);
  });
});
