import type { ForkProviderOptionsContext } from "@get-bb/plugin-sdk";
import type { SandboxPolicy } from "./generated/codex-app-server/schema/v2/SandboxPolicy.js";
import type { ApprovalsReviewer } from "./generated/codex-app-server/schema/v2/ApprovalsReviewer.js";

export const SANDBOX_METADATA_KEY = "experimental_sandbox";

const READ_ONLY_POLICY: SandboxPolicy = {
  type: "readOnly",
  networkAccess: false,
};

type Metadata = ForkProviderOptionsContext["experimental_pluginMetadata"];

export function forkReadOnlySandboxRequested(...sources: Metadata[]): boolean {
  return sources.some(
    (metadata) => metadata?.[SANDBOX_METADATA_KEY] === "read-only",
  );
}

export function forkReadOnlyThreadPermissionSettings(options: {
  approvalReviewer: "automatic" | "user" | null;
}): {
  approvalPolicy: "never";
  approvalsReviewer: ApprovalsReviewer;
  sandbox: "read-only";
} {
  return {
    approvalPolicy: "never",
    approvalsReviewer:
      options.approvalReviewer === "automatic" ? "auto_review" : "user",
    sandbox: "read-only",
  };
}

export function forkReadOnlyPermissionSettings(options: {
  approvalReviewer: "automatic" | "user" | null;
}): ReturnType<typeof forkReadOnlyThreadPermissionSettings> & {
  sandboxPolicy: SandboxPolicy;
} {
  return {
    ...forkReadOnlyThreadPermissionSettings(options),
    sandboxPolicy: READ_ONLY_POLICY,
  };
}
