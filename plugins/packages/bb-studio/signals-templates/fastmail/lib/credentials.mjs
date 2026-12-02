// Credentials for Signals templates: KEY=VALUE text from a file or from a command's stdout.
// One file, kept byte-identical in health/lib/ and fastmail/lib/ (each family installs its own lib/;
// a test checks the two copies match). Values and the command's output are never logged: errors name
// only the command's basename and its exit code.
import { execFileSync } from "node:child_process";
import { basename, isAbsolute } from "node:path";

/** A credentials problem: callers stop with exit 78, as for a missing credential. */
export class CredentialsError extends Error {}

export const COMMAND_TIMEOUT_MS = 15_000;
export const COMMAND_MAX_BYTES = 64 * 1024;

/** The values of `keys` in KEY=VALUE text (export, quotes and comments allowed). */
export function parseEnv(text, keys) {
  const out = {};
  for (const line of text.split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || !keys.includes(m[1])) continue;
    let value = m[2];
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "");
    out[m[1]] = value;
  }
  return out;
}

/** A credentialsCommand setting checked: a list of strings whose first is an absolute path. */
export function commandArgv(value) {
  if (!Array.isArray(value) || !value.length || !value.every((a) => typeof a === "string" && !a.includes("\0"))) {
    throw new CredentialsError('credentialsCommand: a list of strings, ["/absolute/path", "arg", ...]');
  }
  if (!isAbsolute(value[0])) throw new CredentialsError("credentialsCommand: the first item must be an absolute path");
  return value;
}

const label = (argv) => basename(argv[0]);

/**
 * Runs the command without a shell and parses its stdout as KEY=VALUE text. A non-zero exit, a
 * timeout (the command is killed with SIGKILL, as run() does) or more than maxBytes of output throws
 * a CredentialsError that names only the command's basename and the exit code. stderr is discarded.
 * The timeout kills only the direct child: a wrapper script should `exec` the real command.
 */
export function readEnvCommand(value, keys, { timeoutMs = COMMAND_TIMEOUT_MS, maxBytes = COMMAND_MAX_BYTES, env = process.env } = {}) {
  const argv = commandArgv(value);
  let stdout;
  try {
    stdout = execFileSync(argv[0], argv.slice(1), {
      shell: false, env, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: maxBytes, stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
    });
  } catch (error) {
    // The error's own message carries the command line and stderr: never pass it on.
    let why;
    if (error.code === "ETIMEDOUT") why = `timed out after ${Math.round(timeoutMs / 1000)} s`;
    else if (error.code === "ENOBUFS") why = `printed more than ${maxBytes} bytes`;
    else if (typeof error.status === "number") why = `exit ${error.status}`;
    else if (error.signal) why = `killed by ${error.signal}`;
    else why = `couldn't start (${typeof error.code === "string" ? error.code : "error"})`;
    throw new CredentialsError(`the credentials command ${label(argv)} failed: ${why}`);
  }
  return parseEnv(stdout, keys);
}

/**
 * The values of `keys` from settings.credentialsCommand or settings.credentialsFile. When both are
 * set the command wins and the file is not read; "" or [] counts as unset. `readFile(path, keys)` is the family's own file
 * reader, so file behaviour stays as it was. Neither set: {}.
 */
export function readCredentials(settings, keys, readFile) {
  if (commandSet(settings)) return readEnvCommand(settings.credentialsCommand, keys);
  if (settings?.credentialsFile) return readFile(settings.credentialsFile, keys);
  return {};
}

/** credentialsCommand counts as set unless it is missing, null, "" or []. */
export function commandSet(settings) {
  const value = settings?.credentialsCommand;
  return value != null && value !== "" && !(Array.isArray(value) && value.length === 0);
}

export const hasCredentials = (settings) => commandSet(settings) || Boolean(settings?.credentialsFile);

/** Where the credentials come from, for messages: the command's basename or the file's path. */
export function credentialsWhere(settings) {
  if (commandSet(settings)) {
    const argv = settings.credentialsCommand;
    return `the output of ${Array.isArray(argv) && typeof argv[0] === "string" ? basename(argv[0]) : "credentialsCommand"}`;
  }
  return settings?.credentialsFile ?? "the credentials file";
}
