import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Value } from "typebox/value";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  FULL_PERMISSION_OPTIONS,
  type FakePiBridgeHarness,
  startFakePiBridge,
} from "./test-support.js";

// Fork (pi-open-map-schemas): open-map object schemas keep additionalProperties.

let harness: FakePiBridgeHarness;
let dumpPath: string;

beforeEach(async () => {
  harness = await startFakePiBridge({
    prefix: "bb-pi-tool-schema-fork-",
    initialize: true,
  });
  dumpPath = join(harness.workspaceDir, "tools.ndjson");
  vi.stubEnv("FAKE_PI_TOOLS_DUMP", dumpPath);
}, 30_000);

afterEach(async () => {
  await harness.teardown();
}, 30_000);

type Registered = { name: string; parameters: Record<string, unknown> };

async function register(
  dynamicTools: Array<{
    name: string;
    description: string;
    inputSchema: unknown;
  }>,
): Promise<Map<string, Registered>> {
  await harness.request(1, "thread/start", {
    threadId: "thr_schema",
    cwd: harness.workspaceDir,
    instructionMode: "append",
    options: FULL_PERMISSION_OPTIONS,
    // z.toJSONSchema output is JSON, but not typed as the request's JsonValue.
    dynamicTools: dynamicTools as never,
  });
  expect(existsSync(dumpPath)).toBe(true);
  const registered = readFileSync(dumpPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Registered);
  return new Map(registered.map((tool) => [tool.name, tool]));
}

it("keeps additionalProperties on open-map objects", async () => {
  const tools = await register([
    {
      name: "bb_maps",
      description: "Open maps.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          record: {
            type: "object",
            propertyNames: { type: "string" },
            additionalProperties: {},
          },
          open: { type: "object", additionalProperties: true },
          strings: {
            type: "object",
            additionalProperties: { type: "string" },
          },
          zodRecord: z.toJSONSchema(z.record(z.string(), z.unknown())),
        },
      },
    },
  ]);
  const parameters = tools.get("bb_maps")!.parameters as {
    additionalProperties?: unknown;
    properties: Record<string, Record<string, unknown>>;
  };
  expect(parameters.additionalProperties).toBe(false);
  expect(parameters.properties.record).toMatchObject({
    type: "object",
    additionalProperties: {},
  });
  expect(parameters.properties.open).toMatchObject({
    type: "object",
    additionalProperties: true,
  });
  expect(parameters.properties.strings).toMatchObject({
    type: "object",
    additionalProperties: { type: "string" },
  });
  expect(parameters.properties.zodRecord).toMatchObject({
    type: "object",
    additionalProperties: {},
  });
  expect(Value.Check(parameters, { record: { a: 1, b: [true] } })).toBe(true);
  expect(Value.Check(parameters, { strings: { a: "x" } })).toBe(true);
  expect(Value.Check(parameters, { strings: { a: 1 } })).toBe(false);
}, 30_000);

it("lets a studio_tool_call-shaped tool carry a call's args", async () => {
  const tools = await register([
    {
      name: "studio_tool_call",
      description: "Run one tool by its id.",
      inputSchema: z.toJSONSchema(
        z.object({
          id: z.string().min(1).max(100),
          args: z.record(z.string(), z.unknown()).optional(),
        }),
      ),
    },
  ]);
  const parameters = tools.get("studio_tool_call")!.parameters as {
    properties: Record<string, Record<string, unknown>>;
  };
  expect(parameters.properties.args).toMatchObject({
    type: "object",
    additionalProperties: {},
  });
  expect(Value.Check(parameters, { id: "pages", args: { op: "list" } })).toBe(
    true,
  );
  expect(Value.Check(parameters, { id: "pages" })).toBe(true);
  expect(Value.Check(parameters, { id: "pages", args: "list" })).toBe(false);
}, 30_000);
