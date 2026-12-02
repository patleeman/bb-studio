import { describe, expect, it, vi } from "vitest";
import { parseKeyringSecret, readAntigravityCredentials } from "./auth.js";
import { createAntigravityBridgeLineHandler } from "./host.js";
import { parseLatestCliVersionFromChangelog } from "./maintenance.js";
import { normalizeAntigravityUsage } from "./usage.js";

describe("parseKeyringSecret", () => {
  it("parses go-keyring-base64 payloads", () => {
    const payload = {
      token: {
        access_token: "ya29.test-token",
        expiry: "2099-01-01T00:00:00Z",
      },
      auth_method: "consumer",
      id_token_email: "user@example.com",
    };
    const encoded = `go-keyring-base64:${Buffer.from(JSON.stringify(payload), "utf8").toString("base64")}`;
    const parsed = parseKeyringSecret(encoded);
    expect(parsed).toEqual({
      accessToken: "ya29.test-token",
      email: "user@example.com",
      authMethod: "consumer",
      expired: false,
    });
  });

  it("marks past expiry as expired", () => {
    const payload = {
      token: {
        access_token: "ya29.expired",
        expiry: "2020-01-01T00:00:00Z",
      },
    };
    const parsed = parseKeyringSecret(JSON.stringify(payload));
    expect(parsed?.expired).toBe(true);
  });

  it("returns null for malformed input", () => {
    expect(parseKeyringSecret("")).toBeNull();
    expect(parseKeyringSecret("not-json")).toBeNull();
  });
});

describe("readAntigravityCredentials", () => {
  const agyPayload = JSON.stringify({
    token: { access_token: "ya29.file-token", expiry: "2099-01-01T00:00:00Z" },
    auth_method: "consumer",
    id_token_email: "user@example.com",
  });
  const agyFile = "/home/u/.gemini/antigravity-cli/antigravity-oauth-token";

  it("on Linux reads agy's own token file and never asks the keychain", async () => {
    const readKeychain = vi.fn(async () => "unused");
    const readFile = vi.fn(async (filePath: string) => {
      if (filePath === agyFile) return agyPayload;
      throw new Error("ENOENT");
    });
    const credentials = await readAntigravityCredentials({
      platform: "linux",
      home: "/home/u",
      readKeychain,
      readFile,
    });
    expect(readKeychain).not.toHaveBeenCalled();
    expect(readFile).toHaveBeenCalledWith(agyFile);
    expect(credentials).toEqual({
      accessToken: "ya29.file-token",
      email: "user@example.com",
      authMethod: "consumer",
      expired: false,
    });
  });

  it("on Linux falls back to the older oauth_creds.json layout", async () => {
    const credentials = await readAntigravityCredentials({
      platform: "linux",
      home: "/home/u",
      readFile: async (filePath) => {
        if (filePath === "/home/u/.gemini/oauth_creds.json") {
          return JSON.stringify({ access_token: "ya29.old", email: "old@example.com" });
        }
        throw new Error("ENOENT");
      },
    });
    expect(credentials?.email).toBe("old@example.com");
  });

  it("on Linux returns null when agy is not signed in", async () => {
    const credentials = await readAntigravityCredentials({
      platform: "linux",
      home: "/home/u",
      readFile: async () => {
        throw new Error("ENOENT");
      },
    });
    expect(credentials).toBeNull();
  });

  it("on macOS uses the keychain first and skips the files", async () => {
    const readFile = vi.fn(async () => agyPayload);
    const credentials = await readAntigravityCredentials({
      platform: "darwin",
      home: "/Users/u",
      readKeychain: async () =>
        `go-keyring-base64:${Buffer.from(
          JSON.stringify({
            token: { access_token: "ya29.keychain" },
            id_token_email: "mac@example.com",
          }),
          "utf8",
        ).toString("base64")}`,
      readFile,
    });
    expect(credentials?.accessToken).toBe("ya29.keychain");
    expect(readFile).not.toHaveBeenCalled();
  });

  it("on macOS with no keychain entry reads only the two older files", async () => {
    const read: string[] = [];
    const credentials = await readAntigravityCredentials({
      platform: "darwin",
      home: "/Users/u",
      readKeychain: async () => null,
      readFile: async (filePath) => {
        read.push(filePath);
        if (filePath === "/Users/u/.gemini/oauth_creds.json") {
          return JSON.stringify({ access_token: "ya29.old", email: "old@example.com" });
        }
        throw new Error("ENOENT");
      },
    });
    expect(read).toEqual([
      "/Users/u/.gemini/antigravity-cli/oauth_creds.json",
      "/Users/u/.gemini/oauth_creds.json",
    ]);
    expect(credentials?.email).toBe("old@example.com");
  });
});

describe("normalizeAntigravityUsage", () => {
  it("normalizes summary buckets and adds Gemini fallback from available models", () => {
    const usage = normalizeAntigravityUsage({
      loadCodeAssist: {
        paidTier: { id: "g1-pro-tier", name: "Google AI Pro" },
        currentTier: { id: "free-tier", name: "Antigravity" },
      },
      quotaSummary: {
        groups: [
          {
            displayName: "Claude and GPT models",
            buckets: [
              {
                bucketId: "3p-weekly",
                window: "weekly",
                remainingFraction: 0.75,
              },
              {
                bucketId: "3p-5h",
                window: "5h",
                remainingFraction: 0.9,
              },
            ],
          },
        ],
      },
      availableModels: {
        models: {
          "gemini-3-flash": {
            quotaInfo: {
              remainingFraction: 0.2,
              resetTime: "2026-12-01T01:18:35Z",
            },
          },
          "claude-opus-5-5-high": {
            quotaInfo: {
              remainingFraction: 0.9,
              resetTime: "2026-11-26T07:18:45Z",
            },
          },
        },
      },
      accountEmail: "user@example.com",
    });

    expect(usage.status).toBe("ok");
    if (usage.status !== "ok") return;
    expect(usage.planLabel).toBe("Google AI Pro");
    expect(usage.accountEmail).toBe("user@example.com");
    expect(usage.windows).toEqual([
      {
        kind: "weekly",
        label: "Claude and GPT models (Weekly)",
        usedPercent: 25,
        resetsAt: null,
      },
      {
        kind: "five-hour",
        label: "Claude and GPT models (5-hour)",
        usedPercent: 10,
        resetsAt: "2026-11-26T07:18:45.000Z",
      },
      {
        kind: "custom",
        label: "Gemini models",
        usedPercent: 80,
        resetsAt: "2026-12-01T01:18:35.000Z",
      },
    ]);
  });
});

describe("parseLatestCliVersionFromChangelog", () => {
  it("extracts the newest version under Antigravity CLI", () => {
    const md = [
      "## Antigravity App",
      "",
      "### [v2.1.0](/releases?tab=app&version=2.1.0)",
      "",
      "## Antigravity CLI",
      "",
      '### [v1.5.18](/releases?tab=cli&version=1.5.18 "View release 1.5.18")',
      "",
      "### [v1.5.17](/releases?tab=cli&version=1.5.17)",
    ].join("\n");
    expect(parseLatestCliVersionFromChangelog(md)).toBe("1.5.18");
  });
});

describe("createAntigravityBridgeLineHandler", () => {
  it("intercepts installation status and forwards other methods", async () => {
    const fallback = vi.fn();
    const written: string[] = [];
    const getStatus = vi.fn(async () => ({
      executableName: "agy",
      executablePath: "/usr/local/bin/agy",
      installed: true,
      installSource: "external" as const,
      currentVersion: "1.5.17",
      latestVersion: "1.5.18",
      minimumSupportedVersion: null,
      npmPackageName: null,
      npmGlobalPackageVersion: null,
      installAction: {
        kind: "update" as const,
        label: "Update" as const,
        command: "agy update",
      },
      needsUpdate: true,
      versionUnsupported: false,
    }));

    const handler = createAntigravityBridgeLineHandler({
      fallback,
      write: (line) => written.push(line),
      getStatus,
    });

    handler(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "provider/installation/status",
        params: { checkUpdates: true },
      }),
    );
    await vi.waitFor(() => expect(written).toHaveLength(1));
    expect(JSON.parse(written[0]!)).toMatchObject({
      jsonrpc: "2.0",
      id: 7,
      result: { currentVersion: "1.5.17", needsUpdate: true },
    });
    expect(fallback).not.toHaveBeenCalled();

    const otherLine = JSON.stringify({
      jsonrpc: "2.0",
      id: 8,
      method: "provider/health",
      params: {},
    });
    handler(otherLine);
    expect(fallback).toHaveBeenCalledWith(otherLine);
  });

  it("does not write after closed flag is set", async () => {
    let closed = false;
    let resolveStatus!: (value: Awaited<ReturnType<typeof import("./maintenance.js").getAntigravityInstallationStatus>>) => void;
    const written: string[] = [];
    const handler = createAntigravityBridgeLineHandler({
      fallback: vi.fn(),
      write: (line) => written.push(line),
      isClosed: () => closed,
      getStatus: () =>
        new Promise((resolve) => {
          resolveStatus = resolve;
        }),
    });

    handler(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "provider/installation/status",
      }),
    );
    closed = true;
    resolveStatus({
      executableName: "agy",
      executablePath: "/usr/local/bin/agy",
      installed: true,
      installSource: "external",
      currentVersion: "1.5.17",
      latestVersion: "1.5.18",
      minimumSupportedVersion: null,
      npmPackageName: null,
      npmGlobalPackageVersion: null,
      installAction: null,
      needsUpdate: false,
      versionUnsupported: false,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(written).toEqual([]);
  });
});
