import { z } from "zod";
import type { JsonValue } from "./generated/codex-app-server/schema/serde_json/JsonValue.js";
import type { CodexAppServerConnection } from "./bridge/app-server-connection.js";

export const CODEX_READ_ONLY_TOOLS_OFF_CONFIG: {
  readonly [key: string]: JsonValue;
} = {
  "features.apps": false,
  "features.plugins": false,
  "features.tool_suggest": false,
  "features.goals": false,
  "features.image_generation": false,
};

const MCP_SERVER_NAME = /^[A-Za-z0-9_:@/-]+$/;
const CONFIG_READ_TIMEOUT_MS = 10_000;

const configReadResultSchema = z.object({
  config: z.object({
    mcp_servers: z.record(z.string(), z.unknown()).nullish(),
  }),
});

export class ReadOnlyMcpServersError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReadOnlyMcpServersError";
  }
}

export function forkReadOnlyMcpServersOffConfig(names: readonly string[]): {
  [key: string]: JsonValue;
} {
  const config: { [key: string]: JsonValue } = {};
  for (const name of names) {
    if (!MCP_SERVER_NAME.test(name)) {
      throw new ReadOnlyMcpServersError(
        `This read-only thread can't start: Codex's MCP server "${name}" has a name that can't be turned off for one thread.`,
      );
    }
    config[`mcp_servers.${name}.enabled`] = false;
  }
  return config;
}

export async function forkReadOnlyCodexConfig(
  connection: Pick<CodexAppServerConnection, "request">,
  cwd: string,
  options: { readOnlySandbox?: boolean | null } | undefined,
  config: { [key in string]?: JsonValue } | null | undefined,
): Promise<{ [key in string]?: JsonValue } | undefined> {
  if (options?.readOnlySandbox !== true) return config ?? undefined;
  let names: string[];
  try {
    const result = await connection.request({
      method: "config/read",
      params: { cwd },
      resultSchema: configReadResultSchema,
      timeoutMs: CONFIG_READ_TIMEOUT_MS,
    });
    names = Object.keys(result.config.mcp_servers ?? {});
  } catch (error) {
    throw new ReadOnlyMcpServersError(
      `This read-only thread can't start: Codex's MCP servers couldn't be read (${error instanceof Error ? error.message : String(error)}).`,
    );
  }
  return { ...config, ...forkReadOnlyMcpServersOffConfig(names) };
}
