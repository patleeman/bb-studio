import { describe, expect, it } from "vitest";
import {
  forkCodexProviderOptions,
  forkCodexSessionOptions,
} from "./computer-use.fork.js";
import {
  buildCodexConfig,
  toCodexPermissionSettings,
  toCodexThreadPermissionSettings,
  type CodexSessionOptions,
} from "./session-params.js";
import { CODEX_READ_ONLY_TOOLS_OFF_CONFIG } from "./ask-tools.fork.js";

const AUTO: CodexSessionOptions = {
  permissionMode: "auto",
  permissionScope: "workspace",
  approvalReviewer: "automatic",
  permissionEscalation: "ask",
};
const ACCEPT_EDITS: CodexSessionOptions = {
  permissionMode: "accept-edits",
  permissionScope: "workspace",
  approvalReviewer: "user",
  permissionEscalation: "ask",
};
const FULL: CodexSessionOptions = {
  permissionMode: "full",
  permissionScope: "full",
  approvalReviewer: null,
  permissionEscalation: null,
};

const turnSettings = (options: CodexSessionOptions) =>
  toCodexPermissionSettings({
    additionalWorkspaceWriteRoots: ["/extra"],
    gitWritableRoots: ["/repo/.git"],
    options,
  });

describe("Codex read-only sandbox per thread (BB Studio)", () => {
  it("runs a read-only session in Codex's read-only sandbox with no network and no escalation, in any mode", () => {
    for (const options of [AUTO, ACCEPT_EDITS, FULL]) {
      const locked = { ...options, readOnlySandbox: true };
      expect(toCodexThreadPermissionSettings(locked)).toMatchObject({
        approvalPolicy: "never",
        sandbox: "read-only",
      });
      expect(turnSettings(locked)).toMatchObject({
        approvalPolicy: "never",
        sandbox: "read-only",
        sandboxPolicy: { type: "readOnly", networkAccess: false },
      });
    }
    expect(
      turnSettings({ ...AUTO, readOnlySandbox: true }).approvalsReviewer,
    ).toBe("auto_review");
  });

  it("leaves every mode as it was without the flag", () => {
    expect(turnSettings(AUTO)).toMatchObject({
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
      sandboxPolicy: { type: "workspaceWrite", networkAccess: true },
    });
    expect(turnSettings({ ...AUTO, readOnlySandbox: false })).toEqual(
      turnSettings(AUTO),
    );
    expect(turnSettings(FULL)).toMatchObject({
      sandbox: "danger-full-access",
      sandboxPolicy: { type: "dangerFullAccess" },
    });
  });

  it("adds only the tool switches to the session config: the sandbox goes with the thread and each turn", () => {
    const config = (options: CodexSessionOptions) =>
      buildCodexConfig({
        threadId: "bb-thread-1",
        additionalWorkspaceWriteRoots: [],
        gitWritableRoots: [],
        options,
        supportsAgentsEnabled: true,
      });
    expect(config({ ...AUTO, readOnlySandbox: true })).toEqual({
      ...config(AUTO),
      ...CODEX_READ_ONLY_TOOLS_OFF_CONFIG,
    });
  });

  it("reads the flag from the provider's own metadata or from the plugin that started the thread, and only 'read-only' counts", () => {
    expect(
      forkCodexProviderOptions({
        experimental_pluginMetadata: { experimental_sandbox: "read-only" },
      }),
    ).toEqual({ readOnlySandbox: true });
    expect(
      forkCodexProviderOptions({
        experimental_pluginMetadata: {},
        experimental_originPluginMetadata: {
          studioAsk: true,
          experimental_sandbox: "read-only",
          experimental_computerUse: false,
        },
      }),
    ).toEqual({ readOnlySandbox: true, computerUseEnabled: false });
    for (const value of ["workspace-write", "danger-full-access", true, null]) {
      expect(
        forkCodexProviderOptions({
          experimental_originPluginMetadata: { experimental_sandbox: value },
        }),
      ).toEqual({});
    }
    expect(forkCodexProviderOptions({})).toEqual({});
  });

  it("carries the flag from provider options into the session options", () => {
    expect(
      forkCodexSessionOptions({
        readOnlySandbox: true,
        computerUseEnabled: false,
      }),
    ).toEqual({ readOnlySandbox: true, computerUseEnabled: false });
    expect(forkCodexSessionOptions({ readOnlySandbox: "yes" })).toEqual({});
    expect(forkCodexSessionOptions(null)).toEqual({});
  });
});
