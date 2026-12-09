import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Fork-owned mirror of scripts/fork/studio-cli-aliases.mjs for the server's
// packaged host-daemon artifact builder (bb-app-artifact.ts). A test in
// scripts/fork/studio-cli-aliases.test.mjs checks that both write the exact
// same files.
export const STUDIO_CLI_ALIAS_MARKER =
  "Written by BB Studio: runs BB Studio's bb command next to this file.";
export const STUDIO_CLI_ALIAS_NAMES = ["bbs", "bb-studio"] as const;

export function renderStudioCliAlias(): string {
  return [
    "#!/bin/sh",
    `# ${STUDIO_CLI_ALIAS_MARKER}`,
    'exec "$(dirname "$0")/bb" "$@"',
    "",
  ].join("\n");
}

export function renderStudioCliAliasCmd(): string {
  return [
    "@echo off",
    `rem ${STUDIO_CLI_ALIAS_MARKER}`,
    'node "%~dp0bb" %*',
    "",
  ].join("\r\n");
}

export async function writeStudioCliAliases(directory: string): Promise<void> {
  for (const name of STUDIO_CLI_ALIAS_NAMES) {
    const path = join(directory, name);
    await writeFile(path, renderStudioCliAlias());
    await chmod(path, 0o755);
    await writeFile(join(directory, `${name}.cmd`), renderStudioCliAliasCmd());
  }
}
