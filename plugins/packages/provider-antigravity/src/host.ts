import { experimental_defineProviderBridge } from "@get-bb/plugin-sdk/provider-bridge";
import {
  experimental_acpProviderBridge,
  experimental_registerAcpDialect,
} from "@get-bb/plugin-sdk/provider-bridge/acp";
import { z } from "zod";
import { ANTIGRAVITY_ACP_DIALECT } from "./dialect.js";
import {
  getAntigravityInstallationRun,
  getAntigravityInstallationStatus,
} from "./maintenance.js";
import { syncAntigravitySkillsConfig } from "./skills-sync.js";

experimental_registerAcpDialect(ANTIGRAVITY_ACP_DIALECT);

const installationStatusRequestSchema = z.object({
  id: z.union([z.number(), z.string()]),
  method: z.literal("provider/installation/status"),
  params: z
    .object({
      checkUpdates: z.boolean().optional(),
    })
    .passthrough()
    .optional(),
});

const installationRunRequestSchema = z.object({
  id: z.union([z.number(), z.string()]),
  method: z.literal("provider/installation/run"),
  params: z
    .object({
      action: z.enum(["install", "update"]),
    })
    .passthrough(),
});

const skillsConfigureRequestSchema = z.object({
  method: z.literal("skills/configure"),
  params: z.object({
    roots: z.array(
      z.object({
        path: z.string(),
        skills: z.array(z.object({ name: z.string() }).passthrough()).optional(),
      }).passthrough(),
    ),
  }),
});

function writeJsonRpc(
  write: (line: string) => void,
  payload: Record<string, unknown>,
): void {
  write(`${JSON.stringify(payload)}\n`);
}

export function createAntigravityBridgeLineHandler(deps: {
  fallback: (line: string) => void;
  write?: (line: string) => void;
  getStatus?: typeof getAntigravityInstallationStatus;
  getRun?: typeof getAntigravityInstallationRun;
  syncSkills?: typeof syncAntigravitySkillsConfig;
  isClosed?: () => boolean;
}): (line: string) => void {
  const write =
    deps.write ?? ((line: string) => process.stdout.write(line));
  const getStatus = deps.getStatus ?? getAntigravityInstallationStatus;
  const getRun = deps.getRun ?? getAntigravityInstallationRun;
  const syncSkills = deps.syncSkills ?? syncAntigravitySkillsConfig;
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

    const statusReq = installationStatusRequestSchema.safeParse(parsed);
    if (statusReq.success) {
      const checkUpdates = statusReq.data.params?.checkUpdates ?? true;
      void getStatus(checkUpdates)
        .then((result) => {
          safeWriteJsonRpc({
            jsonrpc: "2.0",
            id: statusReq.data.id,
            result,
          });
        })
        .catch((error: unknown) => {
          safeWriteJsonRpc({
            jsonrpc: "2.0",
            id: statusReq.data.id,
            error: {
              code: -32603,
              message: error instanceof Error ? error.message : String(error),
            },
          });
        });
      return;
    }

    const runReq = installationRunRequestSchema.safeParse(parsed);
    if (runReq.success) {
      void getRun(runReq.data.params.action)
        .then((result) => {
          safeWriteJsonRpc({
            jsonrpc: "2.0",
            id: runReq.data.id,
            result,
          });
        })
        .catch((error: unknown) => {
          safeWriteJsonRpc({
            jsonrpc: "2.0",
            id: runReq.data.id,
            error: {
              code: -32603,
              message: error instanceof Error ? error.message : String(error),
            },
          });
        });
      return;
    }

    const skillsReq = skillsConfigureRequestSchema.safeParse(parsed);
    if (skillsReq.success) {
      syncSkills(skillsReq.data.params.roots);
    }

    deps.fallback(line);
  };
}

let closed = false;
const acpBridge = experimental_acpProviderBridge;

export const experimental_providerBridge = experimental_defineProviderBridge({
  handleLine: createAntigravityBridgeLineHandler({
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
