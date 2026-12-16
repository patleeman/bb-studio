// BB Studio fork: `bb server export` waits for the server to build the
// archive longer than undici's default 300 s headers timeout.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Command } from "commander";
import { getGlobalDispatcher } from "undici";
import { makeTempDir } from "@bb/test-helpers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerServerCommands } from "../commands/server.js";
import {
  endServerExportTimeout,
  parseServerExportTimeout,
  withServerExportTimeout,
} from "../commands/server-export-timeout.fork.js";

const ARCHIVE = Buffer.concat([
  Buffer.from([0x1f, 0x8b]),
  Buffer.alloc(4096, 7),
]);

let server: Server | null = null;

async function slowServer(delayMs: number): Promise<string> {
  server = createServer((request, response) => {
    request.resume();
    setTimeout(() => {
      response.writeHead(200, {
        "content-type": "application/gzip",
        "content-length": String(ARCHIVE.length),
        "x-bb-archive-sha256": createHash("sha256")
          .update(ARCHIVE)
          .digest("hex"),
      });
      response.end(ARCHIVE);
    }, delayMs);
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

vi.mock("../cli-error-log.js", () => ({ appendCliErrorLogEntry: () => {} }));

afterEach(async () => {
  endServerExportTimeout();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (server !== null) {
    server.closeAllConnections();
    await new Promise((resolve) => server!.close(resolve));
    server = null;
  }
});

describe("server export timeout", () => {
  it("parses seconds and refuses anything else", () => {
    expect(parseServerExportTimeout("1800")).toBe(1_800_000);
    expect(parseServerExportTimeout("0.5")).toBe(500);
    expect(parseServerExportTimeout("0.001")).toBe(1);
    for (const bad of ["0", "-1", "abc", "", "0.0001", "Infinity"]) {
      expect(() => parseServerExportTimeout(bad)).toThrow(/seconds/u);
    }
  });

  it("sets how long a request may wait for its response headers, then restores the dispatcher", async () => {
    const url = await slowServer(1200);
    const before = getGlobalDispatcher();
    await expect(
      withServerExportTimeout(300, () => fetch(url, { method: "POST" })),
    ).rejects.toMatchObject({
      cause: { name: "HeadersTimeoutError", code: "UND_ERR_HEADERS_TIMEOUT" },
    });
    expect(getGlobalDispatcher()).toBe(before);
    const response = await withServerExportTimeout(5000, () =>
      fetch(url, { method: "POST" }),
    );
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(ARCHIVE);
    expect(getGlobalDispatcher()).toBe(before);
  });

  it("bb server export --timeout waits for a slow server and writes the archive", async () => {
    const url = await slowServer(1200);
    const before = getGlobalDispatcher();
    const outPath = join(await makeTempDir(), "server.tar.gz");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const program = new Command().exitOverride();
    registerServerCommands(program.enablePositionalOptions(), () => url);
    await program.parseAsync([
      "node",
      "bb",
      "server",
      "export",
      "--out",
      outPath,
      "--timeout",
      "5",
    ]);
    expect(await readFile(outPath)).toEqual(ARCHIVE);
    expect(getGlobalDispatcher()).toBe(before);
  });

  it("bb server export --timeout fails when the server takes longer", async () => {
    const url = await slowServer(1200);
    const outPath = join(await makeTempDir(), "server.tar.gz");
    vi.stubEnv("BB_DATA_DIR", await makeTempDir());
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation((line: unknown) => {
      errors.push(String(line));
    });
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit:${String(code)}`);
    });
    const program = new Command().exitOverride();
    registerServerCommands(program.enablePositionalOptions(), () => url);
    await expect(
      program.parseAsync([
        "node",
        "bb",
        "server",
        "export",
        "--out",
        outPath,
        "--timeout",
        "0.3",
      ]),
    ).rejects.toThrow("process.exit:1");
    expect(errors.join("\n")).toMatch(/^Error: .*(?:timeout|fetch failed)/imu);
    await expect(readFile(outPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
