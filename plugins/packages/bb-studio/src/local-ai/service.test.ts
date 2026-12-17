import { describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import {
  completeViaLocalAi,
  hasLocalAiText,
  parseLocalAiBaseUrl,
  registerLocalAiService,
  transcribeViaLocalAi,
} from "./service";

describe("local-ai service", () => {
  it("accepts loopback HTTP and any HTTPS base URLs, rejecting non-loopback HTTP", () => {
    expect(parseLocalAiBaseUrl("http://127.0.0.1:4000/v1/")).toBe("http://127.0.0.1:4000/v1");
    expect(parseLocalAiBaseUrl("http://localhost:4000/v1")).toBe("http://localhost:4000/v1");
    expect(parseLocalAiBaseUrl("https://gw.example.com/v1/")).toBe("https://gw.example.com/v1");
    expect(parseLocalAiBaseUrl("http://example.com/v1")).toBeNull();
    expect(parseLocalAiBaseUrl("")).toBeNull();
  });

  it("calls /chat/completions and extracts trimmed assistant text", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("http://127.0.0.1:4000/v1/chat/completions");
      expect(JSON.parse(String(init?.body))).toEqual({
        model: "decision",
        messages: [{ role: "user", content: "Title this thread" }],
        stream: false,
      });
      return new Response(JSON.stringify({ choices: [{ message: { content: "  Fix login bug  " } }] }), { status: 200 });
    }) as unknown as typeof fetch;

    const settings = { localAiEndpoint: "http://127.0.0.1:4000/v1/", localAiTextModel: "decision" };
    expect(hasLocalAiText(settings)).toBe(true);
    const out = await completeViaLocalAi(settings, "Title this thread", { fetchImpl: fetchMock });
    expect(out).toEqual({ text: "Fix login bug", via: "local-gateway/decision" });
  });

  it("calls /audio/transcriptions with multipart file, model, and optional prompt hint", async () => {
    let seenModel: FormDataEntryValue | null = null;
    let seenPrompt: FormDataEntryValue | null = null;
    let seenFileName: string | null = null;
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("http://127.0.0.1:4000/v1/audio/transcriptions");
      const form = init?.body as FormData;
      seenModel = form.get("model");
      seenPrompt = form.get("prompt");
      seenFileName = (form.get("file") as File)?.name ?? null;
      return new Response(JSON.stringify({ text: "  Ship v1.0.39 tonight  " }), { status: 200 });
    }) as unknown as typeof fetch;

    const audio = new File([new Uint8Array([1, 2, 3])], "clip.webm", { type: "audio/webm" });
    const text = await transcribeViaLocalAi(
      { localAiEndpoint: "http://127.0.0.1:4000/v1", localAiTranscribeModel: "transcribe" },
      audio,
      { hint: "BB Studio", fetchImpl: fetchMock },
    );
    expect(text).toBe("Ship v1.0.39 tonight");
    expect(seenModel).toBe("transcribe");
    expect(seenPrompt).toBe("BB Studio");
    expect(seenFileName).toBe("clip.webm");
  });

  it("registers local-gateway with BB experimental_aiServices and reports ready only when configured", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "studio" });
    let settings: Record<string, unknown> = { localAiEndpoint: "", localAiTextModel: "", localAiTranscribeModel: "" };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "Short title" } }] }), { status: 200 })) as unknown as typeof fetch;

    registerLocalAiService(bb, () => settings, fetchMock);
    expect(harness.registrations.aiServiceRegistrations).toHaveLength(1);
    const service = harness.registrations.aiServiceRegistrations[0]!;
    expect(service.id).toBe("local-gateway");

    expect(await service.status?.()).toEqual({
      ready: false,
      message: "Set Local AI gateway URL in Studio Settings → Advanced.",
    });

    settings = { localAiEndpoint: "http://127.0.0.1:4000/v1", localAiTextModel: "decision", localAiTranscribeModel: "" };
    expect(await service.status?.()).toEqual({ ready: true });
    expect(await service.complete?.("Name this", { signal: new AbortController().signal })).toBe("Short title");

    harness.lifecycle.dispose();
  });
});
