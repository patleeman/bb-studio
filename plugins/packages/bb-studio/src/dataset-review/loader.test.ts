import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadDataset } from "./loader";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-dataset-review-loader-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("dataset-review loader", () => {
  it("parses JSONL files and caps rows at limit", () => {
    const dir = makeTempDir();
    const file = join(dir, "evals.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({ id: "r1", prompt: "Summarize", output: "Short summary" }),
        "",
        JSON.stringify({ id: "r2", prompt: "Translate", output: "Bonjour" }),
        JSON.stringify({ id: "r3", prompt: "Explain", output: "Details" }),
      ].join("\n"),
      "utf8",
    );

    const loaded = loadDataset({ reviewId: "rev_0123456789abcdef", path: file, limit: 2 });
    expect(loaded.title).toBe("evals");
    expect(loaded.stage).toBe("single");
    expect(loaded.gradingMode).toBe("binary");
    expect(loaded.rows).toHaveLength(2);
    expect(loaded.rows.map((r) => r.id)).toEqual(["r1", "r2"]);
    expect(loaded.rows[0]?.output?.text).toBe("Short summary");
  });

  it("auto-infers pair, transcript, single, and custom stages", () => {
    const pair = loadDataset({
      reviewId: "rev_0123456789abcdef",
      rows: [{ id: "p1", chosen: "Good answer", rejected: "Bad answer" }],
    });
    expect(pair.stage).toBe("pair");
    expect(pair.gradingMode).toBe("pairwise");
    expect(pair.rows[0]?.a?.label).toBe("Chosen");
    expect(pair.rows[0]?.b?.label).toBe("Rejected");

    const leftRight = loadDataset({
      reviewId: "rev_0123456789abcdef",
      rows: [{ id: "p2", left: "One", right: "Two", modelA: "model-x", modelB: "model-y" }],
    });
    expect(leftRight.stage).toBe("pair");
    expect(leftRight.rows[0]?.a?.label).toBe("model-x");
    expect(leftRight.rows[0]?.b?.label).toBe("model-y");

    const transcript = loadDataset({
      reviewId: "rev_0123456789abcdef",
      rows: [
        {
          id: "t1",
          steps: [
            { role: "user", text: "Run tests" },
            { role: "tool", name: "bash", args: "pnpm test", error: "exit 1" },
          ],
        },
      ],
    });
    expect(transcript.stage).toBe("transcript");
    expect(transcript.gradingMode).toBe("binary");
    expect(transcript.rows[0]?.steps).toHaveLength(2);
    expect(transcript.rows[0]?.steps?.[1]?.error).toBe("exit 1");

    const custom = loadDataset({
      reviewId: "rev_0123456789abcdef",
      rows: [{ id: "c1", payload: 42 }],
      rendererHtml: "<html><body>custom</body></html>",
    });
    expect(custom.stage).toBe("custom");
    expect(custom.gradingMode).toBe("binary");
    expect(custom.rows[0]?.raw).toEqual({ id: "c1", payload: 42 });
  });

  it("loads a directory of images and registers opaque asset tokens", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "a.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(dir, "b.jpg"), Buffer.from([0xff, 0xd8, 0xff]));

    const loaded = loadDataset({ reviewId: "rev_0123456789abcdef", path: dir });
    expect(loaded.stage).toBe("single");
    expect(loaded.rows).toHaveLength(2);
    expect(Object.keys(loaded.assetMap)).toHaveLength(2);
    for (const row of loaded.rows) {
      expect(row.output?.kind).toBe("image");
      expect(row.output?.assetUrl).toMatch(/^\/api\/v1\/plugins\/studio\/http\/dataset-review\/asset\?reviewId=rev_0123456789abcdef&token=[0-9a-f]{32}$/);
    }
  });

  it("rejects path traversal, symlink escapes, and SVG assets", () => {
    const outer = makeTempDir();
    const inner = join(outer, "dataset");
    mkdirSync(inner);
    const secretPng = join(outer, "secret.png");
    writeFileSync(secretPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    // 1. Direct parent traversal
    const traversalJsonl = join(inner, "traversal.jsonl");
    writeFileSync(
      traversalJsonl,
      JSON.stringify({ id: "bad1", imageA: "../secret.png", imageB: "../secret.png" }),
      "utf8",
    );
    expect(() => loadDataset({ reviewId: "rev_0123456789abcdef", path: traversalJsonl })).toThrow(
      /escapes dataset root/i,
    );

    // 2. Symlink pointing outside rootDir
    symlinkSync(secretPng, join(inner, "link.png"));
    const symlinkJsonl = join(inner, "symlink.jsonl");
    writeFileSync(
      symlinkJsonl,
      JSON.stringify({ id: "bad2", output: "link.png" }),
      "utf8",
    );
    expect(() => loadDataset({ reviewId: "rev_0123456789abcdef", path: symlinkJsonl })).toThrow(
      /escapes dataset root/i,
    );

    // 3. Blocked SVG asset
    writeFileSync(join(inner, "vector.svg"), "<svg><script>alert(1)</script></svg>", "utf8");
    const svgJsonl = join(inner, "svg.jsonl");
    writeFileSync(
      svgJsonl,
      JSON.stringify({ id: "bad3", output: "vector.svg" }),
      "utf8",
    );
    expect(() => loadDataset({ reviewId: "rev_0123456789abcdef", path: svgJsonl })).toThrow(
      /blocked asset type/i,
    );

    // 4. In-root .png symlink pointing to .svg is rejected after realpathSync
    symlinkSync(join(inner, "vector.svg"), join(inner, "disguised.png"));
    const disguisedJsonl = join(inner, "disguised.jsonl");
    writeFileSync(
      disguisedJsonl,
      JSON.stringify({ id: "bad4", output: "disguised.png" }),
      "utf8",
    );
    expect(() => loadDataset({ reviewId: "rev_0123456789abcdef", path: disguisedJsonl })).toThrow(
      /blocked asset type/i,
    );
  });
});
