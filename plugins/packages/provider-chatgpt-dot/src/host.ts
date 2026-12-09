import { experimental_defineProviderBridge } from "@get-bb/plugin-sdk/provider-bridge";
import {
  type AcpDialect,
  experimental_acpProviderBridge,
  experimental_registerAcpDialect,
} from "@get-bb/plugin-sdk/provider-bridge/acp";
import { z } from "zod";
import { runAcpStdioBridge } from "./acp-bridge.js";
import { CHATGPT_DOT_DIALECT_ID } from "./declaration.js";
import {
  getChatgptDotHealth,
  getChatgptDotModelListResult,
} from "./maintenance.js";

const CHATGPT_DOT_ACP_DIALECT: AcpDialect = {
  id: CHATGPT_DOT_DIALECT_ID,
};

experimental_registerAcpDialect(CHATGPT_DOT_ACP_DIALECT);

const providerHealthRequestSchema = z.object({
  id: z.union([z.number(), z.string()]),
  method: z.literal("provider/health"),
  params: z
    .object({
      providerOptions: z.record(z.string(), z.unknown()).optional(),
      envVars: z.record(z.string(), z.string()).optional(),
    })
    .passthrough()
    .optional(),
});

const modelListRequestSchema = z.object({
  id: z.union([z.number(), z.string()]),
  method: z.literal("model/list"),
  params: z.record(z.string(), z.unknown()).optional(),
});

function extractBridgeEnv(params?: {
  providerOptions?: Record<string, unknown>;
  envVars?: Record<string, string>;
}): { bridgeUrl?: string; apiKey?: string } {
  const launchSpec = params?.providerOptions?.acpLaunchSpec;
  const specEnv =
    launchSpec &&
    typeof launchSpec === "object" &&
    !Array.isArray(launchSpec) &&
    "env" in launchSpec &&
    launchSpec.env &&
    typeof launchSpec.env === "object" &&
    !Array.isArray(launchSpec.env)
      ? (launchSpec.env as Record<string, unknown>)
      : undefined;

  const bridgeUrl =
    (typeof params?.envVars?.BB_DOT_BRIDGE_URL === "string"
      ? params.envVars.BB_DOT_BRIDGE_URL
      : undefined) ??
    (typeof specEnv?.BB_DOT_BRIDGE_URL === "string"
      ? specEnv.BB_DOT_BRIDGE_URL
      : undefined);

  const apiKey =
    (typeof params?.envVars?.BB_DOT_BRIDGE_API_KEY === "string"
      ? params.envVars.BB_DOT_BRIDGE_API_KEY
      : undefined) ??
    (typeof specEnv?.BB_DOT_BRIDGE_API_KEY === "string"
      ? specEnv.BB_DOT_BRIDGE_API_KEY
      : undefined);

  return {
    ...(bridgeUrl ? { bridgeUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
  };
}

function writeJsonRpc(
  write: (line: string) => void,
  payload: Record<string, unknown>,
): void {
  write(`${JSON.stringify(payload)}\n`);
}

export function createChatgptDotBridgeLineHandler(deps: {
  fallback: (line: string) => void;
  write?: (line: string) => void;
  getHealth?: typeof getChatgptDotHealth;
  isClosed?: () => boolean;
}): (line: string) => void {
  const write =
    deps.write ?? ((line: string) => process.stdout.write(line));
  const getHealth = deps.getHealth ?? getChatgptDotHealth;
  const isClosed = deps.isClosed ?? (() => false);
  const safeWriteJsonRpc = (payload: Record<string, unknown>): void => {
    if (isClosed()) return;
    writeJsonRpc(write, payload);
  };

  return (line: string): void => {
    if (isClosed()) return;
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      deps.fallback(line);
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      deps.fallback(line);
      return;
    }

    const healthReq = providerHealthRequestSchema.safeParse(parsed);
    if (healthReq.success) {
      const env = extractBridgeEnv(healthReq.data.params);
      void getHealth(env)
        .then((result) => {
          safeWriteJsonRpc({
            jsonrpc: "2.0",
            id: healthReq.data.id,
            result,
          });
        })
        .catch((error: unknown) => {
          safeWriteJsonRpc({
            jsonrpc: "2.0",
            id: healthReq.data.id,
            error: {
              code: -32603,
              message: error instanceof Error ? error.message : String(error),
            },
          });
        });
      return;
    }

    const modelListReq = modelListRequestSchema.safeParse(parsed);
    if (modelListReq.success) {
      safeWriteJsonRpc({
        jsonrpc: "2.0",
        id: modelListReq.data.id,
        result: getChatgptDotModelListResult(),
      });
      return;
    }

    deps.fallback(line);
  };
}

let closed = false;
const acpBridge = experimental_acpProviderBridge;

export const experimental_providerBridge = experimental_defineProviderBridge({
  handleLine: createChatgptDotBridgeLineHandler({
    fallback: (line) => acpBridge.handleLine(line),
    isClosed: () => closed,
  }),
  onClose: () => {
    closed = true;
    acpBridge.onClose?.();
  },
  onSigterm: () => {
    closed = true;
    acpBridge.onSigterm?.();
  },
  onSigint: () => {
    closed = true;
    acpBridge.onSigint?.();
  },
});

// When launched as `node dist/host.js --acp-bridge`, run the ACP stdio bridge.
if (process.argv.includes("--acp-bridge")) {
  runAcpStdioBridge();
}
