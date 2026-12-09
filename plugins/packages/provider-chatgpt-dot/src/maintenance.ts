import { CHATGPT_DOT_MODEL_ID, CHATGPT_DOT_MODEL_NAME } from "./acp-bridge.js";

export interface LocalBridgeHealthPayload {
  ok: boolean;
  listening: boolean;
  port: number;
  publicBaseUrl: string;
  activeSubscriptions: number;
  subscriptions: Array<{ id: string; channel: string; expiresAt: string }>;
}

export interface ChatgptDotProviderHealthResult {
  supported: true;
  health: {
    status: "ready" | "not_installed" | "unauthenticated" | "unknown";
    statusMessage: string | null;
    accountEmail: string | null;
    planLabel: string | null;
    installedVersion: string | null;
    minimumSupportedVersion: string | null;
    canInstall: boolean;
    canUpdate: boolean;
    loginCommand: string | null;
  };
}

export interface ChatgptDotHealthOptions {
  bridgeUrl?: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function getChatgptDotModelListResult() {
  return {
    models: [
      {
        id: CHATGPT_DOT_MODEL_ID,
        model: CHATGPT_DOT_MODEL_ID,
        displayName: CHATGPT_DOT_MODEL_NAME,
        description: "Personal OpenAI ChatGPT Dot via MCP Events",
        reasoningDiscovery: "known" as const,
        supportedReasoningEfforts: [
          {
            reasoningEffort: "medium" as const,
            label: "Default",
            description: "ChatGPT Dot manages its own reasoning.",
          },
        ],
        defaultReasoningEffort: "medium" as const,
        isDefault: true,
      },
    ],
    selectedOnlyModels: [],
  };
}

export async function getChatgptDotHealth(
  options: ChatgptDotHealthOptions = {},
): Promise<ChatgptDotProviderHealthResult> {
  const bridgeUrl = (
    options.bridgeUrl ??
    process.env.BB_DOT_BRIDGE_URL ??
    "http://127.0.0.1:8765"
  ).replace(/\/+$/u, "");
  const apiKey = options.apiKey ?? process.env.BB_DOT_BRIDGE_API_KEY ?? "";
  const fetchImpl = options.fetchImpl ?? fetch;

  try {
    const response = await fetchImpl(`${bridgeUrl}/local/health`, {
      method: "GET",
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
    });

    if (!response.ok) {
      return {
        supported: true,
        health: {
          status: "unknown",
          statusMessage: `Local ChatGPT Dot bridge returned HTTP ${response.status}.`,
          accountEmail: null,
          planLabel: null,
          installedVersion: "0.1.0",
          minimumSupportedVersion: null,
          canInstall: false,
          canUpdate: false,
          loginCommand: null,
        },
      };
    }

    const payload = (await response.json()) as Partial<LocalBridgeHealthPayload>;
    const count =
      typeof payload.activeSubscriptions === "number"
        ? payload.activeSubscriptions
        : 0;
    const port = typeof payload.port === "number" ? payload.port : 8765;

    if (count > 0) {
      return {
        supported: true,
        health: {
          status: "ready",
          statusMessage: `Connected (${count} active Dot subscription${count === 1 ? "" : "s"})`,
          accountEmail: null,
          planLabel: "MCP Events",
          installedVersion: "0.1.0",
          minimumSupportedVersion: null,
          canInstall: false,
          canUpdate: false,
          loginCommand: null,
        },
      };
    }

    return {
      supported: true,
      health: {
        status: "unauthenticated",
        statusMessage: `Bridge listening on 127.0.0.1:${port}; waiting for ChatGPT Dot subscription.`,
        accountEmail: null,
        planLabel: "MCP Events",
        installedVersion: "0.1.0",
        minimumSupportedVersion: null,
        canInstall: false,
        canUpdate: false,
        loginCommand: null,
      },
    };
  } catch {
    return {
      supported: true,
      health: {
        status: "unknown",
        statusMessage: `Local ChatGPT Dot bridge is not reachable at ${bridgeUrl}.`,
        accountEmail: null,
        planLabel: null,
        installedVersion: "0.1.0",
        minimumSupportedVersion: null,
        canInstall: false,
        canUpdate: false,
        loginCommand: null,
      },
    };
  }
}
