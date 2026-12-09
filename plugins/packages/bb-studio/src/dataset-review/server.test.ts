import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InstantChatLockedError } from "../ask/lock";
import { MIGRATIONS } from "../migrations";
import { setupDatasetReview } from "./server";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-dataset-review-server-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createHarness(options: {
  askThreads?: Set<string>;
  existingThreads?: Set<string>;
} = {}) {
  const sendMock = vi.fn(async () => ({ ok: true }));
  const existingThreads = options.existingThreads ?? new Set(["thr_origin"]);
  const askThreads = options.askThreads ?? new Set<string>();

  const host = createFakePluginHost({
    pluginId: "studio",
    sdk: {
      threads: {
        get: vi.fn(async ({ threadId }: { threadId: string }) =>
          existingThreads.has(threadId) ? { id: threadId } : null,
        ),
        list: vi.fn(async () => [...existingThreads].map((id) => ({ id }))),
        send: sendMock,
      },
    },
  } as never);

  const db = host.bb.storage.database();
  host.bb.storage.migrate(db, MIGRATIONS);

  const refuseAsk = vi.fn(async (threadId: string, reason: string) => {
    if (askThreads.has(threadId)) {
      throw new InstantChatLockedError(`Locked Instant chat: ${reason}`);
    }
  });

  const api = setupDatasetReview({ bb: host.bb, db, refuseAsk });
  const tools = (host.harness.registrations as unknown as {
    agentTools: Array<{ name: string; execute: (input: unknown, ctx: { threadId?: string }) => Promise<string> }>;
  }).agentTools;
  const tool = tools.find((t) => t.name === "dataset_review")!;

  const routes = (host.harness.registrations as unknown as {
    httpRoutes: Array<{ method: string; path: string; handler: (ctx: unknown) => Response | Promise<Response> }>;
  }).httpRoutes;
  const assetRoute = routes.find((r) => r.method === "GET" && r.path === "/dataset-review/asset")!;

  return { host, db, api, tool, assetRoute, sendMock, refuseAsk };
}

describe("dataset-review server", () => {
  it("creates a review via agent tool (blind defaults to true), persists verdicts, and atomically writes sidecar JSONL", async () => {
    const dir = makeTempDir();
    const datasetPath = join(dir, "pairs.jsonl");
    writeFileSync(
      datasetPath,
      [
        JSON.stringify({
          id: "row-1",
          prompt: "Compare outputs",
          a: { text: "Answer A", label: "model-alpha" },
          b: { text: "Answer B", label: "model-beta" },
          judge: { verdict: "a", rationale: "Clearer structure" },
        }),
        JSON.stringify({
          id: "row-2",
          prompt: "Second prompt",
          a: "A2",
          b: "B2",
          judge: { verdict: "a" },
        }),
      ].join("\n"),
      "utf8",
    );

    const { api, tool } = createHarness();
    const rawResult = await tool.execute(
      { path: datasetPath, title: "Pair Eval", tags: ["hallucination"] },
      { threadId: "thr_origin" },
    );
    const created = JSON.parse(rawResult) as {
      reviewId: string;
      blind: boolean;
      stage: string;
      gradingMode: string;
      rowCount: number;
      directive: string;
    };

    expect(created.reviewId).toMatch(/^rev_[0-9a-f]{16}$/);
    expect(created.blind).toBe(true);
    expect(created.stage).toBe("pair");
    expect(created.gradingMode).toBe("pairwise");
    expect(created.rowCount).toBe(2);
    expect(created.directive).toBe(`::review{id="${created.reviewId}"}`);

    const fetched = api.rpc["datasetReview.get"]({ reviewId: created.reviewId });
    expect(fetched.review?.title).toBe("Pair Eval");
    expect(fetched.review?.blind).toBe(true);
    expect(fetched.review?.tags).toEqual(["hallucination"]);

    // Save verdict + new tag + step comment
    const saved = api.rpc["datasetReview.saveVerdict"]({
      reviewId: created.reviewId,
      rowId: "row-1",
      verdict: "b",
      tags: ["hallucination", "formatting"],
      comment: "B followed constraints better",
      stepComments: [{ stepIndex: 1, text: "Missed edge case", createdAt: 1000 }],
    });
    expect(saved.verdict.verdict).toBe("b");
    expect(saved.tags).toEqual(["hallucination", "formatting"]);

    // Verify sidecar JSONL was written atomically
    const sidecar = `${datasetPath}.reviews.jsonl`;
    expect(existsSync(sidecar)).toBe(true);
    const lines = readFileSync(sidecar, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0]!) as { rowId: string; verdict: string; tags: string[]; comment: string };
    expect(record.rowId).toBe("row-1");
    expect(record.verdict).toBe("b");
    expect(record.tags).toEqual(["hallucination", "formatting"]);
    expect(record.comment).toBe("B followed constraints better");

    // Toggle blind mode
    const blindRes = api.rpc["datasetReview.setBlind"]({ reviewId: created.reviewId, blind: false });
    expect(blindRes.blind).toBe(false);

    // List reviews
    const listed = api.rpc["datasetReview.list"]({ limit: 10 });
    expect(listed.reviews).toHaveLength(1);
    expect(listed.reviews[0]?.reviewedCount).toBe(1);
    expect(listed.reviews[0]?.judgeComparedCount).toBe(1);
    expect(listed.reviews[0]?.agreedCount).toBe(0);
  });

  it("sends structured Markdown feedback to the originating thread and refuses Ask threads", async () => {
    const { api, tool, sendMock } = createHarness({
      askThreads: new Set(["thr_ask"]),
      existingThreads: new Set(["thr_origin", "thr_ask"]),
    });

    const created = JSON.parse(
      await tool.execute(
        {
          title: "Transcript Audit",
          rows: [
            {
              id: "tr-1",
              steps: [{ role: "assistant", text: "Done" }],
              judge: { verdict: "pass" },
            },
          ],
        },
        { threadId: "thr_origin" },
      ),
    ) as { reviewId: string };

    api.rpc["datasetReview.saveVerdict"]({
      reviewId: created.reviewId,
      rowId: "tr-1",
      verdict: "fail",
      tags: ["tool-error"],
      comment: "Wrong tool output",
      stepComments: [{ stepIndex: 0, text: "Ignored exit code", createdAt: 2000 }],
    });

    // Refuses locked Ask thread
    await expect(
      api.rpc["datasetReview.sendFeedback"]({ reviewId: created.reviewId, threadId: "thr_ask" }),
    ).rejects.toBeInstanceOf(InstantChatLockedError);

    // Refuses missing thread
    await expect(
      api.rpc["datasetReview.sendFeedback"]({ reviewId: created.reviewId, threadId: "thr_missing" }),
    ).rejects.toThrow(/does not exist/i);

    // Succeeds for originating thread
    const sent = await api.rpc["datasetReview.sendFeedback"]({ reviewId: created.reviewId });
    expect(sent.sent).toBe(true);
    expect(sent.threadId).toBe("thr_origin");
    expect(sent.summary).toContain("## Dataset Review: Transcript Audit");
    expect(sent.summary).toContain("Reviewed: **1/1**");
    expect(sent.summary).toContain("Judge agreement: **0%** (0/1)");
    expect(sent.summary).toContain("`tool-error`: 1");
    expect(sent.summary).toContain("@step #1: Ignored exit code");
    expect(sendMock).toHaveBeenCalledTimes(1);
  });

  it("validates opaque asset tokens and sets nosniff + sandbox CSP headers", async () => {
    const dir = makeTempDir();
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    writeFileSync(join(dir, "sample.png"), pngBytes);
    writeFileSync(join(dir, "card.html"), "<h1>Hello</h1>", "utf8");
    const jsonl = join(dir, "visual.jsonl");
    writeFileSync(
      jsonl,
      JSON.stringify({ id: "v1", a: "sample.png", b: "card.html" }),
      "utf8",
    );

    const { api, tool, assetRoute } = createHarness();
    const created = JSON.parse(await tool.execute({ path: jsonl }, { threadId: "thr_origin" })) as {
      reviewId: string;
    };
    const review = api.rpc["datasetReview.get"]({ reviewId: created.reviewId }).review!;
    const aUrl = new URL(review.rows[0]!.a!.assetUrl!, "http://localhost");
    const bUrl = new URL(review.rows[0]!.b!.assetUrl!, "http://localhost");

    const makeCtx = (params: Record<string, string>) => ({
      req: { query: (key: string) => params[key] },
      text: (body: string, status = 200) => new Response(body, { status }),
    });

    // Valid image token
    const imgRes = await assetRoute.handler(
      makeCtx({ reviewId: aUrl.searchParams.get("reviewId")!, token: aUrl.searchParams.get("token")! }),
    );
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get("content-type")).toBe("image/png");
    expect(imgRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(imgRes.headers.get("content-security-policy")).toContain("sandbox");

    // Valid HTML token
    const htmlRes = await assetRoute.handler(
      makeCtx({ reviewId: bUrl.searchParams.get("reviewId")!, token: bUrl.searchParams.get("token")! }),
    );
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(htmlRes.headers.get("content-security-policy")).toBe("sandbox");

    // Invalid token rejected with 404
    const badToken = await assetRoute.handler(
      makeCtx({ reviewId: created.reviewId, token: "0".repeat(32) }),
    );
    expect(badToken.status).toBe(404);

    // Arbitrary path rejected with 404
    const badPath = await assetRoute.handler(
      makeCtx({ reviewId: created.reviewId, token: "../sample.png" }),
    );
    expect(badPath.status).toBe(404);
  });
});
