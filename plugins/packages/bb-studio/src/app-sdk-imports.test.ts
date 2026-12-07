import { relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { describe, expect, it } from "vitest";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// BB builds plugin frontends after `npm install --omit=dev` and shims only
// `@get-bb/plugin-sdk/app`. Any runtime import of bare `@get-bb/plugin-sdk` or
// another SDK subpath fails esbuild resolution during `bb plugin update`.
const ALLOWED_FRONTEND_SDK_SPECIFIERS = new Set(["@get-bb/plugin-sdk/app"]);

async function collectDisallowedFrontendSdkImports(
  options: esbuild.BuildOptions,
): Promise<string[]> {
  const disallowed: string[] = [];
  await esbuild.build({
    absWorkingDir: packageRoot,
    bundle: true,
    write: false,
    splitting: true,
    outdir: resolve(packageRoot, ".esbuild-check-out"),
    format: "esm",
    platform: "browser",
    jsx: "automatic",
    logLevel: "silent",
    tsconfig: resolve(packageRoot, "tsconfig.json"),
    loader: {
      ".css": "css",
      ".svg": "text",
      ".png": "dataurl",
      ".webp": "dataurl",
      ".woff2": "dataurl",
      ".wasm": "binary",
    },
    plugins: [
      {
        name: "check-bb-plugin-sdk-boundary",
        setup(build) {
          build.onResolve({ filter: /^@get-bb\/plugin-sdk(?:\/|$)/ }, (args) => {
            if (!ALLOWED_FRONTEND_SDK_SPECIFIERS.has(args.path)) {
              const from = args.importer
                ? relative(packageRoot, args.importer)
                : "<entry>";
              disallowed.push(`${from} -> ${args.path}`);
            }
            return { path: args.path, external: true };
          });
        },
      },
    ],
    ...options,
  });
  return disallowed;
}

describe("frontend bundle SDK imports", () => {
  it("bundles app.tsx through esbuild with no runtime imports outside @get-bb/plugin-sdk/app", async () => {
    const disallowed = await collectDisallowedFrontendSdkImports({
      entryPoints: [resolve(packageRoot, "app.tsx")],
    });
    expect(disallowed).toEqual([]);
  }, 15_000);

  it("flags bare @get-bb/plugin-sdk and non-app subpaths reached through @/ or require", async () => {
    const disallowed = await collectDisallowedFrontendSdkImports({
      stdin: {
        contents: [
          'import { defineRpcContract } from "@get-bb/plugin-sdk";',
          'import { useRpc } from "@get-bb/plugin-sdk/app";',
          'const testing = require("@get-bb/plugin-sdk/testing");',
          "console.log(defineRpcContract, useRpc, testing);",
        ].join("\n"),
        loader: "tsx",
        resolveDir: packageRoot,
        sourcefile: "synthetic-entry.tsx",
      },
    });
    expect(disallowed).toEqual([
      "synthetic-entry.tsx -> @get-bb/plugin-sdk",
      "synthetic-entry.tsx -> @get-bb/plugin-sdk/testing",
    ]);
  });
});
