import type { PluginProviderDeclaration } from "@get-bb/plugin-sdk";

export const CHATGPT_DOT_PLUGIN_ID = "provider-chatgpt-dot";
export const CHATGPT_DOT_PROVIDER_ID = "chatgpt-dot";
export const CHATGPT_DOT_DIALECT_ID = "chatgpt-dot";

export interface ChatgptDotDeclarationOptions {
  bridgeCommand?: string;
  bridgeArgs: string[];
  bridgeUrl: string;
  bridgeApiKey: string;
}

export function chatgptDotProviderDeclaration(
  options: ChatgptDotDeclarationOptions,
): PluginProviderDeclaration {
  return {
    id: CHATGPT_DOT_PROVIDER_ID,
    displayName: "ChatGPT Dot",
    family: "acp",
    icon: `${CHATGPT_DOT_PLUGIN_ID}/chatgpt-dot`,
    strings: {
      signInHint:
        "Connect your ChatGPT Dot to this bridge's /mcp URL and subscribe to app.message.created.",
      expiredHint:
        "Your ChatGPT Dot subscription expired. Ask your Dot to re-subscribe to app.message.created.",
      installUrl: "https://chatgpt.com/plugins",
    },
    serviceTiers: [{ id: "default", label: "Default" }],
    experimental_visibility: "installed",
    experimental_bridgeOptions: {
      acpDialect: CHATGPT_DOT_DIALECT_ID,
      acpLaunchSpec: {
        displayName: "ChatGPT Dot",
        command: options.bridgeCommand ?? process.execPath,
        args: options.bridgeArgs,
        env: {
          ...(!options.bridgeCommand && process.env.ELECTRON_RUN_AS_NODE
            ? { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE }
            : {}),
          BB_DOT_BRIDGE_URL: options.bridgeUrl,
          BB_DOT_BRIDGE_API_KEY: options.bridgeApiKey,
        },
      },
    },
    models: { scope: "host" },
    maintenance: {
      health: true,
      usage: false,
      installation: false,
    },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      supportsManualCompaction: false,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      fork: "none",
      permissionModes: ["full"],
      reasoningLevels: ["medium"],
    },
    composerActions: [],
  };
}
