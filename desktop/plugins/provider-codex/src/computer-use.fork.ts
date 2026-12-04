import type { PluginProviderOptionsContext } from "@get-bb/plugin-sdk";
import type { JsonValue } from "./generated/codex-app-server/schema/serde_json/JsonValue.js";
import { CODEX_COMPUTER_USE_SERVER_NAME } from "./mcp-elicitation-permission.js";
import { forkReadOnlySandboxRequested } from "./ask-sandbox.fork.js";
import { CODEX_READ_ONLY_TOOLS_OFF_CONFIG } from "./ask-tools.fork.js";

export const COMPUTER_USE_METADATA_KEY = "experimental_computerUse";

const COMPUTER_USE_PLUGIN = "unified-computer-use@openai-bundled";

export const CODEX_COMPUTER_USE_OFF_CONFIG: {
  readonly [key: string]: JsonValue;
} = {
  [`plugins.${COMPUTER_USE_PLUGIN}.enabled`]: false,
  [`mcp_servers.${CODEX_COMPUTER_USE_SERVER_NAME}.command`]: "/usr/bin/false",
  [`mcp_servers.${CODEX_COMPUTER_USE_SERVER_NAME}.enabled`]: false,
};

export function forkCodexProviderOptions(
  context: Pick<
    PluginProviderOptionsContext,
    "experimental_pluginMetadata" | "experimental_originPluginMetadata"
  >,
): { computerUseEnabled?: false; readOnlySandbox?: true } {
  const own = context.experimental_pluginMetadata;
  const origin = context.experimental_originPluginMetadata;
  const computerUseOff = [own, origin].some(
    (metadata) => metadata?.[COMPUTER_USE_METADATA_KEY] === false,
  );
  return {
    ...(computerUseOff ? { computerUseEnabled: false as const } : {}),
    ...(forkReadOnlySandboxRequested(own, origin)
      ? { readOnlySandbox: true as const }
      : {}),
  };
}

export function forkCodexSessionOptions(providerOptions: unknown): {
  computerUseEnabled?: false;
  readOnlySandbox?: true;
} {
  if (typeof providerOptions !== "object" || providerOptions === null)
    return {};
  return {
    ...(Reflect.get(providerOptions, "computerUseEnabled") === false
      ? { computerUseEnabled: false as const }
      : {}),
    ...(Reflect.get(providerOptions, "readOnlySandbox") === true
      ? { readOnlySandbox: true as const }
      : {}),
  };
}

export function applyForkCodexConfig(
  config: { [key in string]?: JsonValue },
  options:
    | { computerUseEnabled?: boolean; readOnlySandbox?: boolean | null }
    | undefined,
): void {
  if (options?.computerUseEnabled === false) {
    Object.assign(config, CODEX_COMPUTER_USE_OFF_CONFIG);
  }
  if (options?.readOnlySandbox === true) {
    Object.assign(config, CODEX_READ_ONLY_TOOLS_OFF_CONFIG);
  }
}
